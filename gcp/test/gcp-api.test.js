import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildGcpApi } from '../gcp-api.js';

// ---------- in-memory Firestore stand-in (just what the API uses) ----------
const DELETE = { __delete: true };
const ms = v => (v?.toDate ? v.toDate().getTime() : v);
const clone = v => (v?.toDate ? v : Array.isArray(v) ? v.map(clone) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);

function makeDb() {
  const store = new Map();
  let ticks = 0;
  const timestamp = {
    now: () => { const d = new Date(Date.UTC(2026, 0, 1) + ticks++ * 1000); return { toDate: () => d }; },
    fromDate: d => ({ toDate: () => d })
  };
  const fieldValue = { delete: () => DELETE };
  const apply = (path, data, merge) => {
    const next = merge ? { ...(store.get(path) || {}) } : {};
    for (const [k, v] of Object.entries(data)) { if (v === DELETE) delete next[k]; else next[k] = clone(v); }
    store.set(path, next);
  };
  const snap = path => ({
    id: path.split('/').at(-1), exists: store.has(path), ref: docRef(path),
    data: () => (store.has(path) ? clone(store.get(path)) : undefined)
  });
  const docRef = path => ({
    id: path.split('/').at(-1), path,
    get: async () => snap(path),
    set: async (data, opts) => apply(path, data, !!opts?.merge),
    create: async data => { if (store.has(path)) throw Object.assign(new Error('exists'), { code: 6 }); apply(path, data, false); },
    update: async data => { if (!store.has(path)) throw new Error('missing'); apply(path, data, true); },
    delete: async () => { store.delete(path); },
    collection: name => colRef(`${path}/${name}`)
  });
  const colRef = (path, spec = {}) => {
    const next = patch => colRef(path, { ...spec, ...patch });
    return {
      doc: id => docRef(`${path}/${id || Math.random().toString(36).slice(2)}`),
      orderBy: (field, dir = 'asc') => next({ order: field, dir }),
      where: (field, op, value) => next({ filters: [...(spec.filters || []), [field, op, value]] }),
      limit: n => next({ n }),
      startAfter: s => next({ after: s.id }),
      count: () => ({ get: async () => ({ data: () => ({ count: [...store.keys()].filter(k => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/')).length }) }) }),
      get: async () => {
        let docs = [...store.keys()].filter(k => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/')).map(snap);
        for (const [f, op, v] of spec.filters || []) {
          docs = docs.filter(d => (op === '==' ? ms(d.data()[f]) === ms(v) : ms(d.data()[f]) < ms(v)));
        }
        if (spec.order !== undefined) {
          const key = d => (typeof spec.order === 'string' ? ms(d.data()[spec.order]) : d.id);
          docs.sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0));
          if (spec.dir === 'desc') docs.reverse();
        }
        if (spec.after) docs = docs.slice(docs.findIndex(d => d.id === spec.after) + 1);
        if (spec.n) docs = docs.slice(0, spec.n);
        return { docs, empty: docs.length === 0 };
      }
    };
  };
  const db = {
    collection: name => colRef(name),
    batch: () => {
      const ops = [];
      return {
        create: (ref, data) => ops.push(() => ref.create(data)),
        update: (ref, data) => ops.push(() => ref.update(data)),
        commit: async () => { for (const op of ops) await op(); }
      };
    },
    recursiveDelete: async ref => { for (const k of [...store.keys()]) if (k === ref.path || k.startsWith(ref.path + '/')) store.delete(k); }
  };
  return { db, store, timestamp, fieldValue };
}

function makeApi(options = {}) {
  const fake = makeDb();
  const deletedAuth = [];
  const logs = [];
  const app = buildGcpApi({
    db: fake.db, timestamp: fake.timestamp, fieldValue: fake.fieldValue,
    verifyIdToken: async token => {
      if (token === 'invalid') throw new Error('invalid');
      return { uid: token === 'other' ? 'user-456' : 'user-123', auth_time: token === 'stale' ? 1 : Math.floor(Date.now() / 1000) };
    },
    deleteAuthUser: async uid => { deletedAuth.push(uid); },
    log: entry => logs.push(entry),
    ...options
  });
  const call = (method, url, { token = 'valid', payload, headers = {} } = {}) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, ...headers } });
  return { app, call, store: fake.store, deletedAuth, logs };
}

test('health endpoint is public', async t => {
  const { app } = makeApi();
  t.after(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok' });
});

test('protected API rejects missing and invalid tokens, and unknown routes', async t => {
  const { app, call } = makeApi();
  t.after(() => app.close());
  assert.equal((await app.inject({ method: 'GET', url: '/v1/profile' })).statusCode, 401);
  assert.equal((await call('GET', '/v1/profile', { token: 'invalid' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/anything-else' })).statusCode, 401);
});

test('data lives under the base64url Firebase uid and is isolated per user', async t => {
  const { app, call, store } = makeApi();
  t.after(() => app.close());
  await call('PUT', '/v1/records/r1', { payload: { type: 'meals', text: 'rice' } });
  assert.ok(store.has('users/dXNlci0xMjM/records/r1'));
  const mine = (await call('GET', '/v1/records')).json().records;
  const theirs = (await call('GET', '/v1/records', { token: 'other' })).json().records;
  assert.equal(mine.length, 1);
  assert.equal(theirs.length, 0);
});

test('profile: range checks, ISO timestamps and BMI follows a weight-only update', async t => {
  const { app, call } = makeApi();
  t.after(() => app.close());
  assert.equal((await call('PUT', '/v1/profile', { payload: { age: 1e9 } })).statusCode, 400);
  assert.equal((await call('PUT', '/v1/profile', { payload: { weight_kg: true } })).statusCode, 400);
  await call('PUT', '/v1/profile', { payload: { weight_kg: 70, height_cm: 175 } });
  assert.equal((await call('GET', '/v1/profile')).json().profile.bmi, 22.9);
  await call('PUT', '/v1/profile', { payload: { weight_kg: 90 } });
  const { profile } = (await call('GET', '/v1/profile')).json();
  assert.equal(profile.bmi, 29.4);
  assert.equal(typeof profile.updatedAt, 'string');
  await call('PUT', '/v1/profile', { payload: { height_cm: null } });
  assert.equal((await call('GET', '/v1/profile')).json().profile.bmi, undefined);
});

test('records: editing keeps createdAt order and the per-user cap applies', async t => {
  const { app, call } = makeApi({ maxRecords: 2 });
  t.after(() => app.close());
  await call('PUT', '/v1/records/a', { payload: { type: 'sleep', dur: 7 } });
  await call('PUT', '/v1/records/b', { payload: { type: 'sleep', dur: 6 } });
  await call('PUT', '/v1/records/a', { payload: { type: 'sleep', dur: 8 } });
  assert.deepEqual((await call('GET', '/v1/records')).json().records.map(r => r.id), ['b', 'a']);
  assert.equal((await call('PUT', '/v1/records/c', { payload: { type: 'sleep', dur: 1 } })).statusCode, 429);
  assert.equal((await call('PUT', '/v1/records/a', { payload: { type: 'sleep', dur: 9 } })).statusCode, 200);
});

test('threads: activity extends expiry, paging returns newest, save clears expiry', async t => {
  const { app, call, store } = makeApi();
  t.after(() => app.close());
  const created = (await call('POST', '/v1/threads', { payload: { id: 't1', title: 'hi' } })).json();
  assert.equal(typeof created.expiresAt, 'string');
  const path = 'users/dXNlci0xMjM/threads/t1';
  const firstExpiry = store.get(path).expiresAt.toDate().getTime();
  for (let i = 0; i < 4; i++) {
    await call('POST', '/v1/threads/t1/messages', { payload: { messages: [{ role: 'user', content: `m${i}` }] } });
    await sleep(5);
  }
  assert.ok(store.get(path).expiresAt.toDate().getTime() >= firstExpiry);
  const newest = (await call('GET', '/v1/threads/t1/messages?limit=2')).json().messages;
  assert.deepEqual(newest.map(m => m.content), ['m2', 'm3']);
  const older = (await call('GET', `/v1/threads/t1/messages?limit=2&before=${encodeURIComponent(newest[0].createdAt)}`)).json().messages;
  assert.deepEqual(older.map(m => m.content), ['m0', 'm1']);
  assert.equal((await call('GET', '/v1/threads/t1/messages?before=garbage')).statusCode, 400);
  await call('POST', '/v1/threads/t1/save');
  assert.equal(store.get(path).saved, true);
  assert.equal(store.get(path).expiresAt, undefined);
  for (const [key, value] of store) if (key.includes('/t1/messages/')) assert.equal(value.expiresAt, undefined);
  await call('POST', '/v1/threads/t1/messages', { payload: { messages: [{ role: 'assistant', content: 'after save' }] } });
  assert.equal(store.get(path).expiresAt, undefined);
});

test('export returns the user data', async t => {
  const { app, call } = makeApi();
  t.after(() => app.close());
  await call('PUT', '/v1/profile', { payload: { conditions: 'none' } });
  await call('PUT', '/v1/records/r1', { payload: { type: 'hydration', ml: 500 } });
  await call('POST', '/v1/threads', { payload: { id: 't1' } });
  await call('POST', '/v1/threads/t1/messages', { payload: { messages: [{ role: 'user', content: 'hello' }] } });
  const data = (await call('GET', '/v1/me/export')).json();
  assert.equal(data.profile.conditions, 'none');
  assert.equal(data.records.length, 1);
  assert.equal(data.threads[0].messages[0].content, 'hello');
});

test('account deletion needs a recent login, then removes data and the auth user', async t => {
  const { app, call, store, deletedAuth } = makeApi();
  t.after(() => app.close());
  await call('PUT', '/v1/records/r1', { payload: { type: 'sleep', dur: 7 } });
  assert.equal((await call('DELETE', '/v1/me', { token: 'stale' })).statusCode, 403);
  assert.ok(store.size > 0);
  assert.equal((await call('DELETE', '/v1/me')).statusCode, 200);
  assert.equal(store.size, 0);
  assert.deepEqual(deletedAuth, ['user-123']);
});

test('server errors are generic and logged without content', async t => {
  const { app, call, logs } = makeApi();
  t.after(() => app.close());
  // a failing datastore must not leak its message
  const failing = buildGcpApi({
    db: { collection: () => { throw Object.assign(new Error('project secret-project-id needs index https://console'), { code: 9 }); } },
    verifyIdToken: async () => ({ uid: 'u' }), log: entry => logs.push(entry)
  });
  t.after(() => failing.close());
  const response = await failing.inject({ method: 'GET', url: '/v1/profile', headers: { authorization: 'Bearer x' } });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { error: 'internal error' });
  assert.deepEqual(logs, [{ route: '/v1/profile', code: 9 }]);
  const badJson = await call('PUT', '/v1/profile', { payload: '{oops', headers: { 'content-type': 'application/json' } });
  assert.equal(badJson.statusCode, 400);
  assert.ok(!badJson.body.includes('oops'));
});

test('CORS: only allowed origins get headers, others are not turned into errors', async t => {
  const { app } = makeApi({ allowedOrigins: ['http://127.0.0.1:3000'] });
  t.after(() => app.close());
  const preflight = origin => app.inject({ method: 'OPTIONS', url: '/v1/profile', headers: { origin, 'access-control-request-method': 'GET' } });
  const allowed = await preflight('http://127.0.0.1:3000');
  const denied = await preflight('https://evil.example');
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://127.0.0.1:3000');
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
  assert.ok(denied.statusCode < 500);
});

test('App Check is enforced when configured', async t => {
  const { app, call } = makeApi({ verifyAppCheck: async token => { if (token !== 'good') throw new Error('bad'); } });
  t.after(() => app.close());
  assert.equal((await call('GET', '/v1/profile')).statusCode, 401);
  assert.equal((await call('GET', '/v1/profile', { headers: { 'x-firebase-appcheck': 'bad' } })).statusCode, 401);
  assert.equal((await call('GET', '/v1/profile', { headers: { 'x-firebase-appcheck': 'good' } })).statusCode, 200);
});

test('rate limit returns 429 after the cap', async t => {
  const { app, call } = makeApi({ rateLimitMax: 3 });
  t.after(() => app.close());
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await call('GET', '/v1/profile')).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
});
