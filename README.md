# GymCare

A local-first desktop health and fitness coach. Log your day, get a health score and chat with an AI coach that runs on your own machine through Ollama.

## Use cases
- Keep a profile: age, gender, weight, height (BMI is calculated), conditions and medical history.
- Log sleep, activity, meals and hydration.
- See logged days on a calendar, each with a 0-100 health score and note.
- Chat with a coach that gets your profile, records and recent scores as context.
- Get short health tips.
- Use voice input (Whisper) and spoken replies (Kokoro), if installed.
- Tune and monitor models in GymAI Studio (`/studio`): sampling settings, presets, call metrics and guardrail events.

GymCare is not a medical device. Its scores and advice are not a substitute for a doctor.

## How it works
    Electron window (main.js)
            |
    Fastify server on 127.0.0.1:3000 (server.js, studio.js)
        |-- MongoDB: gymcare, gymcare_metrics
        |-- Ollama: chat, scoring, tips
        `-- Python workers: Whisper, Kokoro (optional)

## Structure
| Path | Purpose |
| --- | --- |
| `main.js` | Electron shell; starts and stops the server |
| `server.js` | API, storage, scoring, chat, voice |
| `studio.js` | GymAI Studio routes and metrics |
| `public/index.html` | Main interface |
| `public/studio.html` | Studio interface |
| `public/fonts/` | Poppins fonts |
| `gymcare.sh` | Linux launcher |
| `gcp-api.js`, `gcp/` | GCP Cloud Run API foundation (not yet connected to the desktop UI) |

## Requirements
- Node.js and npm
- MongoDB on `mongodb://127.0.0.1:27017`
- Ollama on `http://127.0.0.1:11434` with at least one model pulled
- Optional: a Python environment for Whisper, and Kokoro model files in `~/.cache/kokoro`

## Run
    npm install
    npm start          # server only: http://127.0.0.1:3000
    npm run desktop    # desktop app
    npm run app        # Linux launcher

## Configuration
| Variable | Purpose |
| --- | --- |
| `PORT` | Server port (3000) |
| `MONGO_URL`, `MONGO_DB` | Database connection and name |
| `METRICS_DB`, `METRICS_TTL_DAYS` | Studio metrics database and retention (90 days) |
| `OLLAMA_URL` | Ollama address |
| `SCORE_MODEL`, `TIP_MODEL` | Override models for scoring and tips |
| `WHISPER_PYTHON`, `WHISPER_MODEL` | Python path and Whisper size (`small`) |
| `KOKORO_DIR`, `KOKORO_MODEL`, `KOKORO_VOICES` | Kokoro files |
| `WORKER_IDLE_MS` | Idle time before voice workers stop (5 minutes; 0 keeps them) |

## Data
Data is stored in your local MongoDB. Sessions you do not save are purged about 3 days after creation.

## GCP API foundation
An initial Firebase Authentication and Cloud Firestore API is available for a future cloud-backed release. The existing Electron app still uses its local MongoDB API; the GCP service is not yet integrated with its sign-in or data flows. See [`gcp/README.md`](gcp/README.md) for deployment notes. Do not deploy it with real health data until the client integration and security review are complete.

## Security and licence
See [SECURITY.md](SECURITY.md) before running. Proprietary software, all rights reserved: see [LICENSE](LICENSE). Poppins fonts have their own licence (SIL Open Font License).
