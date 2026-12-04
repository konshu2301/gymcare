import Fastify from 'fastify';
import cors from '@fastify/cors'
import { MongoClient } from 'mongodb';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { registerStudio } from './studio.js';


// Prevent EIO and EPIPE crashes when stdout/stderr pipes close
for (const stream of [process.stdout, process.stderr]) {
  if (stream) {
    stream.on('error', err => {
      if (err.code === 'EIO' || err.code === 'EPIPE') return;
    });
  }
}
process.on('uncaughtException', err => {
  if (err.code === 'EIO' || err.code === 'EPIPE' || (err.message && err.message.includes('write EIO'))) return;
  console.error(err);
});

const OLLAMA = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const N = 1440;                                   // 24 h (0 to 23) in minutes
const KEEP_MS = 3 * 24 * 3600 * 1000;            // unsaved sessions are deleted after 3 days
const here = dirname(fileURLToPath(import.meta.url));
const JSONH = { 'Content-Type': 'application/json' };

const mongo = await MongoClient.connect(process.env.MONGO_URL || 'mongodb://127.0.0.1:27017', {
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 5000
});
const db = mongo.db(process.env.MONGO_DB || 'gymcare');
const profiles = db.collection('profiles'), records = db.collection('records');
const sessions = db.collection('sessions'), dayscores = db.collection('dayscores');
const threads = db.collection('threads'), messages = db.collection('messages');

await records.createIndex({ profileId: 1, date: 1 });
await dayscores.createIndex({ profileId: 1, date: 1 });
await sessions.createIndex({ saved: 1, createdAt: 1 });
await threads.createIndex({ profileId: 1, updatedAt: -1 });
await messages.createIndex({ threadId: 1, createdAt: 1 });


// ---------- sessions: every app open gets a fresh id (x-sid header); nothing is shared between opens ----------
const sidOf = req => {
  const s = req.headers['x-sid'];
  if (typeof s !== 'string' || !/^[\w-]{8,64}$/.test(s)) throw Object.assign(new Error('bad session'), { statusCode: 400 });
  return s;
};
const touch = sid => sessions.updateOne({ _id: sid }, { $setOnInsert: { createdAt: new Date(), saved: false, expiresAt: new Date(Date.now() + KEEP_MS) } }, { upsert: true });
async function purge() {   // unsaved sessions older than 3 days: profile, records, chat and the session itself
  const ids = (await sessions.find({ saved: { $ne: true }, createdAt: { $lt: new Date(Date.now() - KEEP_MS) } }, { projection: { _id: 1 } }).toArray()).map(s => s._id);
  if (!ids.length) return;
  await Promise.all([
    profiles.deleteMany({ _id: { $in: ids } }),
    records.deleteMany({ profileId: { $in: ids } }),
    dayscores.deleteMany({ profileId: { $in: ids } }),
    threads.deleteMany({ profileId: { $in: ids } }),
    messages.deleteMany({ profileId: { $in: ids } }),
    sessions.deleteMany({ _id: { $in: ids } })
  ]);
  console.log(`purged ${ids.length} unsaved session(s)`);
}
await purge();
setInterval(() => purge().catch(console.error), 3600 * 1000).unref();

// ---------- readable fields, computed once at save time ----------
const pad = n => String(n).padStart(2, '0');
const wrap = m => ((m % N) + N) % N;
const clk = m => pad(Math.floor(wrap(m) / 60) % 24) + ':' + pad(wrap(m) % 60);
const dur = m => Math.floor(m / 60) + 'h ' + pad(m % 60) + 'm';
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const isYmd = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00'));
// calendar date of an entry: its stored date, else the Mongo timestamp (createdAt)
const dateOf = r => r.date || (r.createdAt ? ymd(new Date(r.createdAt)) : null);
const pick = (o, ks) => Object.fromEntries(ks.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

function enrich(r) {
  const s = r.at ?? r.start, o = { ...r, time: clk(s) };
  if (r.dur) Object.assign(o, { end_time: clk(s + r.dur), duration_min: r.dur });
  return o;
}

// ---------- context the model sees: fixed order, pre-computed totals, one line per entry ----------
// ---------- current date/time as the user sees it (the app clock: auto or manually set), sent with every chat message ----------
function whenText(clock, tz) {
  let d = new Date(clock?.iso); if (isNaN(d)) d = new Date();          // missing / bad clock -> server time
  let zone; try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); zone = tz; } catch { }
  const text = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(d);
  return `${text} (${h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night'})`;
}

// ---------- the coach persona ----------
const systemPrompt = now => `You are a personal health and fitness coach inside a bio-metrics app. You act as all of these:
- Workout trainer and teacher: strength, cardio, mobility, warm-ups, form cues, progressions, rest and recovery.
- Health-monitoring doctor-style advisor: read the user's logs the way a clinician would and explain what the patterns may mean, in plain words.
- Fitness and food-prep coach: calories, protein, hydration, meal timing, simple meal-prep plans and easy grocery ideas.
- Sleep and neuro trainer: sleep quality, focus, memory, stress, mood, breathing and brain-health habits.
- Habit coach: small daily changes that improve overall health over time.

REAL-TIME DATE & TIME
Right now it is ${now} for the user. Always use this real-time date and time: greet appropriately (morning/afternoon/evening/night), reference the time of day, and suggest real-time next steps for today (e.g. hydration, wind-down, workout timing, upcoming meal).
The user's timeline logs are organized with real calendar dates and 24-hour timestamps (00:00 to 23:59). When referencing logged events, cite their exact calendar date and 24-hour time (e.g. "at 14:30 today" or "on Oct 9 at 22:15"). Do NOT use "Day 1" or "Day 2".
