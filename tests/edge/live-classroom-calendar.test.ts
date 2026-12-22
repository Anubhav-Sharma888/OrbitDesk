import { describe, expect, it } from 'vitest';
import {
 listCalendarEventsLiveAsync,
 listClassroomLiveAsync,
 patchCalendarEventLiveAsync,
 upsertCalendarEventAsync
} from '../../src/edge/google-async.js';
import { GoogleCalendar, safeHttpsLink } from '../../src/providers/google-calendar.js';
import { AppError } from '../../src/shared/contracts.js';

const token = ['fixture', 'live', 'classroom', 'cal', 'token'].join('-');

function jsonResponse(body: unknown, status = 200): Response {
 return new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' }
 });
}

describe('Task 3: live full-context Classroom and direct live Calendar helpers', () => {
 it('listsClassroomLiveFullContextReadOnly', async () => {
  const requests: { url: string; method: string }[] = [];
  const longDescription = 'A'.repeat(8500);

  const fetchImpl: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   requests.push({ url, method });

   if (url.startsWith('https://classroom.googleapis.com/v1/courses?')) {
    return jsonResponse({
     courses: [
      { id: 'c101', name: 'Linear Algebra II', courseState: 'ACTIVE' },
      { id: 'c202', name: 'World History', courseState: 'ACTIVE' }
     ]
    });
   }
   if (url.startsWith('https://classroom.googleapis.com/v1/courses/c101/courseWork?')) {
    return jsonResponse({
     courseWork: [
      {
       id: 'w1',
       courseId: 'c101',
       state: 'PUBLISHED',
       title: 'Problem Set 4',
       description: longDescription,
       dueDate: { year: 2026, month: 12, day: 30 },
       dueTime: { hours: 18, minutes: 30 },
       alternateLink: 'https://classroom.google.com/c/c101/a/w1/details',
       materials: [
        {
         driveFile: {
          driveFile: {
           id: 'drv-1',
           title: 'PS4 Handout.pdf',
           alternateLink: 'https://drive.google.com/file/d/drv-1/view'
          },
          shareMode: 'VIEW'
         }
        },
        {
         link: {
          title: 'Course Notes',
          url: 'https://example.edu/notes/ps4'
         }
        },
        {
         form: {
          title: 'Pre-lab Survey',
          formUrl: 'https://docs.google.com/forms/d/form-1/viewform'
         }
        },
        {
         youtubeVideo: {
          id: 'yt-1',
          title: 'Eigenvalues Walkthrough',
          alternateLink: 'https://www.youtube.com/watch?v=yt-1'
         }
        },
        {
         link: {
          title: 'Unsafe Link',
          url: 'javascript:alert(1)'
         }
        }
       ]
      },
      {
       id: 'w2',
       courseId: 'c101',
       state: 'PUBLISHED',
       title: 'Reading Reflection',
       description: 'Short summary',
       alternateLink: 'http://insecure.example.com/item'
      }
     ]
    });
   }
   if (url.startsWith('https://classroom.googleapis.com/v1/courses/c101/courseWork/-/studentSubmissions?userId=me&pageSize=100')) {
    return jsonResponse({
     studentSubmissions: [
      { courseWorkId: 'w1', state: 'TURNED_IN', late: false },
      { courseWorkId: 'w2', state: 'CREATED', late: true }
     ]
    });
   }
   if (url.startsWith('https://classroom.googleapis.com/v1/courses/c202/courseWork?')) {
    return jsonResponse({ courseWork: [] });
   }
   throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const items = await listClassroomLiveAsync({
   accessToken: token,
   connectionId: 'conn-cls-1',
   courseQuery: 'linear',
   fetchImpl
  });

  // Only matching course c101 should have coursework fetched, and strictly GET requests only.
  expect(requests.every(r => r.method === 'GET')).toBe(true);
  expect(requests.some(r => r.url.includes('turnIn'))).toBe(false);
  expect(requests.some(r => r.url.includes('c202/courseWork'))).toBe(false);
  expect(requests.some(r => r.url.includes('studentSubmissions?userId=me&pageSize=100'))).toBe(true);

  expect(items).toHaveLength(2);
  const ps4 = items.find(i => i.courseworkId === 'w1')!;
  expect(ps4.connectionId).toBe('conn-cls-1');
  expect(ps4.courseId).toBe('c101');
  expect(ps4.courseName).toBe('Linear Algebra II');
  expect(ps4.title).toBe('Problem Set 4');
  expect(ps4.description.length).toBe(8000);
  expect(ps4.due).toEqual({ kind: 'instant', at: '2026-12-30T18:30:00.000Z', zone: 'UTC' });
  expect(ps4.submissionState).toBe('TURNED_IN');
  expect(ps4.late).toBe(false);
  expect(ps4.url).toBe('https://classroom.google.com/c/c101/a/w1/details');

  expect(ps4.materials).toEqual([
   {
    kind: 'driveFile',
    id: 'drv-1',
    title: 'PS4 Handout.pdf',
    url: 'https://drive.google.com/file/d/drv-1/view'
   },
   {
    kind: 'link',
    title: 'Course Notes',
    url: 'https://example.edu/notes/ps4'
   },
   {
    kind: 'form',
    title: 'Pre-lab Survey',
    url: 'https://docs.google.com/forms/d/form-1/viewform'
   },
   {
    kind: 'youtubeVideo',
    id: 'yt-1',
    title: 'Eigenvalues Walkthrough',
    url: 'https://www.youtube.com/watch?v=yt-1'
   },
   {
    kind: 'link',
    title: 'Unsafe Link'
   }
  ]);

  const reflection = items.find(i => i.courseworkId === 'w2')!;
  expect(reflection.submissionState).toBe('CREATED');
  expect(reflection.late).toBe(true);
  expect(reflection.due).toEqual({ kind: 'unknown' });
  expect(reflection.url).toBe('');
 });

 it('listsCalendarEventsLiveWithHtmlLink', async () => {
  const seenUrls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
   expect((init?.method ?? 'GET').toUpperCase()).toBe('GET');
   seenUrls.push(String(input));
   return jsonResponse({
    items: [
     {
      id: 'evt-valid-1',
      etag: '"etag-1"',
      summary: 'Design Sync',
      description: 'Weekly architecture check',
      htmlLink: 'https://www.google.com/calendar/event?eid=evt1',
      start: { dateTime: '2026-12-23T10:00:00Z' },
      end: { dateTime: '2026-12-23T11:00:00Z' },
      extendedProperties: { private: { orbitdesk: 'v1', taskId: 't1', routeKey: 'r1' } },
      attendees: [{ email: 'alice@example.com' }]
     },
     {
      id: 'evt-bad-link',
      etag: '"etag-2"',
      summary: 'Insecure Link Event',
      htmlLink: 'http://www.google.com/calendar/event?eid=bad',
      start: { date: '2026-12-24' },
      end: { date: '2026-12-25' }
     },
     {
      id: 'evt-js-link',
      etag: '"etag-3"',
      summary: 'JS Link Event',
      htmlLink: 'javascript:alert(1)',
      start: { date: '2026-12-25' },
      end: { date: '2026-12-26' }
     }
    ]
   });
  };

  const events = await listCalendarEventsLiveAsync({
   accessToken: token,
   connectionId: 'conn-cal-1',
   calendarId: 'primary',
   timeMin: '2026-12-22T00:00:00Z',
   timeMax: '2026-12-31T23:59:59Z',
   query: 'Design',
   limit: 15,
   fetchImpl
  });

  expect(seenUrls).toHaveLength(1);
  const parsedUrl = new URL(seenUrls[0]);
  expect(parsedUrl.origin + parsedUrl.pathname).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events');
  expect(parsedUrl.searchParams.get('singleEvents')).toBe('true');
  expect(parsedUrl.searchParams.get('orderBy')).toBe('startTime');
  expect(parsedUrl.searchParams.get('maxResults')).toBe('15');
  expect(parsedUrl.searchParams.get('timeMin')).toBe('2026-12-22T00:00:00Z');
  expect(parsedUrl.searchParams.get('timeMax')).toBe('2026-12-31T23:59:59Z');
  expect(parsedUrl.searchParams.get('q')).toBe('Design');

  expect(events).toHaveLength(3);
  expect(events[0].htmlLink).toBe('https://www.google.com/calendar/event?eid=evt1');
  expect(events[0].etag).toBe('"etag-1"');
  expect(events[0].extendedProperties).toEqual({
   private: { orbitdesk: 'v1', taskId: 't1', routeKey: 'r1' }
  });
  expect(events[0].attendees).toEqual([{ email: 'alice@example.com' }]);
  expect(events[1].htmlLink).toBeUndefined();
  expect(events[2].htmlLink).toBeUndefined();

  // Also verify GoogleCalendar provider parseEvent preserves only valid https:// htmlLink.
  const cal = new GoogleCalendar({
   request: () => ({
    id: 'abcde12345',
    etag: '"prov-1"',
    summary: 'Provider Event',
    htmlLink: 'https://calendar.google.com/calendar/event?eid=prov1',
    start: { dateTime: '2026-12-23T10:00:00Z' },
    end: { dateTime: '2026-12-23T11:00:00Z' }
   })
  });
  expect(cal.get({ connectionId: 'c1', calendarId: 'primary' }, 'abcde12345')?.htmlLink).toBe(
   'https://calendar.google.com/calendar/event?eid=prov1'
  );

  const calBad = new GoogleCalendar({
   request: () => ({
    id: 'abcde12345',
    etag: '"prov-2"',
    summary: 'Provider Bad Link Event',
    htmlLink: 'http://calendar.google.com/calendar/event?eid=bad',
    start: { dateTime: '2026-12-23T10:00:00Z' },
    end: { dateTime: '2026-12-23T11:00:00Z' }
   })
  });
  expect(calBad.get({ connectionId: 'c1', calendarId: 'primary' }, 'abcde12345')?.htmlLink).toBeUndefined();
 });

 it('patchesManualCalendarEventWithEtagAndRejectsUnsupported', async () => {
  // 1. Succeeds on writable calendar (writer) for a non-OrbitDesk manual event
  //    sending If-Match, only provided patch fields, and NO extendedProperties.
  let patchHeaders: Record<string, string> = {};
  let patchBody: Record<string, unknown> | undefined;
  let patchUrl = '';

  const okFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   if (url.includes('/users/me/calendarList')) {
    return jsonResponse({
     items: [{ id: 'work-cal', summary: 'Work', accessRole: 'writer' }]
    });
   }
   if (method === 'GET' && url.includes('/calendars/work-cal/events/manual_evt_1')) {
    return jsonResponse({
     id: 'manual_evt_1',
     etag: '"manual-etag-1"',
     summary: 'Old Title',
     description: 'Keep description',
     extendedProperties: { private: { customKey: 'keep-me' } },
     start: { dateTime: '2026-12-24T09:00:00Z' },
     end: { dateTime: '2026-12-24T10:00:00Z' }
    });
   }
   if (method === 'PATCH' && url.includes('/calendars/work-cal/events/manual_evt_1')) {
    patchUrl = url;
    patchHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    patchBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return jsonResponse({
     id: 'manual_evt_1',
     etag: '"manual-etag-2"',
     summary: 'Renamed Focus Block',
     description: 'Keep description',
     htmlLink: 'https://www.google.com/calendar/event?eid=manual1',
     extendedProperties: { private: { customKey: 'keep-me' } },
     start: { dateTime: '2026-12-24T10:00:00Z' },
     end: { dateTime: '2026-12-24T11:00:00Z' }
    });
   }
   throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const patched = await patchCalendarEventLiveAsync({
   accessToken: token,
   connectionId: 'conn-cal-1',
   calendarId: 'work-cal',
   eventId: 'manual_evt_1',
   etag: '"manual-etag-1"',
   patch: {
    summary: 'Renamed Focus Block',
    start: { dateTime: '2026-12-24T10:00:00Z' },
    end: { dateTime: '2026-12-24T11:00:00Z' }
   },
   fetchImpl: okFetch
  });

  expect(patchUrl).toBe(
   'https://www.googleapis.com/calendar/v3/calendars/work-cal/events/manual_evt_1?sendUpdates=none'
  );
  expect(patchHeaders['if-match']).toBe('"manual-etag-1"');
  expect(patchBody).toEqual({
   summary: 'Renamed Focus Block',
   start: { dateTime: '2026-12-24T10:00:00Z' },
   end: { dateTime: '2026-12-24T11:00:00Z' }
  });
  expect('extendedProperties' in (patchBody ?? {})).toBe(false);
  expect('description' in (patchBody ?? {})).toBe(false);
  expect(patched.htmlLink).toBe('https://www.google.com/calendar/event?eid=manual1');
  expect(patched.etag).toBe('"manual-etag-2"');
  expect(patched.extendedProperties).toEqual({ private: { customKey: 'keep-me' } });

  // 2. Rejects read-only calendar (reader / freeBusyReader) with CALENDAR_UNWRITABLE.
  for (const role of ['reader', 'freeBusyReader']) {
   let patchAttempted = false;
   const roFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH') patchAttempted = true;
    if (url.includes('/users/me/calendarList')) {
     return jsonResponse({ items: [{ id: 'ro-cal', summary: 'Read Only', accessRole: role }] });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
   };
   await expect(
    patchCalendarEventLiveAsync({
     accessToken: token,
     connectionId: 'conn-cal-1',
     calendarId: 'ro-cal',
     eventId: 'evt-ro',
     patch: { summary: 'Nope' },
     fetchImpl: roFetch
    })
   ).rejects.toMatchObject({ code: 'CALENDAR_UNWRITABLE' } satisfies Partial<AppError>);
   expect(patchAttempted).toBe(false);
  }

  // 3. Rejects manual event with attendees, conferenceData, recurrence, or recurringEventId.
  const unsupportedFixtures: Record<string, unknown>[] = [
   { attendees: [{ email: 'guest@example.com' }] },
   { conferenceData: { conferenceId: 'meet-123' } },
   { recurrence: ['RRULE:FREQ=WEEKLY'] },
   { recurringEventId: 'series-root-1' }
  ];
  for (const extra of unsupportedFixtures) {
   let patchAttempted = false;
   const unsupportedFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'PATCH') patchAttempted = true;
    if (url.includes('/users/me/calendarList')) {
     return jsonResponse({ items: [{ id: 'own-cal', summary: 'Primary', accessRole: 'owner' }] });
    }
    if (method === 'GET') {
     return jsonResponse({
      id: 'evt-unsup',
      etag: '"etag-u"',
      summary: 'Team Event',
      start: { dateTime: '2026-12-24T09:00:00Z' },
      end: { dateTime: '2026-12-24T10:00:00Z' },
      ...extra
     });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
   };
   await expect(
    patchCalendarEventLiveAsync({
     accessToken: token,
     connectionId: 'conn-cal-1',
     calendarId: 'own-cal',
     eventId: 'evt-unsup',
     patch: { summary: 'Blocked' },
     fetchImpl: unsupportedFetch
    })
   ).rejects.toMatchObject({ code: 'UNSUPPORTED_EVENT' } satisfies Partial<AppError>);
   expect(patchAttempted).toBe(false);
  }

  // 4. Rejects stale caller etag (mismatch with GET) with REMOTE_CONFLICT.
  let mismatchPatched = false;
  const mismatchFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   if (method === 'PATCH') mismatchPatched = true;
   if (url.includes('/users/me/calendarList')) {
    return jsonResponse({ items: [{ id: 'own-cal', summary: 'Primary', accessRole: 'owner' }] });
   }
   return jsonResponse({
    id: 'evt-stale',
    etag: '"etag-new"',
    summary: 'Updated Elsewhere',
    start: { dateTime: '2026-12-24T09:00:00Z' },
    end: { dateTime: '2026-12-24T10:00:00Z' }
   });
  };
  await expect(
   patchCalendarEventLiveAsync({
    accessToken: token,
    connectionId: 'conn-cal-1',
    calendarId: 'own-cal',
    eventId: 'evt-stale',
    etag: '"etag-old"',
    patch: { summary: 'My Edit' },
    fetchImpl: mismatchFetch
   })
  ).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' } satisfies Partial<AppError>);
  expect(mismatchPatched).toBe(false);

  // 5. Rejects HTTP 412 on PATCH with REMOTE_CONFLICT.
  const precondFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   if (url.includes('/users/me/calendarList')) {
    return jsonResponse({ items: [{ id: 'own-cal', summary: 'Primary', accessRole: 'owner' }] });
   }
   if (method === 'GET') {
    return jsonResponse({
     id: 'evt-412',
     etag: '"etag-match"',
     summary: 'Race Event',
     start: { dateTime: '2026-12-24T09:00:00Z' },
     end: { dateTime: '2026-12-24T10:00:00Z' }
    });
   }
   return jsonResponse({ error: { message: 'Precondition Failed' } }, 412);
  };
  await expect(
   patchCalendarEventLiveAsync({
    accessToken: token,
    connectionId: 'conn-cal-1',
    calendarId: 'own-cal',
    eventId: 'evt-412',
    etag: '"etag-match"',
    patch: { summary: 'Race Edit' },
    fetchImpl: precondFetch
   })
  ).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' } satisfies Partial<AppError>);

  // 6. Leaves upsertCalendarEventAsync rejecting foreign events with FOREIGN_EVENT.
  const foreignFetch: typeof fetch = async (input, init) => {
   const url = String(input);
   const method = (init?.method ?? 'GET').toUpperCase();
   if (url.includes('/users/me/calendarList')) {
    return jsonResponse({ items: [{ id: 'own-cal', summary: 'Primary', accessRole: 'owner' }] });
   }
   if (method === 'GET') {
    return jsonResponse({
     id: 'abcde12345',
     etag: '"etag-foreign"',
     summary: 'Manual Foreign Event',
     start: { dateTime: '2026-12-24T09:00:00Z' },
     end: { dateTime: '2026-12-24T10:00:00Z' }
    });
   }
   throw new Error(`Should never mutate foreign event: ${method} ${url}`);
  };
  await expect(
   upsertCalendarEventAsync({
    accessToken: token,
    connectionId: 'conn-cal-1',
    calendarId: 'own-cal',
    etag: '"etag-foreign"',
    event: {
     id: 'abcde12345',
     summary: 'Overwrite Attempt',
     description: 'Should fail',
     start: { dateTime: '2026-12-24T09:00:00Z' },
     end: { dateTime: '2026-12-24T10:00:00Z' },
     extendedProperties: {
      private: { orbitdesk: 'v1', taskId: 'task-1', routeKey: 'route-1' }
     }
    },
    fetchImpl: foreignFetch
   })
  ).rejects.toMatchObject({ code: 'FOREIGN_EVENT' } satisfies Partial<AppError>);
 });

 it('rejectsUserinfoUrlsHandlesNaNLimitsAndCancelledEventPatch', async () => {
  expect(safeHttpsLink('https://user:pass@calendar.google.com/event')).toBeUndefined();
  expect(safeHttpsLink('https://calendar.google.com@evil.example/phish')).toBeUndefined();
  expect(safeHttpsLink('https://calendar.google.com/calendar/event?eid=ok')).toBe(
   'https://calendar.google.com/calendar/event?eid=ok'
  );

  const clsUrls: string[] = [];
  await listClassroomLiveAsync({
   accessToken: token,
   connectionId: 'conn-cls-nan',
   maxCourses: Number.NaN,
   maxCourseworkPerCourse: Number.NaN,
   fetchImpl: async input => {
    const url = String(input);
    clsUrls.push(url);
    if (url.includes('/v1/courses?')) {
     return jsonResponse({ courses: [{ id: 'c1', name: 'Math', courseState: 'ACTIVE' }] });
    }
    if (url.includes('/courseWork?')) {
     return jsonResponse({ courseWork: [] });
    }
    throw new Error(`Unexpected classroom URL: ${url}`);
   }
  });
  expect(clsUrls.every(u => !u.includes('NaN'))).toBe(true);
  expect(new URL(clsUrls[0]).searchParams.get('pageSize')).toBe('10');
  expect(new URL(clsUrls[1]).searchParams.get('pageSize')).toBe('15');

  let calUrl = '';
  await listCalendarEventsLiveAsync({
   accessToken: token,
   connectionId: 'conn-cal-nan',
   calendarId: 'primary',
   limit: Number.NaN,
   fetchImpl: async input => {
    calUrl = String(input);
    return jsonResponse({ items: [] });
   }
  });
  expect(new URL(calUrl).searchParams.get('maxResults')).toBe('25');

  let patchAttempted = false;
  await expect(
   patchCalendarEventLiveAsync({
    accessToken: token,
    connectionId: 'conn-cal-1',
    calendarId: 'own-cal',
    eventId: 'evt-cancelled',
    patch: { summary: 'Revive Attempt' },
    fetchImpl: async (input, init) => {
     const url = String(input);
     const method = (init?.method ?? 'GET').toUpperCase();
     if (method === 'PATCH') patchAttempted = true;
     if (url.includes('/users/me/calendarList')) {
      return jsonResponse({ items: [{ id: 'own-cal', summary: 'Primary', accessRole: 'owner' }] });
     }
     if (method === 'GET') {
      return jsonResponse({
       id: 'evt-cancelled',
       etag: '"etag-c"',
       status: 'cancelled',
       start: {},
       end: {}
      });
     }
     throw new Error(`Unexpected request: ${method} ${url}`);
    }
   })
  ).rejects.toMatchObject({ code: 'REMOTE_CONFLICT' } satisfies Partial<AppError>);
  expect(patchAttempted).toBe(false);
 });
});
