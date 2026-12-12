import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getAppCheck } from 'firebase-admin/app-check';
import { FieldPath, FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EPHEMERAL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const RECENT_LOGIN_SECONDS = 5 * 60;
const PROFILE_FIELDS = ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history'];
const RANGES = { age: 120, weight_kg: 700, height_cm: 300 };   // value must be > 0 and <= max
const RECORD_TYPES = new Set(['sleep', 'activity', 'meals', 'hydration']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ERROR_TEXT = { 400: 'bad request', 413: 'request too large', 415: 'unsupported content type', 429: 'rate limit exceeded' };

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const normalize = value => {
  if (value?.toDate) return value.toDate().toISOString();
  if (Array.isArray(value)) return value.map(normalize);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  return value;
};
const validDate = value => {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const cleanId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const serializeDoc = doc => ({ ...normalize(doc.data()), id: doc.id });
const defaultLog = entry => console.error(JSON.stringify(entry));   // route + error code only, never request content

function bearerToken(req) {
  const value = req.headers.authorization;
  const match = typeof value === 'string' && /^Bearer ([^\s]+)$/.exec(value);
  return match?.[1] || null;
}

function expireAt(timestamp) {
  return timestamp.fromDate(new Date(Date.now() + EPHEMERAL_MS));
}

export function buildGcpApi({
  db, verifyIdToken, verifyAppCheck = null, deleteAuthUser = null,
  timestamp = Timestamp, fieldValue = FieldValue, allowedOrigins = [],
  rateLimitMax = 120, maxRecords = 10000, log = defaultLog
}) {
  const app = Fastify({ bodyLimit: MAX_BODY_BYTES, logger: false, trustProxy: true });
  const origins = new Set(allowedOrigins);

  app.register(cors, {
    origin(origin, callback) {
      callback(null, !!origin && origins.has(origin));
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Firebase-AppCheck']
  });

  app.register(rateLimit, {
    max: rateLimitMax,
    timeWindow: '1 minute',
    allowList: req => req.routeOptions?.url === '/healthz'
  });

  // never leak internals (Firestore messages carry project ids and index URLs)
  app.setErrorHandler((error, req, reply) => {
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 500) log({ route: req.routeOptions?.url, code: error.code ?? error.name });
    return reply.code(status).send({ error: status === 500 ? 'internal error' : (ERROR_TEXT[status] || 'bad request') });
  });

  // deny by default: every matched route except /healthz needs a verified Firebase token
  app.addHook('preHandler', async (req, reply) => {
    if (req.routeOptions?.url === '/healthz') return;
    if (verifyAppCheck) {
      const appCheck = req.headers['x-firebase-appcheck'];
      try {
        if (typeof appCheck !== 'string' || !appCheck) throw new Error('missing');
        await verifyAppCheck(appCheck);
      } catch {
        return reply.code(401).send({ error: 'app check failed' });
      }
    }
    const token = bearerToken(req);
    if (!token) return reply.code(401).send({ error: 'authentication required' });
    try {
      const decoded = await verifyIdToken(token);
      if (!decoded?.uid) return reply.code(401).send({ error: 'invalid authentication token' });
      req.userId = decoded.uid;
      req.authTime = Number(decoded.auth_time) || 0;
    } catch {
      return reply.code(401).send({ error: 'invalid authentication token' });
    }
  });

  // routes load after the rate-limit plugin so it covers every one of them
  app.register(async api => {
    api.get('/healthz', async () => ({ status: 'ok' }));

    const userRef = req => db.collection('users').doc(Buffer.from(req.userId).toString('base64url'));
    const profileRef = req => userRef(req).collection('profile').doc('current');

    api.get('/v1/profile', async req => {
      const snapshot = await profileRef(req).get();
      return { profile: snapshot.exists ? normalize(snapshot.data()) : null };
    });

    api.put('/v1/profile', async (req, reply) => {
      if (!isRecord(req.body)) return reply.code(400).send({ error: 'profile must be an object' });
      const profile = Object.fromEntries(PROFILE_FIELDS
        .filter(key => req.body[key] !== undefined)
        .map(key => [key, typeof req.body[key] === 'string' ? req.body[key].trim().slice(0, 4000) : req.body[key]]));
      if (!Object.keys(profile).length) return reply.code(400).send({ error: 'no supported profile fields' });
      for (const key of ['gender', 'conditions', 'medical_history']) {
        if (profile[key] !== undefined && profile[key] !== null && typeof profile[key] !== 'string') {
          return reply.code(400).send({ error: `invalid ${key}` });
        }
      }
      for (const [key, max] of Object.entries(RANGES)) {
        const value = profile[key];
        if (value === undefined || value === null) continue;
        if (typeof value === 'boolean' || !Number.isFinite(+value) || +value <= 0 || +value > max) {
          return reply.code(400).send({ error: `invalid ${key}` });
        }
        profile[key] = +value;
      }
      // BMI comes from the merged profile, so changing only weight or only height keeps it correct
      if (profile.weight_kg !== undefined || profile.height_cm !== undefined) {
        const existing = (await profileRef(req).get()).data() || {};
        const weight = profile.weight_kg !== undefined ? profile.weight_kg : existing.weight_kg;
        const height = profile.height_cm !== undefined ? profile.height_cm : existing.height_cm;
        profile.bmi = weight && height ? Math.round(weight / (height / 100) ** 2 * 10) / 10 : fieldValue.delete();
      }
      profile.updatedAt = timestamp.now();
      await profileRef(req).set(profile, { merge: true });
      return { ok: true };
    });

    api.get('/v1/records', async (req, reply) => {
      const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 100));
      const date = req.query?.date;
      if (date && !validDate(date)) return reply.code(400).send({ error: 'invalid date' });
      let query = userRef(req).collection('records').orderBy('createdAt', 'desc').limit(limit);
      if (date) query = userRef(req).collection('records').where('date', '==', date).orderBy('createdAt', 'desc').limit(limit);
      const snapshot = await query.get();
      return { records: snapshot.docs.map(serializeDoc) };
    });

    api.put('/v1/records/:id', async (req, reply) => {
      const body = req.body;
      if (!cleanId(req.params.id) || !isRecord(body) || !RECORD_TYPES.has(body.type)) {
        return reply.code(400).send({ error: 'invalid record' });
      }
      const date = validDate(body.date) ? body.date : new Date().toISOString().slice(0, 10);
      const now = timestamp.now();
      const record = { id: req.params.id, type: body.type, date, updatedAt: now };
      for (const key of ['start', 'at', 'dur', 'text', 'content', 'calories', 'protein', 'ml']) {
        if (body[key] === undefined) continue;
        if (['text', 'content'].includes(key)) {
          if (typeof body[key] !== 'string') return reply.code(400).send({ error: `invalid ${key}` });
          record[key] = body[key].slice(0, 20000);
        } else {
          if (typeof body[key] !== 'number' || !Number.isFinite(body[key]) || body[key] < 0) {
            return reply.code(400).send({ error: `invalid ${key}` });
          }
          record[key] = +body[key];
        }
      }
      const records = userRef(req).collection('records');
      const existing = await records.doc(req.params.id).get();
      if (existing.exists) {
        record.createdAt = existing.data().createdAt || now;   // editing must not reorder history
      } else {
        if (typeof records.count === 'function') {
          const total = (await records.count().get()).data().count;
          if (total >= maxRecords) return reply.code(429).send({ error: 'record limit reached' });
        }
        record.createdAt = now;
      }
      await records.doc(req.params.id).set(record);
      return { ok: true };
    });

    api.delete('/v1/records/:id', async (req, reply) => {
      if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid record id' });
      await userRef(req).collection('records').doc(req.params.id).delete();
      return { ok: true };
    });

    api.get('/v1/scores', async (req, reply) => {
      const date = req.query?.date;
      if (date && !validDate(date)) return reply.code(400).send({ error: 'invalid date' });
      let query = userRef(req).collection('scores').orderBy('date', 'desc').limit(100);
      if (date) query = userRef(req).collection('scores').where('date', '==', date).limit(1);
      const snapshot = await query.get();
      return { scores: snapshot.docs.map(serializeDoc) };
    });

    api.put('/v1/scores/:date', async (req, reply) => {
      const { date } = req.params;
      const { score, note, sig } = req.body || {};
      if (!validDate(date) || !Number.isInteger(score) || score < 0 || score > 100 ||
          typeof note !== 'string' || typeof sig !== 'string') {
        return reply.code(400).send({ error: 'invalid score' });
      }
      await userRef(req).collection('scores').doc(date).set({ date, score, note: note.slice(0, 4000), sig: sig.slice(0, 2000), updatedAt: timestamp.now() });
      return { ok: true };
    });

    api.get('/v1/threads', async req => {
      const snapshot = await userRef(req).collection('threads').orderBy('updatedAt', 'desc').limit(100).get();
      return { threads: snapshot.docs.map(serializeDoc) };
    });

    api.post('/v1/threads', async (req, reply) => {
      const body = req.body || {};
      if (body.date != null && !validDate(body.date)) return reply.code(400).send({ error: 'invalid date' });
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : 'New Conversation';
      const date = body.date || null;
      const id = cleanId(body.id) ? body.id : randomUUID();
      const now = timestamp.now();
      const thread = {
        title: title || 'New Conversation',
        date,
        model: typeof body.model === 'string' ? body.model.slice(0, 120) : null,
        saved: false,
        createdAt: now,
        updatedAt: now,
        expiresAt: expireAt(timestamp)
      };
      try {
        await userRef(req).collection('threads').doc(id).create(thread);
      } catch (error) {
        if (error.code === 6 || error.code === 'already-exists') return reply.code(409).send({ error: 'thread already exists' });
        throw error;
      }
      return reply.code(201).send({ id, ...thread, createdAt: normalize(now), updatedAt: normalize(now), expiresAt: normalize(thread.expiresAt) });
    });

    // newest `limit` messages in chronological order; pass `before` (ISO time) to page further back
    api.get('/v1/threads/:id/messages', async (req, reply) => {
      if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
      const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 100));
      const before = req.query?.before;
      let beforeDate = null;
      if (before !== undefined) {
        beforeDate = new Date(before);
        if (typeof before !== 'string' || Number.isNaN(beforeDate.getTime())) return reply.code(400).send({ error: 'invalid before' });
      }
      const thread = userRef(req).collection('threads').doc(req.params.id);
      if (!(await thread.get()).exists) return reply.code(404).send({ error: 'thread not found' });
      let query = thread.collection('messages').orderBy('createdAt', 'desc');
      if (beforeDate) query = query.where('createdAt', '<', timestamp.fromDate(beforeDate));
      const snapshot = await query.limit(limit).get();
      return { messages: snapshot.docs.map(serializeDoc).reverse() };
    });

    api.post('/v1/threads/:id/messages', async (req, reply) => {
      if (!cleanId(req.params.id) || !Array.isArray(req.body?.messages) || req.body.messages.length < 1 || req.body.messages.length > 2) {
        return reply.code(400).send({ error: 'invalid messages' });
      }
      const thread = userRef(req).collection('threads').doc(req.params.id);
      const threadSnapshot = await thread.get();
      if (!threadSnapshot.exists) return reply.code(404).send({ error: 'thread not found' });
      const now = timestamp.now();
      const saved = threadSnapshot.data().saved === true;
      const batch = db.batch();
      for (const [index, item] of req.body.messages.entries()) {
        if (!isRecord(item) || !['user', 'assistant'].includes(item.role) || typeof item.content !== 'string' || !item.content.trim()) {
          return reply.code(400).send({ error: 'invalid message' });
        }
        const doc = thread.collection('messages').doc();
        const message = {
          role: item.role,
          content: item.content.slice(0, 20000),
          createdAt: timestamp.fromDate(new Date(Date.now() + index))
        };
        if (Array.isArray(item.attachments)) message.attachments = item.attachments.slice(0, 10).map(x => String(x).slice(0, 120));
        if (!saved) message.expiresAt = expireAt(timestamp);
        batch.create(doc, message);
      }
      batch.update(thread, {
        updatedAt: now,
        ...(saved ? {} : { expiresAt: expireAt(timestamp) }),   // an active unsaved chat must outlive its newest message
        ...(typeof req.body.model === 'string' ? { model: req.body.model.slice(0, 120) } : {})
      });
      await batch.commit();
      return { ok: true };
    });

    api.post('/v1/threads/:id/save', async (req, reply) => {
      if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
      const thread = userRef(req).collection('threads').doc(req.params.id);
      const snapshot = await thread.get();
      if (!snapshot.exists) return reply.code(404).send({ error: 'thread not found' });
      // mark saved first: messages posted while the loop runs then no longer get an expiry
      await thread.update({ saved: true, expiresAt: fieldValue.delete(), updatedAt: timestamp.now() });
      let page = await thread.collection('messages').orderBy(FieldPath.documentId()).limit(400).get();
      while (!page.empty) {
        const batch = db.batch();
        for (const message of page.docs) {
          batch.update(message.ref, { expiresAt: fieldValue.delete() });
        }
        await batch.commit();
        page = await thread.collection('messages').orderBy(FieldPath.documentId()).startAfter(page.docs.at(-1)).limit(400).get();
      }
      return { ok: true };
    });

    api.delete('/v1/threads/:id', async (req, reply) => {
      if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
      const thread = userRef(req).collection('threads').doc(req.params.id);
      const snapshot = await thread.get();
      if (!snapshot.exists) return reply.code(404).send({ error: 'thread not found' });
      await db.recursiveDelete(thread);
      return { ok: true };
    });

    api.get('/v1/chat/context', async (req, reply) => {
      const threadId = req.query?.threadId;
      if (threadId && !cleanId(threadId)) return reply.code(400).send({ error: 'invalid thread id' });
      const user = userRef(req);
      const [profile, records, scores] = await Promise.all([
        profileRef(req).get(),
        user.collection('records').orderBy('createdAt', 'desc').limit(100).get(),
        user.collection('scores').orderBy('date', 'desc').limit(7).get()
      ]);
      let messages = [];
      if (threadId) {
        const thread = user.collection('threads').doc(threadId);
        if (!(await thread.get()).exists) return reply.code(404).send({ error: 'thread not found' });
        const result = await thread.collection('messages').orderBy('createdAt', 'desc').limit(10).get();
        messages = result.docs.map(serializeDoc).reverse();
      }
      return {
        profile: profile.exists ? normalize(profile.data()) : null,
        records: records.docs.map(serializeDoc),
        scores: scores.docs.map(serializeDoc),
        messages
      };
    });

    // data portability: everything stored for this user
    api.get('/v1/me/export', async req => {
      const user = userRef(req);
      const all = async name => (await user.collection(name).limit(10000).get()).docs.map(serializeDoc);
      const [profile, records, scores, threadDocs] = await Promise.all([
        profileRef(req).get(), all('records'), all('scores'), all('threads')
      ]);
      const threads = await Promise.all(threadDocs.map(async thread => {
        const result = await user.collection('threads').doc(thread.id).collection('messages').orderBy('createdAt', 'asc').limit(5000).get();
        return { ...thread, messages: result.docs.map(serializeDoc) };
      }));
      return { exportedAt: new Date().toISOString(), profile: profile.exists ? normalize(profile.data()) : null, records, scores, threads };
    });

    // account deletion: needs a login from the last few minutes; removes data first, then the Firebase account
    api.delete('/v1/me', async (req, reply) => {
      if (Date.now() / 1000 - req.authTime > RECENT_LOGIN_SECONDS) {
        return reply.code(403).send({ error: 'recent login required' });
      }
      await db.recursiveDelete(userRef(req));
      if (deleteAuthUser) await deleteAuthUser(req.userId);
      return { ok: true };
    });

  });

  return app;
}

export async function start() {
  if (!getApps().length) initializeApp();
  const app = buildGcpApi({
    db: getFirestore(),
    verifyIdToken: token => getAuth().verifyIdToken(token, true),
    verifyAppCheck: process.env.REQUIRE_APP_CHECK === 'true' ? token => getAppCheck().verifyToken(token) : null,
    deleteAuthUser: uid => getAuth().deleteUser(uid),
    allowedOrigins: (process.env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean),
    rateLimitMax: Number(process.env.RATE_LIMIT_PER_MINUTE) || 120,
    maxRecords: Number(process.env.MAX_RECORDS_PER_USER) || 10000
  });
  await app.listen({ port: Number(process.env.PORT) || 8080, host: '0.0.0.0' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  start().catch(error => {
    console.error('GCP API failed to start:', error.message);
    process.exitCode = 1;
  });
}
