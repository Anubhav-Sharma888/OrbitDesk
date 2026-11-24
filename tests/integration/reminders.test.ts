import {it,expect} from 'vitest';
import {computeReminders} from '../../src/routing/reminders.js';

// Base time: 2026-11-20T00:00:00Z (05:30 IST)
const nowMs=Date.parse('2026-11-20T00:00:00Z');

it('computesExamScheduleWith14RemindersEndingEveningBefore',()=>{
 // Event on 2026-11-28 at 10:00 IST (Date.parse('2026-11-28T10:00:00+05:30'))
 const eventTime=Date.parse('2026-11-28T10:00:00+05:30');
 const reminders=computeReminders('exam',eventTime,'2026-11-28',nowMs);
 
 // Exactly 14 reminders: 7 days * 2 reminders (8 AM & 8 PM)
 expect(reminders).toHaveLength(14);
 
 // First reminder is 7 days before (2026-11-21) at 8:00 IST (02:30 UTC)
 expect(reminders[0].atIso).toBe('2026-11-21T02:30:00.000Z');
 
 // Last reminder is evening before (2026-11-27) at 20:00 IST (14:30 UTC)
 expect(reminders[13].atIso).toBe('2026-11-27T14:30:00.000Z');
 expect(reminders.every(r=>!r.adjusted)).toBe(true);
});

it('computesAssignmentScheduleWith4RemindersAndAdjustsClashingAlerts',()=>{
 // Due at 2026-11-25 at 20:00 IST (Date.parse('2026-11-25T20:00:00+05:30'))
 const eventTime=Date.parse('2026-11-25T20:00:00+05:30');
 const reminders=computeReminders('assignment',eventTime,'2026-11-25',nowMs);
 
 // Pre-event reminders:
 // Previous day (24th): 9 AM, 9 PM
 // Event day (25th): 9 AM, 9 PM
 // Note: 25th 9 PM is AFTER 8 PM event time, so it adjusts to 1 hour before event (19:00 IST = 13:30 UTC)
 expect(reminders).toHaveLength(4);
 const last=reminders[3];
 expect(last.adjusted).toBe(true);
 expect(last.atIso).toBe('2026-11-25T13:30:00.000Z'); // 1 hour before 20:00 IST
});

it('computesBookReturnScheduleWith4Reminders',()=>{
 const eventTime=Date.parse('2026-11-26T19:00:00+05:30');
 const reminders=computeReminders('book_return',eventTime,'2026-11-26',nowMs);
 // Prev day (25th): 8 AM, 6 PM
 // Due day (26th): 8 AM, 6 PM
 expect(reminders).toHaveLength(4);
 expect(reminders[0].atIso).toBe('2026-11-25T02:30:00.000Z'); // 8 AM IST
 expect(reminders[1].atIso).toBe('2026-11-25T12:30:00.000Z'); // 6 PM IST
 expect(reminders[2].atIso).toBe('2026-11-26T02:30:00.000Z');
 expect(reminders[3].atIso).toBe('2026-11-26T12:30:00.000Z');
});

it('computesInterviewAndMeetingSchedules',()=>{
 const eventTime=Date.parse('2026-11-27T14:00:00+05:30');
 const interview=computeReminders('interview',eventTime,'2026-11-27',nowMs);
 // Prev day at 8 PM IST, event day at 8 AM IST
 expect(interview).toHaveLength(2);
 expect(interview[0].atIso).toBe('2026-11-26T14:30:00.000Z'); // 20:00 IST
 expect(interview[1].atIso).toBe('2026-11-27T02:30:00.000Z'); // 08:00 IST
});

it('deduplicatesOverlappingAdjustedRemindersAndSkipsPastTimes',()=>{
 // Event time at 8:30 AM IST on event date
 const eventTime=Date.parse('2026-11-25T08:30:00+05:30');
 // Now is 2026-11-24T22:00:00+05:30 (so previous day 9 AM and 9 PM are in the past)
 const lateNow=Date.parse('2026-11-24T22:00:00+05:30');
 const reminders=computeReminders('assignment',eventTime,'2026-11-25',lateNow);
 
 // Event day 9 AM and 9 PM would clash (> 8:30 AM), both adjusting to 1 hour before (7:30 AM IST)
 // They must deduplicate into exactly ONE 7:30 AM reminder!
 expect(reminders).toHaveLength(1);
 expect(reminders[0].adjusted).toBe(true);
 expect(reminders[0].atIso).toBe('2026-11-25T02:00:00.000Z'); // 7:30 AM IST
});
