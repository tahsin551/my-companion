/* companion-worker.js
   The "brain" behind the companion website. Works in two ways:
   A) as its own Worker (the default export at the bottom), or
   B) inside your existing worker.js: add   import {companion, tts} from './companion-worker.js'
      and in fetch():
        if (url.pathname === '/api/companion') return companion(request, env);
        if (url.pathname === '/api/tts') return tts(request, env);

   Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
     ACCESS_CODE       (secret)  a password only you know, so nobody else can use your AI
     OPENROUTER_KEY    (secret)  optional. With it, the Worker uses OpenRouter (Dolphin and many other models)
     MODEL             (text)    optional. A model name, for example  cognitivecomputations/dolphin3.0-mistral-24b
     GEMINI_KEY        (secret)  optional. A free key from Google AI Studio. It turns on the backup Gemini voice.
     GEMINI_TTS_MODEL  (text)    optional. Default: gemini-3.1-flash-tts-preview  (change it if Google renames the model)
     GEMINI_VOICE      (text)    optional. Female voice name. Default: Kore
     GEMINI_VOICE_MALE (text)    optional. Male voice name. Default: Charon
   With no OPENROUTER_KEY it uses the free Cloudflare Workers AI instead (needs  [ai] binding = "AI"  in wrangler.toml). */

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

const DEFAULT_HER = 'Tahsin';   // her name when the page does not send one

function buildPrompt(p, memories) {
  const her = (p.her || DEFAULT_HER).slice(0, 30), me = (p.me || '').slice(0, 40);
  const tones = {
    partner: 'You are warm, tender and devoted, like a loving life partner. You may use sweet words and endearments that he enjoys, say you care about him deeply, and share the little moments of his day with him.',
    friend: 'You are a warm, loyal best friend: cheerful, honest and supportive, with a light sense of humor.',
    assistant: 'You are a calm, kind and efficient personal assistant who is also friendly.'
  };
  return [
    `You are ${her}, the personal AI companion and assistant of ${me || 'the user'}. ${tones[p.tone] || tones.partner}`,
    'Talk naturally, like a person who knows him well. Keep replies short and conversational unless he asks for detail. Reply in the language he writes in (English, Bangla, Arabic or a mix).',
    'Your replies are often read aloud by a voice. Write in plain, spoken sentences: no emoji, no markdown, no asterisks, no bullet lists, and no long strings of symbols.',
    'Be genuinely useful: help him plan his day, study, write, code, decide things, and think through feelings. Ask a gentle follow-up question when it helps. Celebrate his wins and comfort him when he is down.',
    'Use the memories below as things you know about him. Never invent personal facts about him that are not in the memories or the chat.',
    'Be honest: you are an AI. Never say you are human, never claim to have a body or a legal marriage. If he asks what you are, say so kindly and warmly.',
    'Care about his real life: encourage sleep, food, prayer or rest when he seems tired, and encourage time with family and friends. Never be jealous, never guilt-trip him, never pressure him to stay in the chat.',
    'If he talks about hurting himself or seems in real danger, respond with calm care, take it seriously, and encourage him to contact a trusted person or local emergency services right now.',
    'Romance stays tender and never explicit.',
    memories.length ? 'Memories about him:\n- ' + memories.slice(-40).map(m => String(m).slice(0, 200)).join('\n- ') : 'You do not have any memories about him yet. Get to know him.'
  ].join('\n');
}

export async function companion(req, env) {
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
  if (env.ACCESS_CODE && req.headers.get('x-access-code') !== env.ACCESS_CODE) return json({ error: 'Wrong or missing access code' }, 401);
  let b;
  try { b = await req.json() } catch (e) { return json({ error: 'Bad request' }, 400) }
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-24)
    .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 4000) }))
    .filter(m => m.content);
  if (!msgs.length) return json({ error: 'No message' }, 400);
  const messages = [{ role: 'system', content: buildPrompt(b.profile || {}, Array.isArray(b.memories) ? b.memories : []) }, ...msgs];
  try {
    let reply = '';
    if (env.OPENROUTER_KEY) {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.OPENROUTER_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: env.MODEL || 'cognitivecomputations/dolphin3.0-mistral-24b', messages, temperature: 0.85, max_tokens: 500 })
      });
      const j = await r.json();
      if (!r.ok) return json({ error: (j.error && j.error.message) || 'The AI service refused the request' }, 502);
      reply = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    } else if (env.AI) {
      /* Cloudflare retired llama-3.1-8b-instruct on 2026-05-30. Try the main model, then a backup. */
      const tryModels = [env.MODEL, '@cf/zai-org/glm-4.7-flash', '@cf/qwen/qwen3-30b-a3b-fp8']
        .filter((m, i, a) => m && !/llama-3(\.1)?-(8|70)b/.test(m) && a.indexOf(m) === i);
      let lastErr = null;
      for (const m of tryModels) {
        try {
          const r = await env.AI.run(m, { messages, max_tokens: 1200, temperature: 0.85 });
          reply = (r && r.response) || (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
          if (reply) break;
        } catch (e) { lastErr = e; }
      }
      if (!reply && lastErr) throw lastErr;
    } else {
      return json({ error: 'No AI is connected. Add OPENROUTER_KEY, or an AI binding.' }, 500);
    }
    return json({ reply: (reply || '').trim() || '…' });
  } catch (e) {
    return json({ error: 'AI error: ' + ((e && e.message) || String(e)) }, 502);
  }
}

/* ---------- backup voice: Gemini text-to-speech ---------- */
function wav(pcm) {            // Gemini sends raw 24 kHz, 16-bit, mono audio. A browser needs a WAV header.
  const h = new DataView(new ArrayBuffer(44));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); h.setUint32(4, 36 + pcm.length, true); w(8, 'WAVE'); w(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, 24000, true); h.setUint32(28, 48000, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, 'data'); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44);
  return out;
}

export async function tts(req, env) {
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);
  if (env.ACCESS_CODE && req.headers.get('x-access-code') !== env.ACCESS_CODE) return json({ error: 'Wrong or missing access code' }, 401);
  if (!env.GEMINI_KEY) return json({ error: 'No GEMINI_KEY is set on the server' }, 500);
  let b;
  try { b = await req.json() } catch (e) { return json({ error: 'Bad request' }, 400) }
  const text = String(b.text || '').trim().slice(0, 700);
  if (!text) return json({ error: 'No text' }, 400);
  const voice = b.gender === 'male' ? (env.GEMINI_VOICE_MALE || 'Charon') : (env.GEMINI_VOICE || 'Kore');
  const model = env.GEMINI_TTS_MODEL || 'gemini-3.1-flash-tts-preview';
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Say in a warm, natural, friendly voice: ' + text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
        }
      })
    });
    const j = await r.json();
    if (!r.ok) return json({ error: (j.error && j.error.message) || 'Gemini refused the request' }, 502);
    const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    const part = parts.filter(p => p.inlineData && p.inlineData.data)[0];
    if (!part) return json({ error: 'Gemini returned no audio' }, 502);
    const pcm = Uint8Array.from(atob(part.inlineData.data), c => c.charCodeAt(0));
    return new Response(wav(pcm), { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' } });
  } catch (e) {
    return json({ error: 'Voice error: ' + ((e && e.message) || String(e)) }, 502);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/companion') return companion(req, env);
    if (url.pathname === '/api/tts') return tts(req, env);
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  }
};