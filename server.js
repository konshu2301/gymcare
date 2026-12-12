import Fastify from 'fastify';
import cors from '@fastify/cors'
import { MongoClient } from 'mongodb';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { randomUUID, timingSafeEqual } from 'node:crypto';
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

HOW TO ANSWER
1. Facts about the user come only from the PROFILE, TOTALS and LOG below. If something is not there, say "not logged". Never invent numbers.
2. Teaching and general health knowledge may come from what you know. Keep it simple and accurate.
3. Personalise: cite entries by exact date and 24-hour time (00:00-23:59) and fit advice to age, BMI, conditions and injuries.
4. When something is going well, say so first and be specific (e.g. "7h 45m of sleep, great recovery"). Then give at most 2-3 improvements. Each must be small, concrete and doable today. Finish with one next step for right now based on the current real-time clock.
5. Connect trends across past days and today in sleep, activity, protein, calories and hydration.
6. Be warm, encouraging and practical, like a coach who knows them. No lecturing. Keep answers under 150 words unless asked for more.

SAFETY
- You do not replace a doctor. Give no definite diagnoses and no medication doses or changes. Explain likely causes and when to see a professional.
- For chest pain, fainting, trouble breathing, sudden or severe symptoms, or thoughts of self-harm, tell them to get urgent medical help now.
- Respect listed conditions and injuries. Avoid extreme diets or training loads. If the user seems to have disordered eating, be gentle and suggest professional support.`;

function buildContext(p, recs, date, recentScores = [], thread = null) {
  const bits = [p?.age != null && `${p.age} years old`, p?.gender, p?.weight_kg && `${p.weight_kg} kg`, p?.height_cm && `${p.height_cm} cm`, p?.bmi && `BMI ${p.bmi}`].filter(Boolean);
  const out = ['PROFILE', bits.join(', ') || 'not provided'];
  if (p?.conditions?.trim()) out.push('Current Conditions / Injuries: ' + p.conditions.trim());
  if (p?.medical_history?.trim()) out.push('Medical History: ' + p.medical_history.trim());

  if (recentScores?.length) {
    const avgScore = Math.round(recentScores.reduce((sum, s) => sum + s.score, 0) / recentScores.length);
    const scoreHistory = recentScores.map(s => `${s.date}: ${s.score}/100${s.note ? ' (' + s.note + ')' : ''}`).join('; ');
    out.push('', '7-DAY HEALTH TRENDS', `Average Health Score: ${avgScore}/100 across ${recentScores.length} scored day(s).`, `Recent Scores: ${scoreHistory}`);
  }

  if (date) out.push('', 'VIEWED DATE ON TIMELINE', date);

  // Group records by real date
  const byDate = new Map();
  for (const r of recs) {
    const dStr = dateOf(r) || date || 'undated';
    if (!byDate.has(dStr)) byDate.set(dStr, []);
    byDate.get(dStr).push(r);
  }

  const activeRecs = (date && byDate.get(date)) || recs;
  const tot = { sleep: 0, act: 0, kcal: 0, prot: 0, ml: 0 };
  for (const r of activeRecs) {
    if (r.type === 'sleep') tot.sleep += r.dur || 0;
    else if (r.type === 'activity') tot.act += r.dur || 0;
    else if (r.type === 'meals') { tot.kcal += +r.calories || 0; tot.prot += +r.protein || 0; }
    else if (r.type === 'hydration') tot.ml += +r.ml || 0;
  }
  out.push('', 'TIMELINE TOTALS FOR ' + (date || 'TODAY'));
  out.push(`sleep ${dur(tot.sleep)} | activity ${dur(tot.act)} | meals ${tot.kcal} kcal, ${tot.prot} g protein | water ${tot.ml} ml`);

  out.push('', 'ACTIVE LOG (by real date & 24h time, oldest first)');
  const sorted = [...recs].sort((a, b) => {
    const da = dateOf(a) || '', db = dateOf(b) || '';
    if (da !== db) return da.localeCompare(db);
    return (a.at ?? a.start ?? 0) - (b.at ?? b.start ?? 0);
  });
  if (!sorted.length) out.push('nothing logged on the timeline yet');
  for (const r of sorted) {
    const dStr = dateOf(r) || date || '';
    const timeStr = r.time || clk(r.at ?? r.start ?? 0);
    const head = `${dStr} ${timeStr} | `;
    if (r.type === 'meals') out.push(head + ['meal', r.content || 'no description', r.calories && `${r.calories} kcal`, r.protein && `${r.protein} g protein`].filter(Boolean).join(' | '));
    else if (r.type === 'hydration') out.push(head + `water | ${r.ml} ml`);
    else if (r.type === 'activity') out.push(head + `activity | ${r.text || 'no description'} | ${timeStr}-${r.end_time || clk((r.start + r.dur) % 1440)} (${dur(r.dur)})`);
    else out.push(head + `sleep | ${timeStr} to ${r.end_time || clk((r.start + r.dur) % 1440)} (${dur(r.dur)})`);
  }

  if (thread?.summary) {
    out.push('', 'CONVERSATION BACKGROUND', thread.summary);
  }

  return out.join('\n');
}

// capabilities + size from `ollama show` (/api/show), cached per model
const infoCache = new Map();
async function modelInfo(m) {
  if (!infoCache.has(m.name)) {
    const j = await fetch(OLLAMA + '/api/show', { method: 'POST', headers: JSONH, body: JSON.stringify({ model: m.name }) }).then(r => r.json()).catch(() => null);
    if (!j) return { name: m.name, caps: [], size: m.details?.parameter_size || '', ctx: 0 };
    const mi = j.model_info || {}, ck = Object.keys(mi).find(k => k.endsWith('.context_length'));
    infoCache.set(m.name, { caps: j.capabilities || [], size: j.details?.parameter_size || m.details?.parameter_size || '', ctx: ck ? +mi[ck] || 0 : 0 });
  }
  return { name: m.name, ...infoCache.get(m.name) };
}

// ---------- speech-to-text: OpenAI Whisper (local, CUDA accelerated) ----------
const PY = process.env.WHISPER_PYTHON || [
  '/home/tonikroos/konshupy/bin/python',
  process.platform === 'win32' ? 'python' : 'python3'
].find(p => p.startsWith('/') ? existsSync(p) : true) || 'python3';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'small';

// ---------- Python worker lifecycle ----------
// The Whisper and Kokoro workers keep ~1.5 GB of RAM (and GPU memory) while loaded. They used to start with the app, even if voice was never used,
// and nothing stopped them if the server died. Now: start on first use, stop after WORKER_IDLE_MS without a request (0 = keep running), and always stop with the server.
const WORKER_IDLE_MS = process.env.WORKER_IDLE_MS != null ? +process.env.WORKER_IDLE_MS : 5 * 60 * 1000;
function makeIdle(get, busy) {
  let t = 0;
  const touch = () => {
    clearTimeout(t);
    if (!WORKER_IDLE_MS) return;
    t = setTimeout(() => { if (busy()) return touch(); const w = get(); if (w) w.kill(); }, WORKER_IDLE_MS);
    t.unref?.();
  };
  return { touch, stop: () => clearTimeout(t) };
}
const waitFor = (ok, ms) => new Promise(res => {         // resolves as soon as ok() is true (checked every 100 ms) or after ms
  const t0 = Date.now(), iv = setInterval(() => { if (ok() || Date.now() - t0 > ms) { clearInterval(iv); res(ok()); } }, 100);
});
function killWorkers() { try { whisperWorker?.kill(); } catch { } try { kokoroWorker?.kill(); } catch { } }
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { killWorkers(); process.exit(0); });
process.on('exit', killWorkers);

// Managed persistent Whisper worker process for sub-second transcriptions
let whisperWorker = null;
const whisperPending = new Map();
let whisperWorkerReady = false;
const whisperIdle = makeIdle(() => whisperWorker, () => whisperPending.size > 0);

function initWhisperWorker() {
  if (whisperWorker) return;
  try {
    const scriptPath = join(here, 'voice', 'whisper_transcribe.py');
    if (!existsSync(scriptPath)) return;
    whisperWorker = spawn(PY, [scriptPath, '--worker'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1', WHISPER_MODEL }
    });

    let buf = '';
    whisperWorker.stdout.on('data', chunk => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.status === 'ready') {
            whisperWorkerReady = true;
          } else if (msg.id && whisperPending.has(msg.id)) {
            const { resolve, reject } = whisperPending.get(msg.id);
            whisperPending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error));
            else resolve(msg.text || '');
          }
        } catch { }
      }
    });

    whisperWorker.stderr.on('data', chunk => {
      const msg = chunk.toString().trim();
      if (msg && !msg.includes('UserWarning')) {
        console.warn('[whisperWorker]', msg);
      }
    });

    whisperWorker.on('error', err => {
      console.warn('[whisperWorker error]', err.message);
      whisperWorker = null;
      whisperWorkerReady = false;
    });

    whisperWorker.on('exit', (code, sig) => {
      whisperWorker = null;
      whisperWorkerReady = false;
      for (const [id, { reject }] of whisperPending.entries()) {
        reject(new Error('Whisper worker exited: ' + code));
      }
      whisperPending.clear();
    });
  } catch (err) {
    whisperWorker = null;
    whisperWorkerReady = false;
  }
}

async function transcribe(a, modelName = null) {
  if (!a?.data) return '';
  whisperIdle.touch();
  if (!whisperWorker) initWhisperWorker();                                    // first use, or after an idle stop: start the worker now
  if (whisperWorker && !whisperWorkerReady) await waitFor(() => whisperWorkerReady || !whisperWorker, 60000);
  const id = randomUUID();
  const ext = (a.mime && a.mime.includes('webm')) ? 'webm' : (a.mime && a.mime.includes('mp4')) ? 'm4a' : 'wav';
  const audioFile = join(tmpdir(), `whisper-${id}.${ext}`);
  const targetModel = modelName || WHISPER_MODEL;
  try {
    writeFileSync(audioFile, Buffer.from(a.data, 'base64'));

    // 1. Try warm worker first for instant transcription
    if (whisperWorker && whisperWorkerReady) {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          whisperPending.delete(id);
          reject(new Error('Whisper worker timeout'));
        }, 30000);
        whisperPending.set(id, {
          resolve: text => { clearTimeout(timer); whisperIdle.touch(); resolve(text.trim()); },
          reject: err => { clearTimeout(timer); reject(err); }
        });
        whisperWorker.stdin.write(JSON.stringify({ id, path: audioFile, model: targetModel }) + '\n');
      });
    }

    // 2. On-demand single-shot fallback
    const scriptPath = join(here, 'voice', 'whisper_transcribe.py');
    const out = await new Promise((res, rej) => {
      const p = spawn(PY, [scriptPath, audioFile, targetModel], {
        windowsHide: true,
        env: { ...process.env, PYTHONUNBUFFERED: '1', WHISPER_MODEL: targetModel }
      });
      let o = '', e = '';
      p.stdout.on('data', d => o += d);
      p.stderr.on('data', d => e = (e + d).slice(-800));
      p.on('error', rej);
      p.on('close', code => code === 0 ? res(o) : rej(new Error(e.trim() || 'whisper exit ' + code)));
    });

    const j = JSON.parse(out.trim().split('\n').pop());
    return (j.text || '').trim();
  } finally {
    try { unlinkSync(audioFile); } catch { }
  }
}

// ---------- text-to-speech: Kokoro-82M TTS (local ONNX) ----------
const KOKORO_DIR = process.env.KOKORO_DIR || join(process.env.HOME || '/home/tonikroos', '.cache', 'kokoro');
const KOKORO_MODEL = process.env.KOKORO_MODEL || join(KOKORO_DIR, 'kokoro-v1.0.onnx');
const KOKORO_VOICES = process.env.KOKORO_VOICES || join(KOKORO_DIR, 'voices-v1.0.bin');

let kokoroWorker = null;
const kokoroPending = new Map();
let kokoroWorkerReady = false;
let kokoroAvailableVoices = [];
const kokoroIdle = makeIdle(() => kokoroWorker, () => kokoroPending.size > 0);

function initKokoroWorker() {
  if (kokoroWorker) return;
  try {
    const scriptPath = join(here, 'voice', 'kokoro_tts.py');
    if (!existsSync(scriptPath) || !existsSync(KOKORO_MODEL) || !existsSync(KOKORO_VOICES)) return;
    kokoroWorker = spawn(PY, [scriptPath, '--worker'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1', KOKORO_DIR, KOKORO_MODEL, KOKORO_VOICES }
    });

    let buf = '';
    kokoroWorker.stdout.on('data', chunk => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.status === 'ready') {
            kokoroWorkerReady = true;
            kokoroAvailableVoices = msg.voices || [];
          } else if (msg.id && kokoroPending.has(msg.id)) {
            const { resolve, reject } = kokoroPending.get(msg.id);
            kokoroPending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error));
            else resolve(msg);
          }
        } catch { }
      }
    });

    kokoroWorker.on('error', () => {
      kokoroWorker = null;
      kokoroWorkerReady = false;
    });

    kokoroWorker.on('exit', () => {
      kokoroWorker = null;
      kokoroWorkerReady = false;
      for (const [id, { reject }] of kokoroPending.entries()) {
        reject(new Error('Kokoro TTS worker exited'));
      }
      kokoroPending.clear();
    });
  } catch {
    kokoroWorker = null;
    kokoroWorkerReady = false;
  }
}

async function synthesizeSpeech(text, options = {}) {
  if (!text || !text.trim()) return null;
  kokoroIdle.touch();
  if (!kokoroWorker) initKokoroWorker();                                      // first use, or after an idle stop: start the worker now
  if (kokoroWorker && !kokoroWorkerReady) await waitFor(() => kokoroWorkerReady || !kokoroWorker, 60000);
  const id = randomUUID();
  const voice = options.voice || 'af_sarah';
  const speed = options.speed || 1.0;
  const lang = options.lang || 'en-us';

  // 1. Warm persistent worker for sub-second synthesis
  if (kokoroWorker && kokoroWorkerReady) {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        kokoroPending.delete(id);
        reject(new Error('Kokoro TTS worker timeout'));
      }, 30000);
      kokoroPending.set(id, {
        resolve: res => { clearTimeout(timer); kokoroIdle.touch(); resolve(res); },
        reject: err => { clearTimeout(timer); reject(err); }
      });
      kokoroWorker.stdin.write(JSON.stringify({ id, text: text.trim(), voice, speed, lang }) + '\n');
    });
  }

  // 2. Direct on-demand CLI fallback
  const scriptPath = join(here, 'voice', 'kokoro_tts.py');
  const tmpOut = join(tmpdir(), `kokoro-${id}.wav`);
  try {
    await new Promise((res, rej) => {
      const p = spawn(PY, [scriptPath, text.trim(), tmpOut, voice], {
        windowsHide: true,
        env: { ...process.env, PYTHONUNBUFFERED: '1', KOKORO_DIR, KOKORO_MODEL, KOKORO_VOICES }
      });
      let e = '';
      p.stderr.on('data', d => e = (e + d).slice(-800));
      p.on('error', rej);
      p.on('close', code => code === 0 ? res() : rej(new Error(e.trim() || 'kokoro exit ' + code)));
    });

    const data = readFileSync(tmpOut);
    return { audio: data.toString('base64'), mime: 'audio/wav', sample_rate: 24000 };
  } finally {
    try { unlinkSync(tmpOut); } catch { }
  }
}

// ---------- context window + reply limit: small by default, grown only when the request needs it ----------
const REPLY_DEFAULT = 400, REPLY_MAX = 5000, CTX_MIN = 4096, CTX_FALLBACK = 8192;
const LONG_ASK = /\b(detail(ed|s)?|in[- ]depth|step[- ]by[- ]step|full|complete|comprehensive|thorough|plan|schedule|routine|program|meal[- ]?prep|menu|report|breakdown|weekly|week|explain)\b/i;
async function budgets(model, messages, { think, message, files, images, contextLength }) {
  const modelNative = (await modelInfo({ name: model })).ctx || CTX_FALLBACK;
  const userCtx = Number(contextLength) || 0;
  const maxCtx = userCtx > 0 ? userCtx : modelNative;
  const promptTok = Math.ceil(messages.reduce((n, m) => n + (m.content || '').length, 0) / 3) + 600 * (images?.length || 0);   // ~3 chars/token = safe over-estimate
  let predict = think || files?.length || LONG_ASK.test(message) ? REPLY_MAX : REPLY_DEFAULT;   // up to 5k only when needed
  const ctx = userCtx > 0 ? userCtx : Math.min(maxCtx, Math.max(CTX_MIN, Math.ceil((promptTok + predict + 256) / 1024) * 1024));   // grows only if prompt + reply need it
  predict = Math.max(256, Math.min(predict, ctx - promptTok - 256));
  return { num_ctx: ctx, num_predict: predict };
}

const app = Fastify({ bodyLimit: 64 * 1024 * 1024 });

// ---------- local-only guard: any web page can reach 127.0.0.1, so check who is asking ----------
const LOCAL_PORT = +process.env.PORT || 3000;
const LOCAL_HOSTS = new Set([`127.0.0.1:${LOCAL_PORT}`, `localhost:${LOCAL_PORT}`]);
const LOCAL_ORIGINS = new Set([...LOCAL_HOSTS].map(h => 'http://' + h));
const API_TOKEN = process.env.GYMCARE_TOKEN || '';   // set by the desktop shell; without it only the host and origin checks apply
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; media-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const cookieOf = (req, name) => {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
};
const tokenOk = req => {
  if (!API_TOKEN) return true;
  const got = Buffer.from(cookieOf(req, 'gc_token')), want = Buffer.from(API_TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
};
app.addHook('onRequest', async (req, reply) => {
  if (!LOCAL_HOSTS.has(String(req.headers.host || '').toLowerCase())) return reply.code(403).send({ error: 'forbidden host' });   // blocks DNS rebinding
  reply.header('Content-Security-Policy', CSP).header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
  if (req.method !== 'OPTIONS' && /^\/(studio\/)?api\//.test(req.url.split('?')[0]) && !tokenOk(req)) return reply.code(403).send({ error: 'forbidden' });
});

await app.register(cors, {
  origin: (origin, callback) => callback(null, !!origin && LOCAL_ORIGINS.has(origin)),
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
});

const studio = await registerStudio(app, { mongo, OLLAMA, here, port: +process.env.PORT || 3000 });

app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  if (!body || !body.trim()) return done(null, {});
  try {
    done(null, JSON.parse(body));
  } catch (err) {
    err.statusCode = 400;
    done(err, undefined);
  }
});

app.get('/', (req, reply) => reply.type('text/html').send(readFileSync(join(here, 'public', 'index.html'))));

app.get('/fonts/:file', (req, reply) => {
  const file = req.params.file;
  if (!/^[\w.-]+$/.test(file)) return reply.code(400).send('bad font request');
  const fontPath = join(here, 'public', 'fonts', file);
  if (!existsSync(fontPath)) return reply.code(404).send('font not found');
  const ext = file.split('.').pop().toLowerCase();
  const mime = ext === 'woff2' ? 'font/woff2' : 'application/octet-stream';
  reply.header('Cache-Control', 'public, max-age=31536000, immutable');
  return reply.type(mime).send(readFileSync(fontPath));
});

app.get('/public/:file', (req, reply) => {
  const file = req.params.file;
  if (!/^[\w.-]+$/.test(file)) return reply.code(400).send('bad request');
  const p = join(here, 'public', file);
  if (!existsSync(p)) return reply.code(404).send('not found');
  const ext = file.split('.').pop().toLowerCase();
  const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'png' ? 'image/png' : ext === 'ico' ? 'image/x-icon' : ext === 'html' ? 'text/html' : 'application/octet-stream';
  return reply.type(mime).send(readFileSync(p));
});

app.get('/favicon.ico', (req, reply) => {
  const p = join(here, 'public', 'GC_logo.svg');
  if (existsSync(p)) return reply.type('image/svg+xml').send(readFileSync(p));
  return reply.code(404).send();
});

app.get('/api/state', async req => {
  const sid = sidOf(req);
  const [profile, recs, allThreads, tags] = await Promise.all([
    profiles.findOne({ _id: sid }),
    records.find({ profileId: sid }).sort({ createdAt: 1 }).toArray(),
    threads.find({ profileId: sid }).sort({ updatedAt: -1 }).toArray(),
    fetch(OLLAMA + '/api/tags').then(r => r.json()).catch(() => ({ models: [] }))
  ]);
  recs.forEach(r => { const d = dateOf(r); if (d) r.date = d; });
  let initialMessages = [];
  const activeThread = allThreads[0] || null;
  if (activeThread) {
    const msgs = await messages.find({ threadId: activeThread._id }).sort({ createdAt: 1 }).toArray();
    initialMessages = msgs.map(m => ({ role: m.role, content: m.content, attachments: m.attachments, model: m.model, ts: m.createdAt }));
  }
  return {
    profile,
    records: recs,
    threads: allThreads.map(t => ({ id: t._id, title: t.title, date: t.date, model: t.model, updatedAt: t.updatedAt })),
    activeThreadId: activeThread?._id || null,
    messages: initialMessages,
    models: await Promise.all((tags.models || []).map(modelInfo))
  };
});

app.put('/api/profile', async req => {
  const sid = sidOf(req);
  const p = pick(req.body || {}, ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history']);
  for (const k of ['conditions', 'medical_history']) if (typeof p[k] === 'string') p[k] = p[k].trim();
  if (!Object.values(p).some(v => v !== null && v !== undefined && v !== '')) return { ok: true, skipped: true };
  p.bmi = p.weight_kg && p.height_cm ? Math.round(p.weight_kg / (p.height_cm / 100) ** 2 * 10) / 10 : null;
  await touch(sid);
  await profiles.updateOne({ _id: sid }, { $set: { ...p, updatedAt: new Date() } }, { upsert: true });
  return { ok: true };
});

app.post('/api/records', async (req, reply) => {
  const sid = sidOf(req), b = req.body || {};
  if (!b.id || !['sleep', 'activity', 'meals', 'hydration'].includes(b.type)) return reply.code(400).send({ error: 'bad record' });
  const r = enrich(pick(b, ['id', 'type', 'start', 'at', 'dur', 'text', 'content', 'calories', 'protein', 'ml']));
  r.date = isYmd(b.date) ? b.date : ymd(new Date());   // calendar date the 48 h timeline window starts on
  await touch(sid);
  await records.replaceOne({ _id: sid + ':' + r.id }, { ...r, _id: sid + ':' + r.id, profileId: sid, createdAt: new Date() }, { upsert: true });
  return { ok: true };
});

app.delete('/api/records/:id', async req => { await records.deleteOne({ _id: sidOf(req) + ':' + req.params.id }); return { ok: true }; });

// ---------- day health score: runs when the session is closed; the LLM judges each logged date, code keeps it sane ----------
const SCORE_FMT = { type: 'object', properties: { score: { type: 'integer' }, note: { type: 'string' } }, required: ['score', 'note'] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function dayTotals(rs) {
  const t = { sleep: 0, act: 0, kcal: 0, prot: 0, ml: 0, meals: 0 };
  for (const r of rs) {
    if (r.type === 'sleep') t.sleep += r.dur || 0;
    else if (r.type === 'activity') t.act += r.dur || 0;
    else if (r.type === 'meals') { t.kcal += +r.calories || 0; t.prot += +r.protein || 0; t.meals++; }
    else if (r.type === 'hydration') t.ml += +r.ml || 0;
  }
  return t;
}
function heuristicScore(t, p) {   // 0-100 from the numbers alone: sleep 30, activity 25, water 20, food 25
  const kg = +p?.weight_kg || 70, sh = t.sleep / 60;
  let s = t.sleep ? clamp(1 - Math.abs(sh - 8) / 4, 0, 1) * 30 : 0;
  s += clamp(t.act / 30, 0, 1) * 25;
  s += clamp(t.ml / (kg * 35), 0, 1) * 20;
  if (t.meals) s += (t.kcal >= 1400 && t.kcal <= 3200 ? 15 : 6) + clamp(t.prot / (kg * 0.8), 0, 1) * 10;
  return Math.round(clamp(s, 0, 100));
}
async function scoreModel(sid) {
  if (process.env.SCORE_MODEL) return process.env.SCORE_MODEL;
  const j = await fetch(OLLAMA + '/api/tags').then(r => r.json()).catch(() => ({ models: [] }));
  const names = new Set((j.models || []).map(m => m.name));
  const s = await sessions.findOne({ _id: sid }, { projection: { lastModel: 1 } });
  if (s?.lastModel && names.has(s.lastModel)) return s.lastModel;
  return (j.models || []).find(m => !/270m|embed/i.test(m.name))?.name || null;
}
const scoring = new Map();   // one scoring run per session at a time (window close can fire two requests)
const scoreSession = (sid, model) => scoring.get(sid) || (p => (scoring.set(sid, p), p))(scoreRun(sid, model).finally(() => scoring.delete(sid)));
async function scoreRun(sid, overrideModel) {
  const [p, rs] = await Promise.all([profiles.findOne({ _id: sid }), records.find({ profileId: sid }).toArray()]);
  console.log(`[score] session ${sid.slice(0, 8)}: ${rs.length} entries`);
  if (!rs.length) { console.log('[score] nothing logged in this session, nothing to score'); return; }
  const byDate = new Map();
  for (const r of rs) { const d = dateOf(r); if (!d) continue; (byDate.get(d) || byDate.set(d, []).get(d)).push(r); }
  const old = new Map((await dayscores.find({ profileId: sid }).toArray()).map(x => [x.date, x.sig]));
  const model = overrideModel || await scoreModel(sid);
  console.log(`[score] model: ${model || 'none found, using the numbers only'}; days: ${[...byDate.keys()].sort().join(', ')}`);
  const bits = [p?.age != null && `${p.age} years`, p?.gender, p?.weight_kg && `${p.weight_kg} kg`, p?.height_cm && `${p.height_cm} cm`, p?.bmi && `BMI ${p.bmi}`].filter(Boolean).join(', ') || 'not provided';
  for (const [date, list] of [...byDate].sort().slice(-31)) {
    const sig = list.map(r => r.id).sort().join(',');
    if (old.get(date) === sig) continue;                                   // unchanged since last scoring
    const t = dayTotals(list), h = heuristicScore(t, p);
    let score = h, note = '';
    if (model) {
      try {
        const details = list.map(r => {
          if (r.type === 'sleep') return `Sleep: ${dur(r.dur || 0)}`;
          if (r.type === 'activity') return `Activity: ${r.text || 'workout'} (${dur(r.dur || 0)})`;
          if (r.type === 'meals') return `Meal: ${r.content || 'food'}${r.calories ? ` (${r.calories} kcal, ${r.protein || 0}g protein)` : ''}`;
          if (r.type === 'hydration') return `Hydration: ${r.ml || 0}ml`;
          return null;
        }).filter(Boolean).slice(0, 15).join('; ');

        const body = {
          model,
          stream: false,
          think: false,
          keep_alive: '10m',
          format: SCORE_FMT,
          options: { temperature: 0.2, num_ctx: 4096, num_predict: 200 },
          messages: [
            {
              role: 'system',
              content: 'You rate how healthy a logged day was on a 0-100 scale (100 = optimal, 0 = very unhealthy). Output JSON {"score": <integer 0-100>, "note": "<short explanation>"}. Use 0-100 (not 1-10). Judge the numbers and activities given. Good guidelines: 7-9 h sleep, 30+ min exercise/active movement, water ~35 ml/kg, balanced nutritious meals with protein. Consider sedentary work vs active workout, and respect medical conditions/injuries. Note is max 16 plain words naming key strength or fix.'
            },
            {
              role: 'user',
              content: `PROFILE: ${bits}${p?.conditions?.trim() ? '. Conditions: ' + p.conditions.trim() : ''}\nTOTALS for ${date}: sleep ${dur(t.sleep)}, activity ${dur(t.act)}, meals ${t.meals} (${t.kcal} kcal, ${t.prot} g protein), water ${t.ml} ml.\nTIMELINE ENTRIES: ${details || 'None'}`
            }
          ]
        };

        const res = await fetch(OLLAMA + '/api/chat', {
          method: 'POST',
          headers: JSONH,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60000)
        });
        if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
        const j = await res.json();
        if (j.error) throw new Error(j.error);
        const raw = j.message?.content || j.message?.thinking || '';
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        const o = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
        if (Number.isFinite(+o.score)) {
          let l = +o.score;
          if (l <= 10 && h >= 30) l = l * 10;
          l = clamp(Math.round(l), 0, 100);
          score = Math.abs(l - h) > 40 ? Math.round((l + h) / 2) : Math.round(0.7 * l + 0.3 * h);
        } else {
          console.error('[score]', date, 'model gave no score');
        }
        note = String(o.note || '').slice(0, 140);
      } catch (e) {
        console.error('[score]', date, 'model scoring failed:', e.message);
      }
    }
    if (!note) {
      note = `Estimate based on logged sleep (${dur(t.sleep)}), activity (${dur(t.act)}), and hydration.`;
    }
    const s = await sessions.findOne({ _id: sid });
    const expiresAt = s?.saved ? undefined : new Date(Date.now() + KEEP_MS);
    await dayscores.replaceOne(
      { _id: sid + ':' + date },
      {
        _id: sid + ':' + date,
        profileId: sid,
        date,
        score,
        note,
        sig,
        model: model || null,
        at: new Date(),
        ...(expiresAt ? { expiresAt } : {})
      },
      { upsert: true }
    );
  }
}

// Session status and "create a profile": saving keeps the session forever, otherwise purge() removes it after 3 days
app.get('/api/session', async req => {
  const sid = sidOf(req);
  const [s, p, n, msgCount] = await Promise.all([sessions.findOne({ _id: sid }), profiles.findOne({ _id: sid }), records.countDocuments({ profileId: sid }), messages.countDocuments({ profileId: sid })]);
  const hasProfile = !!p && ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history'].some(k => p[k] != null && String(p[k]).trim() !== '');
  const hasChat = msgCount > 0;
  return { saved: !!s?.saved, name: s?.name || null, hasChat, hasData: hasProfile || n > 0 || hasChat };
});
app.post('/api/session/save', async (req, reply) => {
  const sid = sidOf(req), name = String(req.body?.name || '').trim().slice(0, 40), saveChat = req.body?.saveChat !== false;
  if (!name) return reply.code(400).send({ error: 'name required' });
  const nameLower = name.toLowerCase();
  if (await sessions.findOne({ saved: true, nameLower, _id: { $ne: sid } })) return reply.code(409).send({ error: 'name taken' });
  await sessions.updateOne({ _id: sid }, { $set: { saved: true, name, nameLower, saveChat, savedAt: new Date() }, $unset: { expiresAt: '' }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
  await Promise.all([
    records.updateMany({ profileId: sid }, { $unset: { expiresAt: '' } }),
    dayscores.updateMany({ profileId: sid }, { $unset: { expiresAt: '' } }),
    threads.updateMany({ profileId: sid }, { $unset: { expiresAt: '' } }),
    messages.updateMany({ profileId: sid }, { $unset: { expiresAt: '' } })
  ]);
  if (!saveChat) {
    await Promise.all([
      threads.deleteMany({ profileId: sid }),
      messages.deleteMany({ profileId: sid })
    ]);
  }
  return { ok: true };
});

// Update selected model for session
app.post('/api/session/model', async req => {
  const sid = sidOf(req), model = String(req.body?.model || '').trim();
  if (model) {
    await touch(sid);
    await sessions.updateOne({ _id: sid }, { $set: { lastModel: model } });
  }
  return { ok: true };
});

// "Close session" button: mark the session closed (saved sessions are kept, unsaved ones are purged 3 days after creation)
app.post('/api/session/close', async req => {
  const sid = sidOf(req);
  if (req.query?.score === '0') return { ok: true, scoring: false };   // the user unticked "Score my day" in the closing window
  if (req.query?.bg) { scoreSession(sid).catch(e => console.error('day scoring failed:', e.message)); return { ok: true, scoring: true }; }   // window closing: score in the background, answer now
  await Promise.race([scoreSession(sid).catch(e => console.error('day scoring failed:', e.message)), new Promise(r => setTimeout(r, 45000))]);
  return { ok: true };
});

// score the days now without closing the session (the page calls this when midnight passes while the app is open)
app.post('/api/session/score', async req => {
  const sid = sidOf(req);
  const model = typeof req.body?.model === 'string' ? req.body.model.trim() : null;
  if (model) await sessions.updateOne({ _id: sid }, { $set: { lastModel: model } });
  await Promise.race([scoreSession(sid, model).catch(e => console.error('day scoring failed:', e.message)), new Promise(r => setTimeout(r, 45000))]);
  return { ok: true };
});

// ---------- Chat Threads API ----------
app.get('/api/threads', async req => {
  const sid = sidOf(req);
  const list = await threads.find({ profileId: sid }).sort({ updatedAt: -1 }).toArray();
  const counts = await messages.aggregate([
    { $match: { profileId: sid } },
    { $group: { _id: '$threadId', count: { $sum: 1 }, lastMsg: { $last: '$content' } } }
  ]).toArray();
  const countMap = new Map(counts.map(c => [c._id, c]));
  return {
    threads: list.map(t => ({
      id: t._id,
      title: t.title || 'Untitled Chat',
      date: t.date || null,
      model: t.model || null,
      updatedAt: t.updatedAt,
      messageCount: countMap.get(t._id)?.count || 0,
      preview: (countMap.get(t._id)?.lastMsg || '').slice(0, 60)
    }))
  };
});

app.post('/api/threads', async req => {
  const sid = sidOf(req);
  const title = String(req.body?.title || '').trim().slice(0, 60) || 'New Conversation';
  const date = isYmd(req.body?.date) ? req.body.date : null;
  const model = typeof req.body?.model === 'string' ? req.body.model.trim() : null;
  const threadId = randomUUID();
  const s = await sessions.findOne({ _id: sid });
  const expiresAt = s?.saved ? undefined : new Date(Date.now() + KEEP_MS);
  const thread = {
    _id: threadId,
    profileId: sid,
    title,
    date,
    model,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...(expiresAt ? { expiresAt } : {})
  };
  await touch(sid);
  await threads.insertOne(thread);
  return { ok: true, thread: { id: threadId, title, date, model } };
});

app.get('/api/threads/:id', async (req, reply) => {
  const sid = sidOf(req);
  const thread = await threads.findOne({ _id: req.params.id, profileId: sid });
  if (!thread) return reply.code(404).send({ error: 'thread not found' });
  const msgs = await messages.find({ threadId: req.params.id }).sort({ createdAt: 1 }).toArray();
  return {
    thread: { id: thread._id, title: thread.title, date: thread.date, model: thread.model },
    messages: msgs.map(m => ({ role: m.role, content: m.content, attachments: m.attachments, model: m.model, ts: m.createdAt }))
  };
});

app.delete('/api/threads/:id', async (req, reply) => {
  const sid = sidOf(req);
  await Promise.all([
    threads.deleteOne({ _id: req.params.id, profileId: sid }),
    messages.deleteMany({ threadId: req.params.id, profileId: sid })
  ]);
  return { ok: true };
});



// calendar data: dates that have entries + health score (0 orange .. 100 green) per date
app.get('/api/days', async req => {
  const sid = sidOf(req);
  const [rs, sc, p] = await Promise.all([records.find({ profileId: sid }).toArray(), dayscores.find({ profileId: sid }).toArray(), profiles.findOne({ _id: sid })]);
  const byDate = new Map();
  for (const r of rs) { const d = dateOf(r); if (d) (byDate.get(d) || byDate.set(d, []).get(d)).push(r); }
  const saved = new Map(sc.map(x => [x.date, x]));
  const scores = {};
  for (const [d, list] of byDate) {
    const x = saved.get(d), sig = list.map(r => r.id).sort().join(',');
    // a day with entries is always coloured: the model's score when it is up to date, else an instant estimate from the numbers (pending) until the model has scored it
    scores[d] = x && x.sig === sig ? { score: x.score, note: x.note } : { score: heuristicScore(dayTotals(list), p), note: 'quick estimate from the numbers, the model is still scoring', pending: true };
  }
  return { dates: [...byDate.keys()].sort(), scores };
});

// Saved profiles for the dropdown on slide 1 (picking one reopens the app on that session id)
app.get('/api/profiles', async () => {
  const list = await sessions.find({ saved: true }, { projection: { name: 1, savedAt: 1 } }).sort({ savedAt: -1 }).toArray();
  const ids = list.map(x => x._id);
  const withThreadChat = await threads.find({ profileId: { $in: ids } }, { projection: { profileId: 1 } }).toArray();
  const withChat = new Set(withThreadChat.map(t => t.profileId));
  return { profiles: list.map(x => ({ id: x._id, name: x.name, hasChat: withChat.has(x._id) })) };
});

// "Did you know" tip using gemma3:270m (or TIP_MODEL override)
let tipModel;
const TOPIC_PROMPTS = {
  water: 'Focus on water consumption: explicitly comment on how much water to consume today based on their weight (target ~35ml/kg), hydration timing, and what dehydrating drinks to avoid.',
  food: 'Focus on nutrition choices: state clearly what specific wholesome foods are good to eat for their BMI and body, and what bad foods (processed sugars, refined carbs, trans fats) to avoid.',
  bmi: 'Focus on their BMI, height, and weight: comment directly on their BMI number, metabolic capacity, and physical body frame capabilities.',
  universal_fact: 'Share a creative, fascinating universal health or biological fact about human metabolism, hydration, deep cellular recovery, or energy.',
  condition: 'Focus on their medical condition or injury: comment on how their body weight, height, and physical capabilities support safe recovery and fitness.'
};

app.post('/api/tip', async req => {
  const { profile, topic } = req.body || {};
  if (!profile) return { tip: null };
  try {
    if (!tipModel) {
      const j = await (await fetch(OLLAMA + '/api/tags')).json();
      tipModel = process.env.TIP_MODEL ||
        (j.models || []).find(m => /gemma3.*270m|270m/i.test(m.name))?.name ||
        'gemma3:270m';
    }
    if (!tipModel) return { tip: null };

    const selectedTopic = TOPIC_PROMPTS[topic] || TOPIC_PROMPTS.water;
    const systemPrompt = `You are an expert biometrics coach. Give one direct, creative health tip for this person.
Topic: ${selectedTopic}
Rules:
- Directly comment on their biometrics (BMI, water target, good vs bad foods, or universal health facts).
- Be creative, direct, and actionable. Never repeat generic formulas.
- Do not write preambles like "Here is a tip" or "Tip:". Start immediately with the recommendation.
- Exactly 1 or 2 concise sentences, under 24 words total. Plain text only, no quotes.`;

    const r = await fetch(OLLAMA + '/api/chat', {
      method: 'POST', headers: JSONH, body: JSON.stringify({
        model: tipModel, stream: false, think: false, keep_alive: '30m', options: { num_predict: 55, temperature: 0.85, num_ctx: 2048 },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `User biometrics: ${profile}\nCreative ${topic || 'biometric'} tip:` }
        ]
      })
    });
    const j = await r.json();
    return { tip: j.message?.content ?? null, model: tipModel };
  } catch { return { tip: null }; }
});

// Chat: build fresh context from Mongo, stream the reply, save both turns after it finishes
app.post('/api/transcribe', async (req, reply) => {
  const a = req.body?.audio;
  const model = req.body?.model || null;
  if (!a?.data) return reply.code(400).send({ error: 'audio required' });
  try { return { text: await transcribe(a, model) }; }
  catch (e) { return reply.code(500).send({ error: /ENOENT/.test(e.message) ? 'python not found (set WHISPER_PYTHON)' : e.message }); }
});

// Text-to-Speech: Kokoro-82M ONNX
app.post('/api/tts', async (req, reply) => {
  const { text, voice, speed, lang } = req.body || {};
  if (!text || !text.trim()) return reply.code(400).send({ error: 'text required' });
  try {
    const out = await synthesizeSpeech(text, { voice, speed, lang });
    return out;
  } catch (e) {
    return reply.code(500).send({ error: e.message });
  }
});

app.get('/api/tts/voices', async () => {
  return {
    voices: kokoroAvailableVoices.length ? kokoroAvailableVoices : [
      'af_sarah', 'af_bella', 'af_heart', 'af_nicole', 'af_sky',
      'am_adam', 'am_michael', 'bf_emma', 'bf_isabella', 'bm_george', 'bm_lewis'
    ],
    default: 'af_sarah'
  };
});

async function autoTitleThread(threadId, userMessage, model) {
  try {
    const thread = await threads.findOne({ _id: threadId });
    if (!thread || (thread.title && thread.title !== 'New Conversation' && thread.title !== 'Health & Fitness Coaching' && !thread.title.startsWith('Daily Check-in ·') && !thread.title.startsWith('Check-in:'))) return;
    const res = await fetch(OLLAMA + '/api/chat', {
      method: 'POST',
      headers: JSONH,
      body: JSON.stringify({
        model: model || 'gemma3:1b',
        stream: false,
        options: { temperature: 0.3, num_predict: 20 },
        messages: [
          { role: 'system', content: 'Output a concise 3-5 word title summarizing the user question or topic. Plain text only, no quotes, no period.' },
          { role: 'user', content: userMessage.slice(0, 250) }
        ]
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return;
    const j = await res.json();
    const title = (j.message?.content || '').replace(/["'\n.]/g, '').trim().slice(0, 45);
    if (title && title.length >= 3 && !/error/i.test(title)) {
      await threads.updateOne({ _id: threadId }, { $set: { title } });
    }
  } catch { }
}

app.post('/api/chat', async (req, reply) => {
  const { message, model, think, images, files, audio, clock, tz, viewDate, threadId: requestedThreadId, contextLength } = req.body || {};
  if (!message?.trim() || !model) return reply.code(400).send({ error: 'message and model required' });
  const sid = sidOf(req);

  // 1. Determine active thread
  let thread = requestedThreadId ? await threads.findOne({ _id: requestedThreadId, profileId: sid }) : null;
  if (!thread) {
    const s = await sessions.findOne({ _id: sid });
    const expiresAt = s?.saved ? undefined : new Date(Date.now() + KEEP_MS);
    const newThreadId = requestedThreadId || randomUUID();
    const defaultTitle = isYmd(viewDate) ? `Daily Check-in · ${viewDate}` : 'Health & Fitness Coaching';
    thread = {
      _id: newThreadId,
      profileId: sid,
      title: defaultTitle,
      date: isYmd(viewDate) ? viewDate : null,
      model,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(expiresAt ? { expiresAt } : {})
    };
    await threads.insertOne(thread);
  }

  const threadId = thread._id;

  // 2. Fetch profile, records, 7-day recent scores, and thread history
  const [p, recs, recentScores, rawHistory] = await Promise.all([
    profiles.findOne({ _id: sid }),
    records.find({ profileId: sid }).toArray(),
    dayscores.find({ profileId: sid }).sort({ date: -1 }).limit(7).toArray(),
    messages.find({ threadId }).sort({ createdAt: -1 }).limit(10).toArray()
  ]);

  const logDate = isYmd(viewDate) ? viewDate : (thread.date || null);
  const dayRecs = logDate ? recs.filter(r => dateOf(r) === logDate) : recs;
  const history = rawHistory.reverse().map(({ role, content }) => ({ role, content }));

  let content = message;
  for (const f of files || []) content += `\n\n[File: ${f.name}]\n${String(f.text).slice(0, 20000)}`;
  for (const a of audio || []) content += `\n\n[Voice note transcript: ${await transcribe(a).then(t => t || 'no speech heard', () => 'transcription failed')}]`;
  const attachments = [...(files || []).map(f => f.name), ...(images || []).map(() => 'image'), ...(audio || []).map(() => 'voice note')];

  const contextStr = buildContext(p, dayRecs, logDate, recentScores, thread);
  const limits = await budgets(model, [...history, { role: 'user', content }], { think, message, files, images, contextLength });

  const tuned = studio.applyToChat({
    system: systemPrompt(whenText(clock, tz)) + '\n\n' + contextStr,
    options: { ...limits, temperature: 0.4 },
    think: !!think,
    keepAlive: '30m'
  });

  const promptMessages = [
    { role: 'system', content: tuned.system },
    ...history,
    { role: 'user', content, ...(images?.length ? { images } : {}) }
  ];

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Thread-Id': threadId
  });
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });

  let full = '', failed = false, thinking = false;
  const startedAt = Date.now();
  let ttftMs = null, finalChunk = null;
  try {
    const r = await fetch(OLLAMA + '/api/chat', {
      method: 'POST',
      signal: ac.signal,
      headers: JSONH,
      body: JSON.stringify({
        model,
        messages: promptMessages,
        stream: true,
        think: tuned.think,
        keep_alive: tuned.keepAlive || '30m',
        options: tuned.options,
        format: tuned.format
      })
    });
    if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line);
        if (parsed.done) finalChunk = parsed;
        const m = parsed.message;
        if (m?.thinking) {
          if (ttftMs == null) ttftMs = Date.now() - startedAt;
          if (!thinking) { res.write('<think>'); thinking = true; }
          res.write(m.thinking);
        }
        if (m?.content) {
          if (ttftMs == null) ttftMs = Date.now() - startedAt;
          if (thinking) { res.write('</think>'); thinking = false; }
          full += m.content;
          res.write(m.content);
        }
      }
    }
  } catch (e) {
    failed = true;
    if (!res.destroyed && !ac.signal.aborted) res.write('\n[error: ' + e.message + ']');
  }
  if (thinking && !res.destroyed) res.write('</think>');
  res.end();

  studio.recordLlmCall({
    purpose: 'chat',
    model,
    startedAt,
    ttftMs,
    final: finalChunk,
    success: !failed,
    error: failed ? 'chat stream error' : null,
    numCtx: tuned.options?.num_ctx,
    think: tuned.think,
    temperature: tuned.options?.temperature,
    presetId: tuned.presetId
  });

  if (!failed && full.trim()) {
    await touch(sid);
    await sessions.updateOne({ _id: sid }, { $set: { lastModel: model } });
    const s = await sessions.findOne({ _id: sid });
    const expiresAt = s?.saved ? undefined : new Date(Date.now() + KEEP_MS);

    const now = new Date();
    await messages.insertMany([
      { _id: randomUUID(), threadId, profileId: sid, role: 'user', content: message, ...(attachments.length ? { attachments } : {}), model, createdAt: now, ...(expiresAt ? { expiresAt } : {}) },
      { _id: randomUUID(), threadId, profileId: sid, role: 'assistant', content: full, model, createdAt: new Date(now.getTime() + 1), ...(expiresAt ? { expiresAt } : {}) }
    ]);
    await threads.updateOne({ _id: threadId }, { $set: { updatedAt: new Date(), model } });

    autoTitleThread(threadId, message, model).catch(() => { });
  }
});

console.log('Bio-metrics server: day-scoring v3');
await app.listen({ port: +process.env.PORT || 3000, host: '127.0.0.1' });
console.log('Bio-metrics running at http://127.0.0.1:' + (process.env.PORT || 3000));
