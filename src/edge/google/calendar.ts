import { parseRetryAfter } from '../../ai/provider.js';
import {
 assertCalendarOwnership,
 safeHttpsLink,
 type CalendarEvent,
 type CalendarTime,
 type ManagedCalendarEvent
} from '../../providers/google-calendar.js';
import { AppError, type CalendarView } from '../../shared/contracts.js';
import {
 asObject,
 edgeFetch,
 googleGetJson,
 headerSafe,
 headersToRecord,
 readJsonSafe
} from './http.js';

export async function listCalendarsAsync(options: {
 connectionId: string;
 accessToken: string;
 fetchImpl?: typeof fetch;
}): Promise<CalendarView[]> {
 const result: CalendarView[] = [];
 const seen = new Set<string>();
 let pageToken: string | undefined;
 for (let page = 0; page < 20; page++) {
  const query = `maxResults=250&showHidden=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
  const data = await googleGetJson(
   `https://www.googleapis.com/calendar/v3/users/me/calendarList?${query}`,
   options.accessToken,
   'www.googleapis.com',
   options.fetchImpl
  );
  if (data.items !== undefined && !Array.isArray(data.items)) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar list');
  }
  for (const value of (data.items as unknown[]) ?? []) {
   const item = asObject(value, 'MALFORMED_PROVIDER');
   if (typeof item.id !== 'string' || typeof item.accessRole !== 'string') {
    throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar');
   }
   if (item.deleted === true || seen.has(item.id)) continue;
   seen.add(item.id);
   result.push({
    connectionId: options.connectionId,
    id: item.id,
    summary: typeof item.summary === 'string' ? item.summary : item.id,
    accessRole: item.accessRole,
    writable: ['owner', 'writer'].includes(item.accessRole)
   });
  }
  if (data.nextPageToken === undefined) return result;
  if (typeof data.nextPageToken !== 'string' || !data.nextPageToken || data.nextPageToken === pageToken) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar checkpoint');
  }
  pageToken = data.nextPageToken;
 }
 throw new AppError('CALENDAR_LIST_LIMIT', 'Calendar access verification exceeded its bounded page limit');
}

function parseCalendarEvent(value: unknown): CalendarEvent {
 const item = asObject(value, 'MALFORMED_PROVIDER');
 if (typeof item.id !== 'string' || typeof item.etag !== 'string') {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar event');
 }
 const start = item.status === 'cancelled' ? {} : asObject(item.start, 'MALFORMED_PROVIDER');
 const end = item.status === 'cancelled' ? {} : asObject(item.end, 'MALFORMED_PROVIDER');
 const htmlLink = safeHttpsLink(item.htmlLink);
 return {
  id: item.id,
  etag: item.etag,
  start,
  end,
  ...(typeof item.status === 'string' ? { status: item.status } : {}),
  ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
  ...(typeof item.description === 'string' ? { description: item.description } : {}),
  ...(htmlLink ? { htmlLink } : {}),
  ...(item.extendedProperties
   ? { extendedProperties: item.extendedProperties as CalendarEvent['extendedProperties'] }
   : {}),
  ...(Array.isArray(item.attendees) ? { attendees: item.attendees } : {}),
  ...(item.conferenceData != null ? { conferenceData: item.conferenceData } : {}),
  ...(Array.isArray(item.recurrence) ? { recurrence: item.recurrence } : {}),
  ...(typeof item.recurringEventId === 'string' ? { recurringEventId: item.recurringEventId } : {})
 };
}

export async function upsertCalendarEventAsync(options: {
 connectionId: string;
 accessToken: string;
 calendarId: string;
 event: ManagedCalendarEvent;
 etag?: string;
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 if (!/^[a-v0-9]{5,1024}$/.test(options.event.id)) {
  throw new AppError('INVALID_EVENT', 'Unsupported managed event ID');
 }
 const ownership = options.event.extendedProperties?.private;
 if (!ownership || ownership.orbitdesk !== 'v1' || !ownership.taskId || !ownership.routeKey) {
  throw new AppError('INVALID_EVENT', 'Managed event ownership is required');
 }
 if (
  options.event.attendees?.length ||
  options.event.conferenceData != null ||
  options.event.recurrence?.length ||
  options.event.recurringEventId
 ) {
  throw new AppError('UNSUPPORTED_EVENT', 'Calendar writes cannot add guests, conferencing or recurrence');
 }

 // Strictly verify target calendar exists and grants writable access BEFORE mutating.
 const calendars = await listCalendarsAsync({
  connectionId: options.connectionId,
  accessToken: options.accessToken,
  fetchImpl: options.fetchImpl
 });
 const target = calendars.find(c => c.id === options.calendarId);
 if (!target?.writable || !['owner', 'writer'].includes(target.accessRole)) {
  throw new AppError('CALENDAR_UNWRITABLE', 'The selected calendar does not grant supported write access');
 }

 const body: ManagedCalendarEvent = {
  id: options.event.id,
  summary: options.event.summary,
  description: options.event.description,
  start: { ...options.event.start },
  end: { ...options.event.end },
  extendedProperties: {
   private: {
    orbitdesk: 'v1',
    taskId: ownership.taskId,
    routeKey: ownership.routeKey,
    ...(ownership.sourceTimeUnspecified === 'true' ? { sourceTimeUnspecified: 'true' } : {})
   }
  }
 };

 const basePath = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events`;
 const isUpdate = Boolean(options.etag);
 if (isUpdate) {
  // Verify existing event ownership before sending any PATCH mutation.
  const existing = await googleGetJson(
   `${basePath}/${encodeURIComponent(options.event.id)}`,
   options.accessToken,
   'www.googleapis.com',
   options.fetchImpl
  );
  const parsedExisting = parseCalendarEvent(existing);
  if (parsedExisting.id !== options.event.id) {
   throw new AppError('MALFORMED_PROVIDER', 'Google returned a different calendar event');
  }
  assertCalendarOwnership(parsedExisting, body.extendedProperties.private);
  if (parsedExisting.etag !== options.etag) {
   throw new AppError('REMOTE_CONFLICT', 'The managed calendar event changed elsewhere');
  }
 }
 const url = isUpdate
  ? `${basePath}/${encodeURIComponent(options.event.id)}?sendUpdates=none`
  : `${basePath}?sendUpdates=none`;
 const headers: Record<string, string> = {
  Authorization: `Bearer ${options.accessToken}`,
  'Content-Type': 'application/json'
 };
 if (options.etag) {
  headers['If-Match'] = headerSafe(options.etag, 'If-Match');
 }

 const response = await edgeFetch(
  url,
  {
   method: isUpdate ? 'PATCH' : 'POST',
   headers,
   body: JSON.stringify(body)
  },
  options.fetchImpl,
  'www.googleapis.com'
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google Calendar rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 409 || response.status === 412) {
  throw new AppError('REMOTE_CONFLICT', 'The managed calendar event changed elsewhere');
 }
 if (response.status !== 200 && response.status !== 201) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google Calendar write failed');
 }
 const saved = parseCalendarEvent(await readJsonSafe(response));
 if (saved.id !== options.event.id) {
  throw new AppError('NETWORK_UNCERTAIN', 'Google did not confirm the requested managed event ID');
 }
 assertCalendarOwnership(saved, body.extendedProperties.private);
 return saved;
}

function sanitizeCalendarTime(value: unknown, field: string): CalendarTime {
 if (!value || typeof value !== 'object' || Array.isArray(value)) {
  throw new AppError('INVALID_EVENT', `Invalid calendar event ${field} time`);
 }
 const raw = value as Record<string, unknown>;
 const out: CalendarTime = {};
 if (raw.date !== undefined) {
  if (typeof raw.date !== 'string' || !raw.date.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.date`);
  }
  out.date = raw.date;
 }
 if (raw.dateTime !== undefined) {
  if (typeof raw.dateTime !== 'string' || !raw.dateTime.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.dateTime`);
  }
  out.dateTime = raw.dateTime;
 }
 if (raw.timeZone !== undefined) {
  if (typeof raw.timeZone !== 'string' || !raw.timeZone.trim()) {
   throw new AppError('INVALID_EVENT', `Invalid calendar event ${field}.timeZone`);
  }
  out.timeZone = raw.timeZone;
 }
 if (!out.date && !out.dateTime) {
  throw new AppError('INVALID_EVENT', `Calendar event ${field} requires date or dateTime`);
 }
 return out;
}

export async function listCalendarEventsLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 calendarId: string;
 timeMin?: string;
 timeMax?: string;
 query?: string;
 limit?: number;
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent[]> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 const limit = Math.max(1, Math.min(Math.floor(Number.isFinite(options.limit) ? options.limit! : 25), 100));
 const params = new URLSearchParams({
  singleEvents: 'true',
  orderBy: 'startTime',
  maxResults: String(limit)
 });
 if (options.timeMin?.trim()) params.set('timeMin', options.timeMin.trim());
 if (options.timeMax?.trim()) params.set('timeMax', options.timeMax.trim());
 if (options.query?.trim()) params.set('q', options.query.trim());

 const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events?${params.toString()}`;
 const data = await googleGetJson(url, options.accessToken, 'www.googleapis.com', options.fetchImpl);
 if (data.items !== undefined && !Array.isArray(data.items)) {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned an invalid calendar event list');
 }
 return ((data.items as unknown[]) ?? []).map(parseCalendarEvent);
}

// Direct patch for user-owned manual events (no extendedProperties overwrite).
// Still strictly rejects unwritable calendars, guests/conferencing/recurrence, and stale etags.
export async function patchCalendarEventLiveAsync(options: {
 accessToken: string;
 connectionId: string;
 calendarId: string;
 eventId: string;
 etag?: string;
 patch: {
  summary?: string;
  description?: string;
  start?: CalendarTime;
  end?: CalendarTime;
 };
 fetchImpl?: typeof fetch;
}): Promise<CalendarEvent> {
 if (!options.connectionId || !options.calendarId || /[\r\n\0]/.test(options.connectionId + options.calendarId)) {
  throw new AppError('INVALID_ROUTE', 'Choose an explicit calendar destination');
 }
 if (!options.eventId || !/^[A-Za-z0-9_-]{1,1024}$/.test(options.eventId)) {
  throw new AppError('INVALID_EVENT', 'Invalid calendar event ID');
 }

 const body: {
  summary?: string;
  description?: string;
  start?: CalendarTime;
  end?: CalendarTime;
 } = {};
 if (options.patch.summary !== undefined) {
  if (typeof options.patch.summary !== 'string') {
   throw new AppError('INVALID_EVENT', 'Invalid calendar event summary');
  }
  body.summary = options.patch.summary;
 }
 if (options.patch.description !== undefined) {
  if (typeof options.patch.description !== 'string') {
   throw new AppError('INVALID_EVENT', 'Invalid calendar event description');
  }
  body.description = options.patch.description;
 }
 if (options.patch.start !== undefined) {
  body.start = sanitizeCalendarTime(options.patch.start, 'start');
 }
 if (options.patch.end !== undefined) {
  body.end = sanitizeCalendarTime(options.patch.end, 'end');
 }
 if (Object.keys(body).length === 0) {
  throw new AppError('INVALID_EVENT', 'Provide at least one calendar field to update');
 }

 // Strictly verify target calendar exists and grants writable access BEFORE mutating.
 const calendars = await listCalendarsAsync({
  connectionId: options.connectionId,
  accessToken: options.accessToken,
  fetchImpl: options.fetchImpl
 });
 const target = calendars.find(c => c.id === options.calendarId);
 if (!target?.writable || !['owner', 'writer'].includes(target.accessRole)) {
  throw new AppError('CALENDAR_UNWRITABLE', 'The selected calendar does not grant supported write access');
 }

 const basePath = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(options.calendarId)}/events`;
 const eventUrl = `${basePath}/${encodeURIComponent(options.eventId)}`;
 const existing = parseCalendarEvent(
  await googleGetJson(eventUrl, options.accessToken, 'www.googleapis.com', options.fetchImpl)
 );
 if (existing.id !== options.eventId) {
  throw new AppError('MALFORMED_PROVIDER', 'Google returned a different calendar event');
 }
 if (existing.status === 'cancelled') {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event was cancelled or deleted elsewhere');
 }
 if (
  (existing.attendees?.length ?? 0) > 0 ||
  existing.conferenceData != null ||
  (existing.recurrence?.length ?? 0) > 0 ||
  existing.recurringEventId
 ) {
  throw new AppError(
   'UNSUPPORTED_EVENT',
   'This calendar event has guests, conferencing or recurrence and needs manual review'
  );
 }
 if (!existing.etag || /[\r\n]/.test(existing.etag)) {
  throw new AppError('MALFORMED_PROVIDER', 'Google did not supply an event version');
 }
 if (options.etag !== undefined && existing.etag !== options.etag) {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event changed elsewhere');
 }

 const response = await edgeFetch(
  `${eventUrl}?sendUpdates=none`,
  {
   method: 'PATCH',
   headers: {
    Authorization: `Bearer ${options.accessToken}`,
    'Content-Type': 'application/json',
    'If-Match': headerSafe(existing.etag, 'If-Match')
   },
   body: JSON.stringify(body)
  },
  options.fetchImpl,
  'www.googleapis.com'
 );
 if (response.status === 429) {
  throw new AppError(
   'PROVIDER_RATE_LIMITED',
   'Google Calendar rate limit reached; retry shortly',
   parseRetryAfter(headersToRecord(response.headers))
  );
 }
 if (response.status === 404 || response.status === 409 || response.status === 412) {
  throw new AppError('REMOTE_CONFLICT', 'The calendar event changed elsewhere');
 }
 if (response.status !== 200 && response.status !== 201) {
  throw new AppError('PROVIDER_UNAVAILABLE', 'Google Calendar write failed');
 }
 const saved = parseCalendarEvent(await readJsonSafe(response));
 if (saved.id !== options.eventId) {
  throw new AppError('NETWORK_UNCERTAIN', 'Google did not confirm the requested event');
 }
 return saved;
}
