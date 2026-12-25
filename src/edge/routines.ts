import { z } from 'zod';
import {
 AppError,
 type Clock,
 type Ids,
 type RecordRow,
 type RecordStore,
 type RoutineFrequency,
 type RoutineRunHistoryEntry,
 type ScheduledRoutine
} from '../shared/contracts.js';

export const ROUTINES_KIND = 'routines';
export const MAX_ROUTINES_PER_TENANT = 15;
export const MAX_ROUTINE_PROMPT_LEN = 1500;
export const MAX_ROUTINE_TITLE_LEN = 80;
export const MAX_ROUTINE_RUN_HISTORY = 5;

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const RUN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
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
 frequency: z.enum(['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly']),
 timeOfDay: z.string().regex(TIME_OF_DAY_RE).optional(),
 dayOfWeek: z.number().int().min(0).max(6).optional(),
 intervalHours: z.number().int().min(1).max(24).optional(),
 runDate: z.string().regex(RUN_DATE_RE).optional(),
 dayOfMonth: z.number().int().min(1).max(31).optional(),
 allowCalendarWrite: z.boolean().optional(),
 timeZone: z.string().trim().min(1).max(100).optional(),
 allowedConnectionIds: z.array(z.string().trim().min(1).max(150)).max(20).optional(),
 conversationId: z.string().regex(RECORD_ID_RE).optional(),
 clearLastRun: z.boolean().optional()
});

export interface LocalClockParts {
 dateKey: string;
 year: number;
 month: number;
 day: number;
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

function daysInMonth(year: number, month: number): number {
 return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseValidDateParts(dateStr: string): { year: number; month: number; day: number } | null {
 const match = typeof dateStr === 'string' ? dateStr.match(RUN_DATE_RE) : null;
 if (!match) return null;
 const year = Number(match[1]);
 const month = Number(match[2]);
 const day = Number(match[3]);
 if (month < 1 || month > 12) return null;
 const maxDay = daysInMonth(year, month);
 if (day < 1 || day > maxDay) return null;
 return { year, month, day };
}

function clampIntervalHours(value?: number): number {
 if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
 const rounded = Math.floor(value);
 return Math.max(1, Math.min(24, rounded));
}

function clampDayOfMonth(value?: number): number {
 if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
 const rounded = Math.floor(value);
 return Math.max(1, Math.min(31, rounded));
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

 const yearStr = partMap.year ?? '1970';
 const monthStr = partMap.month ?? '01';
 const dayStr = partMap.day ?? '01';
 const year = Number(yearStr);
 const month = Number(monthStr);
 const day = Number(dayStr);
 const rawHour = Number(partMap.hour ?? '0');
 const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
 const rawMinute = Number(partMap.minute ?? '0');
 const minute = Number.isFinite(rawMinute) ? rawMinute % 60 : 0;
 const dayOfWeek = WEEKDAY_INDEX[partMap.weekday ?? ''] ?? new Date(nowMs).getUTCDay();

 return {
  dateKey: `${yearStr}-${monthStr}-${dayStr}`,
  year,
  month,
  day,
  dayOfWeek,
  minutesOfDay: hour * 60 + minute,
  hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
 };
}

function localWallClockToUtcMs(
 year: number,
 month: number,
 day: number,
 hour: number,
 minute: number,
 timeZone: string
): number {
 const safeZone = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
 const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
 const obs1 = localDateKeyAndClock(targetAsUtc, safeZone);
 const obs1AsUtc = Date.UTC(
  obs1.year,
  obs1.month - 1,
  obs1.day,
  Math.floor(obs1.minutesOfDay / 60),
  obs1.minutesOfDay % 60,
  0,
  0
 );
 const offset1 = obs1AsUtc - targetAsUtc;
 const candidate1 = targetAsUtc - offset1;

 const obs2 = localDateKeyAndClock(candidate1, safeZone);
 const obs2AsUtc = Date.UTC(
  obs2.year,
  obs2.month - 1,
  obs2.day,
  Math.floor(obs2.minutesOfDay / 60),
  obs2.minutesOfDay % 60,
  0,
  0
 );
 const offset2 = obs2AsUtc - candidate1;
 if (offset2 === offset1) {
  return candidate1;
 }
 const candidate2 = targetAsUtc - offset2;
 const obs3 = localDateKeyAndClock(candidate2, safeZone);
 if (
  obs3.year === year &&
  obs3.month === month &&
  obs3.day === day &&
  obs3.minutesOfDay === hour * 60 + minute
 ) {
  return candidate2;
 }
 return candidate1;
}

function matchesRoutineDay(routine: ScheduledRoutine, local: LocalClockParts): boolean {
 const frequency: RoutineFrequency = routine.frequency;
 if (frequency === 'once') {
  return Boolean(routine.runDate) && local.dateKey === routine.runDate;
 }
 if (frequency === 'weekdays') {
  return local.dayOfWeek >= 1 && local.dayOfWeek <= 5;
 }
 if (frequency === 'weekly') {
  const targetDay = routine.dayOfWeek ?? 1;
  return local.dayOfWeek === targetDay;
 }
 if (frequency === 'monthly') {
  const targetDay = Math.min(clampDayOfMonth(routine.dayOfMonth), daysInMonth(local.year, local.month));
  return local.day === targetDay;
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

 if (routine.frequency === 'hourly') {
  const intervalMs = clampIntervalHours(routine.intervalHours) * 3_600_000;
  if (!routine.lastRunAt) return true;
  const lastRunMs = Date.parse(routine.lastRunAt);
  if (!Number.isFinite(lastRunMs)) return true;
  return nowMs - lastRunMs >= intervalMs;
 }

 if (!TIME_OF_DAY_RE.test(routine.timeOfDay)) return false;

 if (routine.frequency === 'once') {
  if (!routine.runDate || !parseValidDateParts(routine.runDate)) return false;
  if (routine.lastRunAt || routine.lastRunDateKey) return false;
 }

 const local = localDateKeyAndClock(nowMs, routine.timeZone);
 const targetMinutes = parseTimeOfDayMinutes(routine.timeOfDay);

 if (
  routine.lastRunDateKey !== local.dateKey &&
  matchesRoutineDay(routine, local) &&
  local.minutesOfDay >= targetMinutes &&
  local.minutesOfDay < targetMinutes + windowMinutes
 ) {
  return true;
 }

 const spillover = targetMinutes + windowMinutes - 1440;
 if (spillover > 0 && local.minutesOfDay < spillover) {
  // Step safely into yesterday's local calendar day across DST transitions (max shift <= 2h).
  const prevLocal = localDateKeyAndClock(nowMs - (local.minutesOfDay + 180) * 60_000, routine.timeZone);
  if (routine.lastRunDateKey !== prevLocal.dateKey && matchesRoutineDay(routine, prevLocal)) {
   return true;
  }
 }

 return false;
}

export function computeNextRoutineRunIso(
 routine: ScheduledRoutine,
 nowMs: number
): string | undefined {
 if (!routine.enabled) return undefined;
 const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
 const safeZone = isValidTimeZone(routine.timeZone) ? routine.timeZone.trim() : 'UTC';

 if (routine.frequency === 'hourly') {
  const intervalMs = clampIntervalHours(routine.intervalHours) * 3_600_000;
  if (!routine.lastRunAt) {
   return new Date(safeNow).toISOString();
  }
  const lastRunMs = Date.parse(routine.lastRunAt);
  if (!Number.isFinite(lastRunMs)) {
   return new Date(safeNow).toISOString();
  }
  return new Date(Math.max(safeNow, lastRunMs + intervalMs)).toISOString();
 }

 if (!TIME_OF_DAY_RE.test(routine.timeOfDay)) return undefined;
 const targetMinutes = parseTimeOfDayMinutes(routine.timeOfDay);
 const targetHour = Math.floor(targetMinutes / 60);
 const targetMinute = targetMinutes % 60;

 if (routine.frequency === 'once') {
  if (routine.lastRunAt || routine.lastRunDateKey) return undefined;
  if (!routine.runDate) return undefined;
  const dateParts = parseValidDateParts(routine.runDate);
  if (!dateParts) return undefined;
  const targetMs = localWallClockToUtcMs(
   dateParts.year,
   dateParts.month,
   dateParts.day,
   targetHour,
   targetMinute,
   safeZone
  );
  if (targetMs + 60 * 60_000 <= safeNow) return undefined;
  return new Date(targetMs).toISOString();
 }

 const localNow = localDateKeyAndClock(safeNow, safeZone);

 if (routine.frequency === 'monthly') {
  for (let monthOffset = 0; monthOffset <= 13; monthOffset++) {
   const probe = new Date(Date.UTC(localNow.year, localNow.month - 1 + monthOffset, 1));
   const cy = probe.getUTCFullYear();
   const cm = probe.getUTCMonth() + 1;
   const cd = Math.min(clampDayOfMonth(routine.dayOfMonth), daysInMonth(cy, cm));
   const dateKey = `${String(cy).padStart(4, '0')}-${String(cm).padStart(2, '0')}-${String(cd).padStart(2, '0')}`;
   if (routine.lastRunDateKey === dateKey) continue;
   const candidateMs = localWallClockToUtcMs(cy, cm, cd, targetHour, targetMinute, safeZone);
   if (candidateMs < safeNow && !(dateKey === localNow.dateKey && isRoutineDue(routine, safeNow))) {
    continue;
   }
   return new Date(candidateMs).toISOString();
  }
  return undefined;
 }

 // daily, weekdays, weekly
 for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
  const probe = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + dayOffset));
  const cy = probe.getUTCFullYear();
  const cm = probe.getUTCMonth() + 1;
  const cd = probe.getUTCDate();
  const dow = probe.getUTCDay();
  const dateKey = `${String(cy).padStart(4, '0')}-${String(cm).padStart(2, '0')}-${String(cd).padStart(2, '0')}`;

  if (routine.frequency === 'weekdays' && (dow < 1 || dow > 5)) continue;
  if (routine.frequency === 'weekly' && dow !== (routine.dayOfWeek ?? 1)) continue;
  if (routine.lastRunDateKey === dateKey) continue;

  const candidateMs = localWallClockToUtcMs(cy, cm, cd, targetHour, targetMinute, safeZone);
  if (dayOffset === 0 && candidateMs < safeNow && !isRoutineDue(routine, safeNow)) {
   continue;
  }
  return new Date(candidateMs).toISOString();
 }

 return undefined;
}

function sanitizeRunHistory(raw?: unknown): RoutineRunHistoryEntry[] | undefined {
 if (!Array.isArray(raw) || raw.length === 0) return undefined;
 const valid: RoutineRunHistoryEntry[] = [];
 for (const item of raw) {
  if (!item || typeof item !== 'object') continue;
  const entry = item as Partial<RoutineRunHistoryEntry>;
  if (typeof entry.runAt !== 'string' || !entry.runAt) continue;
  const status: 'ok' | 'error' = entry.status === 'error' ? 'error' : 'ok';
  const summary = typeof entry.summary === 'string' ? entry.summary : '';
  valid.push({
   runAt: entry.runAt,
   status,
   summary,
   ...(typeof entry.conversationId === 'string' && entry.conversationId
    ? { conversationId: entry.conversationId }
    : {})
  });
 }
 return valid.length > 0 ? valid.slice(-MAX_ROUTINE_RUN_HISTORY) : undefined;
}

function hydrateRoutineRow(row: RecordRow<ScheduledRoutine>, nowMs = Date.now()): ScheduledRoutine {
 const runHistory = sanitizeRunHistory(row.data.runHistory);
 const base: ScheduledRoutine = {
  ...row.data,
  id: row.id,
  version: row.version,
  allowCalendarWrite: row.data.allowCalendarWrite === true,
  ...(runHistory ? { runHistory } : {}),
  updatedAt: row.updatedAt
 };
 delete base.nextRunAt;
 const nextRunAt = computeNextRoutineRunIso(base, nowMs);
 return {
  ...base,
  ...(nextRunAt ? { nextRunAt } : {})
 };
}

export function listRoutines(store: RecordStore, nowMs = Date.now()): ScheduledRoutine[] {
 return store
  .list<ScheduledRoutine>(ROUTINES_KIND)
  .map(row => hydrateRoutineRow(row, nowMs))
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

 const timeOfDay =
  parsed.timeOfDay !== undefined
   ? parsed.timeOfDay
   : parsed.frequency === 'hourly'
     ? '00:00'
     : (() => {
        throw new AppError('INVALID_INPUT', 'Time of day is required for this schedule frequency');
       })();

 if (parsed.frequency === 'once') {
  if (!parsed.runDate || !parseValidDateParts(parsed.runDate)) {
   throw new AppError('INVALID_INPUT', 'A valid runDate (YYYY-MM-DD) is required for one-time tasks');
  }
 } else if (parsed.runDate !== undefined && !parseValidDateParts(parsed.runDate)) {
  throw new AppError('INVALID_INPUT', 'runDate must be a valid calendar date (YYYY-MM-DD)');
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
 const nowMs = clock.now();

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
    timeOfDay,
    ...(parsed.frequency === 'weekly' ? { dayOfWeek: parsed.dayOfWeek ?? 1 } : {}),
    ...(parsed.frequency === 'hourly' ? { intervalHours: clampIntervalHours(parsed.intervalHours) } : {}),
    ...(parsed.frequency === 'once' && parsed.runDate ? { runDate: parsed.runDate } : {}),
    ...(parsed.frequency === 'monthly' ? { dayOfMonth: clampDayOfMonth(parsed.dayOfMonth) } : {}),
    allowCalendarWrite: parsed.allowCalendarWrite === true,
    timeZone,
    ...(allowedConnectionIds ? { allowedConnectionIds } : {}),
    ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
    createdAt: nowIso,
    updatedAt: nowIso
   };
   const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, newId, created, null);
   return hydrateRoutineRow(saved, nowMs);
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
  const prevHistory = sanitizeRunHistory(prev.runHistory);
  const isRescheduledOnce =
   parsed.frequency === 'once' &&
   (prev.frequency !== 'once' ||
    (parsed.runDate !== undefined && parsed.runDate !== prev.runDate) ||
    (parsed.timeOfDay !== undefined && parsed.timeOfDay !== prev.timeOfDay) ||
    (parsed.enabled === true && prev.enabled === false));
  const shouldClearLastRun = Boolean(parsed.clearLastRun) || isRescheduledOnce;

  const updated: ScheduledRoutine = {
   id,
   version: existing.version + 1,
   title: parsed.title,
   prompt: parsed.prompt,
   enabled: parsed.enabled ?? prev.enabled,
   frequency: parsed.frequency,
   timeOfDay,
   ...(parsed.frequency === 'weekly' ? { dayOfWeek: parsed.dayOfWeek ?? prev.dayOfWeek ?? 1 } : {}),
   ...(parsed.frequency === 'hourly'
    ? { intervalHours: clampIntervalHours(parsed.intervalHours ?? prev.intervalHours) }
    : {}),
   ...(parsed.frequency === 'once' && (parsed.runDate ?? prev.runDate)
    ? { runDate: parsed.runDate ?? prev.runDate }
    : {}),
   ...(parsed.frequency === 'monthly'
    ? { dayOfMonth: clampDayOfMonth(parsed.dayOfMonth ?? prev.dayOfMonth) }
    : {}),
   allowCalendarWrite:
    parsed.allowCalendarWrite !== undefined
     ? parsed.allowCalendarWrite
     : prev.allowCalendarWrite === true,
   timeZone,
   ...(nextAllowedConnectionIds ? { allowedConnectionIds: nextAllowedConnectionIds } : {}),
   ...(nextConversationId ? { conversationId: nextConversationId } : {}),
   ...(!shouldClearLastRun
    ? {
       ...(prev.lastRunAt ? { lastRunAt: prev.lastRunAt } : {}),
       ...(prev.lastRunDateKey ? { lastRunDateKey: prev.lastRunDateKey } : {}),
       ...(prev.lastRunStatus ? { lastRunStatus: prev.lastRunStatus } : {}),
       ...(prev.lastRunSummary ? { lastRunSummary: prev.lastRunSummary } : {})
      }
    : {}),
   ...(prevHistory ? { runHistory: prevHistory } : {}),
   createdAt: prev.createdAt || nowIso,
   updatedAt: nowIso
  };
  const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, id, updated, existing.version);
  return hydrateRoutineRow(saved, nowMs);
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
  const nowMs = clock.now();
  const cleanSummary = String(outcome.summary ?? '')
   .replace(/\0/g, '')
   .trim()
   .slice(0, MAX_SUMMARY_LEN);

  const prevHistory = sanitizeRunHistory(existing.data.runHistory) ?? [];
  const historyEntry: RoutineRunHistoryEntry = {
   runAt: nowIso,
   status: outcome.status === 'error' ? 'error' : 'ok',
   summary: cleanSummary,
   ...(outcome.conversationId
    ? { conversationId: outcome.conversationId }
    : existing.data.conversationId
      ? { conversationId: existing.data.conversationId }
      : {})
  };
  const nextHistory = [...prevHistory, historyEntry].slice(-MAX_ROUTINE_RUN_HISTORY);

  const shouldAutoDisable = existing.data.frequency === 'once' && outcome.status !== 'skipped';

  const next: ScheduledRoutine = {
   ...existing.data,
   id,
   version: existing.version + 1,
   enabled: shouldAutoDisable ? false : existing.data.enabled,
   allowCalendarWrite: existing.data.allowCalendarWrite === true,
   lastRunAt: nowIso,
   ...(outcome.preserveDateKey
    ? existing.data.lastRunDateKey
      ? { lastRunDateKey: existing.data.lastRunDateKey }
      : {}
    : { lastRunDateKey: outcome.dateKey }),
   lastRunStatus: outcome.status,
   lastRunSummary: cleanSummary,
   ...(outcome.conversationId ? { conversationId: outcome.conversationId } : {}),
   runHistory: nextHistory,
   updatedAt: nowIso
  };
  if (outcome.preserveDateKey && !existing.data.lastRunDateKey) {
   delete next.lastRunDateKey;
  }
  delete next.nextRunAt;
  const saved = store.put<ScheduledRoutine>(ROUTINES_KIND, id, next, existing.version);
  return hydrateRoutineRow(saved, nowMs);
 });
}
