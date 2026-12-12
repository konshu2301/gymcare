# GymCare GCP API

This Cloud Run service is the cloud data/auth foundation for the desktop version. It uses Firebase Authentication for identity and Firestore for per-user profiles, health records, scores, chat threads, and messages. Ollama, Whisper, and Kokoro remain on the user's computer.

The existing Electron UI and local MongoDB API are not switched to this service yet. Do not treat this as a completed migration or deploy it for real health data until the desktop client is integrated and the security review is complete.

## Quick setup

One command does everything: `bash gcp/setup.sh`.

It installs the Google Cloud CLI if missing (into `~/google-cloud-sdk`), opens browser logins for `gcloud` and `firebase`, creates the project, links billing, adds Firebase, turns on Email/Password sign-in, creates Firestore in `asia-south1` (Mumbai) with deny-all rules, indexes, 3-day TTL and point-in-time recovery, builds and deploys Cloud Run, sets a budget alert, and checks `/healthz`. It saves the client login config to `gcp/firebase-web-config.json`.

**No billing account? That works.** The script falls back to `spark` mode: Firestore + Email/Password sign-in on the free Firebase plan, no Cloud Run. The desktop app then talks to Firestore directly and `gcp/firestore.spark.rules` is the security layer (owner-only access, field/type/range/size checks, 3-day chat expiry). Trade-offs: free-plan daily quotas apply, and there is no server-side rate limit, record cap, export or account-deletion endpoint (the client does those). Add billing later and re-run with `MODE=full` to deploy the API.

It asks only for what is missing: a project id (and a billing account in full mode). Pre-fill them (and other options) in `gcp/.env` (copy `gcp/.env.example`). Safe to re-run; finished steps are skipped.

No credentials live in the repo or the image. The service uses its Cloud Run service account. Only `gcp/.env` (git-ignored) holds your project id.

Health data: before real users, review India's DPDP Act duties (consent notice, purpose limits, deletion on request). `GET /v1/me/export` and `DELETE /v1/me` exist to support access and erasure requests.

Settings (environment variables on Cloud Run): `CORS_ORIGINS`, `REQUIRE_APP_CHECK`, `RATE_LIMIT_PER_MINUTE` (per IP, default 120), `MAX_RECORDS_PER_USER` (default 10000).

Other endpoints: `GET /v1/me/export` (all user data), `DELETE /v1/me` (needs a login from the last 5 minutes; removes data and the Firebase account), `GET /v1/threads/:id/messages?limit=&before=` (newest first window, page back with `before`).

Run the tests with `npm test` from the repo root or `gcp/`. The API code is `gcp/gcp-api.js`.

## Manual steps (what the script automates)

### Deploy

1. Create/select a Google Cloud project, attach a billing account, and add Firebase to that project in the Firebase console. Enable Email/Password under **Authentication → Sign-in method**. The project needs billing enabled even if usage stays within free quotas.
2. Authenticate the CLIs and set project/region:

   ```sh
   export PROJECT_ID="your-gcp-project-id"
   export REGION="asia-south1"
   gcloud auth login
   firebase login
   gcloud config set project "$PROJECT_ID"
   ```

3. Enable the APIs:

   ```sh
   gcloud services enable \
     run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
     firestore.googleapis.com identitytoolkit.googleapis.com firebase.googleapis.com \
     --project="$PROJECT_ID"
   ```

4. Create a Firestore Native database once (skip if one already exists):

   ```sh
   gcloud firestore databases create \
     --location="$REGION" --type=firestore-native --project="$PROJECT_ID"
   ```

5. From the repository root, deploy the deny-by-default Firestore rules and required index:

   ```sh
   firebase deploy --only firestore:rules,firestore:indexes --project="$PROJECT_ID"
   ```

6. Create the container repository and runtime service account:

   ```sh
   gcloud artifacts repositories create gymcare \
     --repository-format=docker --location="$REGION" --project="$PROJECT_ID"
   gcloud iam service-accounts create gymcare-api --project="$PROJECT_ID"
   gcloud projects add-iam-policy-binding "$PROJECT_ID" \
     --member="serviceAccount:gymcare-api@${PROJECT_ID}.iam.gserviceaccount.com" \
     --role=roles/datastore.user
   BUILD_SA="$(gcloud builds get-default-service-account --project="$PROJECT_ID" --format='value(serviceAccount)' | sed 's#^.*/##')"
   gcloud projects add-iam-policy-binding "$PROJECT_ID" \
     --member="serviceAccount:${BUILD_SA}" \
     --role=roles/artifactregistry.writer
   ```

7. Build and push the API image, then deploy it:

   ```sh
   gcloud builds submit --config=gcp/cloudbuild.yaml . \
     --substitutions="_REGION=$REGION" --project="$PROJECT_ID"
   gcloud run deploy gymcare-api \
     --image="${REGION}-docker.pkg.dev/${PROJECT_ID}/gymcare/gymcare-api" \
     --region="$REGION" \
     --service-account="gymcare-api@${PROJECT_ID}.iam.gserviceaccount.com" \
     --set-env-vars=CORS_ORIGINS=http://127.0.0.1:3000 \
     --min=0 --max=1 --allow-unauthenticated \
     --project="$PROJECT_ID"
   gcloud run services describe gymcare-api \
     --region="$REGION" --format='value(status.url)' --project="$PROJECT_ID"
   ```

The Cloud Run endpoint is public at the transport layer so Firebase-authenticated clients can reach it. Every `/v1/*` route verifies a Firebase ID token; `/healthz` is intentionally public. Keep `CORS_ORIGINS` restricted to exact client origins.

## Data and retention

Documents are nested under `users/{base64url-encoded-verified-uid}` so arbitrary Firebase UIDs cannot become Firestore path segments. Chat messages are subcollections, each unsaved thread and message receives an `expiresAt` timestamp three days ahead, and saved threads/messages have that field removed. Configure Firestore TTL policies for the `threads` and `messages` collection groups using `expiresAt`; deleting a thread explicitly recursively removes its messages.

Enable the TTL policies with `gcloud firestore fields ttls update expiresAt --collection-group=threads --enable-ttl` and the same command with `--collection-group=messages`.

The API uses Application Default Credentials from its Cloud Run service identity; it needs no service-account key or Secret Manager secret. `/healthz` is public and all `/v1/*` routes require a verified Firebase ID token.

The API avoids request logging and does not store raw audio or image data. Chat message content is stored only when sent to the API. Protect project access, backups, logs, and support workflows as health data.

Free-tier usage depends on region and traffic; Cloud Build, Artifact Registry, Firestore reads/writes, and network egress may exceed no-cost allowances. Set a budget alert and keep the Cloud Run maximum instance count low, but remember that budget alerts do not stop charges.

## Local checks

`npm run start:gcp` starts the API using Application Default Credentials. Set `CORS_ORIGINS` to a comma-separated exact-origin allowlist. Tests use injected auth and database dependencies and do not require a Google Cloud project.
