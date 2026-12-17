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
