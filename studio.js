// GymAI Studio: server side.
// Adds /studio (dashboard) and /studio/api/* to the GymCare Fastify app, and owns the
// separate metrics database (default name: gymcare_metrics).
//
//   import { registerStudio } from './studio.js';
//   const studio = await registerStudio(app, { mongo, OLLAMA, here });
//
// Collections in the metrics DB:
//   llm_calls         one row per model call (numbers only, never text)
//   guardrail_events  one row per guardrail check
//   presets           saved tuning configs; at most one has active:true and is used by the app chat
//
// Privacy rule: nothing here stores prompts, replies, health values, audio or images.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// ───────────── tunable options: single source of truth, sent to the UI ─────────────
// def = Ollama's usual default (shown as a hint; an option is only sent when its override box is ticked)
export const OPTION_SPEC = [
  { key: 'temperature', group: 'Sampling', label: 'Temperature', type: 'range', min: 0, max: 2, step: 0.05, def: 0.8, help: 'Randomness. Low = focused and repeatable, high = creative.' },
  { key: 'top_k', group: 'Sampling', label: 'Top-K', type: 'int', min: 0, max: 200, step: 1, def: 40, help: 'Only sample from the K most likely tokens. 0 disables.' },
  { key: 'top_p', group: 'Sampling', label: 'Top-P', type: 'range', min: 0, max: 1, step: 0.01, def: 0.9, help: 'Nucleus sampling: smallest set of tokens whose probabilities add to P.' },
  { key: 'min_p', group: 'Sampling', label: 'Min-P', type: 'range', min: 0, max: 1, step: 0.01, def: 0, help: 'Drop tokens less likely than P times the best token.' },
  { key: 'typical_p', group: 'Sampling', label: 'Typical-P', type: 'range', min: 0, max: 1, step: 0.01, def: 1, help: 'Locally typical sampling. 1 disables.' },
  { key: 'seed', group: 'Sampling', label: 'Seed', type: 'int', min: 0, max: 2147483647, step: 1, def: 0, help: 'Fixed seed + temperature 0 gives repeatable output.' },

  { key: 'repeat_penalty', group: 'Penalties', label: 'Repeat penalty', type: 'range', min: 0.5, max: 2, step: 0.01, def: 1.1, help: 'Above 1 discourages repeating recent tokens.' },
  { key: 'repeat_last_n', group: 'Penalties', label: 'Repeat window', type: 'int', min: -1, max: 8192, step: 1, def: 64, help: 'How many recent tokens the repeat penalty looks at. 0 off, -1 = whole context.' },
  { key: 'presence_penalty', group: 'Penalties', label: 'Presence penalty', type: 'range', min: -2, max: 2, step: 0.05, def: 0, help: 'Penalise any token that has already appeared.' },
  { key: 'frequency_penalty', group: 'Penalties', label: 'Frequency penalty', type: 'range', min: -2, max: 2, step: 0.05, def: 0, help: 'Penalise tokens in proportion to how often they appeared.' },
  { key: 'penalize_newline', group: 'Penalties', label: 'Penalise newlines', type: 'bool', def: true, help: 'Apply the repeat penalty to newline tokens too.' },

  { key: 'mirostat', group: 'Mirostat', label: 'Mirostat mode', type: 'int', min: 0, max: 2, step: 1, def: 0, help: '0 off, 1 Mirostat, 2 Mirostat 2.0. Replaces top-k/top-p style sampling.' },
  { key: 'mirostat_tau', group: 'Mirostat', label: 'Mirostat tau', type: 'range', min: 0, max: 10, step: 0.1, def: 5, help: 'Target surprise. Lower = more focused text.' },
  { key: 'mirostat_eta', group: 'Mirostat', label: 'Mirostat eta', type: 'range', min: 0, max: 1, step: 0.01, def: 0.1, help: 'Learning rate of the feedback loop.' },

  { key: 'num_ctx', group: 'Length & context', label: 'Context window', type: 'int', min: 512, max: 262144, step: 512, def: 4096, help: 'Tokens of prompt + reply the model can hold. Bigger = more memory and slower.' },
  { key: 'num_predict', group: 'Length & context', label: 'Max reply tokens', type: 'int', min: -2, max: 32768, step: 16, def: -1, help: 'Hard limit on reply length. -1 unlimited, -2 fill context.' },
  { key: 'num_keep', group: 'Length & context', label: 'Keep first N tokens', type: 'int', min: 0, max: 4096, step: 1, def: 4, help: 'Tokens from the start of the prompt that are never dropped when context fills.' },
  { key: 'stop', group: 'Length & context', label: 'Stop sequences', type: 'list', def: [], help: 'Generation ends when any of these appear. Up to 8.' },

  { key: 'num_batch', group: 'Runtime', label: 'Batch size', type: 'int', min: 1, max: 4096, step: 1, def: 512, help: 'Prompt tokens processed per step. Affects speed and VRAM.' },
  { key: 'num_gpu', group: 'Runtime', label: 'GPU layers', type: 'int', min: -1, max: 999, step: 1, def: -1, help: 'Layers offloaded to GPU. -1 auto, 0 CPU only.' },
  { key: 'num_thread', group: 'Runtime', label: 'CPU threads', type: 'int', min: 0, max: 256, step: 1, def: 0, help: '0 = let Ollama decide.' },
  { key: 'use_mmap', group: 'Runtime', label: 'Memory-map weights', type: 'bool', def: true, help: 'Load weights lazily from disk.' }
];
const SPEC = Object.fromEntries(OPTION_SPEC.map(s => [s.key, s]));

export function sanitizeOptions(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  for (const [k, v] of Object.entries(o)) {
    const s = SPEC[k];
    if (!s || v === null || v === undefined) continue;
    if (s.type === 'bool') { out[k] = !!v; continue; }
    if (s.type === 'list') {
      const arr = (Array.isArray(v) ? v : []).map(x => String(x).slice(0, 40)).filter(Boolean).slice(0, 8);
      if (arr.length) out[k] = arr;
      continue;
    }
    let n = +v;
    if (!Number.isFinite(n)) continue;
    n = Math.max(s.min, Math.min(s.max, n));
    out[k] = s.type === 'int' ? Math.round(n) : n;
  }
  return out;
}

const KEEP_ALIVE_RE = /^(-1|0|\d+(\.\d+)?(ms|s|m|h)?)$/;
const cleanKeepAlive = v => (typeof v === 'string' && KEEP_ALIVE_RE.test(v.trim())) ? v.trim() : null;
const cleanFormat = v => v === 'json' ? 'json' : (v && typeof v === 'object' ? v : null);
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const round = (n, d = 1) => Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null;

// Ollama's final chunk (or whole non-stream reply) → our metric numbers. Durations come in nanoseconds.
export function statsFromFinal(f, { startedAt, ttftMs, numCtx } = {}) {
  f = f || {};
  const ms = ns => (Number.isFinite(+ns) && +ns > 0) ? +ns / 1e6 : null;
  const pt = Number.isFinite(+f.prompt_eval_count) ? +f.prompt_eval_count : null;
  const ct = Number.isFinite(+f.eval_count) ? +f.eval_count : null;
  const evalS = ms(f.eval_duration), promptS = ms(f.prompt_eval_duration);
  const total = ms(f.total_duration) ?? (startedAt ? Date.now() - startedAt : null);
  return {
    promptTokens: pt,
    completionTokens: ct,
    totalDurationMs: round(total, 0),
    loadMs: round(ms(f.load_duration), 0),
    ttftMs: round(ttftMs, 0),
    tokensPerSec: ct && evalS ? round(ct / (evalS / 1000), 1) : null,
    promptTokensPerSec: pt && promptS ? round(pt / (promptS / 1000), 1) : null,
    contextUtilizationPct: numCtx && (pt != null || ct != null) ? round(((pt || 0) + (ct || 0)) / numCtx * 100, 1) : null
  };
}

export async function registerStudio(app, { mongo, OLLAMA, here, port = +process.env.PORT || 3000 }) {
  const mdb = mongo.db(process.env.METRICS_DB || 'gymcare_metrics');
  const calls = mdb.collection('llm_calls'), guards = mdb.collection('guardrail_events'), presets = mdb.collection('presets');
  const TTL_DAYS = +process.env.METRICS_TTL_DAYS || 90;
  const JSONH = { 'Content-Type': 'application/json' };

  await calls.createIndex({ at: -1 });
  await calls.createIndex({ model: 1, purpose: 1, at: -1 });
  await calls.createIndex({ runId: 1 }, { partialFilterExpression: { runId: { $type: 'string' } } });
  await calls.createIndex({ at: 1 }, { expireAfterSeconds: TTL_DAYS * 86400, name: 'ttl_at' });
  await guards.createIndex({ at: -1 });
  await guards.createIndex({ at: 1 }, { expireAfterSeconds: TTL_DAYS * 86400, name: 'ttl_at' });
  await presets.createIndex({ active: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_active' });

  // ───────────── helpers the main app calls ─────────────
  function recordLlmCall({ purpose, model, startedAt, ttftMs = null, final = null, success = true, error = null, numCtx = null, think = null, temperature = null, presetId = null, runId = null }) {
    const doc = {
      at: new Date(), type: 'llm', model: String(model || 'unknown'), purpose: purpose || 'chat', success: !!success,
      ...statsFromFinal(final, { startedAt, ttftMs, numCtx }),
      numCtx: numCtx ?? null, think: typeof think === 'boolean' ? think : null, temperature: temperature ?? null
    };
    if (error) doc.error = String(error).slice(0, 200);
    if (presetId) doc.presetId = presetId;
    if (runId) doc.runId = String(runId).slice(0, 64);
    calls.insertOne(doc).catch(e => console.warn('[studio] metrics insert failed:', e.message));   // fire and forget, never slows a reply
  }
  function recordGuardrail({ verdict, jailbreakRisk, medicalSafetyScore, biometricAdherenceScore, findingsCount }) {
    guards.insertOne({ at: new Date(), type: 'guardrail', verdict, jailbreakRisk, medicalSafetyScore, biometricAdherenceScore, findingsCount: findingsCount || 0 })
      .catch(e => console.warn('[studio] guardrail insert failed:', e.message));
  }

  // active preset cache (read once, refreshed on every change)
  let active = null;
  const refreshActive = async () => { active = await presets.findOne({ active: true }); };
  await refreshActive();
  const preset = () => active;

  // merge the active preset into what /api/chat is about to send to Ollama.
  // Preset wins over app defaults for every option it sets; with no active preset nothing changes.
  function applyToChat({ system, options, think, keepAlive }) {
    const p = active;
    if (!p) return { system, options, think, keepAlive, presetId: null };
    const sys = p.system_extra ? (p.system_mode === 'replace' ? p.system_extra : system + '\n\n' + p.system_extra) : system;
    return {
      system: sys,
      options: { ...options, ...sanitizeOptions(p.options) },
      think: typeof p.think === 'boolean' ? p.think : think,
      keepAlive: p.keep_alive || keepAlive,
      presetId: p._id,
      format: p.format || undefined
    };
  }

  // ───────────── routes ─────────────
  await app.register(async inst => {
    // loopback only: reject cross-site pages and DNS-rebinding hosts (the app's CORS plugin is permissive)
    inst.addHook('onRequest', async (req, reply) => {
      const host = String(req.headers.host || '');
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return reply.code(403).send({ error: 'bad host' });
      const o = req.headers.origin;
      if (o && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o)) return reply.code(403).send({ error: 'bad origin' });
      if (req.method !== 'GET' && req.headers['sec-fetch-site'] === 'cross-site') return reply.code(403).send({ error: 'cross-site blocked' });
    });

    const page = join(here, 'public', 'studio.html');
    inst.get('/', (req, reply) => existsSync(page) ? reply.type('text/html').send(readFileSync(page)) : reply.code(404).send('studio.html missing in /public'));

    const ollama = async (path, body, method = 'POST') => {
      const r = await fetch(OLLAMA + path, { method, headers: JSONH, body: body ? JSON.stringify(body) : undefined });
      if (!r.ok) throw new Error((await r.text().catch(() => '')).slice(0, 300) || `Ollama ${r.status}`);
      return r;
    };
    const fail = (reply, e, code = 502) => reply.code(code).send({ error: e.message || String(e) });

    inst.get('/api/spec', async () => ({ options: OPTION_SPEC }));

    inst.get('/api/info', async () => {
      const [version, nCalls, nGuards, nPresets] = await Promise.all([
        fetch(OLLAMA + '/api/version').then(r => r.json()).then(j => j.version).catch(() => null),
        calls.estimatedDocumentCount(), guards.estimatedDocumentCount(), presets.estimatedDocumentCount()
      ]);
      return {
        ollama: OLLAMA, ollamaVersion: version, ollamaUp: !!version,
        appDb: process.env.MONGO_DB || 'gymcare', metricsDb: mdb.databaseName, ttlDays: TTL_DAYS,
        counts: { llm_calls: nCalls, guardrail_events: nGuards, presets: nPresets },
        activePresetId: active?._id || null
      };
    });

    // ----- models -----
    inst.get('/api/models', async (req, reply) => {
      try {
        const tags = await (await ollama('/api/tags', null, 'GET')).json();
        const rows = await Promise.all((tags.models || []).map(async m => {
          const j = await ollama('/api/show', { model: m.name }).then(r => r.json()).catch(() => ({}));
          const mi = j.model_info || {}, ck = Object.keys(mi).find(k => k.endsWith('.context_length'));
          return {
            name: m.name, size: m.size, modified: m.modified_at,
            params: j.details?.parameter_size || m.details?.parameter_size || '', quant: j.details?.quantization_level || m.details?.quantization_level || '',
            family: j.details?.family || m.details?.family || '', caps: j.capabilities || [], ctx: ck ? +mi[ck] || 0 : 0
          };
        }));
        return { models: rows };
      } catch (e) { return fail(reply, e); }
    });
    inst.get('/api/models/show', async (req, reply) => {
      try {
        const j = await (await ollama('/api/show', { model: String(req.query.name || '') })).json();
        return { modelfile: j.modelfile || '', parameters: j.parameters || '', template: j.template || '', system: j.system || '', details: j.details || {}, caps: j.capabilities || [] };
      } catch (e) { return fail(reply, e); }
    });
    inst.get('/api/ps', async (req, reply) => {
      try { return await (await ollama('/api/ps', null, 'GET')).json(); } catch (e) { return fail(reply, e); }
    });
    inst.post('/api/unload', async (req, reply) => {
      try { await ollama('/api/generate', { model: String(req.body?.model || ''), keep_alive: 0 }); return { ok: true }; } catch (e) { return fail(reply, e); }
    });
    inst.post('/api/delete', async (req, reply) => {
      try { await ollama('/api/delete', { model: String(req.body?.model || '') }, 'DELETE'); return { ok: true }; } catch (e) { return fail(reply, e); }
    });
    inst.post('/api/copy', async (req, reply) => {
      const { source, destination } = req.body || {};
      if (!source || !destination) return reply.code(400).send({ error: 'source and destination required' });
      try { await ollama('/api/copy', { source, destination }); return { ok: true }; } catch (e) { return fail(reply, e); }
    });

    // streaming passthrough for pull and create: one JSON line per progress event
    const pipeNdjson = async (reply, path, body) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      try {
        const r = await fetch(OLLAMA + path, { method: 'POST', headers: JSONH, body: JSON.stringify({ ...body, stream: true }), signal: ac.signal });
        if (!r.ok) throw new Error((await r.text()).slice(0, 300) || `Ollama ${r.status}`);
        for await (const chunk of r.body) if (!res.destroyed) res.write(chunk);
      } catch (e) { if (!res.destroyed && !ac.signal.aborted) res.write(JSON.stringify({ error: e.message }) + '\n'); }
      res.end();
    };
    inst.post('/api/pull', async (req, reply) => {
      const model = String(req.body?.model || '').trim();
      if (!/^[\w.\-:/]+$/.test(model)) return reply.code(400).send({ error: 'bad model name' });
      return pipeNdjson(reply, '/api/pull', { model });
    });
    inst.post('/api/create', async (req, reply) => {
      const b = req.body || {};
      const name = String(b.name || '').trim(), from = String(b.from || '').trim();
      if (!/^[\w.\-:/]+$/.test(name) || !from) return reply.code(400).send({ error: 'name and from required' });
      const body = { model: name, from };
      if (b.system) body.system = String(b.system).slice(0, 20000);
      if (b.template) body.template = String(b.template).slice(0, 20000);
      const o = sanitizeOptions(b.parameters);
      if (Object.keys(o).length) body.parameters = o;
      return pipeNdjson(reply, '/api/create', body);
    });

    // ----- generate (playground, compare, benchmark): streams our own small events -----
    inst.post('/api/generate', async (req, reply) => {
      const b = req.body || {};
      if (!b.model || !Array.isArray(b.messages) || !b.messages.length) return reply.code(400).send({ error: 'model and messages required' });
      const options = sanitizeOptions(b.options);
      const msgs = b.messages.slice(-40).map(m => ({ role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', content: String(m.content || '').slice(0, 60000) }));
      if (b.system && String(b.system).trim()) msgs.unshift({ role: 'system', content: String(b.system).slice(0, 20000) });
      const body = { model: String(b.model), messages: msgs, stream: true, options };
      if (typeof b.think === 'boolean') body.think = b.think;
      const fmt = cleanFormat(b.format); if (fmt) body.format = fmt;
      const ka = cleanKeepAlive(b.keep_alive); if (ka) body.keep_alive = ka;
      const purpose = ['studio', 'benchmark'].includes(b.purpose) ? b.purpose : 'studio';

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      const send = o => { if (!res.destroyed) res.write(JSON.stringify(o) + '\n'); };
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      const t0 = Date.now();
      let ttft = null, final = null, ok = true, err = null, buf = '';
      try {
        const r = await fetch(OLLAMA + '/api/chat', { method: 'POST', headers: JSONH, body: JSON.stringify(body), signal: ac.signal });
        if (!r.ok) throw new Error((await r.text()).slice(0, 300) || `Ollama ${r.status}`);
        const dec = new TextDecoder();
        for await (const chunk of r.body) {
          buf += dec.decode(chunk, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            const j = JSON.parse(line);
            if (j.error) throw new Error(j.error);
            const m = j.message || {};
            if ((m.content || m.thinking) && ttft === null) ttft = Date.now() - t0;
            if (m.content || m.thinking) send({ t: 'delta', c: m.content || '', th: m.thinking || '' });
            if (j.done) final = j;
          }
        }
      } catch (e) {
        ok = false; err = ac.signal.aborted ? 'aborted by user' : e.message;
        if (!ac.signal.aborted) send({ t: 'error', error: e.message });
      }
      const numCtx = options.num_ctx ?? null;
      recordLlmCall({ purpose, model: b.model, startedAt: t0, ttftMs: ttft, final, success: ok, error: err, numCtx, think: typeof b.think === 'boolean' ? b.think : null, temperature: options.temperature ?? null, presetId: b.presetId ? String(b.presetId).slice(0, 40) : null, runId: b.runId });
      send({ t: 'done', ok, stats: statsFromFinal(final, { startedAt: t0, ttftMs: ttft, numCtx }), doneReason: final?.done_reason || null });
      res.end();
    });

    // ----- presets -----
    const cleanPreset = (id, b) => ({
      _id: id, name: String(b.name || id).slice(0, 60), description: String(b.description || '').slice(0, 300),
      model: b.model ? String(b.model).slice(0, 100) : null,
      system_extra: String(b.system_extra || '').slice(0, 20000), system_mode: b.system_mode === 'replace' ? 'replace' : 'append',
      options: sanitizeOptions(b.options), think: typeof b.think === 'boolean' ? b.think : null,
      keep_alive: cleanKeepAlive(b.keep_alive), format: cleanFormat(b.format)
    });
    inst.get('/api/presets', async () => ({ presets: await presets.find({}).sort({ name: 1 }).toArray() }));
    inst.put('/api/presets/:id', async (req, reply) => {
      const id = slug(req.params.id);
      if (!id) return reply.code(400).send({ error: 'bad id' });
      const p = cleanPreset(id, req.body || {});
      const { _id, ...rest } = p;
      await presets.updateOne({ _id: id }, { $set: { ...rest, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date(), active: false } }, { upsert: true });
      await refreshActive();
      return { ok: true, id };
    });
    inst.delete('/api/presets/:id', async req => { await presets.deleteOne({ _id: slug(req.params.id) }); await refreshActive(); return { ok: true }; });
    inst.post('/api/presets/:id/activate', async (req, reply) => {
      const id = slug(req.params.id);
      if (!(await presets.findOne({ _id: id }, { projection: { _id: 1 } }))) return reply.code(404).send({ error: 'no such preset' });
      await presets.updateMany({ active: true }, { $set: { active: false } });
      await presets.updateOne({ _id: id }, { $set: { active: true } });
      await refreshActive();
      return { ok: true };
    });
    inst.post('/api/presets/deactivate', async () => { await presets.updateMany({ active: true }, { $set: { active: false } }); await refreshActive(); return { ok: true }; });

    // ----- metrics -----
    inst.get('/api/calls', async req => {
      const hours = Math.max(1, Math.min(24 * TTL_DAYS, +req.query.hours || 24));
      const q = { at: { $gte: new Date(Date.now() - hours * 3600e3) } };
      if (req.query.model) q.model = String(req.query.model);
      if (req.query.purpose) q.purpose = String(req.query.purpose);
      if (req.query.runId) q.runId = String(req.query.runId);
      const limit = Math.max(1, Math.min(3000, +req.query.limit || 1500));
      const rows = await calls.find(q, { projection: { type: 0 } }).sort({ at: -1 }).limit(limit).toArray();
      return { rows: rows.map(r => ({ ...r, id: String(r._id), _id: undefined })), truncated: rows.length === limit };
    });
    inst.get('/api/guardrails', async req => {
      const hours = Math.max(1, Math.min(24 * TTL_DAYS, +req.query.hours || 24));
      const rows = await guards.find({ at: { $gte: new Date(Date.now() - hours * 3600e3) } }, { projection: { type: 0 } }).sort({ at: -1 }).limit(1000).toArray();
      return { rows: rows.map(r => ({ ...r, id: String(r._id), _id: undefined })) };
    });
    inst.post('/api/purge', async req => {
      const days = Math.max(0, +req.body?.olderThanDays || 0);
      const q = days ? { at: { $lt: new Date(Date.now() - days * 86400e3) } } : {};
      const [a, b] = await Promise.all([calls.deleteMany(q), guards.deleteMany(q)]);
      return { ok: true, deleted: { llm_calls: a.deletedCount, guardrail_events: b.deletedCount } };
    });
  }, { prefix: '/studio' });

  console.log(`GymAI Studio: http://127.0.0.1:${port}/studio  (metrics DB: ${mdb.databaseName})`);
  return { recordLlmCall, recordGuardrail, applyToChat, preset };
}
