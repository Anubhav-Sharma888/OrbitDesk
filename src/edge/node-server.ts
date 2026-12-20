// Local Node 24 edge runner for `npm run edge:dev`.
// Runs the exact same Cloudflare Worker handler against InMemoryD1Database
// for instant zero-cost local testing of the v3 Living Orbit UI, OAuth 2.1 + PKCE,
// and remote Streamable HTTP /mcp. Binds 127.0.0.1 only.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { InMemoryD1Database } from './in-memory-d1.js';
import { handleEdgeRequest } from './worker.js';
import type { EdgeEnv } from './types.js';

const host = process.env.ORBITDESK_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.PORT || process.env.ORBITDESK_PORT || '8787', 10);
const baseUrl = process.env.ORBITDESK_BASE_URL || `http://${host}:${port}`;

const db = new InMemoryD1Database();

const env: EdgeEnv = {
  DB: db,
  ORBITDESK_MODE: process.env.ORBITDESK_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted',
  ORBITDESK_BASE_URL: baseUrl,
  ORBITDESK_MASTER_KEY: process.env.ORBITDESK_MASTER_KEY || randomBytes(32).toString('base64'),
  OWNER_EMAIL: process.env.OWNER_EMAIL,
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || 'local-dev-client-id',
  GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || 'local-dev-client-secret',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  GEMINI_MODEL: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  GROQ_API_KEY: process.env.GROQ_API_KEY,
  MAX_BETA_TENANTS: process.env.MAX_BETA_TENANTS || '100',
};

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
    }
    res.end(JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'Local edge server error.' } }));
  }
});

server.listen(port, host, () => {
  console.log(`OrbitDesk Edge local dev server listening at ${baseUrl}`);
  console.log(`Mode: ${env.ORBITDESK_MODE} | Health: ${baseUrl}/api/health | MCP: ${baseUrl}/mcp`);
  console.log('In-memory D1 database initialized (ephemeral local dev session).');
});
