import {
  AppError,
  type ChatMessage,
  type Clock,
  type ConnectionView,
  type Ids,
  type UiState,
} from '../../shared/contracts.js';
import { EdgeD1Store } from '../d1-store.js';
import { createEdgeSecretVault, isSameOriginPost } from '../oauth21.js';
import { loadTenantAiKeyMap } from '../ai-keys.js';
import { checkRateLimit } from '../oauth/crypto.js';
import {
  extractAndPersistUserTurnMemory,
  MEMORY_FACTS_KIND,
  MEMORY_META_KIND,
  MEMORY_PROFILES_KIND,
  shouldExtractFromUserText,
} from '../memory.js';
import { scrubKey, type TenantAiKeyMap } from '../agent/ai-provider.js';
import {
  edgeIds,
  nowClock,
  readJsonLimited,
  readSettingsFromStore,
  resolveSessionAuth,
  type EdgeWorkerOptions,
  type ExecutionContextLike,
} from '../runtime.js';
import { AGENT_STREAM_KINDS } from '../state-kinds.js';
import { jsonResp, securityHeaders } from './static.js';
import type { EdgeEnv, TenantContext } from '../types.js';

export type AgentStreamRunner = (
  env: EdgeEnv,
  store: EdgeD1Store,
  tenant: TenantContext,
  payload: Record<string, unknown>,
  clock: Clock,
  ids: Ids,
  options: EdgeWorkerOptions,
  tenantAiKeys: TenantAiKeyMap,
  isUnattendedRoutine: boolean,
  allowCalendarWrite: boolean,
  emitEvent: (event: string, data: unknown) => void,
  streamOptions: {
    streamEnabled: boolean;
    onTextDelta: (chunk: string) => void;
    onRoundReset: (nextRound: number) => void;
  }
) => Promise<{ assistantMessage: ChatMessage; [key: string]: unknown }>;

export interface AgentStreamDeps {
  runEdgeAgentCommand: AgentStreamRunner;
  projectFullState: (
    store: EdgeD1Store,
    tenant: TenantContext,
    env: EdgeEnv,
    clock: Clock,
    ids: Ids,
    tenantAiKeys?: TenantAiKeyMap
  ) => Promise<UiState | undefined>;
}

function formatSseFrame(event: string, data: unknown): Uint8Array {
  const encoded = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new TextEncoder().encode(encoded);
}

export async function handleAgentStream(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions,
  deps: AgentStreamDeps,
  ctx?: ExecutionContextLike
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const clock = nowClock(nowFn);
  const ids = edgeIds();

  const auth = await resolveSessionAuth(request, env, nowFn());
  if (!auth) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Sign in with Google at /oauth/login to open your WorkEnvoy workspace.',
        },
      },
      401
    );
  }
  if (auth.source === 'cookie' && !isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site stream requests are blocked.' } },
      403
    );
  }
  const streamRl = await checkRateLimit(env, `agent_stream:${auth.tenant.tenantId}`, 30, 60_000, nowFn());
  if (!streamRl.allowed) {
    return jsonResp(
      { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many agent requests. Try again shortly.' } },
      429,
      { 'Retry-After': String(streamRl.retryAfterSeconds) }
    );
  }

  let rawBody: Record<string, unknown>;
  try {
    rawBody = await readJsonLimited(request);
  } catch (err) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: err instanceof AppError ? err.code : 'INVALID_INPUT',
          message: err instanceof Error ? err.message : 'Invalid request body.',
        },
      },
      400
    );
  }

  // Accept either wrapped `{ type: 'agent.run', payload: {...} }` (from streamAgent)
  // or a flat payload `{ conversationId, text, allowedConnectionIds }`.
  const payload =
    rawBody.payload && typeof rawBody.payload === 'object' && !Array.isArray(rawBody.payload)
      ? (rawBody.payload as Record<string, unknown>)
      : rawBody;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let streamClosed = false;
  let writeChain: Promise<void> = Promise.resolve();

  const send = (event: string, data: unknown) => {
    if (streamClosed) return;
    const frame = formatSseFrame(event, data);
    writeChain = writeChain
      .then(() => {
        if (streamClosed) return;
        return writer.write(frame);
      })
      .catch(() => {
        streamClosed = true;
      });
  };

  const pump = (async () => {
    const store = await EdgeD1Store.loadKinds(env.DB, auth.tenant.tenantId, AGENT_STREAM_KINDS, clock);
    let tenantAiKeys: TenantAiKeyMap = {};
    if (env.WORKENVOY_MASTER_KEY?.trim()) {
      try {
        const vault = createEdgeSecretVault(env, auth.tenant.tenantId, clock);
        tenantAiKeys = await loadTenantAiKeyMap(vault);
      } catch {
        // Surface missing/corrupt vault cleanly inside runEdgeAgentCommand.
      }
    }

    let streamedChars = 0;
    try {
      const value = await deps.runEdgeAgentCommand(
        env,
        store,
        auth.tenant,
        payload,
        clock,
        ids,
        options,
        tenantAiKeys,
        false,
        false,
        (event, data) => send(event, data),
        {
          streamEnabled: true,
          onTextDelta: (chunk: string) => {
            if (!chunk) return;
            streamedChars += chunk.length;
            send('delta', { text: chunk });
          },
          onRoundReset: (nextRound: number) => {
            streamedChars = 0;
            send('round_reset', { round: nextRound });
          },
        }
      );
      if (streamedChars === 0) {
        const fullText = value.assistantMessage.text || '';
        const chunkSize = 48;
        for (let i = 0; i < fullText.length; i += chunkSize) {
          send('delta', { text: fullText.slice(i, i + chunkSize) });
        }
      }
      if (store.isDirty()) {
        await store.flush();
      }
      const state = await deps.projectFullState(store, auth.tenant, env, clock, ids, tenantAiKeys);
      send('done', {
        ok: true,
        value,
        ...(state ? { state } : {}),
      });
      // Background user-only memory extraction (0ms latency, NEVER sees tool outputs/emails).
      const userText = typeof payload.text === 'string' ? payload.text.trim() : '';
      const streamSettings = readSettingsFromStore(store);
      if (streamSettings.memoryEnabled !== false && shouldExtractFromUserText(userText) && ctx?.waitUntil) {
        const reqAllowed = Array.isArray(payload.allowedConnectionIds)
          ? payload.allowedConnectionIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
          : [];
        const targetScope = reqAllowed.length === 1 ? reqAllowed[0] : 'global';
        const accountLabel =
          targetScope !== 'global'
            ? store.get<ConnectionView>('edge_connections', targetScope)?.data.label
            : undefined;
        const extractJob = (async () => {
          const freshStore = await EdgeD1Store.loadKinds(
            env.DB,
            auth.tenant.tenantId,
            [
              'settings',
              MEMORY_PROFILES_KIND,
              MEMORY_FACTS_KIND,
              MEMORY_META_KIND,
              'edge_connections',
              'ai_usage_daily',
              'ai_usage_monthly',
              'ai_usage_weekly',
              'ai_usage_budget',
              'ai_usage_meta',
            ],
            clock
          );
          await extractAndPersistUserTurnMemory({
            env,
            store: freshStore,
            tenant: auth.tenant,
            tenantAiKeys,
            clock,
            ids,
            options,
            userText,
            targetScope,
            accountLabel,
          });
        })().catch(() => {});
        ctx.waitUntil(extractJob);
      }
    } catch (err) {
      if (store.isDirty()) {
        try {
          await store.flush();
        } catch {
          // Preserve original agent error when reporting over SSE.
        }
      }
      const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
      const message = scrubKey(err instanceof Error ? err.message : 'Agent stream failed.', env, tenantAiKeys);
      send('error', { ok: false, error: { code, message } });
    } finally {
      await writeChain;
      if (!streamClosed) {
        streamClosed = true;
        try {
          await writer.close();
        } catch {
          // Already closed.
        }
      }
    }
  })();

  ctx?.waitUntil?.(pump);
  pump.catch(() => {});

  return new Response(readable, {
    status: 200,
    headers: securityHeaders({
      'content-type': 'text/event-stream; charset=utf-8',
      'x-accel-buffering': 'no',
    }),
  });
}
