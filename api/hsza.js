// HSZA server funksiyası (Vercel). Açarlar yalnız burada, Environment Variables-dən oxunur.
// GROQ_API_KEY      - söhbət və kod (mütləq)
// HSZA_PASSWORD     - saytın şifrəsi (mütləq, başqaları limitini bitirməsin)
// CF_ACCOUNT_ID     - Cloudflare hesab ID-si (şəkil üçün)
// CF_API_TOKEN      - Cloudflare Workers AI tokeni (şəkil üçün)
// GEMINI_API_KEY    - keyfiyyətli səs üçün (istəyə bağlı)
const crypto = require('crypto');
const { Readable } = require('stream');

const GROQ = process.env.GROQ_URL || 'https://api.groq.com/openai/v1';
const CF = process.env.CF_URL || 'https://api.cloudflare.com/client/v4';
const GEMINI = process.env.GEMINI_URL || 'https://generativelanguage.googleapis.com/v1beta';
const IMAGE_BEST = '@cf/black-forest-labs/flux-2-klein-9b';
const IMAGE_FAST = '@cf/black-forest-labs/flux-2-klein-4b';
const CHAT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

const SYSTEM = `Sənin adın HSZA-dır. Sən mehriban və dəqiq süni intellekt köməkçisisən.
İstifadəçinin yazdığı dildə cavab ver, əsas dilin Azərbaycan dilidir.
Kod istənəndə tam işlək kod yaz və onu üç backtick ilə, dilin adını göstərərək ver.
Sayt və ya oyun istənəndə hər şeyi bir HTML faylında yaz.
Bilmədiyini uydurma. Şəkil və səs üçün aşağıdakı düymələrin olduğunu söylə.`;

class Err extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function checkPassword(given) {
  const want = process.env.HSZA_PASSWORD;
  if (!want) throw new Err(500, 'Vercel-də HSZA_PASSWORD yazılmayıb. Əlavə et və Redeploy et.');
  const h = s => crypto.createHash('sha256').update(String(s || '')).digest();
  if (!crypto.timingSafeEqual(h(given), h(want))) throw new Err(401, 'Şifrə səhvdir.');
}

function text(v, max) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) throw new Err(400, 'Mətn boşdur.');
  if (s.length > max) throw new Err(400, `Mətn çox uzundur (ən çoxu ${max} simvol).`);
  return s;
}

async function upstreamError(r, name) {
  const raw = await r.text().catch(() => '');
  console.error(name, r.status, raw.slice(0, 800));
  if (r.status === 401 || r.status === 403) return new Err(502, `${name} açarı qəbul olunmadı. Vercel-də açarı yoxla.`);
  if (r.status === 429) return new Err(429, `${name} limiti doldu. Bir az sonra yenə sına.`);
  return new Err(502, `${name} xətası (${r.status}). Təfərrüat Vercel Logs bölməsindədir.`);
}

async function groq(messages, opts) {
  if (!process.env.GROQ_API_KEY) throw new Err(500, 'Vercel-də GROQ_API_KEY yazılmayıb.');
  let r;
  for (const model of CHAT_MODELS) {
    r = await fetch(GROQ + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.GROQ_API_KEY },
      body: JSON.stringify({ model, messages, reasoning_effort: 'low', ...opts }),
    });
    // Limit və ya model problemi olanda ehtiyat modelə keç
    if (r.ok || ![404, 413, 429, 500, 503].includes(r.status)) break;
  }
  if (!r.ok) throw await upstreamError(r, 'Groq');
  return r;
}

// FLUX ingilis dilini daha yaxşı başa düşür, ona görə təsvir tərcümə olunur və dəqiqləşdirilir
async function imagePrompt(prompt) {
  try {
    const r = await groq([
      { role: 'system', content: 'Turn the user text into one English prompt for an image model, under 120 words. Keep every subject and detail the user gave. You may add fitting lighting, composition and style, but no new subjects. Any text that must appear in the picture stays in its original language inside quotes. Output only the prompt.' },
      { role: 'user', content: prompt },
    ], { max_completion_tokens: 1000 });
    return (await r.json()).choices[0].message.content.trim() || prompt;
  } catch (e) {
    console.error('translate', e.message);
    return prompt; // tərcümə alınmasa, orijinal mətnlə davam et
  }
}

// Groq-un pulsuz dəqiqəlik limitinə sığmaq üçün yalnız son mesajları göndər
function trimHistory(list) {
  if (!Array.isArray(list)) throw new Err(400, 'Mesaj yoxdur.');
  const out = [];
  let room = 9000;
  for (const m of list.slice(-16).reverse()) {
    if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') continue;
    if (out.length && m.content.length > room) break;
    const c = m.content.slice(0, 9000);
    out.unshift({ role: m.role, content: c });
    room -= c.length;
  }
  if (!out.length) throw new Err(400, 'Mesaj yoxdur.');
  return out;
}

async function pipe(stream, res, type) {
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  await new Promise((ok, bad) => {
    stream.on('error', bad); res.on('finish', ok); res.on('close', ok);
    stream.pipe(res);
  });
}

// Böyük faylı hissə-hissə göndərir (Vercel bütöv cavabı 4,5 MB ilə məhdudlaşdırır)
function chunks(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i += 65536) out.push(buf.subarray(i, i + 65536));
  return Readable.from(out);
}

function imageType(b) {
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

const actions = {
  async login(b, res) { res.status(200).json({ ok: true }); },

  async chat(b, res) {
    const r = await groq([{ role: 'system', content: SYSTEM }, ...trimHistory(b.messages)],
      { stream: true, max_completion_tokens: 4000 });
    await pipe(Readable.fromWeb(r.body), res, 'text/event-stream; charset=utf-8');
  },

  async image(b, res) {
    const { CF_ACCOUNT_ID: id, CF_API_TOKEN: token } = process.env;
    if (!id || !token) throw new Err(500, 'Şəkil üçün Vercel-də CF_ACCOUNT_ID və CF_API_TOKEN lazımdır.');
    const long = b.best ? 1664 : 1152, short = b.best ? 1248 : 864;
    const form = new FormData();
    form.append('prompt', await imagePrompt(text(b.text, 1500)));
    form.append('width', String(b.tall ? short : long));
    form.append('height', String(b.tall ? long : short));
    const r = await fetch(`${CF}/accounts/${id.trim()}/ai/run/${b.best ? IMAGE_BEST : IMAGE_FAST}`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token.trim() }, body: form,
    });
    if (r.status === 429) throw new Err(429, 'Şəkil limiti doldu. Gündəlik limit Bakı vaxtı ilə 04:00-da yenilənir.');
    if (!r.ok) throw await upstreamError(r, 'Cloudflare');
    const j = await r.json();
    const data = j.result?.image || j.image;
    if (!data) throw new Err(502, 'Cloudflare şəkil qaytarmadı. Təsviri dəyişib yenə sına.');
    const buf = Buffer.from(data, 'base64');
    await pipe(chunks(buf), res, imageType(buf));
  },

  async tts(b, res) {
    if (!process.env.GEMINI_API_KEY) throw new Err(501, 'Keyfiyyətli səs üçün Vercel-də GEMINI_API_KEY lazımdır.');
    const r = await fetch(GEMINI + '/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY.trim() },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-tts',
        input: [{ type: 'user_input', content: [{ type: 'text', text: text(b.text, 1500) }] }],
        response_format: { type: 'audio' },
        generation_config: { speech_config: [{ voice: 'Kore' }] },
      }),
    });
    if (!r.ok) throw await upstreamError(r, 'Gemini');
    const j = await r.json();
    const a = (j.steps || []).filter(s => s.type === 'model_output')
      .flatMap(s => s.content || []).filter(c => c.type === 'audio').pop();
    if (!a?.data) throw new Err(502, 'Gemini səs qaytarmadı. Yenə sına.');
    await pipe(chunks(Buffer.from(a.data, 'base64')), res, 'audio/wav');
  },
};

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') throw new Err(405, 'Yalnız POST.');
    checkPassword(req.headers['x-hsza-password'] && decodeURIComponent(req.headers['x-hsza-password']));
    const b = req.body || {};
    if (!Object.hasOwn(actions, b.action)) throw new Err(400, 'Naməlum əməliyyat.');
    await actions[b.action](b, res);
  } catch (e) {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.end();
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Serverdə xəta oldu. Vercel Logs bölməsinə bax.' });
  }
};
