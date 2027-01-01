// WorkEnvoy v4.4.0 — Extracted Edge AI Agent Runner & Approved Action Executor.
// Wired with centralized authorization policies, hardened approval lifecycle,
// zero-PII structured telemetry, and calm human-friendly SSE step labels.

import {
  AppError,
  type AgentPendingAction,
  type AgentToolTrace,
  type AiProviderId,
  type AiUsage,
  type CalendarView,
  type Capability,
  type ChatMessage,
  type Clock,
  type ConnectionView,
  type Conversation,
  type Ids,
  type ReplyDraft,
  type Task,
} from '../../shared/contracts.js';
import {
  PROVIDER_CATALOG,
  type AiMessage,
  type AiTurnResponse,
} from '../../ai/provider.js';
import { TaskService } from '../../tasks/task-service.js';
import { buildMemoryPromptBlock } from '../../shared/memory.js';
import { RoutingService } from '../../routing/rules.js';
import { safeHttpsLink, type CalendarTime } from '../../providers/google-calendar.js';
import { REMOTE_TOOLS } from '../../mcp/remote.js';
import { MAX_RAW_ATTACHMENT_BYTES } from '../attachments.js';
import { EdgeD1Store } from '../d1-store.js';
import {
  createGmailDraftAsync,
  listCalendarEventsLiveAsync,
  listClassroomLiveAsync,
  listGmailMessagesLiveAsync,
  patchCalendarEventLiveAsync,
  readGmailAttachmentAsync,
  readGmailMessageLiveAsync,
  upsertCalendarEventAsync,
} from '../google-async.js';
import {
  getGoogleAccessToken,
  getMicrosoftAccessToken,
  getZohoAccessToken,
  type MicrosoftGrantRecord,
  type ZohoGrantRecord,
} from '../oauth21.js';
import {
  createZohoDraftAsync,
  listZohoMessagesLiveAsync,
  readZohoMessageLiveAsync,
} from '../zoho-async.js';
import { compactConversationMessages } from '../compaction.js';
import {
  computeNextRoutineRunIso,
  listRoutines,
  saveRoutine,
} from '../routines.js';
import { assertWithinWeeklySpendCap } from '../ai-usage.js';
import { PENDING_ACTIONS_KIND } from '../state-kinds.js';
import {
  addActivity,
  readSettingsFromStore,
  type EdgeWorkerOptions,
} from '../runtime.js';
import {
  buildAiStatus,
  callWorkerAiWithFailover,
  resolveEffectiveProvider,
  scrubKey,
  sumAiUsage,
  type TenantAiKeyMap,
} from './ai-provider.js';
import {
  CONFIRM_GATED_WRITE_TOOLS,
  EDGE_AGENT_SYSTEM_PROMPT,
  EXTERNAL_WRITE_TOOL_NAMES,
  WORKSPACE_TOOL_NAMES,
} from './prompt.js';
import {
  buildQuarantineDigestRequest,
  redactQuarantineSecrets,
  stripControlAndBoundaryMarkers,
} from './quarantine.js';
import { EDGE_AGENT_TOOLS } from './tool-schemas.js';
import {
  GMAIL_COMPOSE_SCOPE,
  MAX_AGENT_ROUNDS,
  MAX_AGENT_SUBREQUESTS,
  STRICT_QUARANTINE_BLOCKED_NOTE,
  UNSUBMITTED_CLASSROOM_STATES,
  buildPendingActionMeta,
  draftBodyNeedsCuration,
  isMultimodalSupportedForAttachment,
  isTaskInScope,
  normalizeCalendarTimeInput,
  sanitizeUntrustedSnippet,
  sanitizeUntrustedText,
} from './helpers.js';
import {
  authorizeCapability,
  authorizeSelectedAccount,
  authorizeTenantConnection,
  authorizeWritableCalendar,
  createApprovalRecord,
  type AuthorizationContext,
  type HardenedPendingAgentAction,
} from '../policies/authorization.js';
import {
  createTelemetryRecorder,
  type TelemetryRecorder,
} from '../telemetry.js';
import type { EdgeEnv, GoogleGrantRecord, TenantContext } from '../types.js';
import { getCalmStepLabel, WORKSPACE_WRITE_TOOL_CAPABILITY } from './step-labels.js';
import { executeApprovedAgentAction } from './approved-executor.js';
import { executeAgentToolCalls } from './tool-executors.js';

export { getCalmStepLabel, WORKSPACE_WRITE_TOOL_CAPABILITY } from './step-labels.js';
export { executeApprovedAgentAction } from './approved-executor.js';

export type AgentRunResult = {
  message: ChatMessage;
  assistantMessage: ChatMessage;
  toolTraces: AgentToolTrace[];
  pendingActions: AgentPendingAction[];
  meta: { provider: string; model: string; mode: 'live'; usage?: AiUsage };
  roundsUsed: number;
  maxRoundsReached: boolean;
};

export async function runEdgeAgentCommand(
  env: EdgeEnv,
  store: EdgeD1Store,
  tenant: TenantContext,
  payload: Record<string, unknown>,
  clock: Clock,
  ids: Ids,
  options: EdgeWorkerOptions,
  tenantAiKeys?: TenantAiKeyMap,
  readOnlyExternal = false,
  allowCalendarWrite = false,
  onEvent?: (event: string, data: unknown) => void,
  streamOptions?: {
    onTextDelta?: (chunk: string) => void;
    onRoundReset?: (nextRound: number) => void;
    streamEnabled?: boolean;
  },
  telemetry?: TelemetryRecorder
): Promise<AgentRunResult> {
  const rec =
    telemetry ??
    createTelemetryRecorder({
      requestId: `agent_${ids.next()}`,
      tenantId: tenant.tenantId,
      env,
      tenantAiKeys,
      now: clock.now,
    });

  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  if (!conversationId || !text) {
    throw new AppError('INVALID_INPUT', 'conversationId and text are required.');
  }

  const settings = readSettingsFromStore(store);
  const aiStatus = buildAiStatus(env, settings, tenantAiKeys, tenant.email);
  if (!settings.aiEnabled || !settings.aiConsent) {
    throw new AppError('AI_DISABLED', 'Enable AI Agent and data-processing consent in Settings first.');
  }
  // Fail closed BEFORE appending user message if provider key or billing confirmation is missing.
  const activeInfo = resolveEffectiveProvider(env, aiStatus.provider, tenantAiKeys, tenant.email);
  const activeConfirmed = aiStatus.tier === 'byok_payg' ? activeInfo.paygConfirmed : activeInfo.freePlanConfirmed;
  if (activeInfo.apiKeys.length === 0 || (aiStatus.provider === 'custom' && !activeInfo.baseUrl)) {
    throw new AppError(
      'AI_NOT_CONFIGURED',
      `Save a key in Settings (Encrypted Vault) or configure ${PROVIDER_CATALOG[aiStatus.provider].keyProperty} in Worker secrets to run the live edge agent.`
    );
  }
  if (!activeConfirmed) {
    const prefix = aiStatus.provider === 'custom' ? 'AI' : aiStatus.provider.toUpperCase();
    throw new AppError(
      'AI_DISABLED',
      aiStatus.tier === 'byok_payg'
        ? `Confirm personal BYOK pay-as-you-go billing in Settings or set ${prefix}_PAYG_CONFIRMED=true in Worker secrets.`
        : `Confirm an eligible free plan in Settings or set ${prefix}_FREE_PLAN_CONFIRMED=true in Worker secrets.`
    );
  }
  assertWithinWeeklySpendCap(store, clock, {
    tier: aiStatus.tier,
    timeZone: settings.timeZone,
    provider: aiStatus.provider,
  });

  const allEdgeConnections = store.list<ConnectionView>('edge_connections').map(r => r.data);
  const activeConnections = allEdgeConnections.filter(a => a.status !== 'disconnected' && !a.paused);
  const activeConnectionIds = activeConnections.map(a => a.id);
  const activeConnMap = new Map(activeConnections.map(a => [a.id, a]));
  const validConnIds = new Set(activeConnectionIds);
  const convRow = store.get<Conversation>('conversations', conversationId);

  let allowedConnectionIds: string[];
  if (Array.isArray(payload.allowedConnectionIds)) {
    allowedConnectionIds = [...new Set(
      payload.allowedConnectionIds
        .filter((v): v is string => typeof v === 'string')
        .map(v => v.trim())
        .filter(v => v.length > 0 && validConnIds.has(v))
    )];
    const nowIso = clock.iso();
    if (convRow) {
      store.put<Conversation>(
        'conversations',
        conversationId,
        { ...convRow.data, allowedConnectionIds, updatedAt: nowIso },
        convRow.version
      );
    } else {
      store.put<Conversation>(
        'conversations',
        conversationId,
        {
          id: conversationId,
          title: text.slice(0, 80) || 'Chat',
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
          allowedConnectionIds,
        },
        null
      );
    }
  } else if (convRow && Array.isArray(convRow.data.allowedConnectionIds)) {
    allowedConnectionIds = convRow.data.allowedConnectionIds.filter(id => validConnIds.has(id));
  } else {
    allowedConnectionIds = activeConnectionIds;
  }
  const allowedSet = new Set(allowedConnectionIds);

  const authzCtx: AuthorizationContext = {
    tenant,
    authSource: readOnlyExternal ? 'scheduled' : 'cookie',
    allowedConnectionIds: allowedSet,
    nowMs: clock.now(),
    correlationId: rec.requestId,
  };

  const userMsg: ChatMessage = {
    id: ids.next(),
    conversationId,
    role: 'user',
    text,
    version: 1,
    createdAt: clock.iso(),
  };
  store.put('messages', userMsg.id, userMsg, null);

  const isExternalWriteBlocked = (toolName: string): boolean => {
    if (!readOnlyExternal) return false;
    if (allowCalendarWrite && toolName === 'calendar_upsert_event_live') return false;
    if (toolName === 'schedule_task_create') return true;
    return EXTERNAL_WRITE_TOOL_NAMES.has(toolName);
  };

  const availableTools = EDGE_AGENT_TOOLS.filter(t => !isExternalWriteBlocked(t.name));

  const allConvMsgs = store
    .list<ChatMessage>('messages')
    .map(r => r.data)
    .filter(m => m.conversationId === conversationId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(m => ({ role: m.role, content: m.text, ...(m.toolTraces ? { toolTraces: m.toolTraces } : {}) }));
  const compacted = compactConversationMessages(allConvMsgs, { keepRecent: 12 });

  const accountLabels = new Map<string, string>();
  for (const conn of activeConnections) {
    accountLabels.set(conn.id, conn.label || conn.email);
  }
  const memoryPromptBlock = buildMemoryPromptBlock(store, {
    enabled: settings.memoryEnabled !== false,
    allowedConnectionIds,
    accountLabels,
    userQuery: text,
    nowMs: clock.now(),
  });

  const history: AiMessage[] = [
    { role: 'system', content: EDGE_AGENT_SYSTEM_PROMPT },
    ...(memoryPromptBlock ? [{ role: 'system' as const, content: memoryPromptBlock }] : []),
    ...(readOnlyExternal
      ? [
          {
            role: 'system' as const,
            content: allowCalendarWrite
              ? 'UNATTENDED SCHEDULED RUN: Calendar updates on writable=true calendars are explicitly opted in for this task. All other external write tools (Docs, Sheets, Google Tasks) remain disabled. Gmail is strictly draft-only and Classroom is strictly read-only.'
              : 'UNATTENDED SCHEDULED RUN: External write tools (Calendar, Docs, Sheets, Google Tasks) are disabled. You may read Workspace data and create local WorkEnvoy tasks or review-only drafts.',
          },
        ]
      : []),
    ...(allowedSet.size === 0
      ? [
          {
            role: 'system' as const,
            content:
              'NOTICE: No connected accounts are enabled for this chat. Tell the user to toggle an account ON in the account bar before accessing Workspace mail/calendar, and do not waste tool calls probing accounts.',
          },
        ]
      : []),
    ...compacted.messages.map(m => ({ role: m.role, content: m.content ?? '' }) as AiMessage),
  ];

  // Unified subrequest budget shared across both LLM calls and Google REST calls.
  // Reserve 1 subrequest for the final LLM synthesis turn when executing tool calls.
  let usedSubrequests = 0;
  const baseFetch = options.fetchImpl ?? globalThis.fetch;
  const budgetedFetch: typeof fetch = (input, init) => {
    if (usedSubrequests >= MAX_AGENT_SUBREQUESTS) {
      return Promise.reject(
        new AppError('AGENT_BUDGET_REACHED', `Reached the ${MAX_AGENT_SUBREQUESTS}-subrequest safety limit for this turn.`)
      );
    }
    usedSubrequests++;
    return baseFetch(input, init);
  };
  const budgetedToolFetch: typeof fetch = (input, init) => {
    if (usedSubrequests >= MAX_AGENT_SUBREQUESTS - 1) {
      return Promise.reject(
        new AppError('AGENT_BUDGET_REACHED', `Reached the ${MAX_AGENT_SUBREQUESTS}-subrequest safety limit for this turn.`)
      );
    }
    usedSubrequests++;
    return baseFetch(input, init);
  };
  const budgetedLlmOptions: EdgeWorkerOptions = { ...options, fetchImpl: budgetedFetch };
  const budgetedToolOptions: EdgeWorkerOptions = { ...options, fetchImpl: budgetedToolFetch };

  const tokenCache = new Map<string, Promise<{ accessToken: string; grant: GoogleGrantRecord }>>();
  const getCachedToken = (connectionId: string): Promise<{ accessToken: string; grant: GoogleGrantRecord }> => {
    try {
      authorizeSelectedAccount(authzCtx, store, connectionId);
    } catch (err) {
      return Promise.reject(err);
    }
    let promise = tokenCache.get(connectionId);
    if (!promise) {
      promise = getGoogleAccessToken(env, tenant.tenantId, connectionId, budgetedToolOptions);
      tokenCache.set(connectionId, promise);
    }
    return promise;
  };

  const zohoTokenCache = new Map<string, Promise<{ accessToken: string; grant: ZohoGrantRecord }>>();
  const getCachedZohoToken = (connectionId: string): Promise<{ accessToken: string; grant: ZohoGrantRecord }> => {
    try {
      const conn = authorizeSelectedAccount(authzCtx, store, connectionId);
      if (conn.provider !== 'zoho') {
        throw new AppError(
          'ACCOUNT_SCOPE_FORBIDDEN',
          `Zoho account "${connectionId}" is not available for this conversation.`
        );
      }
    } catch (err) {
      return Promise.reject(err);
    }
    let promise = zohoTokenCache.get(connectionId);
    if (!promise) {
      promise = getZohoAccessToken(env, tenant.tenantId, connectionId, budgetedToolOptions);
      zohoTokenCache.set(connectionId, promise);
    }
    return promise;
  };

  const msTokenCache = new Map<string, Promise<{ accessToken: string; grant: MicrosoftGrantRecord }>>();
  const getCachedMicrosoftToken = (connectionId: string): Promise<{ accessToken: string; grant: MicrosoftGrantRecord }> => {
    try {
      const conn = authorizeSelectedAccount(authzCtx, store, connectionId);
      if (conn.provider !== 'microsoft') {
        throw new AppError(
          'ACCOUNT_SCOPE_FORBIDDEN',
          `Microsoft / Outlook account "${connectionId}" is not available for this conversation.`
        );
      }
    } catch (err) {
      return Promise.reject(err);
    }
    let promise = msTokenCache.get(connectionId);
    if (!promise) {
      promise = getMicrosoftAccessToken(env, tenant.tenantId, connectionId, budgetedToolOptions);
      msTokenCache.set(connectionId, promise);
    }
    return promise;
  };

  const scopedStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'list') {
        return (kind: string) => {
          const rows = target.list(kind);
          return kind === 'edge_connections'
            ? rows.filter(r => allowedSet.has(r.id) && activeConnMap.has(r.id))
            : rows;
        };
      }
      if (prop === 'get') {
        return (kind: string, id: string) => {
          if (kind === 'edge_connections' && (!allowedSet.has(id) || !activeConnMap.has(id))) return null;
          return target.get(kind, id);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const attachmentSizeCache = new Map<string, number>();

  const resolveAllowedConnectionId = (raw: unknown): string => {
    const input = typeof raw === 'string' ? raw.trim() : '';
    if (!input) return '';
    return authorizeSelectedAccount(authzCtx, store, raw, { allowEmailLookup: true }).id;
  };

  const resolveTargetConnections = (
    requestedIds: unknown,
    requiredAnyCaps: ConnectionView['capabilities']
  ): ConnectionView[] => {
    const activeAllowed = allEdgeConnections.filter(
      a => allowedSet.has(a.id) && a.status !== 'disconnected' && !a.paused
    );
    let targets = activeAllowed;
    if (Array.isArray(requestedIds) && requestedIds.length > 0) {
      const cleanIds = [...new Set(
        requestedIds
          .filter((v): v is string => typeof v === 'string')
          .map(v => v.trim())
          .filter(Boolean)
      )];
      const resolvedIds: string[] = [];
      const forbidden: string[] = [];
      for (const idOrEmail of cleanIds) {
        try {
          resolvedIds.push(
            authorizeSelectedAccount(authzCtx, store, idOrEmail, { allowEmailLookup: true }).id
          );
        } catch (err) {
          if (err instanceof AppError && err.code === 'INVALID_CONNECTION_ID') {
            throw err;
          }
          forbidden.push(idOrEmail);
        }
      }
      if (forbidden.length > 0) {
        throw new AppError(
          'ACCOUNT_SCOPE_FORBIDDEN',
          `Account(s) not allowed for this conversation: ${forbidden.join(', ')}`
        );
      }
      const reqSet = new Set(resolvedIds);
      targets = activeAllowed.filter(a => reqSet.has(a.id));
    }
    return targets.filter(a => a.capabilities.some(cap => requiredAnyCaps.includes(cap)));
  };

  const toolTraces: AgentToolTrace[] = [];
  const pendingActions: AgentPendingAction[] = [];
  const emitPendingAction = (action: AgentPendingAction) => {
    pendingActions.push(action);
    onEvent?.('pending_action', action);
  };
  const taskSvc = new TaskService(store, clock, ids);
  const routingSvc = new RoutingService(store, clock, ids);
  const baseUrl = env.WORKENVOY_BASE_URL.replace(/\/+$/, '');
  const nowFn = options.now ?? Date.now;

  let finalText = '';
  let usedProvider: AiProviderId = aiStatus.provider;
  let usedModel = aiStatus.model;
  let turnUsage: AiUsage | undefined;
  let roundsUsed = 0;
  let maxRoundsReached = true;

  type QuarantinePassResult =
    | { quarantined: true; digest: unknown; untrustedExternalData: true }
    | {
        quarantined: false;
        quarantineBlocked: true;
        untrustedExternalData: true;
        note: string;
      };

  const runQuarantineReaderPass = async (
    sourceLabel: string,
    untrustedText: string
  ): Promise<QuarantinePassResult | null> => {
    if (settings.strictQuarantineReader !== true) return null;
    if (!untrustedText || !untrustedText.trim()) return null;
    const blockedResult: QuarantinePassResult = {
      quarantined: false,
      quarantineBlocked: true,
      untrustedExternalData: true,
      note: STRICT_QUARANTINE_BLOCKED_NOTE,
    };
    const remainingSubrequests = MAX_AGENT_SUBREQUESTS - usedSubrequests;
    if (remainingSubrequests <= 3) return blockedResult;

    const qReq = buildQuarantineDigestRequest(sourceLabel, untrustedText);
    const readerAiStatus =
      usedProvider === aiStatus.provider && usedModel !== aiStatus.model
        ? { ...aiStatus, model: usedModel }
        : aiStatus;
    try {
      const readerTurn = await callWorkerAiWithFailover(
        env,
        settings,
        readerAiStatus,
        qReq.messages as AiMessage[],
        [],
        budgetedLlmOptions,
        400,
        tenantAiKeys,
        tenant.email,
        { store, clock, ids, tenantId: tenant.tenantId }
      );
      if (readerTurn.usage) {
        turnUsage = sumAiUsage(turnUsage, readerTurn.usage);
        onEvent?.('usage', turnUsage);
      }
      const rawReply = scrubKey(
        redactQuarantineSecrets(stripControlAndBoundaryMarkers(readerTurn.text ?? '')),
        env,
        tenantAiKeys
      ).trim();
      if (!rawReply) return blockedResult;
      let digest: unknown = rawReply;
      const cleanedJson = rawReply.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      if (cleanedJson.startsWith('{') || cleanedJson.startsWith('[')) {
        try {
          digest = JSON.parse(cleanedJson);
        } catch {
          digest = rawReply;
        }
      }
      return {
        quarantined: true,
        digest,
        untrustedExternalData: true,
      };
    } catch {
      return blockedResult;
    }
  };

  for (let round = 0; round < MAX_AGENT_ROUNDS; round++) {
    roundsUsed = round + 1;
    const roundAiStatus =
      round > 0 && usedProvider === aiStatus.provider && usedModel !== aiStatus.model
        ? { ...aiStatus, model: usedModel }
        : aiStatus;
    let turn: AiTurnResponse;
    const aiStart = performance.now();
    try {
      turn = await callWorkerAiWithFailover(
        env,
        settings,
        roundAiStatus,
        history,
        availableTools,
        budgetedLlmOptions,
        2048,
        tenantAiKeys,
        tenant.email,
        { store, clock, ids, tenantId: tenant.tenantId },
        streamOptions
      );
      rec.recordAiCall({
        provider: turn.provider,
        model: turn.model,
        status: 'ok',
        durationMs: performance.now() - aiStart,
        ...(turn.usage?.totalTokens !== undefined ? { tokenCount: turn.usage.totalTokens } : {}),
      });
    } catch (err) {
      const errCode = err instanceof AppError ? err.code : 'AI_ERROR';
      rec.recordAiCall({
        provider: roundAiStatus.provider,
        model: roundAiStatus.model,
        status: 'error',
        durationMs: performance.now() - aiStart,
        errorCode: errCode,
      });
      if (round > 0 && err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED') {
        finalText = 'Reached the safety request limit for this turn after gathering partial workspace results. Ask a narrower follow-up to continue.';
        maxRoundsReached = true;
        break;
      }
      throw err;
    }
    usedProvider = turn.provider;
    usedModel = turn.model;
    turnUsage = sumAiUsage(turnUsage, turn.usage);
    if (turn.usage) onEvent?.('usage', turnUsage);

    if (!turn.toolCalls.length) {
      finalText = turn.text.trim() || 'I finished checking your workspace.';
      maxRoundsReached = false;
      break;
    }

    history.push({ role: 'assistant', content: turn.text, toolCalls: turn.toolCalls });


    await executeAgentToolCalls(turn.toolCalls, {
      env,
      store,
      scopedStore,
      tenant,
      conversationId,
      tenantAiKeys,
      clock,
      ids,
      options,
      authzCtx,
      rec,
      settings,
      aiStatus,
      allEdgeConnections,
      allowedSet,
      readOnlyExternal,
      isExternalWriteBlocked,
      budgetedToolFetch,
      getCachedToken,
      getCachedZohoToken,
      getCachedMicrosoftToken,
      resolveAllowedConnectionId,
      resolveTargetConnections,
      emitPendingAction,
      runQuarantineReaderPass,
      attachmentSizeCache,
      routingSvc,
      taskSvc,
      baseUrl,
      nowFn,
      usedProvider,
      usedModel,
      pendingActions,
      toolTraces,
      history,
      onEvent,
    });


    // Signal clients to clear any round-N preamble text before streaming the next round's output.
    const nextRound = round + 1;
    if (streamOptions?.onRoundReset) {
      streamOptions.onRoundReset(nextRound);
    } else {
      onEvent?.('round_reset', { round: nextRound });
    }
  }

  if (maxRoundsReached && !finalText) {
    const completed = toolTraces.filter(t => t.status === 'ok' || t.status === 'needs_confirmation');
    const summaryLines = completed.slice(-8).map(t => `- ${t.summary || t.tool}`);
    finalText =
      completed.length > 0
        ? `Reached the ${MAX_AGENT_ROUNDS}-step safety limit before finishing a final summary. Completed actions:\n${summaryLines.join('\n')}\nAsk a follow-up to continue.`
        : `Reached the ${MAX_AGENT_ROUNDS}-step safety limit before completing a final response. Ask a narrower follow-up to continue.`;
  }

  const boundedPendingActions = pendingActions.slice(0, 20);
  const meta = {
    provider: usedProvider,
    model: usedModel,
    mode: 'live' as const,
    ...(turnUsage ? { usage: turnUsage } : {}),
  };
  const assistantMsg: ChatMessage = {
    id: ids.next(),
    conversationId,
    role: 'assistant',
    text: scrubKey(finalText, env, tenantAiKeys),
    version: 1,
    createdAt: clock.iso(),
    toolTraces,
    ...(boundedPendingActions.length ? { pendingActions: boundedPendingActions } : {}),
    agentMeta: meta,
  };
  store.put('messages', assistantMsg.id, assistantMsg, null);
  addActivity(store, clock, ids, {
    kind: 'agent.run',
    status: 'success',
    message: `Agent ran for ${tenant.email} (${toolTraces.length} tool call(s)).`,
  });

  return {
    message: assistantMsg,
    assistantMessage: assistantMsg,
    toolTraces,
    pendingActions: boundedPendingActions,
    meta,
    roundsUsed,
    maxRoundsReached,
  };
}
