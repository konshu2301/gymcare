import Fastify from 'fastify';
import cors from '@fastify/cors';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldPath, FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EPHEMERAL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const PROFILE_FIELDS = ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history'];
const RECORD_TYPES = new Set(['sleep', 'activity', 'meals', 'hydration']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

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

function bearerToken(req) {
  const value = req.headers.authorization;
  const match = typeof value === 'string' && /^Bearer ([^\s]+)$/.exec(value);
  return match?.[1] || null;
}

function expireAt(timestamp) {
  return timestamp.fromDate(new Date(Date.now() + EPHEMERAL_MS));
}

export function buildGcpApi({ db, verifyIdToken, timestamp = Timestamp, fieldValue = FieldValue, allowedOrigins = [] }) {
  const app = Fastify({ bodyLimit: MAX_BODY_BYTES, logger: false });
  const origins = new Set(allowedOrigins);

  app.register(cors, {
    origin(origin, callback) {
      if (!origin || origins.has(origin)) return callback(null, !!origin);
      return callback(new Error('origin not allowed'), false);
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type']
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return;
    const token = bearerToken(req);
    if (!token) return reply.code(401).send({ error: 'authentication required' });
    try {
      const decoded = await verifyIdToken(token);
      if (!decoded?.uid) return reply.code(401).send({ error: 'invalid authentication token' });
      req.userId = decoded.uid;
    } catch {
      return reply.code(401).send({ error: 'invalid authentication token' });
    }
  });

  const userRef = req => db.collection('users').doc(Buffer.from(req.userId).toString('base64url'));
  const profileRef = req => userRef(req).collection('profile').doc('current');

  app.get('/v1/profile', async req => {
    const snapshot = await profileRef(req).get();
    return { profile: snapshot.exists ? snapshot.data() : null };
  });

  app.put('/v1/profile', async (req, reply) => {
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
    for (const key of ['age', 'weight_kg', 'height_cm']) {
      if (profile[key] !== undefined && profile[key] !== null && (!Number.isFinite(+profile[key]) || +profile[key] <= 0)) {
        return reply.code(400).send({ error: `invalid ${key}` });
      }
      if (profile[key] !== undefined && profile[key] !== null) profile[key] = +profile[key];
    }
    if (profile.weight_kg && profile.height_cm) {
      profile.bmi = Math.round(profile.weight_kg / (profile.height_cm / 100) ** 2 * 10) / 10;
    }
    profile.updatedAt = timestamp.now();
    await profileRef(req).set(profile, { merge: true });
    return { ok: true };
  });

  app.get('/v1/records', async (req, reply) => {
    const limit = Math.max(1, Math.min(200, Number(req.query?.limit) || 100));
    const date = req.query?.date;
    if (date && !validDate(date)) return reply.code(400).send({ error: 'invalid date' });
    let query = userRef(req).collection('records').orderBy('createdAt', 'desc').limit(limit);
    if (date) query = userRef(req).collection('records').where('date', '==', date).orderBy('createdAt', 'desc').limit(limit);
    const snapshot = await query.get();
    return { records: snapshot.docs.map(serializeDoc) };
  });

  app.put('/v1/records/:id', async (req, reply) => {
    const body = req.body;
    if (!cleanId(req.params.id) || !isRecord(body) || !RECORD_TYPES.has(body.type)) {
      return reply.code(400).send({ error: 'invalid record' });
    }
    const date = validDate(body.date) ? body.date : new Date().toISOString().slice(0, 10);
    const record = {
      id: req.params.id,
      type: body.type,
      date,
      createdAt: timestamp.now()
    };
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
    await userRef(req).collection('records').doc(req.params.id).set(record);
    return { ok: true };
  });

  app.delete('/v1/records/:id', async (req, reply) => {
    if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid record id' });
    await userRef(req).collection('records').doc(req.params.id).delete();
    return { ok: true };
  });

  app.get('/v1/scores', async (req, reply) => {
    const date = req.query?.date;
    if (date && !validDate(date)) return reply.code(400).send({ error: 'invalid date' });
    let query = userRef(req).collection('scores').orderBy('date', 'desc').limit(100);
    if (date) query = userRef(req).collection('scores').where('date', '==', date).limit(1);
    const snapshot = await query.get();
    return { scores: snapshot.docs.map(serializeDoc) };
  });

  app.put('/v1/scores/:date', async (req, reply) => {
    const { date } = req.params;
    const { score, note, sig } = req.body || {};
    if (!validDate(date) || !Number.isInteger(score) || score < 0 || score > 100 ||
        typeof note !== 'string' || typeof sig !== 'string') {
      return reply.code(400).send({ error: 'invalid score' });
    }
    await userRef(req).collection('scores').doc(date).set({ date, score, note: note.slice(0, 4000), sig: sig.slice(0, 2000), updatedAt: timestamp.now() });
    return { ok: true };
  });

  app.get('/v1/threads', async req => {
    const snapshot = await userRef(req).collection('threads').orderBy('updatedAt', 'desc').limit(100).get();
    return { threads: snapshot.docs.map(serializeDoc) };
  });

  app.post('/v1/threads', async (req, reply) => {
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
    return reply.code(201).send({ id, ...thread, createdAt: normalize(now), updatedAt: normalize(now) });
  });

  app.get('/v1/threads/:id/messages', async (req, reply) => {
    if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
    const thread = userRef(req).collection('threads').doc(req.params.id);
    if (!(await thread.get()).exists) return reply.code(404).send({ error: 'thread not found' });
    const snapshot = await thread.collection('messages').orderBy('createdAt', 'asc').limit(200).get();
    return { messages: snapshot.docs.map(serializeDoc) };
  });

  app.post('/v1/threads/:id/messages', async (req, reply) => {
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
    batch.update(thread, { updatedAt: now, ...(typeof req.body.model === 'string' ? { model: req.body.model.slice(0, 120) } : {}) });
    await batch.commit();
    return { ok: true };
  });

  app.post('/v1/threads/:id/save', async (req, reply) => {
    if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
    const thread = userRef(req).collection('threads').doc(req.params.id);
    const snapshot = await thread.get();
    if (!snapshot.exists) return reply.code(404).send({ error: 'thread not found' });
    let page = await thread.collection('messages').orderBy(FieldPath.documentId()).limit(400).get();
    while (!page.empty) {
      const batch = db.batch();
      for (const message of page.docs) {
        batch.update(message.ref, { expiresAt: fieldValue.delete() });
      }
      await batch.commit();
      page = await thread.collection('messages').orderBy(FieldPath.documentId()).startAfter(page.docs.at(-1)).limit(400).get();
    }
    await thread.update({ saved: true, expiresAt: fieldValue.delete(), updatedAt: timestamp.now() });
    return { ok: true };
  });

  app.delete('/v1/threads/:id', async (req, reply) => {
    if (!cleanId(req.params.id)) return reply.code(400).send({ error: 'invalid thread id' });
    const thread = userRef(req).collection('threads').doc(req.params.id);
    const snapshot = await thread.get();
    if (!snapshot.exists) return reply.code(404).send({ error: 'thread not found' });
    await db.recursiveDelete(thread);
    return { ok: true };
  });

  app.get('/v1/chat/context', async (req, reply) => {
    const threadId = req.query?.threadId;
    if (threadId && !cleanId(threadId)) return reply.code(400).send({ error: 'invalid thread id' });
    const user = userRef(req);
    const [profile, records, scores] = await Promise.all([
      profileRef(req).get(),
      user.collection('records').orderBy('createdAt', 'desc').limit(200).get(),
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

  app.delete('/v1/me', async req => {
    await db.recursiveDelete(userRef(req));
    return { ok: true };
  });

  return app;
}

export async function start() {
  if (!getApps().length) initializeApp();
  const app = buildGcpApi({
    db: getFirestore(),
    verifyIdToken: token => getAuth().verifyIdToken(token, true),
    allowedOrigins: (process.env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean)
  });
  await app.listen({ port: Number(process.env.PORT) || 8080, host: '0.0.0.0' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  start().catch(error => {
    console.error('GCP API failed to start:', error.message);
    process.exitCode = 1;
  });
}
