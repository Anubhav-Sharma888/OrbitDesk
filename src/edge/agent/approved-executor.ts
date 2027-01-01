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
  getZohoAccessToken,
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
import { WORKSPACE_WRITE_TOOL_CAPABILITY } from './step-labels.js';

export async function executeApprovedAgentAction(
  env: EdgeEnv,
  store: EdgeD1Store,
  tenant: TenantContext,
  action: HardenedPendingAgentAction,
  allowCalendarWriteOptIn: boolean,
  clock: Clock,
  ids: Ids,
  options: EdgeWorkerOptions,
  telemetry?: TelemetryRecorder
): Promise<{ result: unknown; summary: string }> {
  const settings = readSettingsFromStore(store);
  const authzCtx: AuthorizationContext = {
    tenant,
    authSource: 'cookie',
    nowMs: clock.now(),
    correlationId: telemetry?.requestId,
  };

  // Always execute from the immutable approved snapshot when present.
  const effectiveTool = action.immutableSnapshot?.tool ?? action.tool;
  const args: Record<string, unknown> = action.immutableSnapshot
    ? { ...action.immutableSnapshot.args }
    : { ...(action.args ?? {}) };

  const activeConnections = store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(a => a.status !== 'disconnected' && !a.paused);
  const activeConnMap = new Map(activeConnections.map(a => [a.id, a]));
  const baseUrl = env.WORKENVOY_BASE_URL.replace(/\/+$/, '');
  const nowFn = options.now ?? Date.now;

  if (effectiveTool === 'schedule_task_create') {
    let scopedIds: string[] | undefined;
    if (Array.isArray(args.allowedConnectionIds) && args.allowedConnectionIds.length > 0) {
      scopedIds = [
        ...new Set(
          args.allowedConnectionIds
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map(v => v.trim())
            .filter(v => activeConnMap.has(v))
        ),
      ];
    }
    const routineInput: Record<string, unknown> = {
      title: args.title,
      prompt: args.prompt,
      frequency: args.frequency,
      ...(typeof args.timeOfDay === 'string' && args.timeOfDay.trim() ? { timeOfDay: args.timeOfDay.trim() } : {}),
      ...(typeof args.runDate === 'string' && args.runDate.trim() ? { runDate: args.runDate.trim() } : {}),
      ...(typeof args.dayOfWeek === 'number' ? { dayOfWeek: args.dayOfWeek } : {}),
      ...(typeof args.dayOfMonth === 'number' ? { dayOfMonth: args.dayOfMonth } : {}),
      ...(typeof args.intervalHours === 'number' ? { intervalHours: args.intervalHours } : {}),
      ...(typeof args.timeZone === 'string' && args.timeZone.trim() ? { timeZone: args.timeZone.trim() } : {}),
      ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
      // Strictly derived from the user's explicit confirmation decision — NEVER from LLM args.
      allowCalendarWrite: allowCalendarWriteOptIn === true,
      ...(scopedIds ? { allowedConnectionIds: scopedIds } : {}),
    };
    const saved = saveRoutine(store, clock, ids, routineInput, settings.timeZone);
    const nextRunAt = saved.nextRunAt ?? computeNextRoutineRunIso(saved, clock.now());
    addActivity(store, clock, ids, {
      kind: 'routine.save',
      status: 'success',
      message: `Approved scheduled task "${saved.title}" (${saved.frequency}${saved.timeOfDay ? ` at ${saved.timeOfDay}` : ''} ${saved.timeZone}).`,
    });
    return {
      result: { ...saved, ...(nextRunAt ? { nextRunAt } : {}) },
      summary: `Created scheduled task "${saved.title}"${saved.allowCalendarWrite ? ' (Calendar writes ON)' : ' (Calendar writes OFF)'}.`,
    };
  }

  if (effectiveTool === 'calendar_upsert_event_live') {
    const connectionId = String(args.connectionId ?? '').trim();
    const calendarId = String(args.calendarId ?? '').trim();
    if (!connectionId || !calendarId) {
      throw new AppError('INVALID_INPUT', 'connectionId and calendarId are required.');
    }
    const conn = authorizeTenantConnection(authzCtx, store, connectionId);
    authorizeCapability(conn, 'calendar.write', { writeOperation: true });
    if (args.attendees || args.conferenceData != null || args.recurrence || args.recurringEventId) {
      throw new AppError('UNSUPPORTED_EVENT', 'Calendar writes cannot add guests, conferencing or recurrence.');
    }
    const { accessToken, grant } = await getGoogleAccessToken(env, tenant.tenantId, connectionId, options);
    authorizeCapability(grant, 'calendar.write', { writeOperation: true });
    const storedCal = authorizeWritableCalendar(store, connectionId, calendarId, 'CALENDAR_UNWRITABLE');
    const timeZone = typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : settings.timeZone;
    const start = normalizeCalendarTimeInput(args.start, timeZone);
    const end = normalizeCalendarTimeInput(args.end, timeZone);
    const eventId = typeof args.eventId === 'string' && args.eventId.trim() ? args.eventId.trim() : '';
    if (eventId) {
      const patch: { summary?: string; description?: string; start?: CalendarTime; end?: CalendarTime } = {};
      if (typeof args.summary === 'string') patch.summary = args.summary;
      if (typeof args.description === 'string') patch.description = args.description;
      if (start) patch.start = start;
      if (end) patch.end = end;
      const saved = await patchCalendarEventLiveAsync({
        accessToken,
        connectionId,
        calendarId,
        eventId,
        ...(typeof args.etag === 'string' && args.etag.trim() ? { etag: args.etag.trim() } : {}),
        patch,
        fetchImpl: options.fetchImpl,
      });
      return {
        result: { action: 'updated', eventId: saved.id, calendarId, summary: saved.summary, start: saved.start, end: saved.end, ...(safeHttpsLink(saved.htmlLink) ? { htmlLink: safeHttpsLink(saved.htmlLink) } : {}) },
        summary: `Updated event "${saved.summary ?? saved.id}" on "${storedCal.summary ?? calendarId}".`,
      };
    }
    const evSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!evSummary || !start || !end) {
      throw new AppError('INVALID_EVENT', 'summary, start, and end are required to create a calendar event.');
    }
    const startStr = start.dateTime ?? start.date ?? '';
    const endStr = end.dateTime ?? end.date ?? '';
    const taskId = `chat:${ids.hash(`${connectionId}:${calendarId}:${evSummary}:${startStr}:${endStr}`).slice(0, 16)}`;
    const routeKey = `${connectionId}:${calendarId}`;
    const managedEventId = `od${ids.hash(`event:${taskId}:${routeKey}`).replace(/[w-z]/g, '0').toLowerCase().slice(0, 30)}`;
    const saved = await upsertCalendarEventAsync({
      connectionId,
      accessToken,
      calendarId,
      event: {
        id: managedEventId,
        summary: evSummary,
        description: typeof args.description === 'string' ? args.description : '',
        start,
        end,
        extendedProperties: { private: { workenvoy: 'v1', taskId, routeKey } },
      },
      fetchImpl: options.fetchImpl,
    });
    return {
      result: { action: 'created', eventId: saved.id, calendarId, taskId, summary: saved.summary, start: saved.start, end: saved.end, ...(safeHttpsLink(saved.htmlLink) ? { htmlLink: safeHttpsLink(saved.htmlLink) } : {}) },
      summary: `Scheduled "${saved.summary ?? evSummary}" on "${storedCal.summary ?? calendarId}".`,
    };
  }

  if (WORKSPACE_TOOL_NAMES.has(effectiveTool)) {
    const connId = typeof args.connectionId === 'string' ? args.connectionId.trim() : '';
    if (connId) {
      const conn = authorizeTenantConnection(authzCtx, store, connId);
      const reqWriteCap = WORKSPACE_WRITE_TOOL_CAPABILITY[effectiveTool];
      if (reqWriteCap) {
        authorizeCapability(conn, reqWriteCap, { writeOperation: true });
      }
    }
    const remoteTool = REMOTE_TOOLS.find(t => t.name === effectiveTool);
    if (!remoteTool) throw new AppError('TOOL_FORBIDDEN', `Tool "${effectiveTool}" is not available.`);
    const res = await remoteTool.run(
      {
        env,
        tenant,
        store,
        clock,
        ids,
        baseUrl,
        fetchImpl: options.fetchImpl ?? globalThis.fetch,
        nowMs: nowFn(),
      },
      args
    );
    return { result: res, summary: `Executed ${effectiveTool}.` };
  }

  throw new AppError('TOOL_FORBIDDEN', `Tool "${effectiveTool}" cannot be executed via confirmation.`);
}

