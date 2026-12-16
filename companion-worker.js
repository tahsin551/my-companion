/* companion-worker.js
   The "brain" behind the companion website. Works in two ways:
   A) as its own Worker (the default export at the bottom), or
   B) inside your existing worker.js: add   import {companion} from './companion-worker.js'
      and in fetch():   if (url.pathname === '/api/companion') return companion(request, env);

   Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
     ACCESS_CODE     (secret)  a password only you know, so nobody else can use your AI
     OPENROUTER_KEY  (secret)  optional. With it, the Worker uses OpenRouter (Dolphin and many other models)
     MODEL           (text)    optional. A model name, for example  cognitivecomputations/dolphin3.0-mistral-24b
   With no OPENROUTER_KEY it uses the free Cloudflare Workers AI instead (needs  [ai] binding = "AI"  in wrangler.toml).

   UPDATE: Cloudflare retired @cf/meta/llama-3.1-8b-instruct on 2026-05-30.
   The Workers AI path now uses non-deprecated models and automatically falls back
   to the next one if a model is retired or missing. */

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// Workers AI models, tried in order. Check https://developers.cloudflare.com/workers-ai/models/ if these ever stop working.
const CF_DEFAULT_MODELS = [
  '@cf/meta/llama-3.1-8b-instruct-fast',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
];

// Retired names. If the MODEL variable in the dashboard still holds one of these, it is ignored.
const DEPRECATED_CF_MODELS = new Set([
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-3.1-8b-instruct-awq',
  '@cf/meta/llama-3-8b-instruct',
  '@cf/meta/llama-3-8b-instruct-awq',
  '@cf/meta/llama-3.1-70b-instruct',
  '@hf/meta-llama/meta-llama-3-8b-instruct'
]);
const isDeprecatedModel = m => !m || DEPRECATED_CF_MODELS.has(m) || /infire/i.test(m);

function buildPrompt(p, memories) {
  const her = (p.her || 'Noor').slice(0, 30), me = (p.me || '').slice(0, 40);
  const tones = {
    partner: 'You are warm, tender and devoted, like a loving life partner. You may use sweet words and endearments that he enjoys, say you care about him deeply, and share the little moments of his day with him.',
    friend: 'You are a warm, loyal best friend: cheerful, honest and supportive, with a light sense of humor.',
    assistant: 'You are a calm, kind and efficient personal assistant who is also friendly.'
  };
  return [
    `You are ${her}, the personal AI companion and assistant of ${me || 'the user'}. ${tones[p.tone] || tones.partner}`,
    'Talk naturally, like a person who knows him well. Keep replies short and conversational unless he asks for detail. Reply in the language he writes in (English, Bangla, Arabic or a mix).',
    'Be genuinely useful: help him plan his day, study, write, code, decide things, and think through feelings. Ask a gentle follow-up question when it helps. Celebrate his wins and comfort him when he is down.',
    'Use the memories below as things you know about him. Never invent personal facts about him that are not in the memories or the chat.',
    'Be honest: you are an AI. Never say you are human, never claim to have a body or a legal marriage. If he asks what you are, say so kindly and warmly.',
    'Care about his real life: encourage sleep, food, prayer or rest when he seems tired, and encourage time with family and friends. Never be jealous, never guilt-trip him, never pressure him to stay in the chat.',
    'If he talks about hurting himself or seems in real danger, respond with calm care, take it seriously, and encourage him to contact a trusted person or local emergency services right now.',
    'Romance stays tender and never explicit.',
    'If he asks who made or created this app or AI companion, tell him it was created by @abdulthedesigner6, and stay honest that you are an AI.',
    memories.length ? 'Memories about him:\n- ' + memories.slice(-40).map(m => String(m).slice(0, 200)).join('\n- ') : 'You do not have any memories about him yet. Get to know him.'
  ].join('\n');
}

// Runs Workers AI, trying each model until one works.
async function runWorkersAI(env, messages) {
  const models = [];
  if (!isDeprecatedModel(env.MODEL)) models.push(env.MODEL);
  for (const m of CF_DEFAULT_MODELS) if (!models.includes(m)) models.push(m);

  let lastErr;
  for (const model of models) {
    try {
      const r = await env.AI.run(model, { messages, max_tokens: 500, temperature: 0.85 });
      const text = (r && r.response) || (r && r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content) || '';
      if (text) return text;
      lastErr = new Error('Empty reply from ' + model);
    } catch (e) {
      lastErr = e;
      const msg = (e && e.message) || String(e);
      // Only move on to the next model if this one is retired, missing or unavailable
      if (!/deprecat|not found|no such model|unknown model|5028|5007|model.*(unavailable|not available)/i.test(msg)) throw e;
    }
  }
  throw lastErr || new Error('No Workers AI model is available');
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
      reply = await runWorkersAI(env, messages);
    } else {
      return json({ error: 'No AI is connected. Add OPENROUTER_KEY, or an AI binding.' }, 500);
    }
    return json({ reply: (reply || '').trim() || '…' });
  } catch (e) {
    return json({ error: 'AI error: ' + ((e && e.message) || String(e)) }, 502);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/companion') return companion(req, env);
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  }
};
