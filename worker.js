/**
 * ============================================================================
 * website-chatbot-widget — OPTIONAL AI mode (Cloudflare Worker)
 * ============================================================================
 * This worker is OPTIONAL. The widget works fully without it: with no
 * "workerUrl" in the config, the widget answers using local keyword/fuzzy
 * matching inside the browser and needs no server and no API key.
 *
 * What this worker adds: a language model re-phrases the answer out of the
 * FAQ list you send it, so questions phrased very differently from your FAQ
 * titles still get answered. The model is strictly forbidden from answering
 * anything that is not covered by the FAQ text sent in the request (see
 * SYSTEM_PROMPT below). When the FAQs do not cover the question, the worker
 * returns known:false and the widget shows its honest "I don't know" message
 * plus the hand-off buttons. The model is never allowed to invent an answer.
 *
 * ----------------------------------------------------------------------------
 * REQUEST / RESPONSE CONTRACT
 * ----------------------------------------------------------------------------
 * POST /            Content-Type: application/json
 *   { "question": "when are you open?",
 *     "faqs": [ { "q": "What are your opening hours?",
 *                 "a": "Mon-Fri 9:00-18:00, Sat 9:00-16:00, closed Sun." } ],
 *     "businessName": "Fade & Co. Barbers" }
 *
 * 200 -> { "answer": "The shop is open Mon-Fri 9:00-18:00 ...", "known": true }
 *        { "answer": "",  "known": false }        <- not covered by the FAQs
 * 4xx/5xx -> { "error": "..." }                  <- widget falls back to local
 *
 * ----------------------------------------------------------------------------
 * AI BACKENDS (both optional, picked automatically, in this order)
 * ----------------------------------------------------------------------------
 * 1. Cloudflare Workers AI  — bind Workers AI as "AI" (see wrangler.toml).
 *    Runs on the free plan (Cloudflare's published free allocation is
 *    10,000 Neurons per day; a chat costs a small number of Neurons depending
 *    on the model — check Cloudflare's pricing page for current figures).
 *
 * 2. Bring-your-own Z.ai key — store it as a secret named ZAI_API_KEY.
 *    Uses Z.ai's OpenAI-compatible chat completions endpoint
 *    (https://api.z.ai/api/paas/v4/chat/completions) with the
 *    Authorization: Bearer <key> header. The default model is glm-5.3-flash
 *    (a Flash-family model); override it with the ZAI_MODEL variable if you
 *    want a different GLM model. You pay Z.ai directly for what you use.
 *
 * If NEITHER is configured, every request returns 503 and the widget silently
 * falls back to its built-in local matching. The widget never breaks.
 *
 * ----------------------------------------------------------------------------
 * DEPLOY WITH WRANGLER (CLI)
 * ----------------------------------------------------------------------------
 *   npm install -D wrangler
 *   npx wrangler login
 *
 * wrangler.toml next to worker.js:
 *   name = "website-chatbot-widget-ai"
 *   main = "worker.js"
 *   compatibility_date = "2025-01-01"
 *
 *   [vars]
 *   ALLOWED_ORIGIN = "https://your-site.example"   # or "*" (default) for any origin
 *   RATE_LIMIT_PER_MIN = "20"                      # per-IP, best-effort (see below)
 *   # ZAI_MODEL = "glm-5.3-flash"                  # optional Z.ai model override
 *
 *   [ai]
 *   binding = "AI"                                 # enables the Workers AI path
 *
 *   npx wrangler deploy
 *   npx wrangler secret put ZAI_API_KEY            # only if you use the Z.ai path
 *
 * ----------------------------------------------------------------------------
 * DEPLOY FROM THE DASHBOARD (no CLI)
 * ----------------------------------------------------------------------------
 *   Cloudflare Dashboard -> Workers & Pages -> Create -> Worker -> "Hello world"
 *   - Replace the editor contents with this file, Deploy.
 *   - Settings -> Bindings -> Add:
 *       * AI binding, variable name "AI"          (Workers AI path), OR
 *       * Secret, name "ZAI_API_KEY"              (Z.ai path)
 *   - Settings -> Variables and Secrets -> add plain-text variables:
 *       ALLOWED_ORIGIN (your site URL) and RATE_LIMIT_PER_MIN ("20")
 *   - Your endpoint is https://<worker-name>.<account>.workers.dev
 *
 * Then add to the widget config on your site:
 *   "workerUrl": "https://your-worker.your-account.workers.dev"
 *
 * ----------------------------------------------------------------------------
 * PRIVACY / NOTES
 * ----------------------------------------------------------------------------
 * - This worker does NOT log, store or forward conversations. Do not add
 *   console.log() calls that print question or answer bodies.
 * - The per-IP rate limiter below is best-effort only: it lives in the
 *   isolate's memory, so it resets when Cloudflare recycles the isolate and
 *   each running isolate counts separately. It stops obvious abuse, but it is
 *   NOT a hard quota. For strict limits, add a Cloudflare WAF rate-limiting
 *   rule on this route (available on the free plan).
 * ============================================================================
 */

'use strict';

/** Hard input limits (mirrored by the widget's own client-side clamps). */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_QUESTION = 500;
const MAX_FAQS = 50;
const MAX_FAQ_Q = 300;
const MAX_FAQ_A = 2000;
const MAX_BUSINESS_NAME = 120;
const MAX_ANSWER = 1500;

/** Model used when the Workers AI binding ("env.AI") is present. */
const WORKERS_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct';

/** Default model for the bring-your-own Z.ai key path. */
const ZAI_DEFAULT_MODEL = 'glm-5.3-flash';
const ZAI_CHAT_URL = 'https://api.z.ai/api/paas/v4/chat/completions';

/** The model must reply with exactly this token when the FAQs don't cover it. */
const UNKNOWN_TOKEN = 'UNKNOWN';

/**
 * The system prompt is deliberately strict: the model may ONLY rephrase
 * facts that appear in the FAQ list we forward, and must answer UNKNOWN
 * otherwise. This is what keeps the widget honest in AI mode.
 */
function systemPrompt(businessName) {
  const who = businessName ? ` for "${businessName}"` : '';
  return [
    `You are a short FAQ assistant${who} on a small-business website.`,
    '',
    'STRICT RULES:',
    '1. Answer ONLY using the question/answer pairs listed in the user message.',
    `2. If the FAQs do not cover the question, reply with exactly: ${UNKNOWN_TOKEN}`,
    '3. Never use outside knowledge. Never guess. Never invent names, prices,',
    '   opening times, policies or contact details.',
    '4. Copy concrete facts (prices, times, addresses, numbers) verbatim from',
    '   the FAQ answers. You may smooth the wording, not the facts.',
    '5. Reply in 1-3 short sentences, plain text only. No lists, no markdown.',
  ].join('\n');
}

/** Renders the FAQ list into the user message sent to the model. */
function faqBlock(faqs) {
  return faqs
    .map((f, i) => `[${i + 1}] Q: ${f.q}\n    A: ${f.a}`)
    .join('\n');
}

function userMessage(question, faqs) {
  return [
    'FAQ list (your only source of truth):',
    faqBlock(faqs),
    '',
    `Customer question: ${question}`,
    '',
    `Answer using ONLY the FAQ list above. If it is not covered, reply with exactly ${UNKNOWN_TOKEN}.`,
  ].join('\n');
}

/* ------------------------------ helpers ------------------------------ */

function clampStr(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...cors,
    },
  });
}

/**
 * CORS. Set ALLOWED_ORIGIN to your site URL (or a comma-separated list) to
 * restrict who may call the worker; the default "*" allows any origin, which
 * is acceptable here because the endpoint holds no secrets and accepts only
 * public FAQ text.
 */
function corsFor(request, env) {
  const configured = String((env && env.ALLOWED_ORIGIN) || '*').trim() || '*';
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (configured === '*') {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }
  const allowed = configured.split(',').map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  if (allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

/**
 * Best-effort per-IP rate limiting, in-memory per isolate. Reset on recycle
 * and counted per isolate, so treat it as an abuse brake, not a quota.
 */
const rateHits = new Map();

function isRateLimited(request, env) {
  const limit = parseInt(String((env && env.RATE_LIMIT_PER_MIN) || '20'), 10);
  const perMinute = Number.isFinite(limit) && limit > 0 ? limit : 20;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();

  // Opportunistic cleanup so the map cannot grow without bound.
  if (rateHits.size > 5000) {
    for (const [key, rec] of rateHits) {
      if (now - rec.start > 60_000) rateHits.delete(key);
    }
  }

  const rec = rateHits.get(ip);
  if (!rec || now - rec.start > 60_000) {
    rateHits.set(ip, { start: now, n: 1 });
    return false;
  }
  rec.n += 1;
  return rec.n > perMinute;
}

/** Validates and normalises the request body. Returns { error } or the parts. */
function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body must be a JSON object.' };
  }
  const question = clampStr(body.question, MAX_QUESTION + 1);
  if (!question) return { error: '"question" must be a non-empty string.' };
  if (body.question && typeof body.question === 'string' && body.question.length > MAX_QUESTION) {
    return { error: `"question" is limited to ${MAX_QUESTION} characters.` };
  }
  if (!Array.isArray(body.faqs) || body.faqs.length === 0) {
    return { error: '"faqs" must be a non-empty array of { q, a } objects.' };
  }
  if (body.faqs.length > MAX_FAQS) {
    return { error: `"faqs" is limited to ${MAX_FAQS} entries.` };
  }
  const faqs = [];
  for (let i = 0; i < body.faqs.length; i++) {
    const item = body.faqs[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: `"faqs[${i}]" must be an object with "q" and "a".` };
    }
    const q = clampStr(item.q, MAX_FAQ_Q + 1);
    const a = clampStr(item.a, MAX_FAQ_A + 1);
    if (!q || !a) return { error: `"faqs[${i}].q" and ".a" must be non-empty strings.` };
    if (item.q.length > MAX_FAQ_Q) return { error: `"faqs[${i}].q" is limited to ${MAX_FAQ_Q} characters.` };
    if (item.a.length > MAX_FAQ_A) return { error: `"faqs[${i}].a" is limited to ${MAX_FAQ_A} characters.` };
    faqs.push({ q, a });
  }
  const businessName = clampStr(body.businessName, MAX_BUSINESS_NAME);
  return { question, faqs, businessName };
}

/* ------------------------------ AI backends ------------------------------ */

/** Cloudflare Workers AI (env.AI binding). Free-tier friendly. */
async function askWorkersAI(env, system, user) {
  const out = await env.AI.run(WORKERS_AI_MODEL, {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    max_tokens: 256,
    temperature: 0,
  });
  // Workers AI returns { response: "..." } for this model family.
  const text =
    typeof out === 'string'
      ? out
      : (out && typeof out === 'object' && (out.response || out.result && out.result.response)) || '';
  return String(text || '');
}

/** Bring-your-own Z.ai key (env.ZAI_API_KEY secret, optional ZAI_MODEL var). */
async function askZai(env, system, user) {
  const res = await fetch(ZAI_CHAT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.ZAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: String(env.ZAI_MODEL || ZAI_DEFAULT_MODEL),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.1,
      max_tokens: 256,
    }),
  });
  if (!res.ok) {
    throw new Error(`Z.ai request failed with status ${res.status}`);
  }
  const data = await res.json();
  const text = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : '';
  return String(text || '');
}

/** The model replied UNKNOWN (or an equivalent short refusal) -> not covered. */
function isUnknownReply(reply) {
  const t = reply.trim();
  if (!t) return true;
  if (t.length <= 40 && /^unknown\b/i.test(t)) return true;
  if (t.length <= 60 && /^i (don't|do not|can't|cannot) know/i.test(t)) return true;
  return false;
}

/* ------------------------------ entry point ------------------------------ */

export default {
  async fetch(request, env) {
    const cors = corsFor(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST') {
      return json({ error: 'Use POST with a JSON body: { question, faqs, businessName }.' }, 405, {
        ...cors,
        Allow: 'POST, OPTIONS',
      });
    }

    try {
      if (isRateLimited(request, env)) {
        return json({ error: 'Too many requests. Please try again in a minute.' }, 429, cors);
      }

      const declaredLength = Number(request.headers.get('Content-Length') || 0);
      if (declaredLength > MAX_BODY_BYTES) {
        return json({ error: `Request body is limited to ${MAX_BODY_BYTES / 1024} KB.` }, 413, cors);
      }
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) {
        return json({ error: `Request body is limited to ${MAX_BODY_BYTES / 1024} KB.` }, 413, cors);
      }

      let body;
      try {
        body = JSON.parse(raw);
      } catch (err) {
        return json({ error: 'Body must be valid JSON.' }, 400, cors);
      }

      const parts = validateBody(body);
      if (parts.error) return json({ error: parts.error }, 400, cors);

      const system = systemPrompt(parts.businessName);
      const user = userMessage(parts.question, parts.faqs);

      let reply = '';
      if (env && env.AI) {
        reply = await askWorkersAI(env, system, user);
      } else if (env && env.ZAI_API_KEY) {
        reply = await askZai(env, system, user);
      } else {
        return json(
          { error: 'No AI backend configured. Bind Workers AI as "AI" or set the ZAI_API_KEY secret (see the header of worker.js).' },
          503,
          cors
        );
      }

      if (isUnknownReply(reply)) {
        // Not covered by the FAQs: the widget will show its honest
        // "I don't know" message plus the hand-off buttons.
        return json({ answer: '', known: false }, 200, cors);
      }
      return json({ answer: clampStr(reply, MAX_ANSWER), known: true }, 200, cors);
    } catch (err) {
      // Never leak upstream error details to the caller. The widget falls
      // back to local matching whenever it receives an error response.
      return json({ error: 'The AI request failed. Please try again.' }, 502, cors);
    }
  },
};
