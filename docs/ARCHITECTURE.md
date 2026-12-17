# Architecture

How GymCare is put together and which services it uses. For setup steps see the [README](../README.md).

## Overview

```mermaid
flowchart LR
  subgraph user[Your computer]
    APP["Electron app<br/>main.js, public/ UI"]
    AUTH["desktop-auth.js<br/>Google sign-in"]
  end

  subgraph google[Google]
    GOOG["Google OAuth 2.0"]
    FAUTH["Firebase Authentication"]
    FS[("Cloud Firestore<br/>rules = access control")]
  end

  subgraph cf[Cloudflare]
    WK["Worker<br/>/api/*"]
    KV[("Workers KV<br/>tunnel address")]
    VEC[("Vectorize<br/>memory index")]
    WAI["Workers AI<br/>embeddings"]
    TUN["Cloudflare Tunnel"]
  end

  subgraph host[Your model machine]
    LLM["LiteLLM :4000"]
    OLL["Ollama<br/>local models"]
  end

  APP --- AUTH
  AUTH -- "OAuth + PKCE" --> GOOG
  AUTH -- "signInWithIdp" --> FAUTH
  APP -- "HTTPS /api/*<br/>Firebase ID token" --> WK
  WK -- "verify token (JWKs)" --> FAUTH
  WK -- "REST, as the user" --> FS
  WK --> KV
  WK --> WAI
  WK --> VEC
  WK -- "chat, scoring, tips" --> TUN --> LLM --> OLL
```

## Services used

| | Service | What it does in GymCare | Where |
| --- | --- | --- | --- |
| <img src="icons/electron.svg" width="22" height="22" alt="Electron"> | **Electron** | Desktop shell. Serves the UI from `public/` on the user's computer and sends only `/api/*` to the Worker. | `main.js`, `preload.cjs` |
| <img src="icons/nodedotjs.svg" width="22" height="22" alt="Node.js"> | **Node.js** | Runtime for the app, the tests and the tooling. CI uses Node 22. | `package.json` |
| <img src="icons/google.svg" width="22" height="22" alt="Google"> | **Google OAuth 2.0** | Sign-in in the system browser (loopback with PKCE). | `desktop-auth.js` |
| <img src="icons/firebase.svg" width="22" height="22" alt="Firebase"> | **Firebase Authentication** | Turns the Google sign-in into a Firebase ID token. The Worker checks its signature on every request. | `desktop-auth.js`, `worker/src/auth.js` |
| <img src="icons/firebase.svg" width="22" height="22" alt="Firebase"> | **Cloud Firestore** | Stores profile, logs, scores and chats per user. The Worker calls it with the user's own token, so the security rules decide access. | `firebase/firestore.spark.rules`, `worker/src/store.js` |
| <img src="icons/cloudflareworkers.svg" width="22" height="22" alt="Cloudflare Workers"> | **Cloudflare Workers** | The API: routes, rate limits, chat, day scoring, security headers. | `worker/src/index.js`, `worker/wrangler.toml` |
| <img src="icons/cloudflare.svg" width="22" height="22" alt="Cloudflare"> | **Workers KV** | Holds the current tunnel address, so the Worker finds the model without a redeploy. | `worker/src/llm.js`, `worker/tunnel.sh` |
| <img src="icons/cloudflare.svg" width="22" height="22" alt="Cloudflare"> | **Workers AI** | Creates embeddings (bge-base, 768 dimensions) for memory. | `worker/src/memory.js` |
| <img src="icons/cloudflare.svg" width="22" height="22" alt="Cloudflare"> | **Vectorize** | Stores and searches memory vectors, filtered by a hashed per-profile scope. | `worker/src/memory.js` |
| <img src="icons/cloudflare.svg" width="22" height="22" alt="Cloudflare"> | **Cloudflare Tunnel** | Publishes LiteLLM on the model machine to the Worker without opening a port. | `worker/llm-host.sh`, `worker/tunnel.sh` |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/ollama-dark.svg"><img src="icons/ollama.svg" width="22" height="22" alt="Ollama"></picture> | **Ollama** | Runs the language models on your own machine. | `worker/llm-host.sh` |
| | **LiteLLM** | OpenAI-compatible server in front of Ollama. The Worker calls it with a secret key. | `worker/src/llm.js` |
| <picture><source media="(prefers-color-scheme: dark)" srcset="icons/github-dark.svg"><img src="icons/github.svg" width="22" height="22" alt="GitHub"></picture> | **GitHub** | Source hosting, pull requests and Dependabot updates. | `.github/dependabot.yml` |
| <img src="icons/githubactions.svg" width="22" height="22" alt="GitHub Actions"> | **GitHub Actions** | Tests, secret scan, then deploy to Cloudflare and a smoke test on `main`. | `.github/workflows/ci.yml` |

## Main flows

**Sign-in.** The app opens Google in the browser, gets a code back on a loopback address, and exchanges it with Firebase Authentication. The ID token stays in the Electron main process, which sets it as a cookie for the Worker. The refresh token is kept only if the OS has a real keyring.

**Chat message.** The Worker verifies the token, applies the per-user rate limits, then reads the profile, the day's log and recent scores from Firestore and searches memory (Workers AI embeds the message, Vectorize returns matches). It sends the prompt through the tunnel to LiteLLM and streams the reply back. After the reply it saves the messages, adds them to memory and may write a thread title.

**Day scoring.** Changed days get a fallback score from the numbers and a model rating. The Worker blends them and writes the scores to Firestore.

**Model host.** `llm-host.sh` starts Ollama and LiteLLM, opens the tunnel and writes its address to Workers KV. The Worker reads that address and refreshes it about every 30 seconds.

## Trust boundaries

- The page has no Node access and never sees a token.
- The model key is a Worker secret. It never reaches the app.
- Firestore rules are the real guard: the Worker acts as the user, not as an admin.
- The model machine accepts no inbound connections. It is reached only through the tunnel.

## About the icons

The icons in `icons/` come from [Simple Icons](https://simpleicons.org) 16.41.0 (CC0), which collects the brand logos of each service, coloured with each brand's hex value. They are trademarks of their owners and are used here only to identify the services. Workers KV, Workers AI, Vectorize and Cloudflare Tunnel use the Cloudflare mark, and Cloud Firestore and Firebase Authentication use the Firebase mark, because Simple Icons has no separate logos for them. LiteLLM has no icon in the set, so its row has none. If you need the exact vendor artwork, take it from each company's own brand page.
