# GymCare

A desktop health and fitness coach. Log your sleep, activity, meals and water, get a 0-100 health score for each day, and chat with an AI coach that knows your profile and your history.

GymCare is a small Electron app. Its API runs on a Cloudflare Worker, accounts and data live in Firebase (Google sign-in and Firestore), and the language model runs on your own machine behind a Cloudflare Tunnel. Current version: see [VERSION](VERSION).

## Features

- **Profile:** age, gender, weight, height, conditions and medical history. BMI is calculated when you save.
- **Daily log:** sleep, activity, meals (with calories and protein) and hydration.
- **Calendar and scores:** each logged day gets a 0-100 score and a short note.
- **AI coach chat:** streamed replies that use your profile, the day's log, your last seven scores and relevant older logs and chats. You can attach images (for vision models) and paste files as text, and turn on a model's "thinking" mode where it has one.
- **Tips:** short, personal tips on water, food, BMI, a health fact, or a condition.
- **Family profiles:** extra profiles under one account (up to 8 by default), each with its own data, scores, chats and memory.
- **Chat threads:** titles are written for you after the first message; a thread can be tied to a calendar day.
- **Voice** (speech to text and spoken replies) is not available in the cloud version.

GymCare is not a medical device. Its scores and advice are not a substitute for a doctor.

## How it fits together

```
 Electron app (main.js)                      your model machine
  |  UI from public/ on this computer         Ollama -> LiteLLM (port 4000)
  |  Google sign-in (desktop-auth.js)                       ^
  |                                                         | Cloudflare Tunnel
  v  HTTPS, /api/* only                                     |
 Cloudflare Worker (worker/src)  ------------------------>--+
  |-- Firebase Auth: checks the user's ID token
  |-- Firestore (REST, as the signed-in user): profile, logs, scores, chats
  |-- Workers AI + Vectorize: memory (embeddings and search)
  `-- Workers KV: the current tunnel address
```

- The pages ship with the desktop app. Only `/api/*` calls go to the Worker, and the Worker serves no pages.
- The Worker calls Firestore with the user's own token, so [`firebase/firestore.spark.rules`](firebase/firestore.spark.rules) are the real access control, not just a second check.
- The model key exists only as a Worker secret. The app never sees it.

## Repository structure

| Path | Purpose |
| --- | --- |
| `main.js` | Electron shell: window, local UI server, sign-in handlers, single instance |
| `preload.cjs` | Allow-listed bridge between the page and Electron (no Node access in the page) |
| `desktop-auth.js` | Google sign-in (loopback and PKCE) and Firebase token handling |
| `public/` | The interface (`index.html`), logo and Poppins fonts |
| `gymcare.sh` | Linux launcher |
| `worker/src/index.js` | API routes, rate limits, security headers, chat and day scoring |
| `worker/src/auth.js` | Firebase ID token verification (RS256, WebCrypto) |
| `worker/src/store.js` | Firestore REST client |
| `worker/src/llm.js` | LiteLLM client (OpenAI-compatible), model list and context windows |
| `worker/src/memory.js` | Memory: embeddings and Vectorize search |
| `worker/src/coach.js` | Coach prompt, context builder and the fallback score |
| `worker/test/` | Worker tests (memory, family profiles) |
| `worker/llm-host.sh`, `tunnel.sh`, `rotate-key.sh` | Model host, tunnel and key rotation scripts |
| `worker/wrangler.toml` | Worker bindings and settings |
| `firebase/` | Firestore rules, indexes, rules tests and the sign-in config |
| `.github/` | CI/CD workflow and Dependabot |

## Requirements

- Node.js 22 (what CI uses) and npm.
- A Firebase project with Google sign-in and Firestore. The free Spark plan works.
- A Cloudflare account with Workers, KV, Vectorize and Workers AI (all available on the free plan).
- A machine for the model with Ollama, LiteLLM, `cloudflared`, `curl` and `openssl`, and a LiteLLM config at `~/litellm.yaml`.
- Linux for `gymcare.sh`. The Electron app itself is plain Node code.

## Run the desktop app

```
npm install
npm run desktop        # same as: electron main.js --no-sandbox
npm run app            # Linux launcher (starts the Ollama service if there is one)
```

The app opens to the hosted Worker at `https://gymcare.gymcare.workers.dev`. To use your own deployment, set `GYMCARE_REMOTE` to its origin. Only plain `https://` origins are accepted, so tokens never travel over http:

```
GYMCARE_REMOTE=https://your-worker.example.workers.dev npm run desktop
```

`Ctrl+Shift+L` signs out and returns to the lock screen. Only one window can be open at a time.

## Sign-in

Sign-in runs in the Electron main process, so the page never sees a token. The app opens Google's sign-in in your browser (OAuth 2.0 loopback with PKCE), then exchanges the result with Firebase Auth. The Worker receives the Firebase ID token as a cookie.

Set these before the first run, in the environment or in `firebase/.env` (git-ignored; start from [`firebase/.env.example`](firebase/.env.example)):

| Variable | Purpose |
| --- | --- |
| `CLIENT_ID`, `CLIENT_SECRET` | Your Google OAuth client for a desktop app |

The Firebase web config (including the API key) is read from `firebase/firebase-web-config.json`.

The refresh token is kept only if the operating system has a real keyring, and it is stored encrypted. Without one (for example, Linux with no keyring), you sign in again on each start.

## Model host

The model runs on your machine, not in the cloud. `worker/llm-host.sh` starts everything the Worker needs:

```
cd worker
./llm-host.sh
```

It starts Ollama if it is not running, starts LiteLLM on `127.0.0.1:4000`, opens a Cloudflare quick tunnel, and writes the tunnel's address to Workers KV (`litellm_url`). The Worker picks up the new address within about a minute, so the random tunnel URL never needs a redeploy. The first run also creates a LiteLLM key and saves it as the Worker secret. Ctrl+C stops LiteLLM and the tunnel.

Related scripts:

- `tunnel.sh` starts only the tunnel, if LiteLLM is already running. It also creates the KV namespace the first time.
- `rotate-key.sh` creates a new key, writes it to `~/litellm.yaml` and into the Worker secret, and never prints it. Restart LiteLLM afterwards.

Environment variables for the scripts: `LITELLM_PORT` (4000), `LITELLM_CONFIG` (`~/litellm.yaml`), `LITELLM_BIN`, `OLLAMA_URL`.

## Deploy the Worker

```
cd worker
npm ci
npx wrangler secret put LITELLM_API_KEY     # the key LiteLLM expects
npx wrangler deploy
```

`wrangler.toml` already declares what the Worker uses:

- `FIREBASE_PROJECT_ID`: the Firebase project whose tokens are accepted.
- `CONFIG`: a KV namespace that holds the tunnel address.
- `AI` and `MEM`: Workers AI and the `gymcare-memory` Vectorize index for memory. Create the index with 768 dimensions (bge-base embeddings) before the first deploy.
- `RL`: a global per-user rate limit of 120 requests a minute.
- Observability is on, with full sampling.

Publish the Firestore rules and indexes from `firebase/` to your Firebase project, and add a Firestore TTL policy on `expiresAt` so unsaved chats are deleted.

Pushes to `main` deploy automatically (see Tests and CI).

For local development, copy `worker/.dev.vars.example` to `worker/.dev.vars` and run `npm run dev`.

## Configuration

Worker settings (variables in `wrangler.toml` or the dashboard; the model key is a secret):

| Name | Default | Purpose |
| --- | --- | --- |
| `LITELLM_API_KEY` | none (required) | Secret. Key for the model server |
| `LITELLM_URL` | none | Fallback model address if KV has none |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | none | Only if the tunnel hostname is behind Cloudflare Access |
| `SCORE_MODEL`, `TIP_MODEL` | first chat model | Override the models for day scoring and tips |
| `RATE_LIMIT_PER_MINUTE` | 120 | All API calls, per user |
| `CHAT_RATE_PER_MINUTE` | 30 | Chat messages, per user |
| `AI_RATE_PER_MINUTE` | 6 | Tips, scoring and re-indexing, per user |
| `MAX_MEMBERS` | 8 | Family profiles per account |
| `MAX_RECORDS_PER_USER` | 10000 | Log entries per profile |
| `MEM_MAX_VECTORS` | 6000 | Stops adding memory past this size (free Vectorize plan) |
| `MEM_MIN_SCORE` | 0.4 | Minimum match for a memory to be used |

Request size limits are 64 KB, and 8 MB for chat (which can carry images and file text).

## API

All routes are under `/api` and need a signed-in user. Mutating requests from another origin are refused.

| Route | Purpose |
| --- | --- |
| `GET /api/state` | Profile, records, threads, the latest thread's messages and the model list |
| `PUT /api/profile` | Save the profile (BMI is computed) |
| `POST /api/records`, `DELETE /api/records/:id` | Add or remove a sleep, activity, meals or hydration entry |
| `GET /api/days` | Logged dates with their scores |
| `POST /api/session/close`, `POST /api/session/score` | Score changed days with the model |
| `GET /api/threads`, `POST /api/threads` | List or create chat threads |
| `GET /api/threads/:id`, `DELETE /api/threads/:id` | Read or delete one thread |
| `POST /api/chat` | Streamed coach reply |
| `POST /api/tip` | One short health tip |
| `POST /api/memory/reindex` | Rebuild the memory index for the active profile |
| `GET`, `POST /api/members`, `PUT`, `DELETE /api/members/:id` | Manage family profiles |
| `/api/transcribe`, `/api/tts` | Return 501: voice is not in the cloud version |

The active family profile is chosen by the `gc_profile` cookie; an unknown id falls back to the account's own profile.

## How chat and memory work

Each chat message is sent as a fresh, API-style request. The model's context is built from:

1. The coach prompt, the profile, the day's log and the last seven scores, rebuilt for every message.
2. The most recent turns of the thread, up to a quarter of the context window.
3. Relevant older profile, log, score and chat items found by search, up to about 12% of the window.
4. Your message, with pasted files taking up to half the window.

The rest is kept free for the reply. The window is the model's own limit (read from LiteLLM) or the Engine setting if smaller. If a message and the logs cannot fit, the app says so instead of cutting silently.

Memory is stored as small text chunks in Vectorize, embedded with Workers AI. Each vector is tagged with a hashed per-profile scope and every search filters on it, so one family member's memory is never used for another. Deleting a record, a thread or a family member removes their vectors too.

## How days are scored

Each day with entries gets a score from 0 to 100 and a note of at most 16 words.

- A fallback score is always computed from the numbers: sleep (30 points, best near 8 hours), activity (25, up to 30 minutes), water (20, about 35 ml per kg), and food (25, calories in range plus protein).
- When a model is available, it rates the day too. A small score on a 1-10 scale is converted, and the final score blends the two (70% model, 30% fallback). If they differ by more than 40 points, they are averaged.
- Only days whose entries changed are re-scored, at most 20 per run and the latest 31 days.
- Until scoring finishes, the calendar shows the fallback score, marked as a quick estimate.

## Data, privacy and security

- **Your data** is in Firestore under your own account: `users/{uid}/...`, and `users/{uid}/members/{id}/...` for family profiles.
- **Rules are strict.** Only the owner can read or write. Every write is checked for allowed fields, types, ranges and sizes, and for server-set timestamps.
- **Unsaved chats expire.** They carry an `expiresAt` about 3 days out (the rules allow at most 4) and rely on a Firestore TTL policy to be deleted.
- **The Worker** verifies each Firebase ID token itself, applies per-user rate limits, rejects oversized bodies and cross-origin writes, and adds `X-Frame-Options: DENY`, a `default-src 'none'` content security policy and other headers to every API response.
- **The desktop app** runs with context isolation and a sandboxed page. It stays on its own origin, opens no extra windows, and the page cannot reach Node.
- **Secrets** (`.env*`, `.dev.vars`, keys) are git-ignored, and CI scans for committed keys.
- **Health data is sensitive.** Review the privacy rules that apply to you before inviting other users.

## Tests and CI

```
cd worker && npm test          # memory and family-profile tests, with mocked Firestore, LiteLLM, Workers AI and Vectorize
cd worker && npm run lint      # syntax check
npm test                       # Firestore rules tests (needs the Firestore emulator, which needs Java)
```

GitHub Actions (`.github/workflows/ci.yml`) runs on pull requests and pushes to `main`: syntax check, tests and a bundle dry run, plus a scan for committed secrets. A push to `main` that passes then deploys the Worker and smoke-tests it: an unauthenticated chat request must return 401 with the security headers. Dependabot updates the Worker's npm packages weekly and GitHub Actions monthly.

## Licence

Proprietary software, all rights reserved: see [LICENSE](LICENSE). The Poppins fonts and other third-party components keep their own licences.
