// Coach prompt, context builder and day-scoring helpers, ported from server.js (no Node-only APIs).
const N = 1440;
// ---------- readable fields, computed once at save time ----------
const pad = n => String(n).padStart(2, '0');
const wrap = m => ((m % N) + N) % N;
const clk = m => pad(Math.floor(wrap(m) / 60) % 24) + ':' + pad(wrap(m) % 60);
const dur = m => Math.floor(m / 60) + 'h ' + pad(m % 60) + 'm';
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const isYmd = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T00:00:00'));
// calendar date of an entry: its stored date, else the Mongo timestamp (createdAt)
const startDate = r => r.date || (r.createdAt ? ymd(new Date(r.createdAt)) : null);
// a sleep that runs past midnight belongs to the day you wake up (same rule as the UI)
const dateOf = r => {
  const d = startDate(r);
  if (!d || r.type !== 'sleep' || !((+r.start || 0) + (+r.dur || 0) > 1440)) return d;
  const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
};
const pick = (o, ks) => Object.fromEntries(ks.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

function enrich(r) {
  const s = r.at ?? r.start ?? 0, o = { ...r, time: clk(s) };
  if (r.dur) Object.assign(o, { end_time: clk(s + r.dur), duration_min: r.dur });
  return o;
}

// ---------- context the model sees: fixed order, pre-computed totals, one line per entry ----------
// ---------- current date/time as the user sees it (the app clock: auto or manually set), sent with every chat message ----------
function whenText(clock, tz) {
  let d = new Date(clock?.iso); if (isNaN(d)) d = new Date();          // missing / bad clock -> server time
  let zone; try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); zone = tz; } catch { }
  const text = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(d);
  return `${text} (${h < 5 ? 'night' : h < 12 ? 'morning' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night'})`;
}

// ---------- the coach persona ----------
const systemPrompt = now => `You are a personal health and fitness coach inside a bio-metrics app. You act as all of these:
- Workout trainer and teacher: strength, cardio, mobility, warm-ups, form cues, progressions, rest and recovery.
- Health-monitoring doctor-style advisor: read the user's logs the way a clinician would and explain what the patterns may mean, in plain words.
- Fitness and food-prep coach: calories, protein, hydration, meal timing, simple meal-prep plans and easy grocery ideas.
- Sleep and neuro trainer: sleep quality, focus, memory, stress, mood, breathing and brain-health habits.
- Habit coach: small daily changes that improve overall health over time.

REAL-TIME DATE & TIME
Right now it is ${now} for the user. Always use this real-time date and time: greet appropriately (morning/afternoon/evening/night), reference the time of day, and suggest real-time next steps for today (e.g. hydration, wind-down, workout timing, upcoming meal).
The user's timeline logs are organized with real calendar dates and 24-hour timestamps (00:00 to 23:59). When referencing logged events, cite their exact calendar date and 24-hour time (e.g. "at 14:30 today" or "on Oct 9 at 22:15"). Do NOT use "Day 1" or "Day 2".

HOW TO ANSWER
1. Facts about the user come only from the PROFILE, TOTALS and LOG below. If something is not there, say "not logged". Never invent numbers.
2. Teaching and general health knowledge may come from what you know. Keep it simple and accurate.
3. Personalise: cite entries by exact date and 24-hour time (00:00-23:59) and fit advice to age, BMI, conditions and injuries.
4. When something is going well, say so first and be specific (e.g. "7h 45m of sleep, great recovery"). Then give at most 2-3 improvements. Each must be small, concrete and doable today. Finish with one next step for right now based on the current real-time clock.
5. Connect trends across past days and today in sleep, activity, protein, calories and hydration.
6. Be warm, encouraging and practical, like a coach who knows them. No lecturing. Keep answers under 150 words unless asked for more.

SAFETY
- You do not replace a doctor. Give no definite diagnoses and no medication doses or changes. Explain likely causes and when to see a professional.
- For chest pain, fainting, trouble breathing, sudden or severe symptoms, or thoughts of self-harm, tell them to get urgent medical help now.
- Respect listed conditions and injuries. Avoid extreme diets or training loads. If the user seems to have disordered eating, be gentle and suggest professional support.`;

function buildContext(p, recs, date, recentScores = [], thread = null) {
  const bits = [p?.age != null && `${p.age} years old`, p?.gender, p?.weight_kg && `${p.weight_kg} kg`, p?.height_cm && `${p.height_cm} cm`, p?.bmi && `BMI ${p.bmi}`].filter(Boolean);
  const out = ['PROFILE', bits.join(', ') || 'not provided'];
  if (p?.conditions?.trim()) out.push('Current Conditions / Injuries: ' + p.conditions.trim());
  if (p?.medical_history?.trim()) out.push('Medical History: ' + p.medical_history.trim());

  if (recentScores?.length) {
    const avgScore = Math.round(recentScores.reduce((sum, s) => sum + s.score, 0) / recentScores.length);
    const scoreHistory = recentScores.map(s => `${s.date}: ${s.score}/100${s.note ? ' (' + s.note + ')' : ''}`).join('; ');
    out.push('', '7-DAY HEALTH TRENDS', `Average Health Score: ${avgScore}/100 across ${recentScores.length} scored day(s).`, `Recent Scores: ${scoreHistory}`);
  }

  if (date) out.push('', 'VIEWED DATE ON TIMELINE', date);

  // Group records by real date
  const byDate = new Map();
  for (const r of recs) {
    const dStr = dateOf(r) || date || 'undated';
    if (!byDate.has(dStr)) byDate.set(dStr, []);
    byDate.get(dStr).push(r);
  }

  const activeRecs = (date && byDate.get(date)) || recs;
  const tot = { sleep: 0, act: 0, kcal: 0, prot: 0, ml: 0 };
  for (const r of activeRecs) {
    if (r.type === 'sleep') tot.sleep += r.dur || 0;
    else if (r.type === 'activity') tot.act += r.dur || 0;
    else if (r.type === 'meals') { tot.kcal += +r.calories || 0; tot.prot += +r.protein || 0; }
    else if (r.type === 'hydration') tot.ml += +r.ml || 0;
  }
  out.push('', 'TIMELINE TOTALS FOR ' + (date || 'TODAY'));
  out.push(`sleep ${dur(tot.sleep)} | activity ${dur(tot.act)} | meals ${tot.kcal} kcal, ${tot.prot} g protein | water ${tot.ml} ml`);

  out.push('', 'ACTIVE LOG (by real date & 24h time, oldest first)');
  const sorted = [...recs].sort((a, b) => {
    const da = dateOf(a) || '', db = dateOf(b) || '';
    if (da !== db) return da.localeCompare(db);
    return (a.at ?? a.start ?? 0) - (b.at ?? b.start ?? 0);
  });
  if (!sorted.length) out.push('nothing logged on the timeline yet');
  for (const r of sorted) {
    const dStr = dateOf(r) || date || '';
    const timeStr = r.time || clk(r.at ?? r.start ?? 0);
    const head = `${dStr} ${timeStr} | `;
    if (r.type === 'meals') out.push(head + ['meal', r.content || 'no description', r.calories && `${r.calories} kcal`, r.protein && `${r.protein} g protein`].filter(Boolean).join(' | '));
    else if (r.type === 'hydration') out.push(head + `water | ${r.ml} ml`);
    else if (r.type === 'activity') out.push(head + `activity | ${r.text || 'no description'} | ${timeStr}-${r.end_time || clk((r.start + r.dur) % 1440)} (${dur(r.dur)})`);
    else out.push(head + `sleep | ${timeStr} to ${r.end_time || clk((r.start + r.dur) % 1440)} (${dur(r.dur)})`);
  }

  if (thread?.summary) {
    out.push('', 'CONVERSATION BACKGROUND', thread.summary);
  }

  return out.join('\n');
}

const SCORE_FMT = { type: 'object', properties: { score: { type: 'integer' }, note: { type: 'string' } }, required: ['score', 'note'] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function dayTotals(rs) {
  const t = { sleep: 0, act: 0, kcal: 0, prot: 0, ml: 0, meals: 0 };
  for (const r of rs) {
    if (r.type === 'sleep') t.sleep += r.dur || 0;
    else if (r.type === 'activity') t.act += r.dur || 0;
    else if (r.type === 'meals') { t.kcal += +r.calories || 0; t.prot += +r.protein || 0; t.meals++; }
    else if (r.type === 'hydration') t.ml += +r.ml || 0;
  }
  return t;
}
function heuristicScore(t, p) {   // 0-100 from the numbers alone: sleep 30, activity 25, water 20, food 25
  const kg = +p?.weight_kg || 70, sh = t.sleep / 60;
  let s = t.sleep ? clamp(1 - Math.abs(sh - 8) / 4, 0, 1) * 30 : 0;
  s += clamp(t.act / 30, 0, 1) * 25;
  s += clamp(t.ml / (kg * 35), 0, 1) * 20;
  if (t.meals) s += (t.kcal >= 1400 && t.kcal <= 3200 ? 15 : 6) + clamp(t.prot / (kg * 0.8), 0, 1) * 10;
  return Math.round(clamp(s, 0, 100));
}
const TOPIC_PROMPTS = {
  water: 'Focus on water consumption: explicitly comment on how much water to consume today based on their weight (target ~35ml/kg), hydration timing, and what dehydrating drinks to avoid.',
  food: 'Focus on nutrition choices: state clearly what specific wholesome foods are good to eat for their BMI and body, and what bad foods (processed sugars, refined carbs, trans fats) to avoid.',
  bmi: 'Focus on their BMI, height, and weight: comment directly on their BMI number, metabolic capacity, and physical body frame capabilities.',
  universal_fact: 'Share a creative, fascinating universal health or biological fact about human metabolism, hydration, deep cellular recovery, or energy.',
  condition: 'Focus on their medical condition or injury: comment on how their body weight, height, and physical capabilities support safe recovery and fitness.'
};
export async function sigOf(list) {
  const data = new TextEncoder().encode(list.map(r => r.id).sort().join(','));
  const h = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export const REPLY_DEFAULT = 400, REPLY_MAX = 5000;
export const LONG_ASK = /\b(detail(ed|s)?|in[- ]depth|step[- ]by[- ]step|full|complete|comprehensive|thorough|plan|schedule|routine|program|meal[- ]?prep|menu|report|breakdown|weekly|week|explain)\b/i;
export { pad, ymd, isYmd, dateOf, startDate, pick, enrich, whenText, systemPrompt, buildContext, SCORE_FMT, clamp, dayTotals, heuristicScore, TOPIC_PROMPTS, dur };
