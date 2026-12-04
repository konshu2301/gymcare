# Security Policy

## Supported versions
| Version | Supported |
| --- | --- |
| 1.0.x | Yes |

## Reporting a vulnerability
Do not open a public issue. Use GitHub private vulnerability reporting if enabled, or contact the repository owner (@konshu2301) privately. Include steps to reproduce and the impact.

## Security model
GymCare is for a single user on a trusted machine. The server listens on 127.0.0.1 only. It has no user authentication.

## Known limitations
- The main API allows any CORS origin and does not check Host or Origin (only `/studio` does). A website open in your browser could call the local API, list saved profile ids via `/api/profiles` and use them to read health data.
- Electron windows run with `nodeIntegration: true`, `contextIsolation: false` and `--no-sandbox`, so script injection in the page could run code on your machine.
- Health data in MongoDB is not encrypted by the app.

## Advice
- Do not expose the port to a network.
- Run MongoDB and Ollama bound to localhost.
- Quit GymCare when not using it.
- Never commit databases, biometrics or backups.
