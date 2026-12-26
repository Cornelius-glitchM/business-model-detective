// Serverless function: forwards chat messages to Google Gemini.
// The API key stays on the server (Vercel environment variable GEMINI_API_KEY).
// Open /api/ai in a browser to run a quick self-test.
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const PREFERRED = [process.env.GEMINI_MODEL, 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.7-flash'].filter(Boolean);
let cachedModel = null;

function timed(url, opts, ms) { // fetch that gives up after ms milliseconds
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return fetch(url, { ...opts, signal: c.signal }).finally(() => clearTimeout(t));
}

// keep "thinking" short: newer Gemini models can think for a long time otherwise
function thinkingFor(model) {
  if (/2\.5/.test(model)) return { thinkingBudget: 0 };
  if (/gemini-[3-9]|latest/.test(model)) return { thinkingLevel: 'low' };
  return null;
}

async function listFlashModels(key) {
  const r = await timed(`${BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } }, 8000);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) return { error: (data.error && data.error.message) || `HTTP ${r.status}`, models: [] };
  const models = (data.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''))
    .filter(n => /flash/.test(n) && !/image|tts|audio|live|thinking|embed|omni|preview|exp/.test(n));
  // newest first: prefer names without "lite", then by version number
  models.sort((a, b) => (/lite/.test(a) - /lite/.test(b)) || b.localeCompare(a, undefined, { numeric: true }));
  return { models };
}

async function callModel(model, key, contents, generationConfig, ms = 30000) {
  const send = async cfg => {
    const r = await timed(`${BASE}/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents, generationConfig: cfg })
    }, ms);
    const data = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, data };
  };
  const th = thinkingFor(model);
  if (th) {
    const r = await send({ ...generationConfig, thinkingConfig: th });
    const msg = (r.data.error && r.data.error.message) || '';
    if (!(r.status === 400 && /think/i.test(msg))) return r; // only retry if the thinking setting was refused
  }
  return send(generationConfig);
}

module.exports = async (req, res) => {
  const key = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') { // self-test
    if (!key) return res.status(200).json({ ok: false, problem: 'GEMINI_API_KEY is not set in Vercel (Settings > Environment Variables), or the project was not redeployed after adding it.' });
    const list = await listFlashModels(key);
    if (list.error) return res.status(200).json({ ok: false, problem: 'Google rejected the key or the request', google: list.error });
    const order = [...new Set([cachedModel, ...PREFERRED, ...list.models].filter(Boolean))].slice(0, 6);
    const tried = [];
    for (const model of order) {
      let t; try { t = await callModel(model, key, [{ role: 'user', parts: [{ text: 'Reply with the word OK.' }] }], { maxOutputTokens: 50 }, 20000); }
      catch (e) { tried.push(model + ': timeout'); continue; }
      if (t.ok) { cachedModel = model; return res.status(200).json({ ok: true, model, tried, available: list.models.slice(0, 8) }); }
      tried.push(model + ': ' + t.status + ' ' + String((t.data.error && t.data.error.message) || '').slice(0, 120));
    }
    return res.status(200).json({ ok: false, tried, available: list.models.slice(0, 8) });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY is not set' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const messages = Array.isArray(body && body.messages) ? body.messages.slice(-30) : [];
  if (!messages.length) return res.status(400).json({ error: 'No messages' });

  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content || '').slice(0, 20000) }]
  }));
  const generationConfig = { temperature: 0.7, maxOutputTokens: 8192 };
  if (body.json) generationConfig.responseMimeType = 'application/json';

  let candidates = cachedModel ? [cachedModel] : [...PREFERRED];
  let triedList = false, lastErr = 'unknown error', lastStatus = 502;

  const started = Date.now();
  for (let i = 0; i < candidates.length && i < 8 && Date.now() - started < 50000; i++) {
    const model = candidates[i];
    try {
      const r = await callModel(model, key, contents, generationConfig);
      if (r.status === 429) {
        const m429 = (r.data.error && r.data.error.message) || '';
        if (/limit: 0\b/.test(m429)) { lastStatus = 429; lastErr = model + ' has no free quota'; continue; } // model not in free tier: try the next one
        return res.status(429).json({ error: 'rate_limited' });
      }
      if (r.ok) {
        const text = (r.data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
        if (!text) { lastErr = 'empty answer (' + (r.data.candidates?.[0]?.finishReason || 'no reason') + ')'; continue; }
        cachedModel = model;
        return res.status(200).json({ text, model });
      }
      lastStatus = r.status; lastErr = (r.data.error && r.data.error.message) || `HTTP ${r.status}`;
      if (r.status === 503 || r.status === 500) continue; // overloaded: try the next model
      if (r.status === 400 || r.status === 401 || r.status === 403) {
        if (!/model/i.test(lastErr)) break; // key problem: no point trying other models
      }
    } catch (e) { lastErr = String(e && e.message || e); }
    if (i === candidates.length - 1 && !triedList) { // ask Google which models exist
      triedList = true; cachedModel = null;
      const list = await listFlashModels(key);
      candidates = candidates.concat(list.models.filter(m => !candidates.includes(m)));
    }
  }
  return res.status(lastStatus >= 400 ? lastStatus : 502).json({ error: 'AI request failed', detail: lastErr });
};

module.exports.config = { maxDuration: 120 };
