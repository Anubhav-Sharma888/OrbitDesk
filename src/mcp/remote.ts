// WorkEnvoy Live Remote Streamable HTTP MCP Server (Cloudflare Workers + D1)
// Supports MCP protocols 2025-03-26 and 2024-11-05 over Streamable HTTP:
// - POST /mcp   (JSON-RPC 2.0 single request or bounded batch)
// - GET /mcp    (405 Method Not Allowed — stateless JSON mode without SSE push)
// - DELETE /mcp (cleans up tenant-scoped MCP session)
//
// Security invariants:
// - Zero Node-only imports (pure Web Crypto + Fetch + URL — Workers-safe).
// - Every request requires a valid OAuth 2.1 Bearer token (401 + WWW-Authenticate).
// - Every tool call opens EdgeD1Store strictly for tenant.tenantId (zero cross-tenant leakage).
// - Scope enforcement per tool: workenvoy:read | workenvoy:write | workenvoy:sync.
// - Explicitly NO send_email / draft.send tool: reply drafts always require human confirmation in WorkEnvoy UI.
// - Google Classroom is strictly read-only.
// - Calendar writes strictly verify writable === true && accessRole in ['owner', 'writer'].

import { AppError, type Clock, type ConnectionView, type Ids } from '../shared/contracts.js';
import { EdgeD1Store, randomToken } from '../edge/d1-store.js';
import { checkRateLimit } from '../edge/oauth/crypto.js';
import { authenticateMcpRequest } from '../edge/oauth21.js';
import type { EdgeEnv, TenantContext } from '../edge/types.js';
import {
 REMOTE_TOOLS,
 REMOTE_TOOL_NAMES,
 buildSummary,
 hasScope,
 type AppPermissionSelection,
 type CalendarAccess,
 type ClassroomAccess,
 type ContactsAccess,
 type DocsAccess,
 type DriveAccess,
 type GmailAccess,
 type RemoteToolDef,
 type SheetsAccess,
 type SlidesAccess,
 type TasksAccess,
 type ToolContext
} from './remote/tool-schemas.js';

export {
 REMOTE_TOOLS,
 REMOTE_TOOL_NAMES,
 type AppPermissionSelection,
 type CalendarAccess,
 type ClassroomAccess,
 type ContactsAccess,
 type DocsAccess,
 type DriveAccess,
 type GmailAccess,
 type RemoteToolDef,
 type SheetsAccess,
 type SlidesAccess,
 type TasksAccess,
 type ToolContext
};

export const SUPPORTED_MCP_PROTOCOLS = ['2025-03-26', '2024-11-05'] as const;
export const REMOTE_SERVER_INFO = { name: 'workenvoy-remote-mcp', version: '6.0.0' };
const MCP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BATCH_SIZE = 20;
const MCP_RATE_LIMIT_MAX = 120;
const MCP_RATE_LIMIT_WINDOW_MS = 60_000;

// Selective D1 record kinds per MCP tool (null => full tenant load for broad snapshots / agent).
const MCP_TOOL_RECORD_KINDS: Record<string, readonly string[] | null> = {
 workenvoy_workspace_summary: null,
 workenvoy_run_agent: null,
 workenvoy_list_accounts: ['edge_connections'],
 workenvoy_plan_connection: [],
 workenvoy_list_tasks: ['tasks', 'category_rules'],
 workenvoy_get_task: ['tasks', 'sources'],
 workenvoy_create_task: ['tasks', 'category_rules', 'settings'],
 workenvoy_update_task: ['tasks', 'category_rules', 'task-controls'],
 workenvoy_complete_task: ['tasks', 'category_rules', 'task-controls'],
 workenvoy_categorize_task: ['tasks', 'category_rules', 'task-controls'],
 workenvoy_list_sources: ['sources'],
 workenvoy_list_calendars: ['calendars'],
 workenvoy_add_to_calendar: ['calendars', 'tasks', 'task-controls', 'settings', 'edge_connections'],
 workenvoy_list_drafts: ['drafts'],
 workenvoy_create_reply_draft: ['sources', 'drafts', 'edge_connections'],
 workenvoy_list_routes: ['routes', 'category_rules'],
 workenvoy_preview_route: ['routes', 'tasks', 'calendars', 'settings', 'edge_connections', 'category_rules'],
 workenvoy_save_route: ['routes', 'calendars', 'edge_connections', 'settings'],
 workenvoy_list_activity: ['activity'],
 workenvoy_sync_now: ['edge_connections', 'tasks', 'task-controls', 'sources', 'calendars', 'category_rules', 'settings'],
 workenvoy_update_settings: ['settings'],
 workenvoy_list_google_tasklists: ['edge_connections'],
 workenvoy_list_google_tasks: ['edge_connections'],
 workenvoy_create_google_task: ['edge_connections'],
 workenvoy_complete_google_task: ['edge_connections'],
 workenvoy_search_drive: ['edge_connections'],
 workenvoy_read_doc: ['edge_connections'],
 workenvoy_create_doc: ['edge_connections'],
 workenvoy_read_sheet: ['edge_connections'],
 workenvoy_append_sheet_row: ['edge_connections'],
 workenvoy_search_contacts: ['edge_connections'],
 workenvoy_read_slides: ['edge_connections'],
 gmail_read_thread_live: ['edge_connections'],
 gmail_list_live: ['edge_connections'],
 gmail_read_live: ['edge_connections'],
 gmail_read_attachment: ['edge_connections'],
 gmail_create_draft: ['edge_connections', 'drafts', 'activity'],
 zoho_list_messages_live: ['edge_connections'],
 zoho_read_message_live: ['edge_connections'],
 zoho_create_draft: ['edge_connections', 'drafts', 'activity'],
 outlook_list_messages_live: ['edge_connections'],
 outlook_read_message_live: ['edge_connections'],
 outlook_create_draft: ['edge_connections', 'drafts', 'activity'],
 classroom_list_live: ['edge_connections'],
 calendar_list_events_live: ['edge_connections'],
 calendar_upsert_event_live: ['edge_connections', 'calendars', 'settings'],
 schedule_task_list: ['routines'],
 schedule_task_create: ['edge_connections', 'routines', 'settings']
};

const MCP_RESOURCE_RECORD_KINDS: Record<string, readonly string[] | null> = {
 'workenvoy://workspace/summary': ['tasks', 'sources', 'calendars', 'drafts', 'routes', 'edge_connections', 'settings'],
 'workenvoy://workspace/accounts': ['edge_connections']
};

async function loadMcpStore(
 env: EdgeEnv,
 tenantId: string,
 kinds: readonly string[] | null | undefined,
 clock: Clock
): Promise<EdgeD1Store> {
 if (Array.isArray(kinds)) {
  return EdgeD1Store.loadKinds(env.DB, tenantId, kinds, clock);
 }
 return EdgeD1Store.load(env.DB, tenantId, clock);
}

export interface RemoteMcpOptions {
 fetchImpl?: typeof fetch;
 now?: () => number;
 // Optional pre-authenticated tenant override for unit tests only; HTTP calls authenticate via Bearer header.
 tenant?: TenantContext;
}

function createEdgeIds(): Ids {
 // Synchronous deterministic 32-bit x 8 hex hash (pure JS; zero Node imports) for non-crypto record IDs.
 const syncHexHash = (input: string): string => {
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0x9e3779b1];
  const parts = seeds.map((seed, idx) => {
   let h = seed >>> 0;
   for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193 + idx * 2) >>> 0;
   }
   return h.toString(16).padStart(8, '0');
  });
  return parts.join('');
 };
 return {
  next: () => randomToken(16),
  hash: syncHexHash
 };
}

const REMOTE_RESOURCES = [
 {
  uri: 'workenvoy://workspace/summary',
  name: 'Workspace Summary',
  description: 'Tenant-scoped WorkEnvoy counts, settings, and safety flags.',
  mimeType: 'application/json'
 },
 {
  uri: 'workenvoy://workspace/accounts',
  name: 'Connected Accounts & App Permissions',
  description: 'Tenant-scoped Google account connections without credentials.',
  mimeType: 'application/json'
 }
];

interface JsonRpcRequest {
 jsonrpc: '2.0';
 id?: string | number | null;
 method: string;
 params?: Record<string, unknown>;
}

interface JsonRpcResponse {
 jsonrpc: '2.0';
 id: string | number | null;
 result?: unknown;
 error?: { code: number; message: string };
}

async function handleSingleRpc(
 raw: unknown,
 env: EdgeEnv,
 tenant: TenantContext,
 options: RemoteMcpOptions,
 nowMs: number
): Promise<{ response: JsonRpcResponse | null; sessionId?: string; timing?: string }> {
 if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
  return { response: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } } };
 }
 const msg = raw as Partial<JsonRpcRequest>;
 if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
  return {
   response: { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC envelope' } }
  };
 }
 // Notifications carry no id and expect no reply.
 if (msg.id === undefined) return { response: null };

 const id = msg.id;
 const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
 const iso = new Date(nowMs).toISOString();

 if (msg.method === 'initialize') {
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
  const protocolVersion = (SUPPORTED_MCP_PROTOCOLS as readonly string[]).includes(requested)
   ? requested
   : SUPPORTED_MCP_PROTOCOLS[0];
  const sessionId = 'odm_' + randomToken(24);
  await env.DB.prepare(
   'INSERT INTO mcp_sessions (session_id, tenant_id, client_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
   .bind(sessionId, tenant.tenantId, tenant.clientId ?? null, iso, nowMs + MCP_SESSION_TTL_MS, iso)
   .run();
  return {
   sessionId,
   response: {
    jsonrpc: '2.0',
    id,
    result: {
     protocolVersion,
     capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false }
     },
     serverInfo: REMOTE_SERVER_INFO
    }
   }
  };
 }

 if (msg.method === 'ping') {
  return { response: { jsonrpc: '2.0', id, result: {} } };
 }

 if (msg.method === 'tools/list') {
  return {
   response: {
    jsonrpc: '2.0',
    id,
    result: {
     tools: REMOTE_TOOLS.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema
     }))
    }
   }
  };
 }

 if (msg.method === 'tools/call') {
  const name = typeof params.name === 'string' ? params.name : '';
  const tool = REMOTE_TOOLS.find(t => t.name === name);
  if (!tool) {
   return { response: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } } };
  }
  if (!hasScope(tenant, tool.scope)) {
   return {
    response: {
     jsonrpc: '2.0',
     id,
     result: {
      isError: true,
      content: [{ type: 'text', text: `INSUFFICIENT_SCOPE: Tool "${name}" requires scope "${tool.scope}"` }]
     }
    }
   };
  }
  const args =
   params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
    ? (params.arguments as Record<string, unknown>)
    : {};
  const clock: Clock = { now: () => nowMs, iso: () => iso };
  const ids = createEdgeIds();
  const t0 = performance.now();
  const store = await loadMcpStore(env, tenant.tenantId, MCP_TOOL_RECORD_KINDS[name], clock);
  const t1 = performance.now();
  const ctx: ToolContext = {
   env,
   tenant,
   store,
   clock,
   ids,
   baseUrl: env.WORKENVOY_BASE_URL.replace(/\/+$/, ''),
   fetchImpl: options.fetchImpl,
   nowMs
  };
  try {
   const output = await tool.run(ctx, args);
   const t2 = performance.now();
   const flushMetrics = store.isDirty() ? await store.flush() : store.metrics();
   const timing = `d1-load;dur=${(t1 - t0).toFixed(2)}, tool;dur=${(t2 - t1).toFixed(2)}, d1-flush;dur=${flushMetrics.flushMs.toFixed(2)}`;
   return {
    timing,
    response: {
     jsonrpc: '2.0',
     id,
     result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] }
    }
   };
  } catch (e) {
   const message =
    e instanceof AppError
     ? `${e.code}: ${e.message}`
     : e instanceof Error
       ? 'Tool execution failed'
       : 'Tool execution failed';
   return {
    timing: `d1-load;dur=${(t1 - t0).toFixed(2)}`,
    response: {
     jsonrpc: '2.0',
     id,
     result: { isError: true, content: [{ type: 'text', text: message }] }
    }
   };
  }
 }

 if (msg.method === 'resources/list') {
  return { response: { jsonrpc: '2.0', id, result: { resources: REMOTE_RESOURCES } } };
 }

 if (msg.method === 'resources/read') {
  if (!hasScope(tenant, 'workenvoy:read')) {
   return {
    response: { jsonrpc: '2.0', id, error: { code: -32001, message: 'INSUFFICIENT_SCOPE: workenvoy:read required' } }
   };
  }
  const uri = typeof params.uri === 'string' ? params.uri : '';
  const clock: Clock = { now: () => nowMs, iso: () => iso };
  const store = await loadMcpStore(env, tenant.tenantId, MCP_RESOURCE_RECORD_KINDS[uri], clock);
  const ctx: ToolContext = {
   env,
   tenant,
   store,
   clock,
   ids: createEdgeIds(),
   baseUrl: env.WORKENVOY_BASE_URL.replace(/\/+$/, ''),
   fetchImpl: options.fetchImpl,
   nowMs
  };
  if (uri === 'workenvoy://workspace/summary') {
   return {
    response: {
     jsonrpc: '2.0',
     id,
     result: {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(buildSummary(ctx), null, 2) }]
     }
    }
   };
  }
  if (uri === 'workenvoy://workspace/accounts') {
   const accounts = store.list<ConnectionView>('edge_connections').map(r => r.data);
   return {
    response: {
     jsonrpc: '2.0',
     id,
     result: {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ accounts }, null, 2) }]
     }
    }
   };
  }
  return { response: { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } } };
 }

 return { response: { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } } };
}

function mcpSecurityHeaders(extra: Record<string, string> = {}): Record<string, string> {
 return {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  ...extra
 };
}

function withSecurityHeaders(response: Response): Response {
 const headers = new Headers(mcpSecurityHeaders());
 response.headers.forEach((value, key) => {
  headers.set(key, value);
 });
 return new Response(response.body, {
  status: response.status,
  statusText: response.statusText,
  headers
 });
}

export async function handleRemoteMcp(
 request: Request,
 env: EdgeEnv,
 options: RemoteMcpOptions = {}
): Promise<Response> {
 const method = request.method.toUpperCase();
 const nowMs = (options.now ?? Date.now)();

 if (method === 'OPTIONS') {
  return new Response(null, {
   status: 204,
   headers: mcpSecurityHeaders({
    Allow: 'POST, DELETE, OPTIONS',
    'Access-Control-Allow-Methods': 'POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'MCP-Session-Id, Server-Timing'
   })
  });
 }

 let tenant: TenantContext;
 if (options.tenant) {
  tenant = options.tenant;
 } else {
  const auth = await authenticateMcpRequest(request, env, nowMs);
  if (!auth.ok) return withSecurityHeaders(auth.response);
  tenant = auth.tenant;
 }

 const rl = await checkRateLimit(env, `mcp:${tenant.tenantId}`, MCP_RATE_LIMIT_MAX, MCP_RATE_LIMIT_WINDOW_MS, nowMs);
 if (!rl.allowed) {
  return new Response(
   JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limit exceeded. Try again later.' } }),
   {
    status: 429,
    headers: mcpSecurityHeaders({
     'Content-Type': 'application/json; charset=utf-8',
     'Retry-After': String(rl.retryAfterSeconds)
    })
   }
  );
 }

 if (method === 'GET') {
  return new Response(JSON.stringify({ error: 'SSE streaming is not enabled; use POST /mcp with JSON-RPC 2.0.' }), {
   status: 405,
   headers: mcpSecurityHeaders({ Allow: 'POST, DELETE, OPTIONS', 'Content-Type': 'application/json; charset=utf-8' })
  });
 }

 if (method === 'DELETE') {
  const sessionId = request.headers.get('mcp-session-id') ?? '';
  if (!sessionId) {
   return new Response(null, { status: 400, headers: mcpSecurityHeaders() });
  }
  await env.DB.prepare('DELETE FROM mcp_sessions WHERE session_id = ? AND tenant_id = ?')
   .bind(sessionId, tenant.tenantId)
   .run();
  return new Response(null, { status: 204, headers: mcpSecurityHeaders() });
 }

 if (method !== 'POST') {
  return new Response(null, { status: 405, headers: mcpSecurityHeaders({ Allow: 'POST, DELETE, OPTIONS' }) });
 }

 let parsed: unknown;
 try {
  parsed = await request.json();
 } catch {
  return new Response(
   JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
   { status: 400, headers: mcpSecurityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }) }
  );
 }

 const headerSessionId = (request.headers.get('mcp-session-id') ?? '').trim();
 const isInitializeOnly = Array.isArray(parsed)
  ? parsed.length > 0 && parsed.every(item => item && typeof item === 'object' && !Array.isArray(item) && (item as { method?: unknown }).method === 'initialize')
  : Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { method?: unknown }).method === 'initialize');

 if (headerSessionId && !isInitializeOnly) {
  const sessionRow = await env.DB.prepare(
   'SELECT session_id, tenant_id, expires_at FROM mcp_sessions WHERE session_id = ? AND tenant_id = ? AND expires_at > ?'
  )
   .bind(headerSessionId, tenant.tenantId, nowMs)
   .first<{ session_id: string; tenant_id: string; expires_at: number }>();
  if (!sessionRow) {
   const rpcId =
    !Array.isArray(parsed) && parsed && typeof parsed === 'object' && 'id' in parsed
     ? ((parsed as { id?: string | number | null }).id ?? null)
     : null;
   return new Response(
    JSON.stringify({
     jsonrpc: '2.0',
     id: rpcId,
     error: { code: -32001, message: 'Invalid or expired MCP session.' }
    }),
    { status: 404, headers: mcpSecurityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }) }
   );
  }
  await env.DB.prepare('UPDATE mcp_sessions SET last_seen_at = ? WHERE session_id = ? AND tenant_id = ?')
   .bind(new Date(nowMs).toISOString(), headerSessionId, tenant.tenantId)
   .run();
 }

 if (Array.isArray(parsed)) {
  if (parsed.length === 0 || parsed.length > MAX_BATCH_SIZE) {
   return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid batch size (1-20)' } }),
    { status: 400, headers: mcpSecurityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }) }
   );
  }
  const responses: JsonRpcResponse[] = [];
  let sessionId: string | undefined;
  let timing: string | undefined;
  for (const item of parsed) {
   const out = await handleSingleRpc(item, env, tenant, options, nowMs);
   if (out.sessionId) sessionId = out.sessionId;
   if (out.timing) timing = out.timing;
   if (out.response) responses.push(out.response);
  }
  if (responses.length === 0) return new Response(null, { status: 202, headers: mcpSecurityHeaders() });
  return new Response(JSON.stringify(responses), {
   status: 200,
   headers: mcpSecurityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(sessionId ? { 'MCP-Session-Id': sessionId } : {}),
    ...(timing ? { 'Server-Timing': timing } : {})
   })
  });
 }

 const out = await handleSingleRpc(parsed, env, tenant, options, nowMs);
 if (!out.response) {
  return new Response(null, { status: 202, headers: mcpSecurityHeaders() });
 }
 return new Response(JSON.stringify(out.response), {
  status: 200,
  headers: mcpSecurityHeaders({
   'Content-Type': 'application/json; charset=utf-8',
   'Cache-Control': 'no-store',
   ...(out.sessionId ? { 'MCP-Session-Id': out.sessionId } : {}),
   ...(out.timing ? { 'Server-Timing': out.timing } : {})
  })
 });
}
