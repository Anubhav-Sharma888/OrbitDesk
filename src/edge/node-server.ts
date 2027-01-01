// Local Node 24 edge runner for `npm run edge:dev`.
// Runs the exact same Cloudflare Worker handler against InMemoryD1Database
// for instant zero-cost local testing of the v3 Living Orbit UI, OAuth 2.1 + PKCE,
// and remote Streamable HTTP /mcp. Binds 127.0.0.1 only.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { InMemoryD1Database } from './in-memory-d1.js';
import { handleEdgeRequest } from './worker.js';
import type { EdgeEnv } from './types.js';

const host = process.env.WORKENVOY_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.PORT || process.env.WORKENVOY_PORT || '8787', 10);
const baseUrl = process.env.WORKENVOY_BASE_URL || `http://${host}:${port}`;

const db = new InMemoryD1Database();

const env: EdgeEnv = {
  DB: db,
  WORKENVOY_MODE: process.env.WORKENVOY_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted',
  WORKENVOY_BASE_URL: baseUrl,
  WORKENVOY_MASTER_KEY: process.env.WORKENVOY_MASTER_KEY || randomBytes(32).toString('base64'),
  OWNER_EMAIL: process.env.OWNER_EMAIL,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || 'local-dev-client-id',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || 'local-dev-client-secret',
  AI_PROVIDER: process.env.AI_PROVIDER,
  AI_API_KEY: process.env.AI_API_KEY,
  AI_API_KEYS: process.env.AI_API_KEYS,
  AI_BASE_URL: process.env.AI_BASE_URL,
  AI_MODEL: process.env.AI_MODEL,
  AI_BILLING_TIER: process.env.AI_BILLING_TIER,
  AI_FREE_PLAN_CONFIRMED: process.env.AI_FREE_PLAN_CONFIRMED,
  AI_PAYG_CONFIRMED: process.env.AI_PAYG_CONFIRMED,
  AI_FALLBACK_PROVIDERS: process.env.AI_FALLBACK_PROVIDERS,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_API_KEYS: process.env.GEMINI_API_KEYS,
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  GEMINI_BILLING_TIER: process.env.GEMINI_BILLING_TIER,
  GEMINI_FREE_PLAN_CONFIRMED: process.env.GEMINI_FREE_PLAN_CONFIRMED,
  GEMINI_PAYG_CONFIRMED: process.env.GEMINI_PAYG_CONFIRMED,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_API_KEYS: process.env.OPENAI_API_KEYS,
  OPENAI_MODEL: process.env.OPENAI_MODEL,
  OPENAI_PAYG_CONFIRMED: process.env.OPENAI_PAYG_CONFIRMED,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ANTHROPIC_API_KEYS: process.env.ANTHROPIC_API_KEYS,
  ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL,
  ANTHROPIC_PAYG_CONFIRMED: process.env.ANTHROPIC_PAYG_CONFIRMED,
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  GROQ_API_KEYS: process.env.GROQ_API_KEYS,
  GROQ_MODEL: process.env.GROQ_MODEL,
  GROQ_FREE_PLAN_CONFIRMED: process.env.GROQ_FREE_PLAN_CONFIRMED,
  GROQ_PAYG_CONFIRMED: process.env.GROQ_PAYG_CONFIRMED,
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
  OPENROUTER_API_KEYS: process.env.OPENROUTER_API_KEYS,
  OPENROUTER_MODEL: process.env.OPENROUTER_MODEL,
  OPENROUTER_FREE_PLAN_CONFIRMED: process.env.OPENROUTER_FREE_PLAN_CONFIRMED,
  OPENROUTER_PAYG_CONFIRMED: process.env.OPENROUTER_PAYG_CONFIRMED,
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
  DEEPSEEK_API_KEYS: process.env.DEEPSEEK_API_KEYS,
  DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL,
  DEEPSEEK_PAYG_CONFIRMED: process.env.DEEPSEEK_PAYG_CONFIRMED,
  MISTRAL_API_KEY: process.env.MISTRAL_API_KEY,
  MISTRAL_API_KEYS: process.env.MISTRAL_API_KEYS,
  MISTRAL_MODEL: process.env.MISTRAL_MODEL,
  MISTRAL_FREE_PLAN_CONFIRMED: process.env.MISTRAL_FREE_PLAN_CONFIRMED,
  MISTRAL_PAYG_CONFIRMED: process.env.MISTRAL_PAYG_CONFIRMED,
  XAI_API_KEY: process.env.XAI_API_KEY,
  XAI_API_KEYS: process.env.XAI_API_KEYS,
  XAI_MODEL: process.env.XAI_MODEL,
  XAI_PAYG_CONFIRMED: process.env.XAI_PAYG_CONFIRMED,
  TOGETHER_API_KEY: process.env.TOGETHER_API_KEY,
  TOGETHER_API_KEYS: process.env.TOGETHER_API_KEYS,
  TOGETHER_MODEL: process.env.TOGETHER_MODEL,
  TOGETHER_PAYG_CONFIRMED: process.env.TOGETHER_PAYG_CONFIRMED,
  FIREWORKS_API_KEY: process.env.FIREWORKS_API_KEY,
  FIREWORKS_API_KEYS: process.env.FIREWORKS_API_KEYS,
  FIREWORKS_MODEL: process.env.FIREWORKS_MODEL,
  FIREWORKS_PAYG_CONFIRMED: process.env.FIREWORKS_PAYG_CONFIRMED,
  STORAGE_SPREADSHEET_ID: process.env.STORAGE_SPREADSHEET_ID,
  MAX_BETA_TENANTS: process.env.MAX_BETA_TENANTS || '100',
};
// Forward any numbered key-pool env vars (e.g. GEMINI_API_KEY_2, GEMINI_API_KEY_3).
for (const [k, v] of Object.entries(process.env)) {
  if (/^[A-Z]+_API_KEY_\d+$/.test(k) && typeof v === 'string' && v.trim()) {
    (env as unknown as Record<string, unknown>)[k] = v;
  }
}

async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const url = new URL(req.url || '/', baseUrl);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      v.forEach(item => headers.append(k, item));
    } else {
      headers.set(k, v);
    }
  }
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url.href, { method, headers });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return new Request(url.href, {
    method,
    headers,
    body: Buffer.concat(chunks),
  });
}

async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headerEntries: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    const existing = headerEntries[key];
    if (existing === undefined) headerEntries[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headerEntries[key] = [existing, value];
  });
  res.writeHead(response.status, headerEntries);
  if (!response.body) {
    res.end();
    return;
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders?.();
    const reader = response.body.getReader();
    const onClose = () => {
      if (!res.writableEnded) {
        void reader.cancel().catch(() => {});
      }
    };
    res.once('close', onClose);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || res.writableEnded || res.destroyed) break;
        if (value && value.byteLength > 0) {
          const ok = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!ok) {
            await new Promise<void>(resolve => {
              const finishWait = () => {
                res.off('drain', finishWait);
                res.off('close', finishWait);
                res.off('error', finishWait);
                resolve();
              };
              res.once('drain', finishWait);
              res.once('close', finishWait);
              res.once('error', finishWait);
            });
          }
        }
      }
    } finally {
      res.off('close', onClose);
      try {
        reader.releaseLock();
      } catch {
        // Already released or canceled.
      }
      if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }
  const buf = Buffer.from(await response.arrayBuffer());
  res.end(buf);
}

const server = createServer(async (req, res) => {
  try {
    const webReq = await toWebRequest(req);
    const webRes = await handleEdgeRequest(webReq, env);
    await writeWebResponse(res, webRes);
  } catch (err) {
    console.error('Edge dev request failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Local edge server error.' } }));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.listen(port, host, () => {
  console.log(`WorkEnvoy Edge local dev server listening at ${baseUrl}`);
  console.log(`Mode: ${env.WORKENVOY_MODE} | Health: ${baseUrl}/api/health | MCP: ${baseUrl}/mcp`);
  if (env.WORKENVOY_MODE === 'self_hosted' && !env.OWNER_EMAIL?.trim()) {
    console.warn('WARNING: OWNER_EMAIL is not set. self_hosted OAuth callbacks will fail closed (403) until OWNER_EMAIL is configured.');
  }
  console.log('In-memory D1 database initialized (ephemeral local dev session).');
});
