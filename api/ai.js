// Serverless function: forwards chat messages to Google Gemini.
// The API key stays on the server (Vercel environment variable GEMINI_API_KEY).
const MODELS = [process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-2.5-flash'].filter(Boolean);

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY is not set' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  const messages = Array.isArray(body && body.messages) ? body.messages.slice(-30) : [];
  if (!messages.length) return res.status(400).json({ error: 'No messages' });

  const contents = messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content || '').slice(0, 20000) }]
  }));
  const generationConfig = { temperature: 0.7, maxOutputTokens: 4096 };
  if (body.json) generationConfig.responseMimeType = 'application/json';

  let last = 500;
  for (const model of MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ contents, generationConfig })
      });
      if (r.status === 429) return res.status(429).json({ error: 'rate_limited' });
      if (r.status === 404) { last = 404; continue; } // model name not available: try the next one
      const data = await r.json();
      if (!r.ok) { last = r.status; continue; }
      const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      return res.status(200).json({ text, model });
    } catch (e) { last = 502; }
  }
  return res.status(last === 404 ? 502 : last).json({ error: 'AI request failed' });
};
