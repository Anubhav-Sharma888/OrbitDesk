import { handleOAuthRequest, type OAuthHandlerOptions } from './oauth21.js';
import { handleRemoteMcp } from '../mcp/remote.js';
import {
  CONFIRM_GATED_WRITE_TOOLS,
  EDGE_AGENT_SYSTEM_PROMPT,
  EXTERNAL_WRITE_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
} from './agent/prompt.js';
import { buildQuarantineDigestRequest } from './agent/quarantine.js';
import { runEdgeAgentCommand } from './agent/agent-runner.js';
import { handleStaticRoute, jsonResp } from './routes/static.js';
import { ALL_STATE_KINDS, kindsForRpcCommand } from './state-kinds.js';
import type {
  EdgeWorkerOptions,
  ExecutionContextLike,
  ScheduledEventLike,
} from './runtime.js';
import { handleConfirmedDraftSendRoute } from './routes/send-routes.js';
import { handleAgentStream } from './routes/agent-stream.js';
import { handleAccountDeleteRoute } from './routes/account-routes.js';
import {
  handlePushStatusRoute,
  handlePushSubscribeRoute,
  handlePushTestRoute,
  handlePushUnsubscribeRoute,
} from './routes/push-routes.js';
import { handleApiRpc, projectFullState } from './routes/rpc-routes.js';
import { runEdgeScheduled, type EdgeScheduledResult } from './cron.js';
import { resolveEffectiveEnv, type BootstrapMeta } from './bootstrap.js';
import {
  renderGuidedSetupHtml,
  renderSetupStatusJson,
  type SetupStatusSnapshot,
} from './routes/setup-page.js';
import {
  createTelemetryRecorder,
  resolveCorrelationId,
  withRequestIdHeader,
} from './telemetry.js';
import type { EdgeEnv } from './types.js';

export {
  buildQuarantineDigestRequest,
  ALL_STATE_KINDS,
  kindsForRpcCommand,
  CONFIRM_GATED_WRITE_TOOLS,
  EDGE_AGENT_SYSTEM_PROMPT,
  EXTERNAL_WRITE_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
};
export type { EdgeWorkerOptions, ExecutionContextLike, ScheduledEventLike };

declare const __ORBITDESK_UI_HTML__: string | undefined;

const EDGE_VERSION = '5.1.0';

async function buildSetupStatusSnapshot(
  effectiveEnv: EdgeEnv,
  meta: BootstrapMeta
): Promise<SetupStatusSnapshot> {
  let d1Ok = false;
  try {
    await effectiveEnv.DB.prepare('SELECT 1 AS ok FROM tenants LIMIT 1').first();
    d1Ok = true;
  } catch {
    d1Ok = false;
  }
  const baseUrl = meta.baseUrl.replace(/\/+$/, '');
  return {
    ready: Boolean(d1Ok && meta.ready),
    version: EDGE_VERSION,
    mode: meta.mode,
    baseUrl,
    baseUrlInferred: meta.baseUrlInferred,
    googleRedirectUri: baseUrl ? `${baseUrl}/oauth/google/callback` : '/oauth/google/callback',
    zohoRedirectUri: baseUrl ? `${baseUrl}/oauth/zoho/callback` : '/oauth/zoho/callback',
    microsoftRedirectUri: baseUrl ? `${baseUrl}/oauth/microsoft/callback` : '/oauth/microsoft/callback',
    checks: {
      d1: d1Ok,
      masterKey: meta.masterKeySource,
      vapid: meta.vapidSource,
      googleOAuth: meta.googleOAuthConfigured,
      owner: meta.mode === 'beta_multi_tenant' ? 'multi_tenant' : meta.ownerSource,
      aiKey: meta.aiKeyConfigured,
    },
  };
}

async function dispatchEdgeRequest(
  request: Request,
  env: EdgeEnv,
  ctx: ExecutionContextLike | undefined,
  options: EdgeWorkerOptions,
  requestId: string
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();
  const { env: effectiveEnv, meta } = await resolveEffectiveEnv(env, request);
  const telemetry = createTelemetryRecorder({
    requestId,
    env: effectiveEnv,
    now: options.now,
  });

  // Public first-run guided setup & zero-secret status endpoints (before auth gates)
  if (path === '/api/setup/status' && method === 'GET') {
    return renderSetupStatusJson(await buildSetupStatusSnapshot(effectiveEnv, meta));
  }
  if (path === '/setup' && (method === 'GET' || method === 'HEAD')) {
    const resp = renderGuidedSetupHtml(await buildSetupStatusSnapshot(effectiveEnv, meta));
    return method === 'HEAD' ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
  }
  if (
    (path === '/' || path === '/index.html') &&
    method === 'GET' &&
    url.searchParams.get('demo') !== '1' &&
    !meta.googleOAuthConfigured
  ) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/setup',
        'Cache-Control': 'no-store',
      },
    });
  }

  const embeddedUiHtml =
    options.uiHtml ??
    (typeof __ORBITDESK_UI_HTML__ === 'string' && __ORBITDESK_UI_HTML__ ? __ORBITDESK_UI_HTML__ : undefined);
  const staticResp = await handleStaticRoute(request, effectiveEnv, {
    version: EDGE_VERSION,
    uiHtml: embeddedUiHtml,
  });
  if (staticResp) return staticResp;

  // OAuth 2.1 + PKCE metadata, DCR, consent, callback, token, revoke, login/logout
  if (path.startsWith('/.well-known/') || path.startsWith('/oauth/')) {
    const oauthResp = await handleOAuthRequest(request, effectiveEnv, options);
    if (oauthResp) return oauthResp;
  }

  // Live Remote Streamable HTTP MCP (/mcp)
  if (path === '/mcp') {
    return handleRemoteMcp(request, effectiveEnv, options);
  }

  // Browser workspace RPC endpoint with Server-Timing & structured telemetry
  if (path === '/api/rpc' && method === 'POST') {
    return handleApiRpc(request, effectiveEnv, options, telemetry, ctx);
  }

  // SSE agent streaming endpoint (cookie or Bearer authenticated)
  if (path === '/api/agent/stream' && method === 'POST') {
    return handleAgentStream(
      request,
      effectiveEnv,
      options,
      {
        runEdgeAgentCommand: (
          runEnv,
          store,
          tenant,
          payload,
          clock,
          ids,
          runOpts,
          tenantAiKeys,
          readOnlyExternal,
          allowCalendarWrite,
          onEvent,
          streamOpts
        ) =>
          runEdgeAgentCommand(
            runEnv,
            store,
            tenant,
            payload,
            clock,
            ids,
            runOpts,
            tenantAiKeys,
            readOnlyExternal,
            allowCalendarWrite,
            onEvent,
            streamOpts,
            telemetry
          ),
        projectFullState,
      },
      ctx
    );
  }

  // Explicit human-only confirmed email send route (NOT reachable by MCP tokens)
  if (path === '/api/drafts/send' && method === 'POST') {
    return handleConfirmedDraftSendRoute(request, effectiveEnv, options, ctx);
  }

  // Self-service full tenant wipe (strictly first-party human auth + explicit DELETE confirmation)
  if (path === '/api/account' && method === 'DELETE') {
    return handleAccountDeleteRoute(request, effectiveEnv, options);
  }

  // Web Push VAPID device subscription CRUD & delivery test (strictly first-party human auth + SSRF-guarded)
  if (path === '/api/push/status' && method === 'GET') {
    return handlePushStatusRoute(request, effectiveEnv, options);
  }
  if (path === '/api/push/subscribe' && method === 'POST') {
    return handlePushSubscribeRoute(request, effectiveEnv, options);
  }
  if (path === '/api/push/subscribe' && method === 'DELETE') {
    return handlePushUnsubscribeRoute(request, effectiveEnv, options);
  }
  if (path === '/api/push/test' && method === 'POST') {
    return handlePushTestRoute(request, effectiveEnv, options);
  }

  return jsonResp({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } }, 404);
}

export async function handleEdgeRequest(
  request: Request,
  env: EdgeEnv,
  ctx?: ExecutionContextLike,
  options: EdgeWorkerOptions = {}
): Promise<Response> {
  const requestId = resolveCorrelationId(request);
  const response = await dispatchEdgeRequest(request, env, ctx, options, requestId);
  return withRequestIdHeader(response, requestId);
}

export async function handleEdgeScheduled(
  event: ScheduledEventLike,
  env: EdgeEnv,
  ctx?: ExecutionContextLike,
  options: OAuthHandlerOptions = {}
): Promise<EdgeScheduledResult> {
  return runEdgeScheduled(event, env, ctx, options, runEdgeAgentCommand);
}

const worker = {
  fetch(request: Request, env: EdgeEnv, ctx?: ExecutionContextLike): Promise<Response> {
    return handleEdgeRequest(request, env, ctx);
  },
  scheduled(event: ScheduledEventLike, env: EdgeEnv, ctx?: ExecutionContextLike): Promise<unknown> {
    return handleEdgeScheduled(event, env, ctx);
  },
};

export default worker;
