#!/usr/bin/env bash
# One-shot GCP setup + deploy for the GymCare API. Safe to re-run.
# Needs: gcloud and firebase CLIs, already logged in (gcloud auth login, firebase login).
# Usage: cp gcp/.env.example gcp/.env, edit it, then: bash gcp/setup.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$ROOT"

[ -f "$HERE/.env" ] && { set -a; . "$HERE/.env"; set +a; }
: "${PROJECT_ID:?set PROJECT_ID in gcp/.env}"
REGION="${REGION:-asia-south1}"
CORS_ORIGINS="${CORS_ORIGINS:-http://127.0.0.1:3000}"
REQUIRE_APP_CHECK="${REQUIRE_APP_CHECK:-false}"
RATE_LIMIT_PER_MINUTE="${RATE_LIMIT_PER_MINUTE:-120}"
MAX_RECORDS_PER_USER="${MAX_RECORDS_PER_USER:-10000}"
MAX_INSTANCES="${MAX_INSTANCES:-2}"
SA="gymcare-api@${PROJECT_ID}.iam.gserviceaccount.com"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/gymcare/gymcare-api"

for tool in gcloud firebase; do
  command -v "$tool" >/dev/null || { echo "missing CLI: $tool" >&2; exit 1; }
done

echo "==> project $PROJECT_ID, region $REGION"
gcloud config set project "$PROJECT_ID" >/dev/null

echo "==> enabling APIs"
gcloud services enable \
  run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com identitytoolkit.googleapis.com firebase.googleapis.com \
  firebaseappcheck.googleapis.com --project="$PROJECT_ID"

echo "==> Firestore database (skipped if it exists)"
gcloud firestore databases describe --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud firestore databases create --location="$REGION" --type=firestore-native --project="$PROJECT_ID"

echo "==> Firestore rules + indexes (deny-by-default rules)"
firebase deploy --only firestore:rules,firestore:indexes --project="$PROJECT_ID"

echo "==> TTL policies for unsaved chats (auto-expire after 3 days)"
for group in threads messages; do
  gcloud firestore fields ttls update expiresAt --collection-group="$group" --enable-ttl \
    --project="$PROJECT_ID" --async || true
done

echo "==> point-in-time recovery (7 day undelete window)"
gcloud firestore databases update --enable-pitr --project="$PROJECT_ID" || true

echo "==> Artifact Registry + service account"
gcloud artifacts repositories describe gymcare --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud artifacts repositories create gymcare --repository-format=docker --location="$REGION" --project="$PROJECT_ID"
gcloud iam service-accounts describe "$SA" --project="$PROJECT_ID" >/dev/null 2>&1 || \
  gcloud iam service-accounts create gymcare-api --project="$PROJECT_ID"
# Firestore access only. Deleting accounts needs Firebase Auth admin rights too.
for role in roles/datastore.user roles/firebaseauth.admin roles/firebaseappcheck.tokenVerifier; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
done
BUILD_SA="$(gcloud builds get-default-service-account --project="$PROJECT_ID" --format='value(serviceAccount)' | sed 's#^.*/##')"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${BUILD_SA}" --role=roles/artifactregistry.writer --condition=None >/dev/null

echo "==> build image"
gcloud builds submit --config=gcp/cloudbuild.yaml . --substitutions="_REGION=$REGION" --project="$PROJECT_ID"

echo "==> deploy Cloud Run"
# '^@^' makes @ the separator so CORS_ORIGINS can hold commas
gcloud run deploy gymcare-api \
  --image="$IMAGE" --region="$REGION" --service-account="$SA" \
  --set-env-vars="^@^CORS_ORIGINS=${CORS_ORIGINS}@REQUIRE_APP_CHECK=${REQUIRE_APP_CHECK}@RATE_LIMIT_PER_MINUTE=${RATE_LIMIT_PER_MINUTE}@MAX_RECORDS_PER_USER=${MAX_RECORDS_PER_USER}" \
  --min-instances=0 --max-instances="$MAX_INSTANCES" --memory=512Mi --concurrency=40 \
  --allow-unauthenticated --project="$PROJECT_ID"

if [ -n "${BILLING_ACCOUNT:-}" ]; then
  echo "==> budget alert"
  gcloud billing budgets create --billing-account="$BILLING_ACCOUNT" --display-name="gymcare" \
    --budget-amount="${BUDGET_AMOUNT_INR:-500}INR" \
    --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0 || true
fi

URL="$(gcloud run services describe gymcare-api --region="$REGION" --format='value(status.url)' --project="$PROJECT_ID")"
echo "==> done: $URL"
curl -fsS "$URL/healthz" && echo
echo "Next: Firebase console > Authentication > Sign-in method > enable Email/Password."
