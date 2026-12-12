// Firestore REST, acting as the signed-in user (their ID token), so firebase/firestore.spark.rules stay the real guard.
// Same document shapes as store-firestore.js; no MongoDB, no sessions: every account is one permanent user.
export function createStore({ projectId, token, uid, member = '' }) {
  const root = `projects/${projectId}/databases/(default)/documents`;
  const api = 'https://firestore.googleapis.com/v1/';
  // the account owner's own data lives at users/{uid}/..., each family member's at users/{uid}/members/{mid}/...
  const base = member ? ['users', uid, 'members', member] : ['users', uid];
  const up = (...parts) => [...base, ...parts.map(p => encodeURIComponent(p))].join('/');
  const ownerPath = (...parts) => ['users', uid, ...parts.map(p => encodeURIComponent(p))].join('/');

  async function call(url, body) {
    let r;
    try {
      r = await fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000)
      });
    } catch { throw Object.assign(new Error('cannot reach Firestore'), { status: 503 }); }
    if (r.status === 404 && !body) return null;
    const raw = await r.text(); let j = {}; try { j = JSON.parse(raw); } catch { }
    if (!r.ok) {
      // log what failed without logging any values: the document path, field names and value types
      const shape = (body?.writes || []).map(w => w.update ? { doc: w.update.name.split('/').slice(-3).join('/'), fields: Object.fromEntries(Object.entries(w.update.fields || {}).map(([k, v]) => [k, Object.keys(v)[0] + (Object.values(v)[0] === null ? ':null' : '')])), transforms: (w.updateTransforms || []).map(t => t.fieldPath), mask: w.updateMask ? 'yes' : 'no' } : Object.keys(w));
      console.error('[firestore]', r.status, j.error?.status || '', j.error?.message || raw.slice(0, 300), JSON.stringify(shape).slice(0, 600));
      throw Object.assign(new Error('Firestore: ' + (j.error?.status || r.status)), { status: 502 }); }
    return j;
  }

  const encode = v => v === null ? { nullValue: null }
    : v instanceof Date ? { timestampValue: v.toISOString() }
    : typeof v === 'boolean' ? { booleanValue: v }
    : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
    : Array.isArray(v) ? { arrayValue: { values: v.map(encode) } }
    : { stringValue: String(v) };
  const decode = v => 'timestampValue' in v ? new Date(v.timestampValue)
    : 'integerValue' in v ? Number(v.integerValue)
    : 'doubleValue' in v ? v.doubleValue
    : 'booleanValue' in v ? v.booleanValue
    : 'arrayValue' in v ? (v.arrayValue.values || []).map(decode)
    : 'nullValue' in v ? null : v.stringValue;
  const fieldsOf = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encode(v)]));
  const objectOf = d => ({ id: decodeURIComponent(d.name.split('/').pop()), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, decode(v)])) });

  const get = async path => { const d = await call(api + root + '/' + path); return d ? objectOf(d) : null; };
  // one page when pageSize is given (with optional orderBy), otherwise every document
  async function list(path, { pageSize, orderBy } = {}) {
    const out = []; let page = '';
    do {
      const q = `pageSize=${pageSize || 300}${orderBy ? '&orderBy=' + encodeURIComponent(orderBy) : ''}${page ? '&pageToken=' + encodeURIComponent(page) : ''}`;
      const j = await call(`${api}${root}/${path}?${q}`);
      out.push(...(j?.documents || []).map(objectOf));
      page = pageSize ? '' : (j?.nextPageToken || '');
    } while (page);
    return out;
  }
  async function commit(writes) {
    for (let i = 0; i < writes.length; i += 400) await call(api + root + ':commit', { writes: writes.slice(i, i + 400) });
  }
  // stamps: fields filled with the server's own clock (the rules require updatedAt == request.time)
  const put = (path, data, { stamps = [], merge = false } = {}) => ({
    update: { name: `${root}/${path}`, fields: fieldsOf(data) },
    ...(merge ? { updateMask: { fieldPaths: Object.keys(data).filter(k => data[k] !== undefined) } } : {}),
    ...(stamps.length ? { updateTransforms: stamps.map(f => ({ fieldPath: f, setToServerValue: 'REQUEST_TIME' })) } : {})
  });
  const remove = path => ({ delete: `${root}/${path}` });

  const num = (v, max = Infinity) => v === null || v === '' || v === undefined || !Number.isFinite(+v) || +v < 0 || +v > max ? undefined : +v;
  const str = (v, n) => v === undefined || v === null ? v : String(v).slice(0, n);

  const profile = {
    get: () => get(up('profile', 'current')),
    async set(s) {
      const data = {};
      for (const [k, max] of [['age', 120], ['weight_kg', 700], ['height_cm', 300], ['bmi', 1000]]) if (k in s) data[k] = num(s[k], max) || null;
      for (const k of ['gender', 'conditions', 'medical_history']) if (k in s) data[k] = str(s[k], 4000);
      await commit([put(up('profile', 'current'), data, { stamps: ['updatedAt'], merge: true })]);
    }
  };

  const records = {
    list: () => list(up('records')),
    async count() {   // Firestore count aggregation: billed as ~1 read per 1000 documents
      const j = await call(`${api}${root}/${base.join('/')}:runAggregationQuery`, { structuredAggregationQuery: { structuredQuery: { from: [{ collectionId: 'records' }] }, aggregations: [{ alias: 'n', count: {} }] } }).catch(() => null);
      return Number(j?.[0]?.result?.aggregateFields?.n?.integerValue || 0);
    },
    async put(doc) {
      const id = String(doc.id), data = { id, type: doc.type, date: doc.date };
      for (const k of ['start', 'at', 'dur', 'calories', 'protein', 'ml']) data[k] = num(doc[k]);
      for (const k of ['text', 'content']) if (doc[k] !== undefined && doc[k] !== null) data[k] = str(doc[k], 20000);
      await commit([put(up('records', id), data, { stamps: ['createdAt', 'updatedAt'] })]);
    },
    del: id => commit([remove(up('records', id))])
  };

  const scores = {
    list: () => list(up('scores')),
    recent: n => list(up('scores'), { pageSize: n, orderBy: 'date desc' }),
    putMany: rows => rows.length ? commit(rows.map(s => put(up('scores', s.date), { date: s.date, score: s.score, note: str(s.note, 4000), sig: str(s.sig, 2000) }, { stamps: ['updatedAt'] }))) : null
  };

  const threads = {
    list: () => list(up('threads')),
    get: id => get(up('threads', id)),
    create: t => commit([put(up('threads', t.id), { title: str(t.title, 60), date: t.date ?? null, model: str(t.model, 120) ?? null, saved: true }, { stamps: ['createdAt', 'updatedAt'] })]),
    patch: (id, p) => commit([put(up('threads', id), { ...('title' in p ? { title: str(p.title, 60) } : {}), ...('model' in p ? { model: str(p.model, 120) } : {}) }, { stamps: ['updatedAt'], merge: true })]),
    async remove(id) {
      const msgs = await list(up('threads', id, 'messages'));
      await commit([...msgs.map(m => remove(up('threads', id, 'messages', m.id))), remove(up('threads', id))]);
      return msgs.map(m => m.id);
    }
  };

  const messages = {
    list: tid => list(up('threads', tid, 'messages')),
    recent: (tid, n) => list(up('threads', tid, 'messages'), { pageSize: n, orderBy: 'createdAt desc' }),
    // the rules refuse times more than 5 s ahead of Google's clock, so stay a little behind it
    add: (tid, docs) => commit(docs.map(m => put(up('threads', tid, 'messages', m.id), {
      role: m.role, content: str(m.content, 20000), createdAt: new Date(m.createdAt.getTime() - 3000),
      ...(m.attachments?.length ? { attachments: m.attachments.slice(0, 10) } : {})
    })))
  };

  // family members: one small doc each under the account; their data is a separate scope (createStore with member)
  const members = {
    list: () => list(ownerPath('members')),
    get: id => get(ownerPath('members', id)),
    create: m => commit([put(ownerPath('members', m.id), { name: str(m.name, 40) }, { stamps: ['createdAt', 'updatedAt'] })]),
    rename: (id, name) => commit([put(ownerPath('members', id), { name: str(name, 40) }, { stamps: ['updatedAt'], merge: true })]),
    removeDoc: id => commit([remove(ownerPath('members', id))])
  };

  // deletes everything in this scope (used when a family member is removed)
  async function purge() {
    const [rs, sc, ths] = await Promise.all([list(up('records')), list(up('scores')), list(up('threads'))]);
    await commit([...rs.map(r => remove(up('records', r.id))), ...sc.map(x => remove(up('scores', x.id))), remove(up('profile', 'current'))]);
    const messages = [];
    for (const t of ths) messages.push(...await threads.remove(t.id));
    return { records: rs.map(r => r.id), scores: sc.map(x => x.id), messages };   // ids, so the matching vectors can be removed too
  }

  return { profile, records, scores, threads, messages, members, purge };
}
