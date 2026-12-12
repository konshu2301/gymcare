// GymCare API on Cloudflare Workers: Firebase Auth -> Firestore (as the user) + LiteLLM through your tunnel.
// Static UI is served from ../public by the assets binding; only /api/* runs this code.
import { verifyFirebaseToken } from './auth.js';
import { createStore } from './store.js';
import { complete, stream, listModels, pickModel, modelWindow } from './llm.js';
import * as C from './coach.js';
import * as M from './memory.js';

const J = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const E = (status, error) => J({ error }, status);
const cookieOf = (req, name) => {
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
};

// GCP-style limiter (same as gcp-api.js: RATE_LIMIT_PER_MINUTE, default 120 per 1-minute window, 429 + Retry-After).
// Per-isolate counters are best effort; the optional RL binding (Workers Rate Limiting) makes the cap global.
const hits = new Map();
function retryAfter(uid, bucket, max) {
  const k = uid + bucket, now = Date.now(), h = hits.get(k);
  if (!h || h.until < now) { hits.set(k, { n: 1, until: now + 60000 }); if (hits.size > 5000) hits.clear(); return 0; }
  return ++h.n > max ? Math.ceil((h.until - now) / 1000) : 0;
}
const tooMany = secs => new Response(JSON.stringify({ error: 'too many requests, slow down' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(secs || 60), 'Cache-Control': 'no-store' } });
// routes that call the model outside chat (tips, day scoring): their own, smaller per-user limit
const aiLimited = (env, uid) => { const w = retryAfter(uid, 'ai', Number(env.AI_RATE_PER_MINUTE) || 6); return w ? tooMany(w) : null; };
const MAX_BODY = 64 * 1024, MAX_CHAT_BODY = 8 * 1024 * 1024;   // bytes; chat carries images and file text

const nameCache = new Map();   // uid+memberId -> { name, until }
const byTime = f => (a, b) => (a[f] || 0) - (b[f] || 0);
const caps = n => [...(/vision|llava|gemma-?3|\bvl\b|4o|claude|gemini|pixtral/i.test(n) ? ['vision'] : []), ...(/r1|qwen3|think|gpt-oss|deepseek|reason/i.test(n) ? ['thinking'] : [])];
const msgOut = m => ({ role: m.role, content: m.content, attachments: m.attachments, ts: m.createdAt });
const threadOut = t => ({ id: t.id, title: t.title, date: t.date, model: t.model, updatedAt: t.updatedAt });
const withUser = uid => r => ({ ...C.enrich(r), _id: 'u_' + uid + ':' + r.id, profileId: 'u_' + uid });

async function mapLimit(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

// ---------- day scoring: the model judges each changed date, code keeps it sane (max 20 dates per run: Worker subrequest limit) ----------
async function scoreRun(env, st, overrideModel, scope) {
  const [p, rs, old] = await Promise.all([st.profile.get(), st.records.list(), st.scores.list()]);
  if (!rs.length) return;
  const byDate = new Map();
  for (const r of rs) { const d = C.dateOf(r); if (d) (byDate.get(d) || byDate.set(d, []).get(d)).push(r); }
  const oldSig = new Map(old.map(x => [x.date, x.sig]));
  const model = overrideModel || env.SCORE_MODEL || await pickModel(env);
  const bits = [p?.age != null && `${p.age} years`, p?.gender, p?.weight_kg && `${p.weight_kg} kg`, p?.height_cm && `${p.height_cm} cm`, p?.bmi && `BMI ${p.bmi}`].filter(Boolean).join(', ') || 'not provided';
  const todo = [];
  for (const [date, list] of [...byDate].sort().reverse().slice(0, 31)) { const sig = await C.sigOf(list); if (oldSig.get(date) !== sig) todo.push([date, list, sig]); }
  const rows = await mapLimit(todo.slice(0, 20), 4, async ([date, list, sig]) => {
    const t = C.dayTotals(list), h = C.heuristicScore(t, p);
    let score = h, note = '';
    if (model) {
      try {
        const details = list.map(r => r.type === 'sleep' ? `Sleep: ${C.dur(r.dur || 0)}` : r.type === 'activity' ? `Activity: ${r.text || 'workout'} (${C.dur(r.dur || 0)})` : r.type === 'meals' ? `Meal: ${r.content || 'food'}${r.calories ? ` (${r.calories} kcal, ${r.protein || 0}g protein)` : ''}` : r.type === 'hydration' ? `Hydration: ${r.ml || 0}ml` : null).filter(Boolean).slice(0, 15).join('; ');
        const raw = await complete(env, {
          model, temperature: 0.2, max_tokens: 200, json: true,
          messages: [
            { role: 'system', content: 'You rate how healthy a logged day was on a 0-100 scale (100 = optimal, 0 = very unhealthy). Output JSON {"score": <integer 0-100>, "note": "<short explanation>"}. Use 0-100 (not 1-10). Judge the numbers and activities given. Good guidelines: 7-9 h sleep, 30+ min exercise/active movement, water ~35 ml/kg, balanced nutritious meals with protein. Consider sedentary work vs active workout, and respect medical conditions/injuries. Note is max 16 plain words naming key strength or fix.' },
            { role: 'user', content: `PROFILE: ${bits}${p?.conditions?.trim() ? '. Conditions: ' + p.conditions.trim() : ''}\nTOTALS for ${date}: sleep ${C.dur(t.sleep)}, activity ${C.dur(t.act)}, meals ${t.meals} (${t.kcal} kcal, ${t.prot} g protein), water ${t.ml} ml.\nTIMELINE ENTRIES: ${details || 'None'}` }
          ]
        });
        const m = raw.match(/\{[\s\S]*\}/), o = m ? JSON.parse(m[0]) : {};
        if (Number.isFinite(+o.score)) {
          let l = +o.score;
          if (l <= 10 && h >= 30) l *= 10;
          l = C.clamp(Math.round(l), 0, 100);
          score = Math.abs(l - h) > 40 ? Math.round((l + h) / 2) : Math.round(0.7 * l + 0.3 * h);
        }
        note = String(o.note || '').slice(0, 140);
      } catch (e) { console.error('[score]', date, e.message); }
    }
    return { date, score, sig, note: note || `Estimate based on logged sleep (${C.dur(t.sleep)}), activity (${C.dur(t.act)}), and hydration.` };
  });
  await st.scores.putMany(rows);
  if (scope) await M.upsert(env, scope, rows.map(M.scoreItem)).catch(e => console.error('[rag] scores', e.message));
}

async function autoTitle(env, st, thread, userMessage, model) {
  try {
    const t = thread.title || '';
    if (t && t !== 'New Conversation' && t !== 'Health & Fitness Coaching' && !t.startsWith('Daily Check-in ·') && !t.startsWith('Check-in:')) return;
    const raw = await complete(env, {
      model, temperature: 0.3, max_tokens: 20, timeout: 10000,
      messages: [{ role: 'system', content: 'Output a concise 3-5 word title summarizing the user question or topic. Plain text only, no quotes, no period.' }, { role: 'user', content: userMessage.slice(0, 250) }]
    });
    const title = raw.replace(/["'\n.]/g, '').trim().slice(0, 45);
    if (title.length >= 3 && !/error/i.test(title)) await st.threads.patch(thread.id, { title });
  } catch { }
}

async function chat(req, env, ctx, st, scope) {
  const b = await req.json().catch(() => ({}));
  const { message, model, think, images, files, clock, tz, viewDate, threadId: wanted, contextLength } = b;
  if (!message?.trim() || !model) return E(400, 'message and model required');

  let thread = wanted ? await st.threads.get(wanted) : null;
  if (!thread) {
    const id = wanted || crypto.randomUUID();
    thread = { id, title: C.isYmd(viewDate) ? `Daily Check-in \u00b7 ${viewDate}` : 'Health & Fitness Coaching', date: C.isYmd(viewDate) ? viewDate : null, model };
    await st.threads.create(thread);
  }

  // ---- API-style chat: the window (the model's limit, or the Engine setting if smaller) is mostly left for what the user sends ----
  // User info is not carried by a long history: the profile and today's logs are rebuilt for every message and the rest is retrieved (RAG) by relevance.
  const tok = t => Math.ceil(String(t || '').length / 3.5) + 4;   // rough estimate, on the safe side
  const win = Math.max(2048, Math.min(Number(contextLength) || 8192, (await modelWindow(env, model)) || Infinity));
  if (!(await M.isIndexed(env, scope).catch(() => true))) ctx.waitUntil(M.reindex(env, st, scope).catch(e => console.error('[rag] reindex', e.message)));

  const [p, recs, recent, rawHistory, mem] = await Promise.all([
    st.profile.get(), st.records.list(), st.scores.recent(7), st.messages.recent(thread.id, 30),
    M.retrieve(env, scope, message, 10).catch(e => { console.error('[rag] retrieve', e.message); return []; })
  ]);
  const logDate = C.isYmd(viewDate) ? viewDate : (thread.date || null);
  const dayRecs = logDate ? recs.filter(r => C.dateOf(r) === logDate) : recs;

  let content = message;
  const fileChars = files?.length ? Math.floor(win * 0.5 * 3.5 / files.length) : 0;   // pasted files may use up to half the window
  for (const f of files || []) content += `\n\n[File: ${f.name}]\n${String(f.text).slice(0, fileChars)}`;
  const attachments = [...(files || []).map(f => f.name), ...(images || []).map(() => 'image')];

  let rag = '', ragUsed = 0;
  for (const m of mem) {   // best match first; today's logs and this thread are already in the prompt
    if (m.kind === 'profile' || (m.kind === 'rec' && logDate && m.date === logDate) || (m.kind === 'chat' && m.thread === thread.id)) continue;
    const line = '- ' + m.text, t = tok(line);
    if (ragUsed + t > win * 0.12) break;
    rag += line + '\n'; ragUsed += t;
  }
  const ctxStr = C.buildContext(p, dayRecs.map(C.enrich), logDate, recent, thread);
  const system = C.systemPrompt(C.whenText(clock, tz)) + '\n\n' + ctxStr + (rag ? "\n\nRELEVANT HISTORY (retrieved from this user's earlier logs and chats, may be incomplete):\n" + rag.trimEnd() : '');

  const wantReply = think || files?.length || C.LONG_ASK.test(message) ? C.REPLY_MAX : Math.max(C.REPLY_DEFAULT, 1200);
  const fixed = tok(system) + tok(content) + (images?.length || 0) * 800;
  const reply = Math.max(256, Math.min(wantReply, Math.floor(win * 0.4), win - fixed - 200));
  const room = win - fixed - reply - 100;
  if (room < 0) return new Response(`This message and your logs are bigger than the model's context (${win} tokens). Shorten the message, or raise the context length in Engine settings.`, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Thread-Id': thread.id } });
  const histBudget = Math.min(Math.floor(win * 0.25), room);   // recent turns only, older ones come back through retrieval
  let used = 0; const keep = [];
  for (const m of rawHistory) {   // newest first
    const t = tok(m.content);
    if (used + t > histBudget) break;
    used += t; keep.unshift({ role: m.role, content: m.content });
  }
  const max_tokens = reply;
  const messages = [
    { role: 'system', content: system },
    ...keep,
    { role: 'user', content, ...(images?.length ? { images } : {}) }
  ];

  const { readable, writable } = new TransformStream();
  const w = writable.getWriter(), enc = new TextEncoder(), ac = new AbortController();
  const send = s => w.write(enc.encode(s)).catch(() => ac.abort());
  ctx.waitUntil((async () => {
    let full = '', failed = false, thinking = false;
    try {
      for await (const piece of stream(env, { model, messages, max_tokens, temperature: 0.4, signal: ac.signal, think: !!think })) {
        if (piece.think) { if (think) { if (!thinking) { await send('<think>'); thinking = true; } await send(piece.think); } continue; }
        if (thinking) { await send('</think>'); thinking = false; }
        full += piece.text; await send(piece.text);
      }
    } catch (e) { failed = true; if (!ac.signal.aborted) await send('\n[error: ' + e.message + ']'); }
    if (thinking) await send('</think>');
    await w.close().catch(() => { });
    if (!failed && full.trim()) {
      try {
        const now = new Date();
        const aid = crypto.randomUUID();
        await st.messages.add(thread.id, [
          { id: crypto.randomUUID(), role: 'user', content: message, attachments, createdAt: now },
          { id: aid, role: 'assistant', content: full, createdAt: new Date(now.getTime() + 1) }
        ]);
        await M.upsert(env, scope, [M.chatItem(aid, message, full, logDate || C.ymd(now), thread.id)]).catch(e => console.error('[rag] chat', e.message));
        await st.threads.patch(thread.id, { model });
        await autoTitle(env, st, thread, message, model);
      } catch (e) { console.error('[save chat]', e.message); }
    }
  })());
  return new Response(readable, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Thread-Id': thread.id, 'X-Content-Type-Options': 'nosniff' } });
}

async function route(req, env, ctx, user, token) {
  const url = new URL(req.url), path = url.pathname, m = req.method;
  const cfg = { projectId: env.FIREBASE_PROJECT_ID, token, uid: user.uid };
  const owner = createStore(cfg);
  // active family member: the gc_profile cookie (the UI sets it); unknown or deleted ids fall back to the account's own profile
  let mid = cookieOf(req, 'gc_profile'), activeName = '';
  if (!/^[\w-]{8,64}$/.test(mid)) mid = '';
  if (mid) {
    const ck = user.uid + mid, hit = nameCache.get(ck);
    let nm = hit && hit.until > Date.now() ? hit.name : undefined;
    if (nm === undefined) { nm = (await owner.members.get(mid))?.name ?? null; nameCache.set(ck, { name: nm, until: Date.now() + 60000 }); }
    if (nm === null) mid = ''; else activeName = nm;
  }
  const st = mid ? createStore({ ...cfg, member: mid }) : owner;
  const scope = await M.scopeOf(user.uid, mid);
  const body = async () => (m === 'GET' || m === 'DELETE') ? {} : await req.json().catch(() => ({}));
  let mt;

  // ---------- family members: extra profiles under this account ----------
  if (m === 'GET' && path === '/api/members') {
    const list = (await owner.members.list()).sort(byTime('createdAt'));
    return J({ members: list.map(x => ({ id: x.id, name: x.name })), active: mid, max: Number(env.MAX_MEMBERS) || 8 });
  }
  if (m === 'POST' && path === '/api/members') {
    const name = String((await body()).name || '').trim().slice(0, 40);
    if (!name) return E(400, 'name required');
    const cur = await owner.members.list();
    if (cur.length >= (Number(env.MAX_MEMBERS) || 8)) return E(429, 'family limit reached');
    if (cur.some(x => String(x.name).toLowerCase() === name.toLowerCase())) return E(409, 'name taken');
    const id = crypto.randomUUID();
    await owner.members.create({ id, name });
    return J({ ok: true, member: { id, name } });
  }
  if ((mt = path.match(/^\/api\/members\/([\w-]{8,64})$/))) {
    const id = mt[1];
    if (m === 'PUT') {
      const name = String((await body()).name || '').trim().slice(0, 40);
      if (!name) return E(400, 'name required');
      if (!(await owner.members.get(id))) return E(404, 'not found');
      await owner.members.rename(id, name); nameCache.delete(user.uid + id);
      return J({ ok: true });
    }
    if (m === 'DELETE') {
      if (!(await owner.members.get(id))) return E(404, 'not found');
      const gone = await createStore({ ...cfg, member: id }).purge();
      ctx.waitUntil((async () => {   // the member's vectors go with their data
        const sc = await M.scopeOf(user.uid, id);
        await M.removeIds(env, sc, 'rec', gone.records); await M.removeIds(env, sc, 'score', gone.scores);
        await M.removeIds(env, sc, 'chat', gone.messages); await M.removeIds(env, sc, 'profile', ['current']);
      })().catch(e => console.error('[rag] purge', e.message)));
      await owner.members.removeDoc(id); nameCache.delete(user.uid + id);
      return J({ ok: true });
    }
  }

  if (m === 'GET' && path === '/api/state') {
    const [profile, recs, ths, models] = await Promise.all([st.profile.get(), st.records.list(), st.threads.list(), listModels(env)]);
    ths.sort((a, b) => b.updatedAt - a.updatedAt);
    const msgs = ths[0] ? (await st.messages.list(ths[0].id)).sort(byTime('createdAt')).map(msgOut) : [];
    const { id: _p, ...prof } = profile || {};
    return J({ profile: profile ? { _id: 'u_' + user.uid, ...prof } : null, records: recs.map(withUser(user.uid)), threads: ths.map(threadOut), activeThreadId: ths[0]?.id || null, messages: msgs, models: models.map(name => ({ name, caps: caps(name), size: '', ctx: 0 })) });
  }
  if (m === 'PUT' && path === '/api/profile') {
    const p = C.pick(await body(), ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history']);
    for (const k of ['conditions', 'medical_history']) if (typeof p[k] === 'string') p[k] = p[k].trim();
    if (!Object.values(p).some(v => v !== null && v !== undefined && v !== '')) return J({ ok: true, skipped: true });
    p.bmi = p.weight_kg && p.height_cm ? Math.round(p.weight_kg / (p.height_cm / 100) ** 2 * 10) / 10 : null;
    await st.profile.set(p);
    ctx.waitUntil((async () => { const pr = await st.profile.get(); if (pr) await M.upsert(env, scope, [M.profileItem(pr)]); })().catch(e => console.error('[rag] profile', e.message)));
    return J({ ok: true });
  }
  if (m === 'POST' && path === '/api/records') {
    const b = await body();
    if (!b.id || !['sleep', 'activity', 'meals', 'hydration'].includes(b.type)) return E(400, 'bad record');
    const r = C.enrich(C.pick(b, ['id', 'type', 'start', 'at', 'dur', 'text', 'content', 'calories', 'protein', 'ml']));
    r.date = C.isYmd(b.date) ? b.date : C.ymd(new Date());
    if (await st.records.count() >= (Number(env.MAX_RECORDS_PER_USER) || 10000)) return E(429, 'record limit reached');
    await st.records.put(r);
    ctx.waitUntil(M.upsert(env, scope, [M.recordItem(r)]).catch(e => console.error('[rag] record', e.message)));
    return J({ ok: true });
  }
  if ((mt = path.match(/^\/api\/records\/([\w-]{1,100})$/)) && m === 'DELETE') { await st.records.del(mt[1]); ctx.waitUntil(M.removeIds(env, scope, 'rec', [mt[1]]).catch(() => { })); return J({ ok: true }); }

  if (m === 'GET' && path === '/api/days') {
    const [rs, sc, p] = await Promise.all([st.records.list(), st.scores.list(), st.profile.get()]);
    const byDate = new Map();
    for (const r of rs) { const d = C.dateOf(r); if (d) (byDate.get(d) || byDate.set(d, []).get(d)).push(r); }
    const saved = new Map(sc.map(x => [x.date, x])), scores = {};
    for (const [d, list] of byDate) {
      const x = saved.get(d);
      scores[d] = x && x.sig === await C.sigOf(list) ? { score: x.score, note: x.note } : { score: C.heuristicScore(C.dayTotals(list), p), note: 'quick estimate from the numbers, the model is still scoring', pending: true };
    }
    return J({ dates: [...byDate.keys()].sort(), scores });
  }

  // accounts are permanent: there are no guest sessions to save or purge
  if (m === 'GET' && path === '/api/session') {
    const [p, recs, ths] = await Promise.all([st.profile.get(), st.records.list(), st.threads.list()]);
    const hasProfile = !!p && ['age', 'gender', 'weight_kg', 'height_cm', 'conditions', 'medical_history'].some(k => p[k] != null && String(p[k]).trim() !== '');
    return J({ saved: true, name: activeName || user.name || user.email || 'Account', hasChat: ths.length > 0, hasData: hasProfile || recs.length > 0 || ths.length > 0 });
  }
  if (m === 'POST' && (path === '/api/session/save' || path === '/api/session/model')) return J({ ok: true });
  if (m === 'POST' && path === '/api/session/close') {
    if (url.searchParams.get('score') === '0') return J({ ok: true, scoring: false });
    { const lim = aiLimited(env, user.uid); if (lim) return lim; }
    const run = scoreRun(env, st, null, scope).catch(e => console.error('day scoring failed:', e.message));
    if (url.searchParams.get('bg')) { ctx.waitUntil(run); return J({ ok: true, scoring: true }); }
    await Promise.race([run, new Promise(r => setTimeout(r, 45000))]);
    return J({ ok: true });
  }
  if (m === 'POST' && path === '/api/session/score') {
    { const lim = aiLimited(env, user.uid); if (lim) return lim; }
    const model = (await body()).model;
    await Promise.race([scoreRun(env, st, typeof model === 'string' ? model.trim() : null, scope).catch(e => console.error('day scoring failed:', e.message)), new Promise(r => setTimeout(r, 45000))]);
    return J({ ok: true });
  }
  if (m === 'GET' && path === '/api/profiles') {
    const ths = await st.threads.list();
    return J({ profiles: [{ id: 'u_' + user.uid, name: user.name || user.email || 'Account', hasChat: ths.length > 0 }] });
  }

  if (m === 'GET' && path === '/api/threads') {
    const list = (await st.threads.list()).sort((a, b) => b.updatedAt - a.updatedAt);
    const info = new Map(await Promise.all(list.slice(0, 20).map(async t => [t.id, await st.messages.recent(t.id, 5)])));   // count is capped at 5 to stay inside Firestore read quota
    return J({ threads: list.map(t => { const ms = (info.get(t.id) || []).sort(byTime('createdAt')); return { ...threadOut(t), title: t.title || 'Untitled Chat', messageCount: ms.length, preview: (ms.at(-1)?.content || '').slice(0, 60) }; }) });
  }
  if (m === 'POST' && path === '/api/threads') {
    const b = await body(), id = crypto.randomUUID();
    const t = { id, title: String(b.title || '').trim().slice(0, 60) || 'New Conversation', date: C.isYmd(b.date) ? b.date : null, model: typeof b.model === 'string' ? b.model.trim() : null };
    await st.threads.create(t);
    return J({ ok: true, thread: t });
  }
  if ((mt = path.match(/^\/api\/threads\/([\w-]{1,100})$/))) {
    if (m === 'GET') {
      const t = await st.threads.get(mt[1]);
      if (!t) return E(404, 'thread not found');
      return J({ thread: threadOut(t), messages: (await st.messages.list(t.id)).sort(byTime('createdAt')).map(msgOut) });
    }
    if (m === 'DELETE') { const ids = await st.threads.remove(mt[1]); ctx.waitUntil(M.removeIds(env, scope, 'chat', ids).catch(() => { })); return J({ ok: true }); }
  }

  if (m === 'POST' && path === '/api/tip') {
    { const lim = aiLimited(env, user.uid); if (lim) return lim; }
    const { profile, topic } = await body();
    if (!profile) return J({ tip: null });
    try {
      const model = env.TIP_MODEL || await pickModel(env);
      if (!model) return J({ tip: null });
      const sys = `You are an expert biometrics coach. Give one direct, creative health tip for this person.\nTopic: ${C.TOPIC_PROMPTS[topic] || C.TOPIC_PROMPTS.water}\nRules:\n- Directly comment on their biometrics (BMI, water target, good vs bad foods, or universal health facts).\n- Be creative, direct, and actionable. Never repeat generic formulas.\n- Do not write preambles like "Here is a tip" or "Tip:". Start immediately with the recommendation.\n- Exactly 1 or 2 concise sentences, under 24 words total. Plain text only, no quotes.`;
      const tip = await complete(env, { model, temperature: 0.85, max_tokens: 55, messages: [{ role: 'system', content: sys }, { role: 'user', content: `User biometrics: ${String(profile).slice(0, 600)}\nCreative ${topic || 'biometric'} tip:` }] });
      return J({ tip: tip || null, model });
    } catch { return J({ tip: null }); }
  }

  if (m === 'POST' && path === '/api/memory/reindex') {
    { const lim = aiLimited(env, user.uid); if (lim) return lim; }
    return J({ ok: true, indexed: await M.reindex(env, st, scope) });
  }

  if (m === 'POST' && path === '/api/chat') {
    const w = retryAfter(user.uid, 'llm', Number(env.CHAT_RATE_PER_MINUTE) || 30);
    if (w) return tooMany(w);
    return chat(req, env, ctx, st, scope);
  }

  // voice (Whisper/Kokoro) is local-only and not part of the Worker
  if (path === '/api/tts/voices') return J({ voices: [], default: null });
  if (path === '/api/transcribe' || path === '/api/tts') return E(501, 'voice is not available in the cloud version');
  return E(404, 'not found');
}

// every API response (JSON, text, streams) carries these; the body is passed through untouched so streaming still works
const SEC = { 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cross-Origin-Resource-Policy': 'same-origin' };
const secure = res => { const h = new Headers(res.headers); for (const k in SEC) h.set(k, SEC[k]); return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h }); };

export default {
  async fetch(req, env, ctx) { return secure(await handle(req, env, ctx)); }
};

const handle = async (req, env, ctx) => {
  {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
    const origin = req.headers.get('origin');
    if (req.method !== 'GET' && origin && origin !== url.origin) return E(403, 'forbidden origin');   // cookie-auth CSRF guard
    if (!env.LITELLM_API_KEY || !env.FIREBASE_PROJECT_ID) return E(500, 'server not configured');
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || cookieOf(req, 'gc_user');
    const user = await verifyFirebaseToken(env.FIREBASE_PROJECT_ID, token);
    if (!user) return E(401, 'sign in required');
    const max = Number(env.RATE_LIMIT_PER_MINUTE) || 120;
    const w = retryAfter(user.uid, 'all', max);
    if (w) return tooMany(w);
    if (env.RL && !(await env.RL.limit({ key: user.uid })).success) return tooMany(60);
    const len = Number(req.headers.get('content-length') || 0);
    if (len > (url.pathname === '/api/chat' ? MAX_CHAT_BODY : MAX_BODY)) return E(413, 'request too large');
    try { return await route(req, env, ctx, user, token); }
    catch (e) { console.error(e); return E(e.status || 500, e.status ? e.message : 'server error'); }
  }
};
