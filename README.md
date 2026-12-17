# GymCare

[![CI/CD](https://github.com/konshu2301/gymcare/actions/workflows/ci.yml/badge.svg)](https://github.com/konshu2301/gymcare/actions/workflows/ci.yml)

A desktop health and fitness coach. Log sleep, activity, meals and water, get a 0-100 health score for each day, and chat with an AI coach that knows your profile and history.

GymCare is an Electron app backed by a Cloudflare Worker, with Firebase for sign-in and data. The language model runs on your own machine behind a Cloudflare Tunnel. The current version is in [VERSION](VERSION).

> [!IMPORTANT]
> GymCare is not a medical device. Its scores and advice are not a substitute for a doctor.

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Identity and access](#identity-and-access)
- [Getting started](#getting-started)
- [Deploy your own backend](#deploy-your-own-backend)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [How it works](#how-it-works)
- [Data, privacy and security](#data-privacy-and-security)
- [Development](#development)
- [Repository structure](#repository-structure)
- [Licence](#licence)

## Features

| Feature | Description |
| --- | --- |
| Profile | Age, gender, weight, height, conditions and medical history. BMI is calculated on save. |
| Daily log | Sleep, activity, meals (calories and protein) and hydration. |
| Calendar and scores | A 0-100 score and a short note for each logged day. |
| AI coach | Streamed replies based on your profile, logs, recent scores and relevant history. Supports file text, images (vision models) and "thinking" mode (where the model has it). |
| Tips | Short, personal tips on water, food, BMI, health facts or a condition. |
| Family profiles | Extra profiles under one account (8 by default), each with its own data, scores, chats and memory. |
| Chat threads | Automatic titles; a thread can be tied to a calendar day. |

Voice input and spoken replies are not available in the cloud version.

## Architecture

```mermaid
flowchart LR
  APP["Electron app"]
  AUTH["Google sign-in and<br/>Firebase Authentication"]
  WK["Cloudflare Worker<br/>/api/*"]
  FS[("Cloud Firestore")]
  MEM["Workers AI and Vectorize<br/>memory"]
  KV[("Workers KV<br/>tunnel address")]

  subgraph host["Your model machine"]
    LLM["LiteLLM"] --> OLL["Ollama"]
  end

  APP -->|"sign in"| AUTH
  APP -->|"HTTPS"| WK
  WK -->|"as the signed-in user"| FS
  WK --> MEM
  WK --> KV
  WK -->|"Cloudflare Tunnel"| LLM
```

The interface ships with the desktop app; the Worker serves only the API. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full diagram, services, main flows and trust boundaries.

## Identity and access

This is how a request travels from the user to the backend, and which credential is checked at each step.

```mermaid
flowchart LR
  U(["User"]) -->|"1. use"| APP["Electron app"]
  APP -->|"2. sign in"| AUTH["Google and<br/>Firebase Auth"]
  APP -->|"3. request + ID token"| WK{"Cloudflare Worker<br/>verify and rate limit"}

  WK -->|"4. read and write"| FS[("Firestore<br/>security rules")]
  WK -->|"5. search"| MEM["Workers AI<br/>and Vectorize"]
  WK -->|"6. get address"| KV[("Workers KV")]
  WK -->|"7. prompt + model key"| TUN["Cloudflare Tunnel"]
  TUN --> LLM["LiteLLM"] --> OLL["Ollama"]

  AUTH -.->|"tokens"| APP
  FS -.->|"profile and logs"| WK
  MEM -.->|"related history"| WK
  KV -.->|"tunnel URL"| WK
  OLL -.->|"reply"| LLM -.-> TUN -.-> WK
  WK -.->|"streamed reply"| APP
  APP -.->|"answer"| U

  classDef client fill:#e8f0fe,stroke:#4285f4,color:#111
  classDef edge fill:#fff1e0,stroke:#f6821f,color:#111
  classDef data fill:#e6f4ea,stroke:#34a853,color:#111
  classDef model fill:#f3e8fd,stroke:#8e44ad,color:#111
  class U,APP client
  class WK,MEM,KV,TUN edge
  class AUTH,FS data
  class LLM,OLL model
```

Solid arrows are requests and dotted arrows are responses. The numbers show the main order.

### Identities and credentials

| Caller | Calls | Credential | Where it is kept |
| --- | --- | --- | --- |
| User, through the app | Google and Firebase Auth | Google account, OAuth with PKCE | Refresh token encrypted by the OS keyring |
| App | Worker | Firebase ID token in an `HttpOnly`, `SameSite=Strict` cookie | Electron session |
| Worker | Firestore | The same user ID token | Not stored by the Worker beyond the request and a short verification cache |
| Worker | LiteLLM | `LITELLM_API_KEY` | Worker secret and the model machine |
| GitHub Actions | Cloudflare | `CLOUDFLARE_API_TOKEN` | GitHub Actions secret |

### Authentication and authorization

1. **Token verification.** On every API request, the Worker checks the token's RS256 signature, audience, issuer, expiry and user ID.
2. **Data access.** The Worker uses no service account for user data. Firestore rules allow each user to reach only `users/{uid}/...`.
3. **Family profiles.** These are sub-profiles of one account, not separate logins. The account owner can access all of them.
4. **Token lifetime.** ID tokens last about an hour, and the app refreshes them automatically. Signing out removes the cookie and the stored refresh token.

## Getting started

### Prerequisites

- Node.js 22 (the version CI uses) and npm
- A Google OAuth client of type "Desktop app", for the Firebase project the Worker accepts
- Linux, if you use the `gymcare.sh` launcher

### 1. Install

```bash
git clone https://github.com/konshu2301/gymcare.git
cd gymcare
npm install
```

### 2. Configure sign-in

Set these in the environment, or create `firebase/.env` (git-ignored):

```bash
CLIENT_ID=your-oauth-client-id
CLIENT_SECRET=your-oauth-client-secret
```

The Firebase web config is read from `firebase/firebase-web-config.json`.

### 3. Run

```bash
npm run desktop   # start Electron
npm run app       # Linux launcher; also starts the Ollama service if present
```

The app connects to `https://gymcare.gymcare.workers.dev` by default. To use your own deployment, set an `https://` origin:

```bash
GYMCARE_REMOTE=https://your-worker.example.workers.dev npm run desktop
```

Press `Ctrl+Shift+L` to sign out. Only one window can be open at a time.

## Deploy your own backend

You need a Firebase project (the free Spark plan works), a Cloudflare account (the free plan covers Workers, KV, Vectorize and Workers AI) and a machine to run the model.

### 1. Firebase

Enable Google sign-in and Firestore, and replace `firebase/firebase-web-config.json` with your project's web config. Then publish the rules and indexes from the repository root:

```bash
npx firebase-tools deploy --only firestore --config firebase.spark.json --project <your-project-id>
```

Add a Firestore TTL policy on the `expiresAt` field so that unsaved chats are deleted.

### 2. Cloudflare resources

```bash
cd worker
npm ci
npx wrangler login
npx wrangler kv namespace create CONFIG
npx wrangler vectorize create gymcare-memory --dimensions=768 --metric=cosine
npx wrangler vectorize create-metadata-index gymcare-memory --property-name=scope --type=string
```

Create the metadata index before any data is stored: memory searches filter on `scope`.

In `wrangler.toml`, set `FIREBASE_PROJECT_ID` to your project and the KV `id` to the one printed above.

### 3. Worker

```bash
npx wrangler secret put LITELLM_API_KEY
npx wrangler deploy
```

### 4. Model host

On the model machine, install Ollama, LiteLLM, `cloudflared`, `curl` and `openssl`, add a LiteLLM config at `~/litellm.yaml`, and sign in to Wrangler. Then run:

```bash
cd worker
./llm-host.sh
```

The script starts Ollama (if needed) and LiteLLM on `127.0.0.1:4000`, opens a Cloudflare quick tunnel and writes its address to Workers KV. The Worker picks up the new address within about a minute, with no redeploy. On first run it also creates a LiteLLM key and saves it as the Worker secret. `Ctrl+C` stops LiteLLM and the tunnel.

| Script | Purpose |
| --- | --- |
| `llm-host.sh` | Start the whole model host |
| `tunnel.sh` | Start only the tunnel, with LiteLLM already running |
| `rotate-key.sh` | Write a new key to `~/litellm.yaml` and the Worker secret; restart LiteLLM afterwards |

The scripts read `LITELLM_PORT`, `LITELLM_CONFIG`, `LITELLM_BIN` and `OLLAMA_URL`.

## Configuration

Worker variables are set in `wrangler.toml` or the Cloudflare dashboard.

| Name | Default | Purpose |
| --- | --- | --- |
| `FIREBASE_PROJECT_ID` | set in `wrangler.toml` | Firebase project whose tokens are accepted |
| `LITELLM_API_KEY` | required (secret) | Key for the model server |
| `LITELLM_URL` | none | Fallback model address if KV has none |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | none | Needed only if the tunnel is behind Cloudflare Access |
| `SCORE_MODEL`, `TIP_MODEL` | first chat model | Models for day scoring and tips |
| `RATE_LIMIT_PER_MINUTE` | 120 | All API calls, per user |
| `CHAT_RATE_PER_MINUTE` | 30 | Chat messages, per user |
| `AI_RATE_PER_MINUTE` | 6 | Tips, scoring and re-indexing, per user |
| `MAX_MEMBERS` | 8 | Family profiles per account |
| `MAX_RECORDS_PER_USER` | 10000 | Log entries per profile |
| `MEM_MAX_VECTORS` | 6000 | Memory size cap (free Vectorize plan) |
| `MEM_MIN_SCORE` | 0.4 | Minimum match for a memory to be used |

The `RL` binding in `wrangler.toml` adds a global limit of 120 requests per user per minute. Request bodies are limited to 64 KB, or 8 MB for chat.

## API reference

All routes require a signed-in user. Mutating requests from another origin are refused.

| Route | Purpose |
| --- | --- |
| `GET /api/state` | Profile, records, threads, latest messages and model list |
| `PUT /api/profile` | Save the profile |
| `POST /api/records`, `DELETE /api/records/:id` | Add or remove a log entry |
| `GET /api/days` | Logged dates and scores |
| `POST /api/session/close`, `POST /api/session/score` | Score changed days |
| `GET /api/threads`, `POST /api/threads` | List or create chat threads |
| `GET /api/threads/:id`, `DELETE /api/threads/:id` | Read or delete a thread |
| `POST /api/chat` | Streamed coach reply |
| `POST /api/tip` | One short health tip |
| `POST /api/memory/reindex` | Rebuild the active profile's memory index |
| `GET /api/members`, `POST /api/members` | List or add family profiles |
| `PUT /api/members/:id`, `DELETE /api/members/:id` | Rename or remove a family profile |
| `/api/transcribe`, `/api/tts` | Return `501`: voice is not supported |

The `gc_profile` cookie selects the active family profile. An unknown ID falls back to the account's own profile.

## How it works

### Chat and memory

Each message is sent as a fresh request. The context is built from:

1. The coach prompt, profile, day's log and last seven scores.
2. Recent turns of the thread, up to a quarter of the context window.
3. Relevant older items found by search, up to about 12% of the window.
4. Your message, with pasted files taking up to half the window.

The window is the model's limit, or the app's Engine setting if smaller. If the message and logs cannot fit, the app says so instead of truncating silently.

Memory is stored as short text chunks in Vectorize, embedded with Workers AI. Every vector carries a hashed per-profile scope and every search filters on it, so one family member's memory is never used for another. Deleting a record, thread or member also removes its vectors.

### Day scoring

Each day with entries gets a score from 0 to 100 and a note of at most 16 words.

| Component | Points | Target |
| --- | --- | --- |
| Sleep | 30 | About 8 hours |
| Activity | 25 | Up to 30 minutes |
| Water | 20 | About 35 ml per kg |
| Food | 25 | Calories in range, plus protein |

These points give a fallback score. When a model is available, it also rates the day, and the result is 70% model and 30% fallback. If the two differ by more than 40 points, they are averaged. Only changed days are re-scored: at most 20 per run, from the latest 31 logged days.

## Data, privacy and security

- **Storage:** data lives in Firestore under your account (`users/{uid}/...`; family profiles under `users/{uid}/members/{id}/...`).
- **Access control:** the Worker calls Firestore with your own token, so [the security rules](firebase/firestore.spark.rules) are enforced. Only the owner can read or write, and writes are validated.
- **Chat retention:** unsaved chats expire after about 3 days, through the Firestore TTL policy.
- **Sign-in:** OAuth 2.0 with PKCE in the system browser. The page never sees a token. The refresh token is stored encrypted, and only when the OS has a real keyring.
- **API:** ID tokens are verified on every request, with rate limits, size limits, cross-origin write checks and security headers.
- **Desktop app:** context isolation and a sandboxed page with no Node.js access.
- **Secrets:** `.env*` and `.dev.vars` files are git-ignored, and CI scans for committed keys.

Health data is sensitive. Review the privacy laws that apply to you before inviting other users.

## Development

For a local Worker, copy `worker/.dev.vars.example` to `worker/.dev.vars`, then run `npm run dev` in `worker/`.

```bash
cd worker && npm test       # memory and family-profile tests, with mocked services
cd worker && npm run lint   # syntax check
npm test                    # Firestore rules tests; needs Java and `npm install` in firebase/
```

On pull requests and pushes to `main`, [GitHub Actions](.github/workflows/ci.yml) runs the syntax check, tests, a bundle dry run and a secret scan. A passing push to `main` deploys the Worker and runs a smoke test. Dependabot checks for updates.

## Repository structure

| Path | Purpose |
| --- | --- |
| `main.js`, `preload.cjs` | Electron shell and the allow-listed page bridge |
| `desktop-auth.js` | Google sign-in and Firebase token handling |
| `public/` | Interface, logo and fonts |
| `gymcare.sh` | Linux launcher |
| `worker/src/index.js` | API routes, rate limits, chat and day scoring |
| `worker/src/auth.js` | Firebase ID token verification |
| `worker/src/store.js` | Firestore REST client |
| `worker/src/llm.js` | LiteLLM client |
| `worker/src/memory.js` | Embeddings and memory search |
| `worker/src/coach.js` | Coach prompt, context builder and fallback score |
| `worker/test/` | Worker tests |
| `firebase/` | Firestore rules, indexes, rules tests and web config |
| `docs/` | Architecture documentation and icons |
| `.github/` | CI/CD workflow and Dependabot |

## Licence

Proprietary software, all rights reserved. See [LICENSE](LICENSE). The Poppins fonts and other third-party components keep their own licences.
