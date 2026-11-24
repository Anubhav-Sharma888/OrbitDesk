import type {Category} from '../shared/contracts.js';

export interface ScheduledReminder {
 atIso: string;
 atMs: number;
 adjusted: boolean;
}

function parseIst(date: string, hour: number, minute: number): number {
 const h = String(hour).padStart(2, '0');
 const m = String(minute).padStart(2, '0');
 return Date.parse(`${date}T${h}:${m}:00+05:30`);
}

function shiftDay(dateStr: string, offsetDays: number): string {
 const [year, month, day] = dateStr.split('-').map(Number);
 const d = new Date(Date.UTC(year, month - 1, day + offsetDays));
 return d.toISOString().slice(0, 10);
}

export function computeReminders(
 category: Category,
 eventTimeMs: number,
 eventDateStr: string,
 nowMs: number
): ScheduledReminder[] {
 const rawTimestamps: number[] = [];

 switch (category) {
  case 'assignment': {
   const prev = shiftDay(eventDateStr, -1);
   rawTimestamps.push(parseIst(prev, 9, 0));
   rawTimestamps.push(parseIst(prev, 21, 0));
   rawTimestamps.push(parseIst(eventDateStr, 9, 0));
   rawTimestamps.push(parseIst(eventDateStr, 21, 0));
   break;
  }
  case 'book_return': {
   const prev = shiftDay(eventDateStr, -1);
   rawTimestamps.push(parseIst(prev, 8, 0));
   rawTimestamps.push(parseIst(prev, 18, 0));
   rawTimestamps.push(parseIst(eventDateStr, 8, 0));
   rawTimestamps.push(parseIst(eventDateStr, 18, 0));
   break;
  }
  case 'exam': {
   // 8 AM and 8 PM on each of the seven preceding days, ending at 8 PM the evening before
   for (let offset = -7; offset <= -1; offset++) {
    const day = shiftDay(eventDateStr, offset);
    rawTimestamps.push(parseIst(day, 8, 0));
    rawTimestamps.push(parseIst(day, 20, 0));
   }
   break;
  }
  case 'interview':
  case 'meeting': {
   const prev = shiftDay(eventDateStr, -1);
   rawTimestamps.push(parseIst(prev, 20, 0));
   rawTimestamps.push(parseIst(eventDateStr, 8, 0));
   break;
  }
  default:
   return [];
 }

 const oneHourBefore = eventTimeMs - 3600_000;
 const results = new Map<number, ScheduledReminder>();

 for (const raw of rawTimestamps) {
  let target = raw;
  let adjusted = false;

  // When a reminder would occur at or after the event, move it to 1 hour before
  if (target >= eventTimeMs) {
   target = oneHourBefore;
   adjusted = true;
  }

  // Skip expired reminders (must be in the future)
  if (target <= nowMs) continue;

  // Deduplicate overlapping reminders
  if (!results.has(target)) {
   results.set(target, {
    atIso: new Date(target).toISOString(),
    atMs: target,
    adjusted
   });
  }
 }

 return [...results.values()].sort((a, b) => a.atMs - b.atMs);
}
