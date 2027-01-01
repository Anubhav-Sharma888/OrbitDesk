import {
 AppError,
 CATEGORIES,
 DraftService,
 GOOGLE_SCOPES,
 MAX_AGENT_ROUNDS,
 MAX_LIMIT,
 MAX_RAW_ATTACHMENT_BYTES,
 PROVIDER_CATALOG,
 PROVIDER_IDS,
 RoutingService,
 TaskService,
 appendSheetRowAsync,
 appsFromCapabilities,
 asCategory,
 assertWithinWeeklySpendCap,
 buildSummary,
 callUniversalAiAsync,
 capabilitiesFromApps,
 classifyAiErrorStatus,
 collectScrubSecrets,
 completeGoogleTaskAsync,
 computeNextRoutineRunIso,
 createDocAsync,
 createGmailDraftAsync,
 createGoogleTaskAsync,
 createZohoDraftAsync,
 createMicrosoftDraftAsync,
 listMicrosoftMessagesLiveAsync,
 readMicrosoftMessageLiveAsync,
 getMicrosoftAccessToken,
 dueTimes,
 getDocTextAsync,
 getGoogleAccessToken,
 getSheetValuesAsync,
 getSlidesTextAsync,
 getZohoAccessToken,
 hasScope,
 isAiProviderId,
 isRetryableQuotaError,
 isReviewTask,
 listCalendarEventsLiveAsync,
 listCalendarsAsync,
 listClassroomLiveAsync,
 listGmailMessagesLiveAsync,
 listRoutines,
 listTaskListsAsync,
 listTasksAsync,
 listZohoMessagesLiveAsync,
 loadTenantAiKeyMap,
 managedEventId,
 normalizeCalendarTimeInput,
 normalizeDecision,
 parseDue,
 patchCalendarEventLiveAsync,
 readGmailAttachmentAsync,
 readGmailMessageLiveAsync,
 readGmailThreadLiveAsync,
 readSettings,
 readZohoMessageLiveAsync,
 recordAiUsageEvent,
 resolveAuthorizedGrant,
 resolveTargetConnections,
 sanitizeUntrustedSnippet,
 sanitizeUntrustedText,
 saveRoutine,
 scopesFor,
 scrubSecretList,
 searchContactsAsync,
 searchDriveFilesAsync,
 sha256Hex,
 sourceKey,
 sumAiUsage,
 syncClassroomAsync,
 syncGmailAsync,
 syncTenantAsync,
 upsertCalendarEventAsync,
 writeActivity,
 type Activity,
 type AiBillingTier,
 type AiMessage,
 type AiProviderId,
 type AiToolDefinition,
 type AiUsage,
 type CalendarTime,
 type CalendarView,
 type Capability,
 type Category,
 type ConnectionView,
 type Destination,
 type Due,
 type RemoteToolDef,
 type ReplyDraft,
 type RouteDecision,
 type RoutingRule,
 type Settings,
 type SourceItem,
 type Task,
} from './shared.js';

export const LIVE_REMOTE_TOOLS: RemoteToolDef[] = [
 {
  name: 'gmail_list_live',
  scope: 'orbitdesk:read',
  description:
   'List recent or matching Gmail messages live across authorized accounts (metadata only: subject, sender, date, snippet — no full body; untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    q: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 20 },
    connectionId: { type: 'string' },
    connectionIds: { type: 'array', items: { type: 'string' } }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const q = typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined;
   const requestedLimit = Math.max(1, Math.min(Math.floor(Number(args.limit) || 10), 20));
   const targets = resolveTargetConnections(ctx, args.connectionId, args.connectionIds, ['mail.read']);
   const perAccountLimit =
    targets.length <= 1
     ? requestedLimit
     : Math.max(2, Math.min(Math.ceil(requestedLimit / targets.length) + 2, requestedLimit, 10));
   const accountsChecked: string[] = [];
   const errors: { connectionId: string; email: string; error: string }[] = [];

   const perAccount = await Promise.all(
    targets.map(async acc => {
     try {
      const { accessToken } = await getGoogleAccessToken(ctx.env, ctx.tenant.tenantId, acc.id, {
       fetchImpl: ctx.fetchImpl,
       now: () => ctx.nowMs
      });
      const msgs = await listGmailMessagesLiveAsync({
       accessToken,
       connectionId: acc.id,
       accountEmail: acc.email,
       q,
       limit: perAccountLimit,
       format: 'metadata',
       fetchImpl: ctx.fetchImpl
      });
      accountsChecked.push(acc.email);
      return msgs;
     } catch (err) {
      errors.push({
       connectionId: acc.id,
       email: acc.email,
       error: err instanceof AppError ? err.message : 'Gmail list failed'
      });
      return [];
     }
    })
   );
   const messages = perAccount
    .flat()
    .sort((a, b) => b.internalDateMs - a.internalDateMs)
    .slice(0, requestedLimit);
   return {
    messages,
    count: messages.length,
    accountsChecked,
    ...(errors.length ? { errors } : {}),
    untrustedExternalData: true
   };
  }
 },
 {
  name: 'gmail_read_live',
  scope: 'orbitdesk:read',
  description:
   'Read a full Gmail message and its attachment manifest live from an authorized account (untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    messageId: { type: 'string' }
   },
   required: ['messageId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const messageId = String(args.messageId ?? '').trim();
   if (!messageId) throw new AppError('INVALID_INPUT', 'messageId is required.');
   const { connectionId, accessToken, email } = await resolveAuthorizedGrant(ctx, args.connectionId, ['mail.read']);
   const message = await readGmailMessageLiveAsync({
    accessToken,
    connectionId,
    accountEmail: email,
    messageId,
    fetchImpl: ctx.fetchImpl
   });
   return { ...message, untrustedExternalData: true };
  }
 },
 {
  name: 'gmail_read_thread_live',
  scope: 'orbitdesk:read',
  description:
   'Read up to the last 5 messages of a Gmail thread in chronological order in a single call (saves quota and tool rounds; untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    threadId: { type: 'string' },
    maxMessages: { type: 'integer', minimum: 1, maximum: 5 }
   },
   required: ['threadId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const threadId = String(args.threadId ?? '').trim();
   if (!threadId) throw new AppError('INVALID_INPUT', 'threadId is required.');
   const maxMessages = Math.max(1, Math.min(Math.floor(Number(args.maxMessages) || 5), 5));
   const { connectionId, accessToken, email } = await resolveAuthorizedGrant(ctx, args.connectionId, ['mail.read']);
   const thread = await readGmailThreadLiveAsync({
    accessToken,
    connectionId,
    accountEmail: email,
    threadId,
    maxMessages,
    fetchImpl: ctx.fetchImpl
   });
   return { ...thread, untrustedExternalData: true };
  }
 },
 {
  name: 'gmail_read_attachment',
  scope: 'orbitdesk:read',
  description:
   'Fetch and decode a Gmail attachment live within strict 2 MB raw / 24 KB text caps. Binary/media attachments return metadata only over MCP; all content is marked untrustedExternalData.',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    messageId: { type: 'string' },
    attachmentId: { type: 'string' },
    filename: { type: 'string' },
    mimeType: { type: 'string' },
    size: { type: 'integer', minimum: 0 }
   },
   required: ['messageId', 'attachmentId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const messageId = String(args.messageId ?? '').trim();
   const attachmentId = String(args.attachmentId ?? '').trim();
   if (!messageId || !attachmentId) {
    throw new AppError('INVALID_INPUT', 'messageId and attachmentId are required.');
   }
   const filename = typeof args.filename === 'string' && args.filename.trim() ? args.filename.trim() : 'attachment';
   const mimeType =
    typeof args.mimeType === 'string' && args.mimeType.trim() ? args.mimeType.trim() : 'application/octet-stream';
   if (typeof args.size === 'number' && Number.isFinite(args.size) && args.size > MAX_RAW_ATTACHMENT_BYTES) {
    throw new AppError('ATTACHMENT_TOO_LARGE', 'Attachment exceeds the 2 MB limit');
   }
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['mail.read']);
   const decoded = await readGmailAttachmentAsync({
    accessToken,
    messageId,
    attachmentId,
    mimeType,
    filename,
    // MCP responses are JSON text; never inline raw binary base64 payloads over MCP.
    multimodalSupported: false,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, ...decoded, untrustedExternalData: true };
  }
 },
 {
  name: 'classroom_list_live',
  scope: 'orbitdesk:read',
  description:
   'List active Google Classroom courses, coursework, due dates, materials, and submission status live (strictly read-only GET; untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    courseQuery: { type: 'string' },
    maxCourses: { type: 'integer', minimum: 1, maximum: 10 },
    connectionId: { type: 'string' },
    connectionIds: { type: 'array', items: { type: 'string' } }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const targets = resolveTargetConnections(ctx, args.connectionId, args.connectionIds, ['classroom.read']);
   const requestedMaxCourses = Math.max(1, Math.min(Math.floor(Number(args.maxCourses) || 5), 10));
   const perAccountMaxCourses =
    targets.length > 1
     ? Math.min(requestedMaxCourses, Math.max(1, Math.floor(6 / targets.length)))
     : Math.min(requestedMaxCourses, 6);
   const courseQuery =
    typeof args.courseQuery === 'string' && args.courseQuery.trim() ? args.courseQuery.trim() : undefined;
   const accountsChecked: string[] = [];
   const errors: { connectionId: string; email: string; error: string }[] = [];

   const perAccount = await Promise.all(
    targets.map(async acc => {
     try {
      const { accessToken } = await getGoogleAccessToken(ctx.env, ctx.tenant.tenantId, acc.id, {
       fetchImpl: ctx.fetchImpl,
       now: () => ctx.nowMs
      });
      const items = await listClassroomLiveAsync({
       accessToken,
       connectionId: acc.id,
       maxCourses: perAccountMaxCourses,
       maxCourseworkPerCourse: 15,
       courseQuery,
       fetchImpl: ctx.fetchImpl
      });
      accountsChecked.push(acc.email);
      return items;
     } catch (err) {
      errors.push({
       connectionId: acc.id,
       email: acc.email,
       error: err instanceof AppError ? err.message : 'Classroom list failed'
      });
      return [];
     }
    })
   );
   const items = perAccount.flat();
   return {
    items,
    count: items.length,
    accountsChecked,
    ...(errors.length ? { errors } : {}),
    readOnly: true,
    untrustedExternalData: true
   };
  }
 },
 {
  name: 'calendar_list_events_live',
  scope: 'orbitdesk:read',
  description:
   'List live events on a Google Calendar within an authorized account (requires calendar.read or calendar.write; untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    calendarId: { type: 'string' },
    timeMin: { type: 'string' },
    timeMax: { type: 'string' },
    query: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 100 }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, [
    'calendar.read',
    'calendar.write'
   ]);
   const calendarId =
    typeof args.calendarId === 'string' && args.calendarId.trim() ? args.calendarId.trim() : 'primary';
   const events = await listCalendarEventsLiveAsync({
    accessToken,
    connectionId,
    calendarId,
    ...(typeof args.timeMin === 'string' ? { timeMin: args.timeMin } : {}),
    ...(typeof args.timeMax === 'string' ? { timeMax: args.timeMax } : {}),
    ...(typeof args.query === 'string' ? { query: args.query } : {}),
    ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, calendarId, events, count: events.length, untrustedExternalData: true };
  }
 },
 {
  name: 'calendar_upsert_event_live',
  scope: 'orbitdesk:write',
  description:
   'Create a new managed event or update an existing manual event on an explicitly cached WRITABLE Google Calendar. Fails closed on uncached/read-only calendars and rejects guests, conferencing, or recurrence.',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    calendarId: { type: 'string' },
    eventId: { type: 'string' },
    etag: { type: 'string' },
    summary: { type: 'string' },
    description: { type: 'string' },
    start: {
     type: ['object', 'string'],
     properties: {
      date: { type: 'string' },
      dateTime: { type: 'string' },
      timeZone: { type: 'string' }
     }
    },
    end: {
     type: ['object', 'string'],
     properties: {
      date: { type: 'string' },
      dateTime: { type: 'string' },
      timeZone: { type: 'string' }
     }
    },
    timeZone: { type: 'string' }
   },
   required: ['connectionId', 'calendarId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const connectionId = String(args.connectionId ?? '').trim();
   const calendarId = String(args.calendarId ?? '').trim();
   if (!connectionId || !calendarId) {
    throw new AppError('INVALID_INPUT', 'connectionId and calendarId are required.');
   }
   if (args.attendees || args.conferenceData != null || args.recurrence || args.recurringEventId) {
    throw new AppError('UNSUPPORTED_EVENT', 'Calendar writes cannot add guests, conferencing or recurrence.');
   }
   // Strictly fail closed on uncached or read-only calendars BEFORE calling Google API.
   const storedCal = ctx.store
    .list<CalendarView>('calendars')
    .map(r => r.data)
    .find(c => c.connectionId === connectionId && c.id === calendarId);
   if (!storedCal) {
    throw new AppError(
     'CALENDAR_UNWRITABLE',
     'Calendar permissions not verified yet. Run Sync first to verify writable calendars.'
    );
   }
   if (!storedCal.writable || !['owner', 'writer'].includes(storedCal.accessRole)) {
    throw new AppError(
     'CALENDAR_UNWRITABLE',
     `Refused write to read-only calendar "${storedCal.summary || calendarId}" (accessRole=${storedCal.accessRole})`
    );
   }
   const { accessToken } = await resolveAuthorizedGrant(ctx, connectionId, ['calendar.write']);
   const settings = readSettings(ctx.store);
   const timeZone =
    typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone.trim() : settings.timeZone;
   const eventId = typeof args.eventId === 'string' && args.eventId.trim() ? args.eventId.trim() : '';
   const start = normalizeCalendarTimeInput(args.start, timeZone);
   const end = normalizeCalendarTimeInput(args.end, timeZone);

   if (eventId) {
    const patch: {
     summary?: string;
     description?: string;
     start?: CalendarTime;
     end?: CalendarTime;
    } = {};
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
     fetchImpl: ctx.fetchImpl
    });
    writeActivity(ctx.store, ctx.clock, ctx.ids, {
     kind: 'mcp.calendar.upsert',
     message: `Updated event "${(saved.summary ?? saved.id).slice(0, 60)}" via Remote MCP`,
     status: 'success'
    });
    return {
     action: 'updated',
     eventId: saved.id,
     calendarId,
     summary: saved.summary,
     start: saved.start,
     end: saved.end,
     ...(saved.htmlLink ? { htmlLink: saved.htmlLink } : {})
    };
   }

   const evSummary = typeof args.summary === 'string' ? args.summary.trim() : '';
   if (!evSummary || !start || !end) {
    throw new AppError('INVALID_EVENT', 'summary, start, and end are required to create a calendar event.');
   }
   const startStr = start.dateTime ?? start.date ?? '';
   const endStr = end.dateTime ?? end.date ?? '';
   const taskId = `mcp:${ctx.ids.hash(`${connectionId}:${calendarId}:${evSummary}:${startStr}:${endStr}`).slice(0, 16)}`;
   const routeKey = await sha256Hex(JSON.stringify([connectionId, calendarId]));
   const eventKey = managedEventId(taskId, { connectionId, calendarId }, ctx.ids);
   const saved = await upsertCalendarEventAsync({
    connectionId,
    accessToken,
    calendarId,
    event: {
     id: eventKey,
     summary: evSummary,
     description: typeof args.description === 'string' ? args.description : '',
     start,
     end,
     extendedProperties: { private: { orbitdesk: 'v1', taskId, routeKey } }
    },
    fetchImpl: ctx.fetchImpl
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.calendar.upsert',
    message: `Created event "${(saved.summary ?? evSummary).slice(0, 60)}" via Remote MCP`,
    status: 'success'
   });
   return {
    action: 'created',
    eventId: saved.id,
    calendarId,
    taskId,
    summary: saved.summary,
    start: saved.start,
    end: saved.end,
    ...(saved.htmlLink ? { htmlLink: saved.htmlLink } : {})
   };
  }
 },
 {
  name: 'schedule_task_list',
  scope: 'orbitdesk:read',
  description:
   'List saved Scheduled Tasks (routines) for this tenant with frequency, timeOfDay, enabled, nextRunAt, and allowCalendarWrite.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ctx => {
   const tasks = listRoutines(ctx.store, ctx.clock.now()).map(r => ({
    id: r.id,
    title: r.title,
    frequency: r.frequency,
    timeOfDay: r.timeOfDay,
    ...(r.dayOfWeek !== undefined ? { dayOfWeek: r.dayOfWeek } : {}),
    ...(r.intervalHours !== undefined ? { intervalHours: r.intervalHours } : {}),
    ...(r.runDate ? { runDate: r.runDate } : {}),
    ...(r.dayOfMonth !== undefined ? { dayOfMonth: r.dayOfMonth } : {}),
    timeZone: r.timeZone,
    enabled: r.enabled,
    allowCalendarWrite: r.allowCalendarWrite === true,
    ...(r.nextRunAt ? { nextRunAt: r.nextRunAt } : {})
   }));
   return { tasks, count: tasks.length };
  }
 },
 {
  name: 'schedule_task_create',
  scope: 'orbitdesk:write',
  description:
   'Create a Scheduled Task (routine) for this tenant. ALWAYS defaults allowCalendarWrite to false; enabling Calendar writes via Remote MCP is forbidden and must be done explicitly in OrbitDesk UI.',
  inputSchema: {
   type: 'object',
   properties: {
    title: { type: 'string' },
    prompt: { type: 'string' },
    frequency: { type: 'string', enum: ['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly'] },
    timeOfDay: { type: 'string', description: 'HH:MM in 24-hour format (e.g. 08:30).' },
    runDate: { type: 'string', description: 'YYYY-MM-DD (required when frequency is once).' },
    dayOfWeek: { type: 'integer', minimum: 0, maximum: 6 },
    dayOfMonth: { type: 'integer', minimum: 1, maximum: 31 },
    intervalHours: { type: 'integer', minimum: 1, maximum: 24 },
    timeZone: { type: 'string' },
    enabled: { type: 'boolean' },
    allowCalendarWrite: {
     type: 'boolean',
     description: 'Always false over Remote MCP; passing true is rejected.'
    },
    allowedConnectionIds: { type: 'array', items: { type: 'string' } }
   },
   required: ['title', 'prompt', 'frequency'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   if (args.allowCalendarWrite === true) {
    throw new AppError(
     'FORBIDDEN_OPTION',
     'Scheduled tasks created via Remote MCP cannot set allowCalendarWrite: true. Enable Calendar writes explicitly in OrbitDesk UI.'
    );
   }
   let scopedIds: string[] | undefined;
   if (Array.isArray(args.allowedConnectionIds) && args.allowedConnectionIds.length > 0) {
    const activeIds = new Set(
     ctx.store
      .list<ConnectionView>('edge_connections')
      .map(r => r.data)
      .filter(c => c.status === 'active' && !c.paused)
      .map(c => c.id)
    );
    scopedIds = [];
    for (const raw of args.allowedConnectionIds) {
     if (typeof raw !== 'string' || !raw.trim()) continue;
     const id = raw.trim();
     if (!activeIds.has(id)) {
      throw new AppError('NO_CONNECTION', `Connection "${id}" is not active for this tenant.`);
     }
     if (!scopedIds.includes(id)) scopedIds.push(id);
    }
   }
   const settings = readSettings(ctx.store);
   const saved = saveRoutine(
    ctx.store,
    ctx.clock,
    ctx.ids,
    {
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
     allowCalendarWrite: false,
     ...(scopedIds && scopedIds.length > 0 ? { allowedConnectionIds: scopedIds } : {})
    },
    settings.timeZone
   );
   const nextRunAt = saved.nextRunAt ?? computeNextRoutineRunIso(saved, ctx.clock.now());
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.routine.create',
    message: `Created scheduled task "${saved.title.slice(0, 60)}" via Remote MCP (allowCalendarWrite=false)`,
    status: 'success'
   });
   return {
    id: saved.id,
    title: saved.title,
    frequency: saved.frequency,
    timeOfDay: saved.timeOfDay,
    ...(saved.runDate ? { runDate: saved.runDate } : {}),
    ...(saved.intervalHours !== undefined ? { intervalHours: saved.intervalHours } : {}),
    ...(saved.dayOfWeek !== undefined ? { dayOfWeek: saved.dayOfWeek } : {}),
    ...(saved.dayOfMonth !== undefined ? { dayOfMonth: saved.dayOfMonth } : {}),
    timeZone: saved.timeZone,
    enabled: saved.enabled,
    allowCalendarWrite: false,
    ...(nextRunAt ? { nextRunAt } : {})
   };
  }
 },
 {
  name: 'zoho_list_messages_live',
  description: 'List recent messages from a connected Zoho Mail account (read-only).',
  scope: 'orbitdesk:read',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string', description: 'Optional Zoho Mail connectionId; defaults to the first active Zoho account.' },
    query: { type: 'string', description: 'Optional Zoho Mail search query.' },
    limit: { type: 'integer', minimum: 1, maximum: 25 }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const zohoAccounts = ctx.store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(c => c.provider === 'zoho' && c.status === 'active' && !c.paused);
   const requestedId = typeof args.connectionId === 'string' && args.connectionId.trim() ? args.connectionId.trim() : '';
   const target = requestedId ? zohoAccounts.find(c => c.id === requestedId) : zohoAccounts[0];
   if (!target) {
    throw new AppError('NO_CONNECTION', 'No active Zoho Mail account found for this tenant.');
   }
   const { accessToken, grant } = await getZohoAccessToken(ctx.env, ctx.tenant.tenantId, target.id, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.clock.now()
   });
   const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(25, Math.floor(args.limit))) : 10;
   const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
   const listed = await listZohoMessagesLiveAsync({
    region: grant.region,
    accessToken,
    accountId: grant.accountId,
    limit,
    ...(query ? { searchKey: query } : {}),
    fetchImpl: ctx.fetchImpl
   });
   return {
    connectionId: target.id,
    email: grant.email,
    region: grant.region,
    untrustedExternalData: true,
    messages: listed.messages.map(m => ({
     ...m,
     subject: sanitizeUntrustedSnippet(m.subject),
     snippet: sanitizeUntrustedSnippet(m.snippet)
    }))
   };
  }
 },
 {
  name: 'zoho_read_message_live',
  description: 'Read a full Zoho Mail message body and attachment metadata (read-only, sanitized untrusted content).',
  scope: 'orbitdesk:read',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    folderId: { type: 'string' },
    messageId: { type: 'string' }
   },
   required: ['folderId', 'messageId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const folderId = typeof args.folderId === 'string' ? args.folderId.trim() : '';
   const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
   if (!folderId || !messageId) {
    throw new AppError('INVALID_INPUT', 'folderId and messageId are required.');
   }
   const zohoAccounts = ctx.store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(c => c.provider === 'zoho' && c.status === 'active' && !c.paused);
   const requestedId = typeof args.connectionId === 'string' && args.connectionId.trim() ? args.connectionId.trim() : '';
   const target = requestedId ? zohoAccounts.find(c => c.id === requestedId) : zohoAccounts[0];
   if (!target) {
    throw new AppError('NO_CONNECTION', 'No active Zoho Mail account found for this tenant.');
   }
   const { accessToken, grant } = await getZohoAccessToken(ctx.env, ctx.tenant.tenantId, target.id, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.clock.now()
   });
   const detail = await readZohoMessageLiveAsync({
    region: grant.region,
    accessToken,
    accountId: grant.accountId,
    folderId,
    messageId,
    fetchImpl: ctx.fetchImpl
   });
   return {
    connectionId: target.id,
    email: grant.email,
    region: grant.region,
    untrustedExternalData: true,
    message: {
     ...detail.message,
     subject: sanitizeUntrustedSnippet(detail.message.subject),
     bodyText: sanitizeUntrustedText(detail.message.bodyText, `zoho:${messageId}`),
     bodyHtml: ''
    },
    attachments: detail.attachments
   };
  }
 },
 {
  name: 'zoho_create_draft',
  description: 'Save a reply draft in Zoho Mail (draft-only; NEVER sends email autonomously).',
  scope: 'orbitdesk:write',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    toAddress: { type: 'string' },
    ccAddress: { type: 'string' },
    subject: { type: 'string' },
    content: { type: 'string' }
   },
   required: ['toAddress', 'subject', 'content'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const toAddress = typeof args.toAddress === 'string' ? args.toAddress.trim() : '';
   const ccAddress = typeof args.ccAddress === 'string' && args.ccAddress.trim() ? args.ccAddress.trim() : undefined;
   const subject = typeof args.subject === 'string' ? args.subject.trim() : '';
   const content = typeof args.content === 'string' ? args.content.trim() : '';
   if (!toAddress || !subject || !content) {
    throw new AppError('INVALID_INPUT', 'toAddress, subject, and content are required.');
   }
   const zohoAccounts = ctx.store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(c => c.provider === 'zoho' && c.status === 'active' && !c.paused);
   const requestedId = typeof args.connectionId === 'string' && args.connectionId.trim() ? args.connectionId.trim() : '';
   const target = requestedId ? zohoAccounts.find(c => c.id === requestedId) : zohoAccounts[0];
   if (!target) {
    throw new AppError('NO_CONNECTION', 'No active Zoho Mail account found for this tenant.');
   }
   const { accessToken, grant } = await getZohoAccessToken(ctx.env, ctx.tenant.tenantId, target.id, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.clock.now()
   });
   const draft = await createZohoDraftAsync({
    region: grant.region,
    accessToken,
    accountId: grant.accountId,
    fromAddress: grant.email,
    toAddress,
    ...(ccAddress ? { ccAddress } : {}),
    subject,
    content,
    mailFormat: 'plaintext',
    fetchImpl: ctx.fetchImpl
   });
   const localDraftId = ctx.ids.next();
   const nowIso = ctx.clock.iso();
   const recipients = toAddress
    .split(',')
    .map(r => r.trim())
    .filter(Boolean);
   ctx.store.put(
    'drafts',
    localDraftId,
    {
     id: localDraftId,
     connectionId: target.id,
     sourceId: `zoho:${draft.messageId}`,
     threadId: draft.messageId,
     messageId: draft.messageId,
     references: '',
     to: recipients.length ? recipients : [toAddress],
     subject: draft.subject,
     userContent: content,
     body: content,
     rephrased: false,
     status: 'draft',
     version: 1,
     createdAt: nowIso,
     updatedAt: nowIso
    } satisfies ReplyDraft,
    null
   );
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.zoho.draft',
    message: `Saved Zoho Mail draft "${draft.subject.slice(0, 60)}" via Remote MCP (draft-only)`,
    status: 'success'
   });
   return {
    draft,
    localDraftId,
    mode: 'draft',
    provider: 'zoho',
    requiresHumanApproval: true,
    reviewUrl: `${ctx.baseUrl}/?view=replies&draft=${encodeURIComponent(localDraftId)}`
   };
  }
 },
 {
  name: 'outlook_list_messages_live',
  scope: 'orbitdesk:read',
  description:
   'List recent or matching Outlook / Microsoft 365 messages live across authorized Microsoft accounts (metadata only; untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    q: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 25 },
    connectionId: { type: 'string' },
    connectionIds: { type: 'array', items: { type: 'string' } }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const q = typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined;
   const requestedLimit = Math.max(1, Math.min(Math.floor(Number(args.limit) || 10), 25));
   const targets = resolveTargetConnections(ctx, args.connectionId, args.connectionIds, ['mail.read']).filter(
    a => a.provider === 'microsoft'
   );
   const accountsChecked: string[] = [];
   const errors: { connectionId: string; email: string; error: string }[] = [];
   const perAccount = await Promise.all(
    targets.map(async acc => {
     try {
      const { accessToken } = await getMicrosoftAccessToken(ctx.env, ctx.tenant.tenantId, acc.id, {
       fetchImpl: ctx.fetchImpl,
       now: () => ctx.nowMs
      });
      const res = await listMicrosoftMessagesLiveAsync({
       accessToken,
       q,
       limit: requestedLimit,
       fetchImpl: ctx.fetchImpl
      });
      accountsChecked.push(acc.email);
      return res.messages.map(m => ({ ...m, connectionId: acc.id, accountEmail: acc.email }));
     } catch (err) {
      errors.push({
       connectionId: acc.id,
       email: acc.email,
       error: err instanceof AppError ? err.message : 'Outlook list failed'
      });
      return [];
     }
    })
   );
   const messages = perAccount
    .flat()
    .sort((a, b) => (b.receivedAt || '').localeCompare(a.receivedAt || ''))
    .slice(0, requestedLimit);
   return {
    messages,
    count: messages.length,
    accountsChecked,
    ...(errors.length ? { errors } : {}),
    untrustedExternalData: true
   };
  }
 },
 {
  name: 'outlook_read_message_live',
  scope: 'orbitdesk:read',
  description:
   'Read a full Outlook / Microsoft 365 message and its attachment metadata live (untrusted external data).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    messageId: { type: 'string' }
   },
   required: ['messageId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const messageId = String(args.messageId ?? '').trim();
   if (!messageId) throw new AppError('INVALID_INPUT', 'messageId is required.');
   const targets = resolveTargetConnections(ctx, args.connectionId, undefined, ['mail.read']).filter(
    a => a.provider === 'microsoft'
   );
   const target = targets[0];
   if (!target) throw new AppError('NO_CONNECTION', 'No authorized Microsoft / Outlook account found.');
   const { accessToken } = await getMicrosoftAccessToken(ctx.env, ctx.tenant.tenantId, target.id, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.nowMs
   });
   const message = await readMicrosoftMessageLiveAsync({
    accessToken,
    messageId,
    fetchImpl: ctx.fetchImpl
   });
   return {
    connectionId: target.id,
    accountEmail: target.email,
    ...message,
    body: sanitizeUntrustedText(`outlook:${message.messageId}:body`, message.body),
    untrustedExternalData: true
   };
  }
 },
 {
  name: 'outlook_create_draft',
  scope: 'orbitdesk:write',
  description:
   'Create a standalone Outlook / Microsoft 365 draft (draft-only; NEVER sends email autonomously). Returns a reviewUrl requiring explicit human confirmation inside WorkEnvoy.',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    to: { type: 'array', items: { type: 'string' } },
    cc: { type: 'array', items: { type: 'string' } },
    subject: { type: 'string' },
    body: { type: 'string' }
   },
   required: ['to', 'subject', 'body'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const to = Array.isArray(args.to)
    ? args.to.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
    : [];
   const cc = Array.isArray(args.cc)
    ? args.cc.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim())
    : [];
   const subject = String(args.subject ?? '').trim();
   const body = String(args.body ?? '');
   if (!to.length || !subject || !body.trim()) {
    throw new AppError('INVALID_INPUT', 'to, subject, and body are required.');
   }
   const targets = resolveTargetConnections(ctx, args.connectionId, undefined, ['mail.read']).filter(
    a => a.provider === 'microsoft'
   );
   const target = targets[0];
   if (!target) throw new AppError('NO_CONNECTION', 'No authorized Microsoft / Outlook account found.');
   const { accessToken } = await getMicrosoftAccessToken(ctx.env, ctx.tenant.tenantId, target.id, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.nowMs
   });
   const draft = await createMicrosoftDraftAsync({
    accessToken,
    to,
    cc,
    subject,
    body,
    fetchImpl: ctx.fetchImpl
   });
   const localDraftId = ctx.ids.next();
   const nowIso = ctx.clock.iso();
   ctx.store.put(
    'drafts',
    localDraftId,
    {
     id: localDraftId,
     connectionId: target.id,
     sourceId: `ms:${draft.id}`,
     threadId: draft.conversationId || draft.id,
     messageId: draft.id,
     references: '',
     to: draft.to,
     subject: draft.subject,
     userContent: body,
     body,
     rephrased: false,
     status: 'draft',
     version: 1,
     createdAt: nowIso,
     updatedAt: nowIso
    } satisfies ReplyDraft,
    null
   );
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.outlook.draft',
    message: `Saved Outlook draft "${draft.subject.slice(0, 60)}" via Remote MCP (draft-only)`,
    status: 'success'
   });
   return {
    draft,
    localDraftId,
    mode: 'draft',
    provider: 'microsoft',
    requiresHumanApproval: true,
    reviewUrl: `${ctx.baseUrl}/?view=replies&draft=${encodeURIComponent(localDraftId)}`
   };
  }
 },
 {
  name: 'gmail_create_draft',
  description:
   'Create a standalone or reply Gmail draft (draft-only; NEVER sends email autonomously). Returns a reviewUrl requiring explicit human confirmation inside OrbitDesk.',
  scope: 'orbitdesk:write',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: {
     type: 'string',
     description: 'Optional Google account connectionId; defaults to the first active Gmail account.'
    },
    to: {
     type: 'string',
     description: 'Recipient email address (or comma-separated addresses).'
    },
    subject: { type: 'string' },
    body: { type: 'string' },
    threadId: { type: 'string', description: 'Optional Gmail threadId to attach this draft to.' }
   },
   required: ['to', 'subject', 'body'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const toRaw = typeof args.to === 'string' ? args.to.trim() : '';
   const subject = typeof args.subject === 'string' ? args.subject.trim() : '';
   const body = typeof args.body === 'string' ? args.body.trim() : '';
   const threadId = typeof args.threadId === 'string' && args.threadId.trim() ? args.threadId.trim() : undefined;
   const recipients = toRaw
    .split(',')
    .map(r => r.trim())
    .filter(Boolean);
   if (recipients.length === 0 || !subject || !body) {
    throw new AppError('INVALID_INPUT', 'to, subject, and body are required.');
   }
   const { connectionId, accessToken, email } = await resolveAuthorizedGrant(ctx, args.connectionId, [
    'mail.read',
    'mail.send'
   ]);
   let gmailDraftId: string | undefined;
   let gmailDraftUrl: string | undefined;
   let resolvedThreadId = threadId ?? '';
   try {
    const created = await createGmailDraftAsync({
     accessToken,
     to: recipients,
     subject,
     body,
     ...(threadId ? { threadId } : {}),
     fetchImpl: ctx.fetchImpl
    });
    gmailDraftId = created.gmailDraftId;
    gmailDraftUrl = created.gmailDraftUrl;
    if (created.threadId) resolvedThreadId = created.threadId;
   } catch {
    // Graceful fallback to D1-only draft if Gmail compose scope was not granted or unavailable.
   }
   const localDraftId = ctx.ids.next();
   const nowIso = ctx.clock.iso();
   ctx.store.put(
    'drafts',
    localDraftId,
    {
     id: localDraftId,
     connectionId,
     sourceId: gmailDraftId ? `gmail_draft:${gmailDraftId}` : `standalone:${localDraftId}`,
     threadId: resolvedThreadId,
     messageId: '',
     references: '',
     to: recipients,
     subject,
     userContent: body,
     body,
     rephrased: false,
     status: 'draft',
     version: 1,
     ...(gmailDraftId ? { gmailDraftId } : {}),
     ...(gmailDraftUrl ? { gmailDraftUrl } : {}),
     createdAt: nowIso,
     updatedAt: nowIso
    } satisfies ReplyDraft,
    null
   );
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.gmail.draft',
    message: `Saved Gmail draft "${subject.slice(0, 60)}" via Remote MCP (draft-only)`,
    status: 'success'
   });
   return {
    localDraftId,
    connectionId,
    from: email,
    to: recipients,
    subject,
    ...(gmailDraftId ? { gmailDraftId } : {}),
    ...(gmailDraftUrl ? { gmailDraftUrl } : {}),
    mode: 'draft',
    provider: 'gmail',
    requiresHumanApproval: true,
    reviewUrl: `${ctx.baseUrl}/?view=replies&draft=${encodeURIComponent(localDraftId)}`
   };
  }
 }
];
