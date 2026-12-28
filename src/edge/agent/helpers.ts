import type {
  AiProviderId,
  ChatMessage,
  Clock,
  Conversation,
  Ids,
  ReplyDraft,
  ScheduledRoutine,
  Task,
} from '../../shared/contracts.js';
import { PROVIDER_CATALOG } from '../../ai/provider.js';
import type { CalendarTime } from '../../providers/google-calendar.js';
import type { EdgeD1Store } from '../d1-store.js';
import {
  buildQuarantineDigestRequest,
  redactQuarantineSecrets,
  stripControlAndBoundaryMarkers,
} from './quarantine.js';

export const MAX_AGENT_ROUNDS = 6;
export const MAX_AGENT_SUBREQUESTS = 35;
export const GMAIL_COMPOSE_SCOPE = 'https://www.googleapis.com/auth/gmail.compose';
export const UNSUBMITTED_CLASSROOM_STATES = new Set<'NEW' | 'CREATED' | 'RECLAIMED_BY_STUDENT'>([
  'NEW',
  'CREATED',
  'RECLAIMED_BY_STUDENT',
]);

export const STRICT_QUARANTINE_BLOCKED_NOTE =
  'Strict quarantine reader unavailable; raw untrusted content withheld.';

export interface StoredPendingAgentAction {
  id: string;
  tenantId: string;
  conversationId: string;
  tool: string;
  title: string;
  summary: string;
  args: Record<string, unknown>;
  status: 'pending' | 'executed' | 'dismissed' | 'failed';
  allowCalendarWriteRequested?: boolean;
  resultSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export function sanitizeUntrustedText(sourceLabel: string, value: string): string {
  const raw = String(value ?? '');
  if (!raw.trim()) return '';
  return buildQuarantineDigestRequest(sourceLabel, raw).userContent;
}

export function sanitizeUntrustedSnippet(value: string): string {
  const raw = String(value ?? '');
  if (!raw) return '';
  return redactQuarantineSecrets(stripControlAndBoundaryMarkers(raw));
}

export function draftBodyNeedsCuration(body: string): boolean {
  const trimmed = body.trim();
  if (trimmed.length < 20) return true;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 5) return true;
  const nonEmptyLines = trimmed
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length > 0 && nonEmptyLines.every(l => /^(?:[-*•]|\d+[.)])\s+/.test(l))) {
    return true;
  }
  return false;
}

export function isTaskInScope(task: Task, allowedSet: Set<string>): boolean {
  if (task.linkedEvent && !allowedSet.has(task.linkedEvent.connectionId)) return false;
  if (task.sourceRefs.length > 0) {
    return task.sourceRefs.every(ref => allowedSet.has(ref.connectionId));
  }
  return task.kind === 'manual';
}

export function normalizeCalendarTimeInput(raw: unknown, defaultTimeZone: string): CalendarTime | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
      ? { date: trimmed }
      : { dateTime: trimmed, timeZone: defaultTimeZone };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: CalendarTime = {};
  if (typeof obj.date === 'string' && obj.date.trim()) out.date = obj.date.trim();
  if (typeof obj.dateTime === 'string' && obj.dateTime.trim()) out.dateTime = obj.dateTime.trim();
  if (typeof obj.timeZone === 'string' && obj.timeZone.trim()) {
    out.timeZone = obj.timeZone.trim();
  } else if (out.dateTime) {
    out.timeZone = defaultTimeZone;
  }
  return out.date || out.dateTime ? out : undefined;
}

export function normalizeRecipients(list: string[]): string {
  return list
    .map(raw => (raw.match(/<([^<>]+)>/)?.[1] ?? raw).trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(',');
}

export function normalizeDraftBody(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim();
}

export function isReplyDraft(draft: Pick<ReplyDraft, 'messageId' | 'sourceId' | 'threadId'>): boolean {
  return Boolean(draft.messageId?.trim()) || (draft.sourceId !== 'chat-draft' && Boolean(draft.threadId && draft.threadId !== 'new'));
}

export function isGmailDraftMatchingLocal(
  local: ReplyDraft,
  remote: { to: string[]; subject: string; body: string }
): boolean {
  if (normalizeRecipients(local.to) !== normalizeRecipients(remote.to)) return false;
  if (normalizeDraftBody(local.body) !== normalizeDraftBody(remote.body)) return false;
  const expectedSubj = local.subject.trim();
  const remoteSubj = remote.subject.trim();
  const isReply = isReplyDraft(local);
  return (
    remoteSubj === expectedSubj ||
    (isReply && !/^re:/i.test(expectedSubj) && remoteSubj === `Re: ${expectedSubj}`)
  );
}

export function isMultimodalSupportedForAttachment(
  provider: AiProviderId,
  mimeType: string,
  filename: string
): boolean {
  const protocol = PROVIDER_CATALOG[provider].protocol;
  if (protocol === 'gemini' || protocol === 'anthropic') return true;
  const lowerMime = mimeType.split(';')[0].trim().toLowerCase();
  const isImageExt = /\.(png|jpe?g|webp|gif)$/i.test(filename);
  return lowerMime.startsWith('image/') || (lowerMime === 'application/octet-stream' && isImageExt);
}

export function buildPendingActionMeta(
  tool: string,
  args: Record<string, unknown>
): { title: string; summary: string } {
  switch (tool) {
    case 'schedule_task_create': {
      const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Scheduled task';
      const freq = typeof args.frequency === 'string' ? args.frequency : 'daily';
      const time = typeof args.timeOfDay === 'string' && args.timeOfDay.trim() ? ` at ${args.timeOfDay.trim()}` : '';
      return {
        title: `Create scheduled task: ${title}`.slice(0, 140),
        summary: `Frequency: ${freq}${time} · Calendar writes stay OFF unless you explicitly enable them below.`.slice(0, 280),
      };
    }
    case 'calendar_upsert_event_live': {
      const evTitle = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : 'Calendar event';
      const actionLabel = typeof args.eventId === 'string' && args.eventId.trim() ? 'Update' : 'Create';
      return {
        title: `${actionLabel} calendar event: ${evTitle}`.slice(0, 140),
        summary: `Calendar: ${String(args.calendarId ?? '')}`.slice(0, 280),
      };
    }
    case 'orbitdesk_create_doc': {
      const docTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Untitled doc';
      return {
        title: `Create Google Doc: ${docTitle}`.slice(0, 140),
        summary: 'Creates a new Google Doc in your connected Google account.',
      };
    }
    case 'orbitdesk_append_sheet_row':
      return {
        title: 'Append row to Google Sheet',
        summary: `Appends a row to spreadsheet ${String(args.spreadsheetId ?? '')}`.slice(0, 280),
      };
    case 'orbitdesk_create_google_task': {
      const tTitle = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : 'Google task';
      return {
        title: `Create Google Task: ${tTitle}`.slice(0, 140),
        summary: 'Adds a new task to your connected Google Tasks list.',
      };
    }
    case 'orbitdesk_complete_google_task':
      return {
        title: 'Complete Google Task',
        summary: `Marks Google Task ${String(args.taskId ?? '')} complete.`.slice(0, 280),
      };
    default:
      return {
        title: `Run ${tool}`,
        summary: 'Review parameters before approving this action.',
      };
  }
}

export function syncPendingActionCardInMessages(
  store: EdgeD1Store,
  actionId: string,
  status: StoredPendingAgentAction['status'],
  resultSummary?: string
): void {
  for (const row of store.list<ChatMessage>('messages')) {
    const actions = row.data.pendingActions;
    if (!Array.isArray(actions) || !actions.some(a => a.kind === 'confirm_agent_action' && a.id === actionId)) {
      continue;
    }
    const nextActions = actions.map(a =>
      a.kind === 'confirm_agent_action' && a.id === actionId
        ? { ...a, status, ...(resultSummary ? { resultSummary } : {}) }
        : a
    );
    store.put<ChatMessage>('messages', row.id, { ...row.data, pendingActions: nextActions }, row.version);
  }
}

export function ensureRoutineConversation(
  store: EdgeD1Store,
  clock: Clock,
  ids: Ids,
  routine: ScheduledRoutine
): string {
  if (routine.conversationId) {
    const existing = store.get<Conversation>('conversations', routine.conversationId);
    if (existing) return existing.id;
  }
  const conversationId = ids.next();
  const nowIso = clock.iso();
  store.put<Conversation>(
    'conversations',
    conversationId,
    {
      id: conversationId,
      title: `Routine: ${routine.title}`.slice(0, 80),
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(routine.allowedConnectionIds ? { allowedConnectionIds: routine.allowedConnectionIds } : {}),
    },
    null
  );
  return conversationId;
}
