#!/usr/bin/env bash
# GymCare: full Google Cloud setup in one script. Safe to re-run; every step skips what already exists.
#
#   bash gcp/setup.sh
#
# Two modes (MODE in gcp/.env, auto-picked if unset):
#   full  = billing account linked: Firestore + Auth + Cloud Run API server (strongest, uses gcp-api.js)
#   spark = NO billing account needed: Firestore + Auth only, free Firebase plan. The desktop app talks to
#           Firestore directly and gcp/firestore.spark.rules enforce per-user access and data shape.
# It installs missing CLIs, logs you in, creates the project, adds Firebase, turns on Email/Password
# sign-in and creates Firestore (Mumbai by default). In full mode it also builds and deploys the API.
# The only things you type: your Google logins (browser opens) and, if asked, a project id / billing account.
# Optional settings live in gcp/.env (copy gcp/.env.example). Nothing secret is written to the repo.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$ROOT"
ENV_FILE="$HERE/.env"

step() { printf '\n==> %s\n' "$*"; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
ask()  { # ask VAR "question" : keep existing value, else prompt (needs a terminal)
  local var="$1" q="$2"
  [ -n "${!var:-}" ] && return 0
  [ -t 0 ] || die "$var is not set. Put it in gcp/.env"
  read -r -p "$q " "$var"
  [ -n "${!var:-}" ] || die "$var is required"
}
remember() { # remember VAR : store a value in gcp/.env so re-runs need no questions
  touch "$ENV_FILE"
  grep -q "^$1=" "$ENV_FILE" && sed -i "s|^$1=.*|$1=${!1}|" "$ENV_FILE" || echo "$1=${!1}" >> "$ENV_FILE"
}

[ -f "$ENV_FILE" ] && { set -a; . "$ENV_FILE"; set +a; }
REGION="${REGION:-asia-south1}"                      # Mumbai
CORS_ORIGINS="${CORS_ORIGINS:-http://127.0.0.1:3000}"
REQUIRE_APP_CHECK="${REQUIRE_APP_CHECK:-false}"
RATE_LIMIT_PER_MINUTE="${RATE_LIMIT_PER_MINUTE:-120}"
MAX_RECORDS_PER_USER="${MAX_RECORDS_PER_USER:-10000}"
MAX_INSTANCES="${MAX_INSTANCES:-2}"
BUDGET_AMOUNT_INR="${BUDGET_AMOUNT_INR:-500}"

# ---------------------------------------------------------------- 1. tools
step "1/10 tools"
command -v node >/dev/null && command -v npx >/dev/null || die "install Node.js 22+ first (https://nodejs.org)"
command -v curl >/dev/null || die "curl is required"

if ! command -v gcloud >/dev/null; then
  if [ -x "$HOME/google-cloud-sdk/bin/gcloud" ]; then
    export PATH="$HOME/google-cloud-sdk/bin:$PATH"
  else
    echo "installing Google Cloud CLI into ~/google-cloud-sdk"
    case "$(uname -m)" in x86_64) arch=x86_64;; aarch64|arm64) arch=arm;; *) die "unsupported CPU $(uname -m)";; esac
    curl -fsSL "https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-linux-$arch.tar.gz" | tar -xz -C "$HOME"
    "$HOME/google-cloud-sdk/install.sh" --quiet --usage-reporting=false --path-update=false --command-completion=false
    export PATH="$HOME/google-cloud-sdk/bin:$PATH"
    echo "tip: add  export PATH=\"\$HOME/google-cloud-sdk/bin:\$PATH\"  to ~/.bashrc"
  fi
fi
if command -v firebase >/dev/null; then FIREBASE=(firebase); else FIREBASE=(npx --yes firebase-tools); fi

# ---------------------------------------------------------------- 2. logins
step "2/10 logins (a browser window opens if you are not logged in)"
[ -n "$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null)" ] || gcloud auth login
"${FIREBASE[@]}" projects:list >/dev/null 2>&1 || "${FIREBASE[@]}" login

# ---------------------------------------------------------------- 3. project
step "3/10 project"
ask PROJECT_ID "Project id to use or create (lowercase, 6-30 chars, e.g. gymcare-prod-123):"
remember PROJECT_ID
if gcloud projects describe "$PROJECT_ID" >/dev/null 2>&1; then
  echo "project $PROJECT_ID exists"
else
  gcloud projects create "$PROJECT_ID" --name="GymCare"
fi
gcloud config set project "$PROJECT_ID" >/dev/null

# ---------------------------------------------------------------- 4. billing
step "4/10 billing (only needed for full mode)"
MODE="${MODE:-}"
if [ "$MODE" = spark ]; then
  echo "MODE=spark: skipping billing (free Firebase plan, no server)"
elif [ "$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingEnabled)' 2>/dev/null)" = "True" ]; then
  echo "billing already enabled"; MODE=full
else
  if [ -z "${BILLING_ACCOUNT:-}" ]; then
    mapfile -t accounts < <(gcloud billing accounts list --filter=open=true --format='value(name)' 2>/dev/null)
    if [ "${#accounts[@]}" -eq 1 ]; then BILLING_ACCOUNT="${accounts[0]##*/}"
    elif [ "${#accounts[@]}" -gt 1 ]; then
      gcloud billing accounts list --filter=open=true
      ask BILLING_ACCOUNT "Billing account id:"
    fi
  fi
  if [ -n "${BILLING_ACCOUNT:-}" ]; then
    gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING_ACCOUNT"; MODE=full
  elif [ "$MODE" = full ]; then
    die "MODE=full needs a billing account, and none was found. Use MODE=spark instead."
  else
    echo "no billing account found: continuing in spark mode (free plan, no server)"; MODE=spark
  fi
fi
remember MODE
[ -z "${BILLING_ACCOUNT:-}" ] || remember BILLING_ACCOUNT

# ---------------------------------------------------------------- 5. APIs + Firebase + Auth
step "5/10 APIs"
APIS="firestore.googleapis.com identitytoolkit.googleapis.com firebase.googleapis.com cloudresourcemanager.googleapis.com"
[ "$MODE" = full ] && APIS="$APIS run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firebaseappcheck.googleapis.com billingbudgets.googleapis.com"
# shellcheck disable=SC2086
gcloud services enable $APIS --project="$PROJECT_ID"

step "6/10 Firebase + Email/Password sign-in + web app config"
"${FIREBASE[@]}" projects:addfirebase "$PROJECT_ID" >/dev/null 2>&1 && echo "Firebase added" || echo "Firebase already on this project"
TOKEN="$(gcloud auth print-access-token)"
auth_api() { curl -sS -X "$1" "https://identitytoolkit.googleapis.com/$2" -H "Authorization: Bearer $TOKEN" \
  -H "X-Goog-User-Project: $PROJECT_ID" -H "Content-Type: application/json" ${3:+-d "$3"}; }
auth_api POST "v2/projects/$PROJECT_ID/identityPlatform:initializeAuth" '{}' >/dev/null 2>&1 || true
auth_api PATCH "admin/v2/projects/$PROJECT_ID/config?updateMask=signIn.email.enabled,signIn.email.passwordRequired" \
  '{"signIn":{"email":{"enabled":true,"passwordRequired":true}}}' >/dev/null && echo "Email/Password sign-in on"
# public web config the desktop client will need (API key here is an identifier, not a secret)
APP_ID="$("${FIREBASE[@]}" apps:list WEB --project "$PROJECT_ID" 2>/dev/null | grep -oE '1:[0-9]+:web:[0-9a-f]+' | head -1 || true)"
[ -n "$APP_ID" ] || { "${FIREBASE[@]}" apps:create WEB GymCare --project "$PROJECT_ID" >/dev/null 2>&1 || true
  APP_ID="$("${FIREBASE[@]}" apps:list WEB --project "$PROJECT_ID" 2>/dev/null | grep -oE '1:[0-9]+:web:[0-9a-f]+' | head -1 || true)"; }
if [ -n "$APP_ID" ]; then
  "${FIREBASE[@]}" apps:sdkconfig WEB "$APP_ID" --project "$PROJECT_ID" 2>/dev/null | sed -n '/{/,/}/p' > "$HERE/firebase-web-config.json" || true
  echo "client config saved to gcp/firebase-web-config.json"
fi

# ---------------------------------------------------------------- 6. Firestore
step "7/10 Firestore ($REGION), rules, indexes, 3-day TTL"
gcloud firestore databases describe --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud firestore databases create --location="$REGION" --type=firestore-native --project="$PROJECT_ID"
if [ "$MODE" = full ]; then CONFIG=firebase.json; else CONFIG=firebase.spark.json; fi   # spark rules let the signed-in owner write, with strict checks
"${FIREBASE[@]}" deploy --only firestore:rules,firestore:indexes --config "$CONFIG" --project="$PROJECT_ID"
for group in threads messages; do
  gcloud firestore fields ttls update expiresAt --collection-group="$group" --enable-ttl --project="$PROJECT_ID" --async || true
done
[ "$MODE" = full ] && { gcloud firestore databases update --enable-pitr --project="$PROJECT_ID" || echo "could not enable point-in-time recovery now; retry later"; }

if [ "$MODE" = full ]; then
# ---------------------------------------------------------------- 7. identity + registry
step "8/10 service account, registry, permissions"
SA="gymcare-api@${PROJECT_ID}.iam.gserviceaccount.com"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/gymcare/gymcare-api"
gcloud artifacts repositories describe gymcare --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud artifacts repositories create gymcare --repository-format=docker --location="$REGION" --project="$PROJECT_ID"
gcloud iam service-accounts describe "$SA" --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud iam service-accounts create gymcare-api --display-name="GymCare API" --project="$PROJECT_ID"
for role in roles/datastore.user roles/firebaseauth.admin roles/firebaseappcheck.tokenVerifier; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
done
BUILD_SA="$(gcloud builds get-default-service-account --project="$PROJECT_ID" --format='value(serviceAccount)' | sed 's#^.*/##')"
gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:${BUILD_SA}" \
  --role=roles/artifactregistry.writer --condition=None >/dev/null

# ---------------------------------------------------------------- 8. build + deploy
step "9/10 build and deploy"
gcloud builds submit --config=gcp/cloudbuild.yaml . --substitutions="_REGION=$REGION" --project="$PROJECT_ID"
# '^@^' makes @ the separator so CORS_ORIGINS can hold commas
gcloud run deploy gymcare-api \
  --image="$IMAGE" --region="$REGION" --service-account="$SA" \
  --set-env-vars="^@^CORS_ORIGINS=${CORS_ORIGINS}@REQUIRE_APP_CHECK=${REQUIRE_APP_CHECK}@RATE_LIMIT_PER_MINUTE=${RATE_LIMIT_PER_MINUTE}@MAX_RECORDS_PER_USER=${MAX_RECORDS_PER_USER}" \
  --min-instances=0 --max-instances="$MAX_INSTANCES" --memory=512Mi --concurrency=40 \
  --allow-unauthenticated --project="$PROJECT_ID"

# ---------------------------------------------------------------- 9. budget + check
step "10/10 budget alert and health check"
if [ -n "${BILLING_ACCOUNT:-}" ]; then
  gcloud billing budgets list --billing-account="$BILLING_ACCOUNT" --format='value(displayName)' 2>/dev/null | grep -qx gymcare || \
    gcloud billing budgets create --billing-account="$BILLING_ACCOUNT" --display-name=gymcare \
      --budget-amount="${BUDGET_AMOUNT_INR}INR" \
      --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 \
      || echo "budget alert not created (needs billing admin rights)"
fi
API_URL="$(gcloud run services describe gymcare-api --region="$REGION" --format='value(status.url)' --project="$PROJECT_ID")"
remember API_URL
curl -fsS "$API_URL/healthz" && echo
printf '\nDONE\n  API:    %s\n  Config: gcp/firebase-web-config.json (for the desktop client login)\n  Budget: alerts only, they do not stop charges\n' "$API_URL"
printf 'Later: set REQUIRE_APP_CHECK=true in gcp/.env once the client sends App Check tokens, then re-run this script.\n'
else
  step "8-10/10 skipped (spark mode has no server)"
  printf '\nDONE (spark mode, no billing)\n  Project: %s\n  Config:  gcp/firebase-web-config.json (for the desktop client login)\n  Rules:   gcp/firestore.spark.rules\n' "$PROJECT_ID"
  printf 'Limits: Firebase free-plan quotas apply (daily reads/writes, 1 GiB). No server-side rate limit or record cap; later, add billing and re-run with MODE=full.\n'
fi
