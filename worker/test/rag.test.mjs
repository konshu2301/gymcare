import { generateKeyPairSync, createSign } from 'node:crypto';
import assert from 'node:assert/strict';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const P = 'gymcare-gcp', ROOT = `projects/${P}/databases/(default)/documents`;
const b64 = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function token(uid) {
  const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' }), now = Math.floor(Date.now() / 1000);
  const c = b64({ aud: P, iss: 'https://securetoken.google.com/' + P, sub: uid, iat: now - 5, exp: now + 3600, email: uid + '@x.com', name: 'Kushal Kumar' });
  const s = createSign('RSA-SHA256').update(h + '.' + c).sign(privateKey).toString('base64url');
  return `${h}.${c}.${s}`;
}
// ---- mock Firestore REST + JWK + LiteLLM ----
const db = new Map(); let lastLLM = null; const pending = [];
const nowTs = () => ({ timestampValue: new Date().toISOString() });
const direct = (coll) => [...db.entries()].filter(([k]) => k.startsWith(coll + '/') && !k.slice(coll.length + 1).includes('/'));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (u, init = {}) => {
  u = String(u);
  if (u.includes('securetoken@system')) return json({ keys: [jwk] });
  if (u.includes('/v1/models')) return json({ data: [{ id: 'qwen' }] });
  if (u.includes('/model/info')) return json({ data: [{ model_name: 'qwen', litellm_params: {}, model_info: {} }] });
  if (u.includes('/v1/chat/completions')) {
    const b = JSON.parse(init.body); if (b.stream) lastLLM = b;
    if (!b.stream) return json({ choices: [{ message: { content: 'Title Here' } }] });
    return new Response('data: {"choices":[{"delta":{"content":"ok "}}]}\n\ndata: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  }
  if (!u.startsWith('https://firestore.googleapis.com/v1/')) throw new Error('unexpected fetch ' + u);
  const rest = decodeURIComponent(u.slice('https://firestore.googleapis.com/v1/'.length));
  const [pathAndOp, query] = rest.split('?');
  if (pathAndOp.endsWith(':commit')) {
    for (const w of JSON.parse(init.body).writes) {
      if (w.delete) { db.delete(w.delete); continue; }
      const name = w.update.name, old = db.get(name)?.fields || {};
      let fields = w.update.fields;
      if (w.updateMask) { fields = { ...old }; for (const f of w.updateMask.fieldPaths) fields[f] = w.update.fields[f]; }
      for (const t of w.updateTransforms || []) fields[t.fieldPath] = nowTs();
      db.set(name, { name, fields });
    }
    return json({});
  }
  if (pathAndOp.endsWith(':runAggregationQuery')) {
    const parent = pathAndOp.slice(0, -':runAggregationQuery'.length), body = JSON.parse(init.body);
    const n = direct(`${parent}/${body.structuredQuery.from[0].collectionId}`).length;
    return json([{ result: { aggregateFields: { n: { integerValue: String(n) } } } }]);
  }
  const path = pathAndOp.slice(ROOT.length + 1);
  const key = `${ROOT}/${path}`;
  if (db.has(key)) return json(db.get(key));
  if (direct(key).length || /\/(records|scores|threads|members|messages)$/.test(path)) return json({ documents: direct(key).map(([, v]) => v) });
  return json({ error: { status: 'NOT_FOUND' } }, 404);
};
const { default: worker } = await import('../src/index.js');
const vecs = new Map();
const emb = t => { const v = new Array(16).fill(0); for (const w of String(t).toLowerCase().match(/[a-z]+/g) || []) { let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 16; v[h] += 1; } return v; };
const cos = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return d / (Math.sqrt(x * y) || 1); };
const env = { FIREBASE_PROJECT_ID: P, LITELLM_API_KEY: 'k', LITELLM_URL: 'http://llm', MEM_MIN_SCORE: 0.1,
  AI: { run: async (_m, { text }) => ({ data: text.map(emb) }) },
  MEM: { describe: async () => ({ vectorCount: vecs.size }), upsert: async rows => { for (const r of rows) vecs.set(r.id, r); }, deleteByIds: async ids => { for (const i of ids) vecs.delete(i); },
    query: async (v, { topK, filter }) => ({ matches: [...vecs.values()].filter(r => r.metadata.scope === filter.scope).map(r => ({ id: r.id, score: cos(v, r.values), metadata: r.metadata })).sort((a, b) => b.score - a.score).slice(0, topK) }) } };
const ctx = { waitUntil: p => pending.push(p) };
const tk = token('uidAlice1');
const call = async (method, path, body, cookie = '') => {
  const r = await worker.fetch(new Request('https://gymcare.test' + path, { method, headers: { authorization: 'Bearer ' + tk, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  return { status: r.status, body: await r.json().catch(() => null) };
};


const chat = async (body, cookie = '') => { const r = await worker.fetch(new Request('https://gymcare.test/api/chat', { method: 'POST', headers: { authorization: 'Bearer ' + tk, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }), env, ctx); const text = await r.text(); await Promise.all(pending.splice(0)); return { text, tid: r.headers.get('x-thread-id') }; };
const rec = async (b, cookie) => { const r = await call('POST', '/api/records', b, cookie); await Promise.all(pending.splice(0)); return r; };
let n = 0; const ok = m => console.log('  ✔', ++n, m);
await call('PUT', '/api/profile', { age: 33, gender: 'male', weight_kg: 77, height_cm: 181 }); await Promise.all(pending.splice(0));
assert.equal(vecs.size, 1); ok('profile indexed (1 vector)');
await rec({ id: 'r1', type: 'sleep', date: '2026-12-01', start: 1380, dur: 420 });
await rec({ id: 'r2', type: 'meals', date: '2026-12-02', at: 700, content: 'oats with banana', calories: 350, protein: 12 });
assert.equal(vecs.size, 3); ok('records indexed on save');
const q = 'how did my sleep go earlier this month';
await chat({ message: q, model: 'qwen', contextLength: 32768, viewDate: '2026-12-12' });
const sys = lastLLM.messages[0].content;
assert.match(sys, /RELEVANT HISTORY/); assert.match(sys, /2026-12-0[12]: sleep/); ok('older sleep retrieved into the prompt');
assert.ok(!/RELEVANT HISTORY[\s\S]*Profile: age/.test(sys)); ok('profile not duplicated in retrieved block');
const before = vecs.size; await chat({ message: 'second question about sleep', model: 'qwen', contextLength: 32768 });
assert.ok(vecs.size > before); ok('chat exchanges are indexed as memory');
await call('POST', '/api/members', { name: 'Kid' }); const kid = (await call('GET', '/api/members')).body.members[0].id;
await chat({ message: 'how did my sleep go earlier this month', model: 'qwen', contextLength: 32768 }, 'gc_profile=' + kid);
assert.ok(!/RELEVANT HISTORY/.test(lastLLM.messages[0].content)); ok("family member does not see the owner's memory");
await call('DELETE', '/api/records/r1'); await Promise.all(pending.splice(0));
assert.equal([...vecs.values()].filter(v => /sleep 23:00/.test(v.metadata.text)).length, 0); ok('deleting a record removes its vector');
const t1 = (await chat({ message: 'start', model: 'qwen', contextLength: 32768 })).tid;
const long = 'word '.repeat(1500);
for (let i = 0; i < 14; i++) { const r = await chat({ message: long + i, model: 'qwen', contextLength: 32768, threadId: t1 }); assert.match(r.text, /ok done/); }
const histTok = lastLLM.messages.slice(1, -1).reduce((a, m) => a + Math.ceil(m.content.length / 3.5), 0);
assert.ok(histTok <= 32768 * 0.25 + 50, 'history ' + histTok); ok('long thread keeps answering; history capped at 25% of window (' + histTok + ' tokens)');
const big = 'y'.repeat(100000);
await chat({ message: 'summarise', model: 'qwen', contextLength: 32768, files: [{ name: 'a.txt', text: big }] });
const um = lastLLM.messages.at(-1).content;
assert.ok(um.length > 50000 && um.length < 60000, 'len ' + um.length); ok('pasted file ingested up to ~half the window (' + um.length + ' chars)');
env.MEM_MAX_VECTORS = 0; const nb = vecs.size;
await chat({ message: 'capped chat about sleep', model: 'qwen', contextLength: 32768 });
assert.equal(vecs.size, nb); ok('past the free-plan vector cap, new chat vectors are skipped');
const hr = await worker.fetch(new Request('https://gymcare.test/api/profile', { headers: { authorization: 'Bearer ' + tk } }), env, ctx);
assert.equal(hr.headers.get('x-frame-options'), 'DENY'); assert.equal(hr.headers.get('referrer-policy'), 'no-referrer'); assert.match(hr.headers.get('content-security-policy'), /default-src 'none'/); ok('security headers on API responses');
console.log('\nALL', n, 'CHECKS PASSED');
