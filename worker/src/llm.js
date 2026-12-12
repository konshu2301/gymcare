// LiteLLM (OpenAI-compatible) behind your Cloudflare Tunnel. The key lives only in the Worker secret LITELLM_API_KEY.
function headers(env) {
  const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LITELLM_API_KEY };
  if (env.CF_ACCESS_CLIENT_ID) { h['CF-Access-Client-Id'] = env.CF_ACCESS_CLIENT_ID; h['CF-Access-Client-Secret'] = env.CF_ACCESS_CLIENT_SECRET; }
  return h;
}
// the tunnel URL changes on every quick-tunnel start: tunnel.sh stores the current one in KV (binding CONFIG); LITELLM_URL is the fallback
let baseCache = { at: 0, v: '' };
async function url(env, path) {
  if (Date.now() - baseCache.at > 30000 || !baseCache.v) {
    let v = '';
    try { v = (await env.CONFIG?.get('litellm_url', { cacheTtl: 30 })) || ''; } catch { }
    baseCache = { at: Date.now(), v: v || env.LITELLM_URL || '' };
  }
  return baseCache.v.replace(/\/$/, '') + path;
}

let modelCache = { at: 0, list: [] };
export async function listModels(env) {
  if (Date.now() - modelCache.at < 60000 && modelCache.list.length) return modelCache.list;
  try {
    const r = await fetch(await url(env, '/v1/models'), { headers: headers(env), signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(r.status);
    modelCache = { at: Date.now(), list: ((await r.json()).data || []).map(m => m.id).filter(Boolean) };
  } catch { /* keep the last known list */ }
  return modelCache.list;
}
export const pickModel = async env => (await listModels(env)).find(m => !/embed|whisper|tts/i.test(m)) || null;

// context window of a model, read from LiteLLM /model/info (max_input_tokens, or num_ctx set in litellm.yaml); 0 when unknown
let infoCache = { at: 0, map: new Map() };
export async function modelWindow(env, model) {
  if (Date.now() - infoCache.at > 600000) {
    const map = new Map();
    try {
      const r = await fetch(await url(env, '/model/info'), { headers: headers(env), signal: AbortSignal.timeout(5000) });
      if (r.ok) for (const m of (await r.json()).data || []) if (m.model_name) map.set(m.model_name, Number(m.litellm_params?.num_ctx || m.model_info?.max_input_tokens || m.model_info?.max_tokens) || 0);
    } catch { }
    infoCache = { at: Date.now(), map };
  }
  return infoCache.map.get(model) || 0;
}

// OpenAI message content: Ollama-style base64 images become data URLs
export function toOpenAI(messages) {
  return messages.map(m => !m.images?.length ? { role: m.role, content: m.content } : {
    role: m.role,
    content: [{ type: 'text', text: m.content }, ...m.images.map(b => ({ type: 'image_url', image_url: { url: String(b).startsWith('data:') ? b : 'data:image/jpeg;base64,' + b } }))]
  });
}

export async function complete(env, { model, messages, max_tokens, temperature = 0.3, json = false, timeout = 60000 }) {
  const r = await fetch(await url(env, '/v1/chat/completions'), {
    method: 'POST', headers: headers(env), signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ model, messages: toOpenAI(messages), max_tokens, temperature, stream: false, reasoning_effort: 'none', ...(json ? { response_format: { type: 'json_object' } } : {}) })
  });
  if (!r.ok) throw new Error('LiteLLM ' + r.status);
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}

// yields { think } or { text } pieces from the SSE stream
export async function* stream(env, { model, messages, max_tokens, temperature = 0.4, signal, think = false }) {
  const r = await fetch(await url(env, '/v1/chat/completions'), {
    method: 'POST', headers: headers(env), signal,
    body: JSON.stringify({ model, messages: toOpenAI(messages), max_tokens, temperature, stream: true, ...(think ? {} : { reasoning_effort: 'none' }) })
  });
  if (!r.ok) throw new Error('LiteLLM ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const dec = new TextDecoder(), reader = r.body.getReader();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      let d; try { d = JSON.parse(data); } catch { continue; }
      const delta = d.choices?.[0]?.delta || {};
      const think = delta.reasoning_content || delta.reasoning;
      if (think) yield { think };
      if (delta.content) yield { text: delta.content };
    }
  }
}
