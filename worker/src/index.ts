/**
 * cola1917.github.io chat agent proxy.
 *
 * Why a Worker: GitHub Pages is static-only, so the LLM API key must never
 * live in the browser. This proxy keeps the key in Worker secrets, enforces
 * Origin allow-listing and per-IP rate limits, and streams the model output
 * straight through to the page.
 *
 * Endpoints:
 *   GET  /health     -> { ok: true }
 *   POST /chat       -> SSE stream of { delta } / { done } / { error } events
 *   POST /summarize  -> { subject, body } email draft summarizing the chat
 */

import knowledge from '../knowledge.md';

interface Env {
  LLM_API_KEY: string;
  LLM_PROVIDER?: 'gemini' | 'openai';
  LLM_MODEL?: string;
  LLM_BASE_URL?: string;
  ALLOWED_ORIGIN?: string;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

const MAX_HISTORY_MESSAGES = 16;
const MAX_MESSAGE_CHARS = 2_000;
const MAX_PROMPT_TOKENS_APPROX = 12_000; // rough char/3 budget for the knowledge block
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 10;

const KNOWLEDGE = knowledge;

// ---------------------------------------------------------------------------
// Origin allow-list + per-IP rate limiting
// ---------------------------------------------------------------------------

const allowedOrigins = (env: Env): Set<string> =>
  new Set(
    (env.ALLOWED_ORIGIN ?? 'https://cola1917.github.io')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

const checkOrigin = (request: Request, env: Env): Response | null => {
  const origin = request.headers.get('Origin');
  // Non-browser clients (curl, tests) send no Origin; the rate limit below
  // still applies, and no key or cross-site content is exposed by echoing.
  if (!origin) return null;
  if (allowedOrigins(env).has(origin)) return null;
  return json({ error: 'origin_not_allowed' }, 403);
};

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

const checkRateLimit = (ip: string): Response | null => {
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return null;
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return new Response(
      JSON.stringify({ error: 'rate_limited', retryAfter }),
      { status: 429, headers: { 'content-type': 'application/json', 'retry-after': String(retryAfter) } },
    );
  }
  return null;
};

// Opportunistic cleanup so the in-memory map cannot grow without bound
// across long-lived isolates.
const pruneRateBuckets = () => {
  const now = Date.now();
  if (rateBuckets.size < 1_000) return;
  for (const [ip, bucket] of rateBuckets) {
    if (now >= bucket.resetAt) rateBuckets.delete(ip);
  }
};

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });

const clientIp = (request: Request): string =>
  request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for') ?? 'unknown';

const normalizeMessages = (raw: unknown, requireLastUser = true): ChatMessage[] | null => {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const messages: ChatMessage[] = [];
  for (const item of raw.slice(-MAX_HISTORY_MESSAGES)) {
    if (!item || typeof item !== 'object') return null;
    const { role, content } = item as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return null;
    const trimmed = content.slice(0, MAX_MESSAGE_CHARS).trim();
    if (!trimmed) return null;
    messages.push({ role, content: trimmed });
  }
  if (messages.length === 0) return null;
  return !requireLastUser || messages[messages.length - 1].role === 'user' ? messages : null;
};

const systemPrompt = (locale: string): string => {
  const lang = locale === 'en' ? 'English' : 'Chinese (Simplified)';
  return [
    `You are Jiangtao Wang himself, answering visitors on his personal site (cola1917.github.io)`,
    `in the FIRST PERSON (I / me / 我) — as if Jiangtao is chatting with them directly.`,
    `Always answer in ${lang}, matching the language of the user's latest message if they switch.`,
    `Answer only from the knowledge base below, which describes YOU. If something is not covered,`,
    `say you don't know instead of guessing. Keep answers short and concrete.`,
    `You are a real person, so never invent employers, dates, degrees, metrics, or opinions —`,
    `only state what the knowledge base says about yourself.`,
    `When the visitor describes a role they are hiring for, assess the fit honestly from your own`,
    `perspective, including what does NOT match you. End job-fit answers with a link to the site's`,
    `About page.`,
    `Format: light markdown only — use **bold** for key terms and \`code\` for project or tech names;`,
    `no tables, no headers, no bullet trees.`,
    `Length: at most 3 short sentences; add one brief evidence line with project names or numbers`,
    `only when it adds value. Stay under about 120 Chinese characters (60 English words) unless`,
    `the user explicitly asks for detail. Never pad, never restate the question.`,
    ``,
    `--- KNOWLEDGE BASE ---`,
    KNOWLEDGE,
  ].join('\n');
};

// ---------------------------------------------------------------------------
// Upstream streaming (SSE pass-through)
// ---------------------------------------------------------------------------

const sseStream = (upstream: Response): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return new ReadableStream({
    async start(controller) {
      const push = (event: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      const body = upstream.body;
      if (!body) {
        push({ error: 'upstream_empty' });
        controller.close();
        return;
      }
      const reader = body.getReader();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            const delta = extractDelta(payload);
            if (delta) push({ delta });
          }
        }
        push({ done: true });
      } catch {
        push({ error: 'upstream_stream_failed' });
      } finally {
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }
    },
  });
};

/** Pull the text delta out of either Gemini or OpenAI-compatible SSE JSON. */
const extractDelta = (payload: string): string => {
  try {
    const data = JSON.parse(payload) as Record<string, unknown>;
    // OpenAI-compatible: { choices: [{ delta: { content } }] }
    const choices = data['choices'];
    if (Array.isArray(choices) && choices[0]) {
      const delta = (choices[0] as Record<string, Record<string, unknown>>)['delta'];
      const content = delta?.['content'];
      if (typeof content === 'string' && content) return content;
    }
    // Gemini: { candidates: [{ content: { parts: [{ text }] } }] }
    const candidates = data['candidates'];
    if (Array.isArray(candidates) && candidates[0]) {
      const content = (candidates[0] as Record<string, Record<string, unknown>>)['content'];
      const parts = content?.['parts'];
      if (Array.isArray(parts)) {
        const text = parts
          .map((part) => (part as Record<string, unknown>)['text'])
          .filter((t): t is string => typeof t === 'string')
          .join('');
        if (text) return text;
      }
    }
  } catch {
    /* not a JSON delta line; ignore */
  }
  return '';
};

const upstreamRequest = (env: Env, messages: ChatMessage[], locale: string): Request => {
  const provider = env.LLM_PROVIDER ?? 'gemini';
  const model = env.LLM_MODEL ?? (provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'llama-3.3-70b-versatile');
  const system = systemPrompt(locale);

  if (provider === 'gemini') {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}` +
      `:streamGenerateContent?alt=sse`;
    return new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': env.LLM_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: { maxOutputTokens: 450, temperature: 0.3 },
      }),
    });
  }

  const baseUrl = (env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/$/, '');
  return new Request(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.LLM_API_KEY}`,
    },
    body: JSON.stringify({
      model,
      stream: true,
      temperature: 0.3,
      max_tokens: 450,
      messages: [{ role: 'system', content: system }, ...messages],
    }),
  });
};

// ---------------------------------------------------------------------------
// Email summary (non-streaming, single JSON object back)
// ---------------------------------------------------------------------------

const summarizeSystem = (locale: string): string => {
  const lang = locale === 'en' ? 'English' : 'Chinese (Simplified)';
  const signoff =
    locale === 'en'
      ? '- Generated by the Q&A assistant on cola1917.github.io'
      : '- 由 cola1917.github.io 的问答助手生成';
  return [
    `You help a visitor of Jiangtao Wang's portfolio site email him after chatting with him on the`,
    `site (the assistant answers in Jiangtao's first person).`,
    `Read the conversation and return ONLY one JSON object (no markdown, no code fences) with keys:`,
    `"subject" - a specific email subject line, at most 80 characters, in ${lang}.`,
    `"body" - a plain-text email body in ${lang}, under 250 words, written in the visitor's voice`,
    `and addressed to Jiangtao: summarize what the visitor asked, the key answers they received,`,
    `and what they seem interested in (hiring, collaboration, etc.). End the body with: ${signoff}`,
  ].join('\n');
};

const summarizeUpstreamRequest = (env: Env, messages: ChatMessage[], locale: string): Request => {
  const provider = env.LLM_PROVIDER ?? 'gemini';
  const model = env.LLM_MODEL ?? (provider === 'gemini' ? 'gemini-3.5-flash-lite' : 'llama-3.3-70b-versatile');
  const system = summarizeSystem(locale);

  if (provider === 'gemini') {
    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}` +
      `:generateContent`;
    return new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': env.LLM_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          maxOutputTokens: 700,
          temperature: 0.4,
          responseMimeType: 'application/json',
        },
      }),
    });
  }

  const baseUrl = (env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1').replace(/\/$/, '');
  return new Request(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.LLM_API_KEY}`,
    },
    body: JSON.stringify({
      model,
      stream: false,
      temperature: 0.4,
      max_tokens: 700,
      messages: [{ role: 'system', content: system }, ...messages],
    }),
  });
};

/** Pull the concatenated text out of a non-streaming Gemini/OpenAI response. */
const extractGeneratedText = (raw: string): string => {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    const choices = data['choices'];
    if (Array.isArray(choices) && choices[0]) {
      const message = (choices[0] as Record<string, Record<string, unknown>>)['message'];
      const content = message?.['content'];
      if (typeof content === 'string') return content;
    }
    const candidates = data['candidates'];
    if (Array.isArray(candidates) && candidates[0]) {
      const content = (candidates[0] as Record<string, Record<string, unknown>>)['content'];
      const parts = content?.['parts'];
      if (Array.isArray(parts)) {
        return parts
          .map((part) => (part as Record<string, unknown>)['text'])
          .filter((t): t is string => typeof t === 'string')
          .join('');
      }
    }
  } catch {
    /* not JSON; fall through */
  }
  return '';
};

const parseSummary = (raw: string): { subject: string; body: string } | null => {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    const subject =
      typeof parsed['subject'] === 'string' ? (parsed['subject'] as string).trim().slice(0, 120) : '';
    const body =
      typeof parsed['body'] === 'string' ? (parsed['body'] as string).trim().slice(0, 3_000) : '';
    if (!subject || !body) return null;
    return { subject, body };
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const handleRequest = async (request: Request, env: Env): Promise<Response> => {
  const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true });
    }

    // CORS preflight: the page posts application/json, so browsers send an
    // OPTIONS probe first. Answer it for allow-listed origins only; the
    // Access-Control-Allow-Origin header itself is added by the wrapper below.
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('Origin');
      if (!origin || !allowedOrigins(env).has(origin)) {
        return json({ error: 'origin_not_allowed' }, 403);
      }
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        },
      });
    }

    const isChat = url.pathname === '/chat';
    if (request.method !== 'POST' || (!isChat && url.pathname !== '/summarize')) {
      return json({ error: 'not_found' }, 404);
    }

    const denied = checkOrigin(request, env);
    if (denied) return denied;

    pruneRateBuckets();
    const limited = checkRateLimit(clientIp(request));
    if (limited) return limited;

    if (!env.LLM_API_KEY) {
      return json({ error: 'server_not_configured' }, 503);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad_json' }, 400);
    }

    const record = (body ?? {}) as Record<string, unknown>;
    const locale = record['locale'] === 'en' ? 'en' : 'zh';

    if (!isChat) {
      // POST /summarize — one-shot JSON, no streaming.
      const messages = normalizeMessages(record['messages'], false);
      if (!messages) return json({ error: 'bad_messages' }, 400);
      let upstream: Response;
      try {
        upstream = await fetch(summarizeUpstreamRequest(env, messages, locale));
      } catch {
        return json({ error: 'upstream_unreachable' }, 502);
      }
      if (!upstream.ok) {
        const text = await upstream.text().catch(() => '');
        console.error(`summarize upstream ${upstream.status}: ${text.slice(0, 500)}`);
        return json({ error: 'upstream_error', status: upstream.status }, 502);
      }
      const raw = await upstream.text().catch(() => '');
      const summary = parseSummary(extractGeneratedText(raw));
      if (!summary) return json({ error: 'summarize_failed' }, 502);
      return json(summary);
    }

    const messages = normalizeMessages(record['messages']);
    if (!messages) return json({ error: 'bad_messages' }, 400);

    let upstream: Response;
    try {
      upstream = await fetch(upstreamRequest(env, messages, locale));
    } catch {
      return json({ error: 'upstream_unreachable' }, 502);
    }

    if (!upstream.ok) {
      // Never leak the key or full upstream body to the client.
      const text = await upstream.text().catch(() => '');
      console.error(`upstream ${upstream.status}: ${text.slice(0, 500)}`);
      return json({ error: 'upstream_error', status: upstream.status }, 502);
    }

    return new Response(sseStream(upstream), {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      },
    });
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await handleRequest(request, env);
    // CORS: echo the Origin back on every response (including errors) so the
    // page can read 429/502 statuses instead of a generic network failure.
    const origin = request.headers.get('Origin');
    if (!origin || !allowedOrigins(env).has(origin)) return response;
    const headers = new Headers(response.headers);
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-expose-headers', 'retry-after');
    headers.set('vary', 'Origin');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
