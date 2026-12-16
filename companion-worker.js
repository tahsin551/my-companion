/* companion-worker.js
   The "brain" behind the companion website. Works in two ways:
   A) as its own Worker (the default export at the bottom), or
   B) inside your existing worker.js: add   import {companion} from './companion-worker.js'
      and in fetch():   if (url.pathname === '/api/companion') return companion(request, env);

   Settings (Cloudflare dashboard > your Worker > Settings > Variables and Secrets):
     ACCESS_CODE     (secret)  a password only you know, so nobody else can use your AI
     OPENROUTER_KEY  (secret)  optional. With it, the Worker uses OpenRouter (Dolphin and many other models)
     MODEL           (text)    optional. A model name, for example  cognitivecomputations/dolphin3.0-mistral-24b
   With no OPENROUTER_KEY it uses the free Cloudflare Workers AI instead (needs  [ai] binding = "AI"  in wrangler.toml). */

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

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
      const r = await env.AI.run(env.MODEL || '@cf/meta/llama-3.1-8b-instruct', { messages, max_tokens: 500, temperature: 0.85 });
      reply = r.response;
    } else {
      return json({ error: 'No AI is connected. Add OPENROUTER_KEY, or an AI binding.' }, 500);
    }
    return json({ reply: (reply || '').trim() || '…' });
  } catch (e) {
    return json({ error: 'The AI could not answer right now. Please try again.' }, 502);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api/companion') return companion(req, env);
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  }
};



