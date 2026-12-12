import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGcpApi } from '../gcp-api.js';

function makeApi({ verifyIdToken = async () => ({ uid: 'user-123' }), profile = null } = {}) {
  let profilePath;
  const profileRef = {
    get: async () => ({ exists: !!profile, data: () => profile }),
    set: async () => {}
  };
  let userDocId;
  const userRef = {
    collection(name) {
      assert.equal(name, 'profile');
      return { doc(id) {
        profilePath = `users/${userDocId}/profile/${id}`;
        return profileRef;
      } };
    }
  };
  const db = { collection(name) {
    assert.equal(name, 'users');
    return { doc(uid) {
      userDocId = uid;
      return userRef;
    } };
  } };
  const app = buildGcpApi({ db, verifyIdToken });
  return { app, getProfilePath: () => profilePath };
}

test('health endpoint is public', async t => {
  const { app } = makeApi();
  t.after(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok' });
});

test('protected API rejects missing and invalid tokens', async t => {
  const { app } = makeApi({ verifyIdToken: async () => { throw new Error('invalid'); } });
  t.after(() => app.close());
  const missing = await app.inject({ method: 'GET', url: '/v1/profile' });
  const invalid = await app.inject({ method: 'GET', url: '/v1/profile', headers: { authorization: 'Bearer invalid' } });
  assert.equal(missing.statusCode, 401);
  assert.equal(invalid.statusCode, 401);
});

test('profile lookup is scoped to the verified Firebase user', async t => {
  const { app, getProfilePath } = makeApi({ profile: { conditions: 'none' } });
  t.after(() => app.close());
  const response = await app.inject({ method: 'GET', url: '/v1/profile', headers: { authorization: 'Bearer valid' } });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { profile: { conditions: 'none' } });
  assert.equal(getProfilePath(), 'users/dXNlci0xMjM/profile/current');
});
