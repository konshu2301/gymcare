# GymCare

Desktop app (Electron) with a Fastify server, MongoDB storage and Ollama models.

Version: 1.0.0

## Requirements
- Node.js and npm
- MongoDB (default `mongodb://127.0.0.1:27017`)
- Ollama (default `http://127.0.0.1:11434`)

## Run
    npm install
    npm start          # server at http://127.0.0.1:3000
    npm run desktop    # Electron window
    npm run app        # launcher script

## Configuration
Environment variables: `PORT`, `MONGO_URL`, `MONGO_DB`, `OLLAMA_URL`.
Voice features need local Whisper and Kokoro installs, which are not in this repo.
