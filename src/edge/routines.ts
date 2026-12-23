import { z } from 'zod';
import {
 AppError,
 type Clock,
 type Ids,
 type RecordRow,
 type RecordStore,
 type RoutineFrequency,
 type ScheduledRoutine
} from '../shared/contracts.js';

export const ROUTINES_KIND = 'routines';
export const MAX_ROUTINES_PER_TENANT = 15;
export const MAX_ROUTINE_PROMPT_LEN = 1500;
export const MAX_ROUTINE_TITLE_LEN = 80;

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const RECORD_ID_RE = /^[-A-Za-z0-9_:.]{1,300}$/;
const MAX_SUMMARY_LEN = 400;

const WEEKDAY_INDEX: Record<string, number> = {
 Sun: 0,
 Mon: 1,
 Tue: 2,
 Wed: 3,
 Thu: 4,
 Fri: 5,
 Sat: 6
};

const routineInputSchema = z.object({
 id: z.union([z.string().regex(RECORD_ID_RE), z.literal('')]).optional(),
 version: z.number().int().min(1).optional(),
 title: z.string().trim().min(1).max(MAX_ROUTINE_TITLE_LEN),
 prompt: z.string().trim().min(1).max(MAX_ROUTINE_PROMPT_LEN),
 enabled: z.boolean().optional(),
 frequency: z.enum(['daily', 'weekdays', 'weekly']),
 timeOfDay: z.string().regex(TIME_OF_DAY_RE),
 dayOfWeek: z.number().int().min(0).max(6).optional(),
 timeZone: z.string().trim().min(1).max(100).optional(),
 allowedConnectionIds: z.array(z.string().trim().min(1).max(150)).max(20).optional(),
 conversationId: z.string().regex(RECORD_ID_RE).optional(),
 clearLastRun: z.boolean().optional()
});

export interface LocalClockParts {
 dateKey: string;
 dayOfWeek: number;
 minutesOfDay: number;
 hhmm: string;
}

export function isValidTimeZone(tz: string): boolean {
 if (typeof tz !== 'string') return false;
 const trimmed = tz.trim();
 if (!trimmed || trimmed.length > 100) return false;
 try {
  new Intl.DateTimeFormat('en-CA', { timeZone: trimmed });
  return true;
 } catch {
  return false;
 }
}

export function parseTimeOfDayMinutes(hhmm: string): number {
 const match = typeof hhmm === 'string' ? hhmm.match(TIME_OF_DAY_RE) : null;
 if (!match) {
  throw new AppError('INVALID_INPUT', 'Time of day must use HH:MM (24-hour) format');
 }
 return Number(match[1]) * 60 + Number(match[2]);
}

export function localDateKeyAndClock(nowMs: number, timeZone: string): LocalClockParts {
 const safeZone = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
 const parts = new Intl.DateTimeFormat('en-CA', {
  timeZone: safeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
 }).formatToParts(new Date(nowMs));

 const partMap: Record<string, string> = {};
 for (const part of parts) {
  partMap[part.type] = part.value;
 }

 const year = partMap.year ?? '1970';
 const month = partMap.month ?? '01';
 const day = partMap.day ?? '01';
 const rawHour = Number(partMap.hour ?? '0');
 const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
 const rawMinute = Number(partMap.minute ?? '0');
 const minute = Number.isFinite(rawMinute) ? rawMinute % 60 : 0;
 const dayOfWeek = WEEKDAY_INDEX[partMap.weekday ?? ''] ?? new Date(nowMs).getUTCDay();

 return {
  dateKey: `${year}-${month}-${day}`,
  dayOfWeek,
  minutesOfDay: hour * 60 + minute,
  hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
 };
}

function matchesRoutineDay(routine: ScheduledRoutine, dayOfWeek: number): boolean {
 const frequency: RoutineFrequency = routine.frequency;
 if (frequency === 'weekdays') {
  return dayOfWeek >= 1 && dayOfWeek <= 5;
 }
 if (frequency === 'weekly') {
  const targetDay = routine.dayOfWeek ?? 1;
  return dayOfWeek === targetDay;
 }
 return frequency === 'daily';
}

export function isRoutineDue(
 routine: ScheduledRoutine,
 nowMs: number,
 windowMinutes = 60
): boolean {
 if (!routine.enabled) return false;
 if (!Number.isFinite(windowMinutes) || windowMinutes <= 0) return false;
 if (!TIME_OF_DAY_RE.test(routine.timeOfDay)) return false;

 const local = localDateKeyAndClock(nowMs, routine.timeZone);
 const targetMinutes = parseTimeOfDayMinutes(routine.timeOfDay);

 if (
  routine.lastRunDateKey !== local.dateKey &&
  matchesRoutineDay(routine, local.dayOfWeek) &&
  local.minutesOfDay >= targetMinutes &&
  local.minutesOfDay < targetMinutes + windowMinutes
 ) {
  return true;
 }

 const spillover = targetMinutes + windowMinutes - 1440;
 if (spillover > 0 && local.minutesOfDay < spillover) {
  // Step safely into yesterday's local calendar day across DST transitions (max shift <= 2h).
  const prevLocal = localDateKeyAndClock(nowMs - (local.minutesOfDay + 180) * 60_000, routine.timeZone);
  if (routine.lastRunDateKey !== prevLocal.dateKey && matchesRoutineDay(routine, prevLocal.dayOfWeek)) {
   return true;
  }
 }

 return false;
}

function hydrateRoutineRow(row: RecordRow<ScheduledRoutine>): ScheduledRoutine {
 return {
  ...row.data,
  id: row.id,
  version: row.version,
  updatedAt: row.updatedAt
 };
}

export function listRoutines(store: RecordStore): ScheduledRoutine[] {
 return store
  .list<ScheduledRoutine>(ROUTINES_KIND)
  .map(hydrateRoutineRow)
  .sort(
   (a, b) =>
    a.timeOfDay.localeCompare(b.timeOfDay) ||
    a.title.localeCompare(b.title) ||
    a.id.localeCompare(b.id)
  );
}

function sanitizeAllowedConnectionIds(raw?: string[]): string[] | undefined {
 if (raw === undefined) return undefined;
 const out: string[] = [];
 const seen = new Set<string>();
 for (const id of raw) {
  if (/[\r\n\0]/.test(id)) {
   throw new AppError('INVALID_INPUT', 'Account connection identifier is invalid');
  }
  if (!seen.has(id)) {
   seen.add(id);
   out.push(id);
  }
 }
 return out.length > 0 ? out : undefined;
}

export function saveRoutine(
 store: RecordStore,
 clock: Clock,
 ids: Ids,
 input: unknown,
 defaultTimeZone: string
): ScheduledRoutine {
 const parsedResult = routineInputSchema.safeParse(input);
 if (!parsedResult.success) {
  const firstIssue = parsedResult.error.issues[0];
  throw new AppError(
   'INVALID_INPUT',
   firstIssue ? `Invalid routine field "${firstIssue.path.join('.') || 'input'}": ${firstIssue.message}` : 'Invalid routine payload'
  );
 }
 const parsed = parsedResult.data;
 const id = parsed.id ? parsed.id : undefined;

 if (/[\r\n\0]/.test(parsed.title)) {
  throw new AppError('INVALID_INPUT', 'Routine title must be a single line');
 }
 if (parsed.prompt.includes('\0')) {
  throw new AppError('INVALID_INPUT', 'Routine prompt contains invalid characters');
 }

 let timeZone: string;
 if (parsed.timeZone !== undefined) {
  if (!isValidTimeZone(parsed.timeZone)) {
   throw new AppError('INVALID_INPUT', 'Select a valid IANA time zone');
  }
  timeZone = parsed.timeZone;
 } else {
  timeZone = isValidTimeZone(defaultTimeZone) ? defaultTimeZone.trim() : 'UTC';
 }

 const allowedConnectionIds =
  parsed.allowedConnectionIds !== undefined
   ? sanitizeAllowedConnectionIds(parsed.allowedConnectionIds)
   : undefined;

 const nowIso = clock.iso();

 return store.atomic(() => {
  if (!id) {
   const currentCount = store.list<ScheduledRoutine>(ROUTINES_KIND).length;
   if (currentCount >= MAX_ROUTINES_PER_TENANT) {
    throw new AppError(
     'STORAGE_LIMIT',
     `You can save up to ${MAX_ROUTINES_PER_TENANT} scheduled routines`
    );
   }
   const newId = ids.next();
   const created: ScheduledRoutine = {
    id: newId,
    version: 1,
    title: parsed.title,
    prompt: parsed.prompt,
    enabled: parsed.enabled ?? true,
    frequency: parsed.frequency,
    timeOfDay: parsed.timeOfDay,
    ...(parsed.frequency === 'weekly' ? { dayOfWeek: parsed.dayOfWeek ?? 1 } : {}),
    timeZone,
    ...(allowedConnectionIds ? { allowedConnectionIds } : {}),
    ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
    createdAt: nowIso,
    updatedAt: nowIso
   };
   const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, newId, created, null);
   return hydrateRoutineRow(saved);
  }

  const existing = store.get<ScheduledRoutine>(ROUTINES_KIND, id);
  if (!existing) {
   throw new AppError('NOT_FOUND', 'Scheduled routine not found');
  }
  if (parsed.version !== undefined && existing.version !== parsed.version) {
   throw new AppError('VERSION_CONFLICT', 'This routine changed on another device');
  }

  const prev = existing.data;
  const nextAllowedConnectionIds =
   parsed.allowedConnectionIds !== undefined
    ? allowedConnectionIds
    : prev.allowedConnectionIds;
  const nextConversationId =
   parsed.conversationId !== undefined ? parsed.conversationId : prev.conversationId;

  const updated: ScheduledRoutine = {
   id,
   version: existing.version + 1,
   title: parsed.title,
   prompt: parsed.prompt,
   enabled: parsed.enabled ?? prev.enabled,
   frequency: parsed.frequency,
   timeOfDay: parsed.timeOfDay,
   ...(parsed.frequency === 'weekly' ? { dayOfWeek: parsed.dayOfWeek ?? prev.dayOfWeek ?? 1 } : {}),
   timeZone,
   ...(nextAllowedConnectionIds ? { allowedConnectionIds: nextAllowedConnectionIds } : {}),
   ...(nextConversationId ? { conversationId: nextConversationId } : {}),
   ...(!parsed.clearLastRun
    ? {
       ...(prev.lastRunAt ? { lastRunAt: prev.lastRunAt } : {}),
       ...(prev.lastRunDateKey ? { lastRunDateKey: prev.lastRunDateKey } : {}),
       ...(prev.lastRunStatus ? { lastRunStatus: prev.lastRunStatus } : {}),
       ...(prev.lastRunSummary ? { lastRunSummary: prev.lastRunSummary } : {})
      }
    : {}),
   createdAt: prev.createdAt || nowIso,
   updatedAt: nowIso
  };
  const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, id, updated, existing.version);
  return hydrateRoutineRow(saved);
 });
}

export function deleteRoutine(
 store: RecordStore,
 id: string,
 expectedVersion?: number
): void {
 if (typeof id !== 'string' || !RECORD_ID_RE.test(id)) {
  throw new AppError('INVALID_INPUT', 'Invalid routine identifier');
 }
 store.atomic(() => {
  const existing = store.get<ScheduledRoutine>(ROUTINES_KIND, id);
  if (!existing) {
   throw new AppError('NOT_FOUND', 'Scheduled routine not found');
  }
  if (expectedVersion !== undefined && existing.version !== expectedVersion) {
   throw new AppError('VERSION_CONFLICT', 'This routine changed on another device');
  }
  store.remove(ROUTINES_KIND, id, existing.version);
 });
}

export function recordRoutineOutcome(
 store: RecordStore,
 clock: Clock,
 id: string,
 outcome: {
  dateKey: string;
  status: 'success' | 'error' | 'skipped';
  summary: string;
  conversationId?: string;
  preserveDateKey?: boolean;
 }
): ScheduledRoutine | null {
 if (typeof id !== 'string' || !RECORD_ID_RE.test(id)) return null;
 return store.atomic(() => {
  const existing = store.get<ScheduledRoutine>(ROUTINES_KIND, id);
  if (!existing) return null;
  const nowIso = clock.iso();
  const cleanSummary = String(outcome.summary ?? '')
   .replace(/\0/g, '')
   .trim()
   .slice(0, MAX_SUMMARY_LEN);
  const next: ScheduledRoutine = {
   ...existing.data,
   id,
   version: existing.version + 1,
   lastRunAt: nowIso,
   ...(outcome.preserveDateKey
    ? existing.data.lastRunDateKey
      ? { lastRunDateKey: existing.data.lastRunDateKey }
      : {}
    : { lastRunDateKey: outcome.dateKey }),
   lastRunStatus: outcome.status,
   lastRunSummary: cleanSummary,
   ...(outcome.conversationId ? { conversationId: outcome.conversationId } : {}),
   updatedAt: nowIso
  };
  if (outcome.preserveDateKey && !existing.data.lastRunDateKey) {
   delete next.lastRunDateKey;
  }
  const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, id, next, existing.version);
  return hydrateRoutineRow(saved);
 });
}
