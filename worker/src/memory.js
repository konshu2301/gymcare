// RAG memory: the user's profile, logs, day scores and past chats as small text chunks in a Vectorize index.
// Each chat message retrieves only the relevant few, so the model's context stays free for what the user pastes in.
// Embeddings: Workers AI (bge-base, 768 dims). Every vector is tagged with a hashed per-profile scope; queries filter on it.
import * as C from './coach.js';

const MODEL = '@cf/baai/bge-base-en-v1.5';
const hex = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
export const scopeOf = async (uid, mid) => (await hex(uid + '/' + (mid || ''))).slice(0, 32);
const vid = async (scope, kind, id) => (await hex(scope + '|' + kind + '|' + id)).slice(0, 40);
const ready = env => !!(env.AI && env.MEM);

async function embed(env, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) out.push(...(await env.AI.run(MODEL, { text: texts.slice(i, i + 50) })).data);
  return out;
}

export async function upsert(env, scope, items) {
  if (!ready(env) || !items.length) return;
  // Free plan stores 5M dimensions (~6,500 vectors of 768) per account: past the cap only profile/score updates are kept, so the index never fills up
  try {
    const cap = Number(env.MEM_MAX_VECTORS ?? 6000), n = env.MEM.describe ? (await env.MEM.describe()).vectorCount : 0;
    if (n >= cap) { items = items.filter(i => i.kind === 'profile' || i.kind === 'score'); if (!items.length) return; }
  } catch { }
  const vecs = await embed(env, items.map(i => i.text));
  const rows = await Promise.all(items.map(async (it, k) => ({
    id: await vid(scope, it.kind, it.id), values: vecs[k],
    metadata: { scope, kind: it.kind, text: it.text.slice(0, 700), ...(it.date ? { date: it.date } : {}), ...(it.thread ? { thread: it.thread } : {}) }
  })));
  for (let i = 0; i < rows.length; i += 500) await env.MEM.upsert(rows.slice(i, i + 500));
}

export async function removeIds(env, scope, kind, ids) {
  if (!ready(env) || !ids?.length) return;
  const all = await Promise.all(ids.map(id => vid(scope, kind, id)));
  for (let i = 0; i < all.length; i += 500) await env.MEM.deleteByIds(all.slice(i, i + 500));
}

export async function retrieve(env, scope, query, topK = 10) {
  if (!ready(env)) return [];
  const min = Number(env.MEM_MIN_SCORE ?? 0.4);
  const [v] = await embed(env, [String(query).slice(0, 1500)]);
  const r = await env.MEM.query(v, { topK, filter: { scope }, returnMetadata: 'all' });
  return (r.matches || []).filter(m => m.score >= min).map(m => m.metadata);
}

// ---- what gets stored ----
export function recordItem(r) {
  const e = C.enrich(r), d = C.dateOf(r) || '', dur = r.dur ? C.dur(r.dur) : '';
  const text = r.type === 'sleep' ? `${d}: sleep ${e.time} to ${e.end_time}, ${dur}`
    : r.type === 'activity' ? `${d}: activity ${r.text || 'workout'}, ${e.time} to ${e.end_time}, ${dur}`
    : r.type === 'meals' ? `${d}: meal at ${e.time}: ${r.content || 'no description'}${r.calories ? `, ${r.calories} kcal` : ''}${r.protein ? `, ${r.protein} g protein` : ''}`
    : `${d}: water ${r.ml || 0} ml at ${e.time}`;
  return { kind: 'rec', id: r.id, date: C.startDate(r) || d, text };
}
export const scoreItem = s => ({ kind: 'score', id: s.date, date: s.date, text: `${s.date}: day health score ${s.score}/100. ${s.note || ''}` });
export const profileItem = p => ({ kind: 'profile', id: 'current', text: 'Profile: ' + [p.age != null && `age ${p.age}`, p.gender, p.weight_kg && `${p.weight_kg} kg`, p.height_cm && `${p.height_cm} cm`, p.bmi && `BMI ${p.bmi}`, p.conditions && `conditions: ${p.conditions}`, p.medical_history && `history: ${p.medical_history}`].filter(Boolean).join(', ') });
export const chatItem = (id, q, a, date, thread) => ({ kind: 'chat', id, date, thread, text: `${date || ''} user asked: ${String(q).replace(/\s+/g, ' ').slice(0, 250)} | coach answered: ${String(a).replace(/\s+/g, ' ').slice(0, 250)}` });

// first-time (or manual) indexing of what already exists; chats are indexed as they happen
export async function reindex(env, st, scope) {
  if (!ready(env)) return 0;
  const [p, rs, sc] = await Promise.all([st.profile.get(), st.records.list(), st.scores.list()]);
  const items = [...(p ? [profileItem(p)] : []), ...sc.slice(-60).map(scoreItem), ...rs.sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 250).map(recordItem)];
  await upsert(env, scope, items);
  await env.CONFIG?.put('mem:' + scope, '1');
  return items.length;
}
export const isIndexed = async (env, scope) => !env.CONFIG || !!(await env.CONFIG.get('mem:' + scope));
