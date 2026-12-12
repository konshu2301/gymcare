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
const db = new Map();
const nowTs = () => ({ timestampValue: new Date().toISOString() });
const direct = (coll) => [...db.entries()].filter(([k]) => k.startsWith(coll + '/') && !k.slice(coll.length + 1).includes('/'));
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (u, init = {}) => {
  u = String(u);
  if (u.includes('securetoken@system')) return json({ keys: [jwk] });
  if (u.includes('/v1/models')) return json({ data: [{ id: 'qwen' }] });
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
const env = { FIREBASE_PROJECT_ID: P, LITELLM_API_KEY: 'k', LITELLM_URL: 'http://llm' };
const ctx = { waitUntil: () => { } };
const tk = token('uidAlice1');
const call = async (method, path, body, cookie = '') => {
  const r = await worker.fetch(new Request('https://gymcare.test' + path, { method, headers: { authorization: 'Bearer ' + tk, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, ctx);
  return { status: r.status, body: await r.json().catch(() => null) };
};
let n = 0; const ok = (name) => console.log('  ✔', ++n, name);

let r = await call('GET', '/api/members');
assert.equal(r.status, 200); assert.deepEqual(r.body.members, []); ok('empty family list');

r = await call('POST', '/api/members', { name: 'Mom' }); assert.equal(r.status, 200); const mom = r.body.member.id; ok('add member Mom');
r = await call('POST', '/api/members', { name: 'mom' }); assert.equal(r.status, 409); ok('duplicate name rejected (case-insensitive)');
r = await call('POST', '/api/members', { name: '   ' }); assert.equal(r.status, 400); ok('blank name rejected');
r = await call('POST', '/api/members', { name: 'Dad' }); const dad = r.body.member.id;
r = await call('GET', '/api/members'); assert.deepEqual(r.body.members.map(m => m.name), ['Mom', 'Dad']); ok('list returns Mom, Dad in creation order');

await call('PUT', '/api/profile', { age: 45, gender: 'male', weight_kg: 80, height_cm: 180 });                     // owner
await call('PUT', '/api/profile', { age: 70, gender: 'female', weight_kg: 60, height_cm: 160 }, 'gc_profile=' + mom); // Mom
assert.ok([...db.keys()].some(k => k.endsWith(`users/uidAlice1/profile/current`))); assert.ok([...db.keys()].some(k => k.endsWith(`users/uidAlice1/members/${mom}/profile/current`))); ok('profile data lands in separate scopes');

r = await call('GET', '/api/state'); assert.equal(r.body.profile.age, 45); ok('no cookie -> account owner profile (age 45)');
r = await call('GET', '/api/state', null, 'gc_profile=' + mom); assert.equal(r.body.profile.age, 70); ok('Mom cookie -> Mom profile (age 70)');
r = await call('GET', '/api/state', null, 'gc_profile=' + dad); assert.equal(r.body.profile, null); ok('Dad starts empty, no leakage');

await call('POST', '/api/records', { id: 'r1', type: 'hydration', date: '2026-12-12', at: 600, ml: 500 }, 'gc_profile=' + mom);
r = await call('GET', '/api/state', null, 'gc_profile=' + mom); assert.equal(r.body.records.length, 1);
r = await call('GET', '/api/state'); assert.equal(r.body.records.length, 0); ok("Mom's records invisible to owner");

r = await call('GET', '/api/session', null, 'gc_profile=' + mom); assert.equal(r.body.name, 'Mom'); ok('/api/session names the active member');
r = await call('GET', '/api/state', null, 'gc_profile=00000000-dead-beef-0000-000000000000'); assert.equal(r.body.profile.age, 45); ok('unknown/deleted member id falls back to owner');
r = await call('PUT', '/api/members/' + dad, { name: 'Papa' }); assert.equal(r.status, 200);
r = await call('GET', '/api/members'); assert.ok(r.body.members.some(m => m.name === 'Papa')); ok('rename works');

r = await call('DELETE', '/api/members/' + mom); assert.equal(r.status, 200);
assert.ok(![...db.keys()].some(k => k.includes(`/members/${mom}`))); ok('delete purges member doc + all their data');
r = await call('GET', '/api/state'); assert.equal(r.body.profile.age, 45); ok("owner's data untouched after delete");

env.MAX_MEMBERS = '2'; await call('POST', '/api/members', { name: 'Kid' }); r = await call('POST', '/api/members', { name: 'Kid2' }); assert.equal(r.status, 429); ok('family limit enforced (429)');
const tk2 = token('uidBob999'); const bob = await worker.fetch(new Request('https://gymcare.test/api/state', { headers: { authorization: 'Bearer ' + tk2, cookie: 'gc_profile=' + dad } }), env, ctx);
assert.equal((await bob.json()).profile, null); ok("another account using Dad's id sees nothing (scoped by uid)");
console.log('\nALL', n, 'CHECKS PASSED');
