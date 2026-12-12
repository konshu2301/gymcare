// Desktop (Electron main process) Google sign-in: OAuth 2.0 loopback + PKCE in the system browser,
// then Firebase Auth signInWithIdp. Runs only in the main process; the page never sees any token.
import { app, shell, safeStorage, session } from 'electron';
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function readEnv() {
  const out = {};
  try {
    for (const line of readFileSync(join(here, 'firebase', '.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch { /* handled by configured() */ }
  return out;
}
const ENV = readEnv();
const CLIENT_ID = process.env.CLIENT_ID || ENV.CLIENT_ID || '';
const CLIENT_SECRET = process.env.CLIENT_SECRET || ENV.CLIENT_SECRET || '';   // a desktop-app secret is not confidential by Google's design
const API_KEY = (() => { try { return JSON.parse(readFileSync(join(here, 'firebase', 'firebase-web-config.json'), 'utf8')).apiKey || ''; } catch { return ''; } })();

export const configured = () => !!(CLIENT_ID && CLIENT_SECRET && API_KEY);

const st = { idToken: '', refreshToken: '', expiresAt: 0, user: null };
let busy = false, timer = null;

async function postJson(url, body, asForm) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': asForm ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: asForm ? new URLSearchParams(body).toString() : JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error?.message || j.error_description || j.error || ('HTTP ' + r.status)), { raw: j });
  return j;
}

// ---------- remember me: only the refresh token, encrypted with the OS keyring ----------
const storePath = () => join(app.getPath('userData'), 'auth.bin');
const canStore = () => {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text');   // no real keyring: do not persist
  } catch { return false; }
};
function persist() { if (canStore() && st.refreshToken) try { writeFileSync(storePath(), safeStorage.encryptString(st.refreshToken), { mode: 0o600 }); } catch { } }
function loadStored() { try { return canStore() && existsSync(storePath()) ? safeStorage.decryptString(readFileSync(storePath())) : ''; } catch { return ''; } }

function setFromFirebase(j) {
  st.idToken = j.idToken || j.id_token;
  st.refreshToken = j.refreshToken || j.refresh_token;
  st.expiresAt = Date.now() + (+(j.expiresIn || j.expires_in) || 3600) * 1000;
  st.user = { uid: j.localId || j.user_id || st.user?.uid, email: j.email || st.user?.email || '', name: j.displayName || st.user?.name || '' };
  persist();
}

async function refreshNow() {
  if (!st.refreshToken) throw new Error('no refresh token');
  const j = await postJson('https://securetoken.googleapis.com/v1/token?key=' + API_KEY, { grant_type: 'refresh_token', refresh_token: st.refreshToken }, true);
  setFromFirebase(j);
}

// ---------- interactive sign-in ----------
const b64u = b => Buffer.from(b).toString('base64url');

function waitForCode(srv, state) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { srv.close(); reject(new Error('Sign-in timed out. Please try again.')); }, 5 * 60 * 1000);
    srv.on('request', (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/') { res.writeHead(404).end(); return; }
      const done = (ok, msg) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><meta charset=utf-8><title>GymCare</title><body style="font:16px system-ui;background:#000;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><div>' + msg + '</div>');
        clearTimeout(t); srv.close(); ok ? resolve(u.searchParams.get('code')) : reject(new Error(msg));
      };
      if (u.searchParams.get('state') !== state) return done(false, 'Sign-in was rejected (state mismatch).');
      if (u.searchParams.get('error')) return done(false, 'Google sign-in was cancelled or denied.');
      if (!u.searchParams.get('code')) return done(false, 'No sign-in code received.');
      done(true, 'Signed in. You can close this tab and return to GymCare.');
    });
  });
}

export async function signIn() {
  if (!configured()) throw new Error('Sign-in is not configured: firebase/.env needs CLIENT_ID and CLIENT_SECRET, and firebase/firebase-web-config.json must exist.');
  if (busy) throw new Error('Sign-in is already in progress.');
  busy = true;
  const srv = http.createServer();
  try {
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const redirect = 'http://127.0.0.1:' + srv.address().port;
    const verifier = b64u(randomBytes(48)), state = b64u(randomBytes(16));
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: CLIENT_ID, redirect_uri: redirect, response_type: 'code', scope: 'openid email profile',
      code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
      state, prompt: 'select_account'
    });
    const wait = waitForCode(srv, state);
    await shell.openExternal(url);
    const code = await wait;
    const tok = await postJson('https://oauth2.googleapis.com/token', {
      code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier
    }, true);
    let fb;
    try {
      fb = await postJson('https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=' + API_KEY, {
        postBody: 'id_token=' + encodeURIComponent(tok.id_token) + '&providerId=google.com',
        requestUri: 'http://localhost', returnIdpCredential: true, returnSecureToken: true
      });
    } catch (e) {
      if (/INVALID_IDP_RESPONSE|audience|OPERATION_NOT_ALLOWED|CONFIGURATION_NOT_FOUND/i.test(e.message))
        throw new Error('Firebase rejected the Google login (' + e.message.split(':')[0].trim() + '). In Firebase console > Authentication > Sign-in method > Google, enable it and add this Desktop client ID under "Safelist client IDs from external projects".');
      throw e;
    }
    setFromFirebase(fb);
    return st.user;
  } finally { busy = false; try { srv.close(); } catch { } }
}

// ---------- silent sign-in on launch, cookie for the local server, auto refresh ----------
export async function restore() {
  if (!configured()) return null;
  const rt = loadStored();
  if (!rt) return null;
  st.refreshToken = rt;
  try { await refreshNow(); return st.user; } catch { signOutLocal(); return null; }
}

export async function applyCookie(origin) {
  if (!st.idToken) return;
  await session.defaultSession.cookies.set({ url: origin, name: 'gc_user', value: st.idToken, httpOnly: true, sameSite: 'strict', secure: origin.startsWith('https:') });
}

// keep the cookie fresh (ID tokens last 1 h); onLost fires if the account can no longer be refreshed
export function watch(origin, onLost) {
  clearTimeout(timer);
  const tick = async () => {
    try { await refreshNow(); await applyCookie(origin); }
    catch (e) { if (/TOKEN_EXPIRED|USER_DISABLED|USER_NOT_FOUND|INVALID_REFRESH_TOKEN|no refresh token/.test(e.message)) return onLost(); }
    timer = setTimeout(tick, Math.max(60000, st.expiresAt - Date.now() - 5 * 60 * 1000));
  };
  timer = setTimeout(tick, Math.max(60000, st.expiresAt - Date.now() - 5 * 60 * 1000));
}

function signOutLocal() {
  clearTimeout(timer);
  st.idToken = st.refreshToken = ''; st.expiresAt = 0; st.user = null;
  try { if (existsSync(storePath())) unlinkSync(storePath()); } catch { }
}
export async function signOut(origin) {
  signOutLocal();
  try { await session.defaultSession.cookies.remove(origin, 'gc_user'); } catch { }
}
export const currentUser = () => st.user;
