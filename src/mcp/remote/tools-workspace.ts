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

export const WORKSPACE_REMOTE_TOOLS: RemoteToolDef[] = [
 {
  name: 'orbitdesk_list_google_tasklists',
  scope: 'orbitdesk:read',
  description: 'List Google Task lists for a connected account (requires tasks.read or tasks.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    maxResults: { type: 'integer', minimum: 1, maximum: 100 }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['tasks.read', 'tasks.write']);
   const tasklists = await listTaskListsAsync({
    accessToken,
    maxResults: typeof args.maxResults === 'number' ? args.maxResults : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, count: tasklists.length, tasklists };
  }
 },
 {
  name: 'orbitdesk_list_google_tasks',
  scope: 'orbitdesk:read',
  description: 'List tasks inside a Google Task list (requires tasks.read or tasks.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    tasklistId: { type: 'string' },
    showCompleted: { type: 'boolean' },
    maxResults: { type: 'integer', minimum: 1, maximum: 100 }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['tasks.read', 'tasks.write']);
   const tasks = await listTasksAsync({
    accessToken,
    tasklistId: typeof args.tasklistId === 'string' && args.tasklistId ? args.tasklistId : undefined,
    showCompleted: args.showCompleted === true,
    maxResults: typeof args.maxResults === 'number' ? args.maxResults : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, count: tasks.length, tasks };
  }
 },
 {
  name: 'orbitdesk_create_google_task',
  scope: 'orbitdesk:write',
  description: 'Create a task inside Google Tasks (requires tasks.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    tasklistId: { type: 'string' },
    title: { type: 'string' },
    notes: { type: 'string' },
    due: { type: 'string', description: 'Optional RFC 3339 due timestamp or YYYY-MM-DD date.' }
   },
   required: ['title'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['tasks.write']);
   const task = await createGoogleTaskAsync({
    accessToken,
    tasklistId: typeof args.tasklistId === 'string' && args.tasklistId ? args.tasklistId : undefined,
    title: String(args.title ?? ''),
    notes: typeof args.notes === 'string' ? args.notes : undefined,
    due: typeof args.due === 'string' && args.due ? args.due : undefined,
    fetchImpl: ctx.fetchImpl
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.google_tasks.create',
    message: `Google Task created via Remote MCP: ${task.title.slice(0, 80)}`,
    status: 'success'
   });
   return { connectionId, task };
  }
 },
 {
  name: 'orbitdesk_complete_google_task',
  scope: 'orbitdesk:write',
  description: 'Mark a task completed in Google Tasks (requires tasks.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    tasklistId: { type: 'string' },
    taskId: { type: 'string' }
   },
   required: ['taskId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['tasks.write']);
   const task = await completeGoogleTaskAsync({
    accessToken,
    tasklistId: typeof args.tasklistId === 'string' && args.tasklistId ? args.tasklistId : undefined,
    taskId: String(args.taskId ?? ''),
    fetchImpl: ctx.fetchImpl
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.google_tasks.complete',
    message: `Google Task completed via Remote MCP: ${task.title.slice(0, 80)}`,
    status: 'success'
   });
   return { connectionId, task };
  }
 },
 // --- Google Drive (strictly read-only) ---
 {
  name: 'orbitdesk_search_drive',
  scope: 'orbitdesk:read',
  description: 'Search Google Drive file metadata (strictly read-only; requires drive.read).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    q: { type: 'string' },
    mimeType: { type: 'string' },
    pageSize: { type: 'integer', minimum: 1, maximum: 100 },
    orderBy: { type: 'string' }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['drive.read']);
   const files = await searchDriveFilesAsync({
    accessToken,
    q: typeof args.q === 'string' ? args.q : undefined,
    mimeType: typeof args.mimeType === 'string' ? args.mimeType : undefined,
    pageSize: typeof args.pageSize === 'number' ? args.pageSize : undefined,
    orderBy: typeof args.orderBy === 'string' ? args.orderBy : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, readOnly: true, count: files.length, files };
  }
 },
 // --- Google Docs ---
 {
  name: 'orbitdesk_read_doc',
  scope: 'orbitdesk:read',
  description: 'Read flattened text from a Google Doc (requires docs.read or docs.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    documentId: { type: 'string' },
    maxChars: { type: 'integer', minimum: 100, maximum: 100000 }
   },
   required: ['documentId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['docs.read', 'docs.write']);
   const doc = await getDocTextAsync({
    accessToken,
    documentId: String(args.documentId ?? ''),
    maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, untrustedExternalData: true, doc };
  }
 },
 {
  name: 'orbitdesk_create_doc',
  scope: 'orbitdesk:write',
  description: 'Create a new Google Doc with optional initial body text (requires docs.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    title: { type: 'string' },
    bodyText: { type: 'string' }
   },
   required: ['title'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['docs.write']);
   const doc = await createDocAsync({
    accessToken,
    title: String(args.title ?? ''),
    bodyText: typeof args.bodyText === 'string' ? args.bodyText : undefined,
    fetchImpl: ctx.fetchImpl
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.docs.create',
    message: `Google Doc created via Remote MCP: ${doc.title.slice(0, 80)}`,
    status: 'success'
   });
   return { connectionId, doc };
  }
 },
 // --- Google Sheets ---
 {
  name: 'orbitdesk_read_sheet',
  scope: 'orbitdesk:read',
  description: 'Read bounded values from a Google Sheet range (requires sheets.read or sheets.write).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    spreadsheetId: { type: 'string' },
    range: { type: 'string' },
    maxRows: { type: 'integer', minimum: 1, maximum: 1000 },
    maxCols: { type: 'integer', minimum: 1, maximum: 100 }
   },
   required: ['spreadsheetId', 'range'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['sheets.read', 'sheets.write']);
   const result = await getSheetValuesAsync({
    accessToken,
    spreadsheetId: String(args.spreadsheetId ?? ''),
    range: String(args.range ?? ''),
    maxRows: typeof args.maxRows === 'number' ? args.maxRows : undefined,
    maxCols: typeof args.maxCols === 'number' ? args.maxCols : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, untrustedExternalData: true, ...result };
  }
 },
 {
  name: 'orbitdesk_append_sheet_row',
  scope: 'orbitdesk:write',
  description:
   'Append a single RAW row to a Google Sheet (requires sheets.write; blocks internal STORAGE_SPREADSHEET_ID).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    spreadsheetId: { type: 'string' },
    range: { type: 'string' },
    values: {
     type: 'array',
     items: { type: ['string', 'number', 'boolean', 'null'] },
     minItems: 1,
     maxItems: 100
    }
   },
   required: ['spreadsheetId', 'range', 'values'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['sheets.write']);
   const storageSheetId = (ctx.env as unknown as { STORAGE_SPREADSHEET_ID?: string }).STORAGE_SPREADSHEET_ID;
   const forbiddenSpreadsheetIds = storageSheetId ? [storageSheetId] : [];
   const rawValues = Array.isArray(args.values) ? args.values : [];
   const values = rawValues.map(v =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null ? v : String(v)
   );
   const result = await appendSheetRowAsync({
    accessToken,
    spreadsheetId: String(args.spreadsheetId ?? ''),
    range: String(args.range ?? ''),
    values,
    forbiddenSpreadsheetIds,
    fetchImpl: ctx.fetchImpl
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.sheets.append',
    message: `Appended ${result.updatedRows} row(s) to Google Sheet via Remote MCP`,
    status: 'success'
   });
   return { connectionId, ...result };
  }
 },
 // --- Google Contacts (strictly read-only) ---
 {
  name: 'orbitdesk_search_contacts',
  scope: 'orbitdesk:read',
  description: 'Search Google Contacts via People API (strictly read-only; requires contacts.read).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    query: { type: 'string' },
    pageSize: { type: 'integer', minimum: 1, maximum: 50 }
   },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['contacts.read']);
   const contacts = await searchContactsAsync({
    accessToken,
    query: typeof args.query === 'string' ? args.query : undefined,
    pageSize: typeof args.pageSize === 'number' ? args.pageSize : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, readOnly: true, count: contacts.length, contacts };
  }
 },
 // --- Google Slides (strictly read-only) ---
 {
  name: 'orbitdesk_read_slides',
  scope: 'orbitdesk:read',
  description: 'Extract slide text, tables, and speaker notes from Google Slides (strictly read-only; requires slides.read).',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    presentationId: { type: 'string' },
    maxChars: { type: 'integer', minimum: 100, maximum: 100000 }
   },
   required: ['presentationId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const { connectionId, accessToken } = await resolveAuthorizedGrant(ctx, args.connectionId, ['slides.read']);
   const slides = await getSlidesTextAsync({
    accessToken,
    presentationId: String(args.presentationId ?? ''),
    maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined,
    fetchImpl: ctx.fetchImpl
   });
   return { connectionId, readOnly: true, untrustedExternalData: true, slides };
  }
 },
 // --- Live Workspace & Scheduled Task Parity Tools ---
];
