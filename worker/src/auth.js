// Verifies a Firebase ID token with WebCrypto (RS256 against Google's public JWKs). No secrets needed.
const JWK_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let keys = new Map(), keysAt = 0;

async function loadKeys(force) {
  if (!force && keys.size && Date.now() - keysAt < 6 * 3600 * 1000) return;
  const r = await fetch(JWK_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!r.ok) throw new Error('keys ' + r.status);
  const next = new Map();
  for (const jwk of (await r.json()).keys || [])
    next.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
  keys = next; keysAt = Date.now();
}

const b64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const parse = s => JSON.parse(new TextDecoder().decode(b64(s)));
const cache = new Map();   // token -> { user, until }

export async function verifyFirebaseToken(projectId, token) {
  if (!projectId || typeof token !== 'string' || token.length < 100 || token.length > 4000) return null;
  const hit = cache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, claims;
  try { header = parse(parts[0]); claims = parse(parts[1]); } catch { return null; }
  if (header.alg !== 'RS256' || !header.kid) return null;
  try { await loadKeys(false); if (!keys.has(header.kid)) await loadKeys(true); }
  catch { if (!keys.size) return null; }
  const key = keys.get(header.kid);
  if (!key) return null;
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const now = Date.now() / 1000;
  if (claims.aud !== projectId || claims.iss !== 'https://securetoken.google.com/' + projectId) return null;
  if (!(claims.exp > now) || claims.iat > now + 300) return null;
  if (typeof claims.sub !== 'string' || !/^[A-Za-z0-9]{6,64}$/.test(claims.sub)) return null;
  const user = { uid: claims.sub, email: String(claims.email || ''), name: String(claims.name || '') };
  cache.set(token, { user, until: Math.min(claims.exp * 1000, Date.now() + 60000) });
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  return user;
}
