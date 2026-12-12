// Needs the Firestore emulator (JDK 21+): npm run test:rules
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, getDoc, deleteDoc, serverTimestamp, Timestamp } from 'firebase/firestore';

const rules = readFileSync(new URL('../firestore.spark.rules', import.meta.url), 'utf8');
let env;
test.before(async () => { env = await initializeTestEnvironment({ projectId: 'demo-gymcare', firestore: { rules } }); });
test.after(async () => { await env.cleanup(); });
test.beforeEach(async () => { await env.clearFirestore(); });

const alice = () => env.authenticatedContext('alice').firestore();
const bob = () => env.authenticatedContext('bob').firestore();
const anon = () => env.unauthenticatedContext().firestore();
const day = '2026-01-05';
const record = (id, extra = {}) => ({ id, type: 'sleep', date: day, dur: 7, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...extra });
const thread = (extra = {}) => ({ title: 'hi', date: null, model: null, saved: false, createdAt: serverTimestamp(), updatedAt: serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + 3 * 864e5), ...extra });

test('owner only: others and anonymous are denied', async () => {
  await assertSucceeds(setDoc(doc(alice(), 'users/alice/records/r1'), record('r1')));
  await assertSucceeds(getDoc(doc(alice(), 'users/alice/records/r1')));
  await assertFails(getDoc(doc(bob(), 'users/alice/records/r1')));
  await assertFails(setDoc(doc(bob(), 'users/alice/records/r2'), record('r2')));
  await assertFails(getDoc(doc(anon(), 'users/alice/records/r1')));
});

test('profile: ranges, unknown fields and doc name', async () => {
  const ref = id => doc(alice(), `users/alice/profile/${id}`);
  await assertSucceeds(setDoc(ref('current'), { age: 30, weight_kg: 70, height_cm: 175, bmi: 22.9, conditions: 'none', updatedAt: serverTimestamp() }));
  await assertFails(setDoc(ref('current'), { age: 1e9, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(ref('current'), { admin: true, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(ref('other'), { age: 30, updatedAt: serverTimestamp() }));
});

test('records: type, date, id match and size', async () => {
  const ref = id => doc(alice(), `users/alice/records/${id}`);
  await assertFails(setDoc(ref('r1'), record('r1', { type: 'weird' })));
  await assertFails(setDoc(ref('r1'), record('r1', { date: 'yesterday' })));
  await assertFails(setDoc(ref('r1'), record('other')));
  await assertFails(setDoc(ref('r1'), record('r1', { text: 'x'.repeat(20001) })));
  await assertSucceeds(setDoc(ref('r1'), record('r1', { text: 'rice' })));
});

test('scores: integer 0-100 and date matches the doc id', async () => {
  const ref = d => doc(alice(), `users/alice/scores/${d}`);
  const score = (d, s) => ({ date: d, score: s, note: 'ok', sig: 'abc', updatedAt: serverTimestamp() });
  await assertSucceeds(setDoc(ref(day), score(day, 80)));
  await assertFails(setDoc(ref(day), score(day, 101)));
  await assertFails(setDoc(ref(day), score('2026-01-06', 80)));
});

test('threads: unsaved needs a near expiry, saved has none', async () => {
  const ref = doc(alice(), 'users/alice/threads/t1');
  await assertSucceeds(setDoc(ref, thread()));
  await assertFails(setDoc(ref, thread({ expiresAt: Timestamp.fromMillis(Date.now() + 365 * 864e5) })));
  const { expiresAt, ...noExpiry } = thread();
  await assertFails(setDoc(ref, noExpiry));
  await assertSucceeds(setDoc(ref, { ...noExpiry, saved: true }));
});

test('messages: role, size, expiry; edit only drops expiry', async () => {
  const ref = id => doc(alice(), `users/alice/threads/t1/messages/${id}`);
  const msg = (extra = {}) => ({ role: 'user', content: 'hello', createdAt: serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + 3 * 864e5), ...extra });
  await assertSucceeds(setDoc(ref('m1'), msg()));
  await assertFails(setDoc(ref('m2'), msg({ role: 'system' })));
  await assertFails(setDoc(ref('m2'), msg({ content: '' })));
  await assertFails(setDoc(ref('m2'), msg({ expiresAt: Timestamp.fromMillis(Date.now() + 365 * 864e5) })));
  const { expiresAt, ...saved } = msg();
  await assertFails(setDoc(ref('m1'), { ...saved, content: 'changed' }));
  await assertSucceeds(setDoc(ref('m1'), { ...saved, createdAt: (await getDoc(ref('m1'))).data().createdAt }));
});

test('owner can delete their data', async () => {
  await assertSucceeds(setDoc(doc(alice(), 'users/alice/records/r1'), record('r1')));
  await assertSucceeds(deleteDoc(doc(alice(), 'users/alice/records/r1')));
});
