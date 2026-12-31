import {
  AppError,
  AI_MODEL_PATTERN,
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
 type AppPermissionSelection,
 type CalendarAccess,
 type ClassroomAccess,
 type ContactsAccess,
 type DocsAccess,
 type DriveAccess,
 type GmailAccess,
 type SheetsAccess,
 type SlidesAccess,
 type TasksAccess,
} from './shared.js';

export const CORE_REMOTE_TOOLS: RemoteToolDef[] = [
 {
  name: 'orbitdesk_workspace_summary',
  scope: 'orbitdesk:read',
  description:
   'Return a high-level summary of the authenticated tenant workspace (counts, settings, and safety flags).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ctx => buildSummary(ctx)
 },
 {
  name: 'orbitdesk_list_accounts',
  scope: 'orbitdesk:read',
  description:
   'List connected Google accounts for this tenant with selective per-app permissions and sync health. Never returns credentials or tokens.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ctx => {
   const accounts = ctx.store.list<ConnectionView>('edge_connections').map(r => {
    const a = r.data;
    return {
     id: a.id,
     email: a.email,
     label: a.label,
     status: a.status,
     paused: a.paused,
     capabilities: a.capabilities,
     apps: appsFromCapabilities(a.capabilities),
     backgroundReady: Boolean(a.backgroundReady),
     lastSync: a.lastSync ?? null,
     freshnessWarning: a.freshnessWarning ?? null
    };
   });
   return { accounts };
  }
 },
 {
  name: 'orbitdesk_plan_connection',
  scope: 'orbitdesk:read',
  description:
   'Generate a least-privilege Google OAuth connection plan for adding a personal, work, or education account.',
  inputSchema: {
   type: 'object',
   properties: {
    email: { type: 'string' },
    accountType: { type: 'string', enum: ['personal', 'work', 'education', 'custom'] },
    gmail: { type: 'string', enum: ['off', 'read', 'read_send'] },
    calendar: { type: 'string', enum: ['off', 'list', 'read', 'read_write'] },
    classroom: { type: 'string', enum: ['off', 'read'] },
    tasks: { type: 'string', enum: ['off', 'read', 'read_write'] },
    drive: { type: 'string', enum: ['off', 'read'] },
    docs: { type: 'string', enum: ['off', 'read', 'read_write'] },
    sheets: { type: 'string', enum: ['off', 'read', 'read_write'] },
    contacts: { type: 'string', enum: ['off', 'read'] },
    slides: { type: 'string', enum: ['off', 'read'] }
   },
   required: ['email'],
   additionalProperties: false
  },
  run: (_ctx, args) => {
   const email = String(args.email ?? '').trim().toLowerCase();
   if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError('INVALID_EMAIL', 'Provide a valid Google email address.');
   }
   const role = String(args.accountType ?? 'custom');
   const preset: AppPermissionSelection =
    role === 'personal'
     ? { gmail: 'read_send', calendar: 'read_write', classroom: 'off', tasks: 'read_write', contacts: 'read' }
     : role === 'work'
       ? { gmail: 'read', calendar: 'read', classroom: 'off', drive: 'read', docs: 'read', sheets: 'read', slides: 'read', contacts: 'read' }
       : role === 'education'
         ? { gmail: 'read', calendar: 'read', classroom: 'read', drive: 'read', docs: 'read', slides: 'read' }
         : { gmail: 'read', calendar: 'off', classroom: 'off' };
   const apps: AppPermissionSelection = {
    gmail: (args.gmail as GmailAccess | undefined) ?? preset.gmail,
    calendar: (args.calendar as CalendarAccess | undefined) ?? preset.calendar,
    classroom: (args.classroom as ClassroomAccess | undefined) ?? preset.classroom,
    ...(args.tasks !== undefined ? { tasks: args.tasks as TasksAccess } : preset.tasks ? { tasks: preset.tasks } : {}),
    ...(args.drive !== undefined ? { drive: args.drive as DriveAccess } : preset.drive ? { drive: preset.drive } : {}),
    ...(args.docs !== undefined ? { docs: args.docs as DocsAccess } : preset.docs ? { docs: preset.docs } : {}),
    ...(args.sheets !== undefined ? { sheets: args.sheets as SheetsAccess } : preset.sheets ? { sheets: preset.sheets } : {}),
    ...(args.contacts !== undefined ? { contacts: args.contacts as ContactsAccess } : preset.contacts ? { contacts: preset.contacts } : {}),
    ...(args.slides !== undefined ? { slides: args.slides as SlidesAccess } : preset.slides ? { slides: preset.slides } : {})
   };
   const capabilities = capabilitiesFromApps(apps);
   if (!capabilities.length) {
    throw new AppError('INVALID_CAPABILITY', 'Enable at least one Google Workspace app.');
   }
   return {
    email,
    accountType: role,
    apps,
    capabilities,
    googleScopes: scopesFor(capabilities),
    capabilityScopeMap: Object.fromEntries(capabilities.map(c => [c, GOOGLE_SCOPES[c]])),
    classroomReadOnly: true,
    readOnlyApps: ['classroom', 'drive', 'contacts', 'slides'],
    excludedAppsNote: 'Microsoft/Outlook and WhatsApp are excluded by design.'
   };
  }
 },
 {
  name: 'orbitdesk_list_tasks',
  scope: 'orbitdesk:read',
  description: 'List OrbitDesk tasks with optional filtering by status, review queue, category, or kind.',
  inputSchema: {
   type: 'object',
   properties: {
    status: { type: 'string', enum: ['open', 'complete', 'dismissed', 'all'] },
    needsReview: { type: 'boolean' },
    category: { type: 'string', enum: [...CATEGORIES] },
    kind: { type: 'string', enum: ['manual', 'gmail', 'classroom'] },
    query: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
   },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const status = (args.status as string | undefined) ?? 'open';
   const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
   const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 50)));
   const tasks = new TaskService(ctx.store, ctx.clock, ctx.ids)
    .list()
    .filter(t => (status === 'all' ? true : t.status === status))
    .filter(t => (args.needsReview === true ? isReviewTask(t) : true))
    .filter(t => (args.category ? t.category === args.category : true))
    .filter(t => (args.kind ? t.kind === args.kind : true))
    .filter(t => (!q ? true : (t.title + ' ' + t.notes).toLowerCase().includes(q)))
    .slice(0, limit);
   return { count: tasks.length, tasks };
  }
 },
 {
  name: 'orbitdesk_get_task',
  scope: 'orbitdesk:read',
  description: 'Fetch a single task by ID along with its linked Gmail/Classroom source previews.',
  inputSchema: {
   type: 'object',
   properties: { id: { type: 'string' } },
   required: ['id'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const task = new TaskService(ctx.store, ctx.clock, ctx.ids).get(String(args.id ?? ''));
   const allSources = ctx.store.list<SourceItem>('sources').map(r => r.data);
   const sources = task.sourceRefs
    .map(ref => allSources.find(s => s.id === ref.id && s.connectionId === ref.connectionId))
    .filter(Boolean);
   return { task, sources };
  }
 },
 {
  name: 'orbitdesk_create_task',
  scope: 'orbitdesk:write',
  description: 'Create a new manual task in this tenant workspace.',
  inputSchema: {
   type: 'object',
   properties: {
    title: { type: 'string' },
    notes: { type: 'string' },
    dueDate: { type: 'string', description: 'Optional YYYY-MM-DD official date-only due date.' },
    due: { type: 'object', description: 'Optional OrbitDesk Due object.' },
    plannedDue: { type: 'object', description: 'Optional personal planned Due object.' },
    category: { type: 'string', enum: [...CATEGORIES] }
   },
   required: ['title'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const officialDue: Due =
    parseDue(args.due) ??
    (typeof args.dueDate === 'string' && args.dueDate
     ? { kind: 'date', date: args.dueDate }
     : { kind: 'unknown' });
   const plannedDue = parseDue(args.plannedDue);
   const category = asCategory(args.category);
   const task = new TaskService(ctx.store, ctx.clock, ctx.ids).create({
    title: String(args.title ?? ''),
    ...(typeof args.notes === 'string' ? { notes: args.notes } : {}),
    officialDue,
    ...(plannedDue ? { plannedDue } : {}),
    ...(category ? { category } : {})
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.task.create',
    message: `Task created via Remote MCP: ${task.title.slice(0, 80)}`,
    status: 'success'
   });
   return { task };
  }
 },
 {
  name: 'orbitdesk_update_task',
  scope: 'orbitdesk:write',
  description:
   'Update an existing task title, notes, category, plannedDue, or officialDue (manual tasks only).',
  inputSchema: {
   type: 'object',
   properties: {
    id: { type: 'string' },
    version: { type: 'integer' },
    title: { type: 'string' },
    notes: { type: 'string' },
    category: { type: 'string', enum: [...CATEGORIES] },
    officialDue: { type: 'object' },
    plannedDue: { type: 'object' },
    clearPlannedDue: { type: 'boolean' }
   },
   required: ['id'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const svc = new TaskService(ctx.store, ctx.clock, ctx.ids);
   const id = String(args.id ?? '');
   const current = svc.get(id);
   const version = typeof args.version === 'number' && Number.isInteger(args.version) ? args.version : current.version;
   const patch: Record<string, unknown> = {};
   if (typeof args.title === 'string') patch.title = args.title;
   if (typeof args.notes === 'string') patch.notes = args.notes;
   const category = asCategory(args.category);
   if (category) patch.category = category;
   const officialDue = parseDue(args.officialDue);
   if (officialDue) patch.officialDue = officialDue;
   let task = Object.keys(patch).length ? svc.edit(id, version, patch as never) : current;
   if (args.clearPlannedDue === true) {
    task = svc.reschedule(id, task.version, null);
   } else {
    const plannedDue = parseDue(args.plannedDue);
    if (plannedDue) task = svc.reschedule(id, task.version, plannedDue);
   }
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.task.update',
    message: `Task updated via Remote MCP: ${task.title.slice(0, 80)}`,
    status: 'success'
   });
   return { task };
  }
 },
 {
  name: 'orbitdesk_complete_task',
  scope: 'orbitdesk:write',
  description:
   'Mark a task complete in OrbitDesk. Note: Google Classroom is read-only; this never submits coursework.',
  inputSchema: {
   type: 'object',
   properties: {
    id: { type: 'string' },
    version: { type: 'integer' }
   },
   required: ['id'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const svc = new TaskService(ctx.store, ctx.clock, ctx.ids);
   const id = String(args.id ?? '');
   const current = svc.get(id);
   const version = typeof args.version === 'number' && Number.isInteger(args.version) ? args.version : current.version;
   const task = svc.complete(id, version);
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.task.complete',
    message: `Task completed via Remote MCP (Classroom not submitted): ${task.title.slice(0, 80)}`,
    status: 'success'
   });
   return { task, classroomSubmitted: false };
  }
 },
 {
  name: 'orbitdesk_categorize_task',
  scope: 'orbitdesk:write',
  description: 'Assign a category to an existing OrbitDesk task.',
  inputSchema: {
   type: 'object',
   properties: {
    id: { type: 'string' },
    category: { type: 'string', enum: [...CATEGORIES] },
    version: { type: 'integer' }
   },
   required: ['id', 'category'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const svc = new TaskService(ctx.store, ctx.clock, ctx.ids);
   const id = String(args.id ?? '');
   const category = asCategory(args.category);
   if (!category) throw new AppError('INVALID_INPUT', 'Provide a valid category');
   const current = svc.get(id);
   const version = typeof args.version === 'number' && Number.isInteger(args.version) ? args.version : current.version;
   const task = svc.edit(id, version, { category });
   return { task };
  }
 },
 {
  name: 'orbitdesk_list_sources',
  scope: 'orbitdesk:read',
  description: 'List imported Gmail messages and strictly read-only Google Classroom coursework items.',
  inputSchema: {
   type: 'object',
   properties: {
    type: { type: 'string', enum: ['gmail', 'classroom'] },
    connectionId: { type: 'string' },
    query: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
   },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
   const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 30)));
   const sources = ctx.store
    .list<SourceItem>('sources')
    .map(r => r.data)
    .filter(x => (args.type ? x.type === args.type : true))
    .filter(x => (args.connectionId ? x.connectionId === args.connectionId : true))
    .filter(x => (!q ? true : (x.title + ' ' + x.text + ' ' + (x.sender ?? '')).toLowerCase().includes(q)))
    .slice(0, limit);
   return { untrustedExternalData: true, count: sources.length, sources };
  }
 },
 {
  name: 'orbitdesk_list_calendars',
  scope: 'orbitdesk:read',
  description: 'List authorized Google Calendars for this tenant with explicit writable:boolean flags.',
  inputSchema: {
   type: 'object',
   properties: { connectionId: { type: 'string' } },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const filter = typeof args.connectionId === 'string' && args.connectionId ? args.connectionId : undefined;
   const calendars = ctx.store
    .list<CalendarView>('calendars')
    .map(r => r.data)
    .filter(c => (!filter ? true : c.connectionId === filter))
    .map(c => ({ ...c, writable: c.writable === true && ['owner', 'writer'].includes(c.accessRole) }));
   return { calendars };
  }
 },
 {
  name: 'orbitdesk_add_to_calendar',
  scope: 'orbitdesk:write',
  description:
   'Schedule a reviewed task onto an explicitly verified WRITABLE Google Calendar. Refuses read-only calendars and importedUnreviewed tasks.',
  inputSchema: {
   type: 'object',
   properties: {
    taskId: { type: 'string' },
    connectionId: { type: 'string' },
    calendarId: { type: 'string' }
   },
   required: ['taskId', 'connectionId', 'calendarId'],
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const taskId = String(args.taskId ?? '').trim();
   const connectionId = String(args.connectionId ?? '').trim();
   const calendarId = String(args.calendarId ?? '').trim();
   if (!taskId || !connectionId || !calendarId) {
    throw new AppError('INVALID_INPUT', 'Provide taskId, connectionId, and calendarId');
   }
   const cached = ctx.store
    .list<CalendarView>('calendars')
    .map(r => r.data)
    .find(c => c.connectionId === connectionId && c.id === calendarId);
   if (!cached) {
    throw new AppError(
     'CALENDAR_UNWRITABLE',
     'Calendar permissions not verified yet. Run Sync first to verify writable calendars.'
    );
   }
   if (!cached.writable || !['owner', 'writer'].includes(cached.accessRole)) {
    throw new AppError(
     'CALENDAR_UNWRITABLE',
     `Refused write to read-only calendar "${cached.summary || calendarId}" (accessRole=${cached.accessRole})`
    );
   }
   const svc = new TaskService(ctx.store, ctx.clock, ctx.ids);
   const task = svc.get(taskId);
   if (task.importedUnreviewed) {
    throw new AppError('REVIEW_REQUIRED', 'Review this imported task before scheduling it onto a calendar');
   }
   const times = dueTimes(task.plannedDue ?? task.officialDue);
   if (!times) {
    throw new AppError('INVALID_DUE', 'Set a due date or planned date before adding this task to a calendar');
   }
   const destination: Destination = { connectionId, calendarId };
   const { accessToken, grant } = await getGoogleAccessToken(ctx.env, ctx.tenant.tenantId, connectionId, {
    fetchImpl: ctx.fetchImpl,
    now: () => ctx.nowMs
   });
   if (!grant.capabilities.includes('calendar.write')) {
    throw new AppError('MISSING_PERMISSION', 'This Google connection does not grant calendar.write permission');
   }
   const eventId = managedEventId(task.id, destination, ctx.ids);
   const routeKey = await sha256Hex(JSON.stringify([connectionId, calendarId]));
   const event = await upsertCalendarEventAsync({
    connectionId,
    accessToken,
    calendarId,
    event: {
     id: eventId,
     summary: task.title,
     description: task.notes,
     start: times.start,
     end: times.end,
     extendedProperties: {
      private: {
       orbitdesk: 'v1',
       taskId: task.id,
       routeKey,
       ...(times.isPlaceholder ? { sourceTimeUnspecified: 'true' } : {})
      }
     }
    },
    fetchImpl: ctx.fetchImpl
   });
   const override: RouteDecision = { mode: 'automatic', destinations: [destination] };
   const updatedTask = svc.edit(task.id, task.version, {
    override,
    linkedEvent: { connectionId, calendarId, eventId: event.id, summary: event.summary ?? task.title }
   });
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.task.addToCalendar',
    message: `Scheduled "${task.title.slice(0, 60)}" onto writable calendar`,
    status: 'success'
   });
   return { task: updatedTask, eventId: event.id, calendarId };
  }
 },
 {
  name: 'orbitdesk_list_drafts',
  scope: 'orbitdesk:read',
  description:
   'List versioned Gmail reply drafts for this tenant. Sending email is never available over MCP.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ctx => ({
   drafts: ctx.store.list<ReplyDraft>('drafts').map(r => ({ ...r.data, id: r.id, version: r.version }))
  })
 },
 {
  name: 'orbitdesk_create_reply_draft',
  scope: 'orbitdesk:write',
  description:
   'Create a Gmail reply draft linked to an imported Gmail source. NEVER sends email — returns a reviewUrl requiring explicit human confirmation in OrbitDesk UI.',
  inputSchema: {
   type: 'object',
   properties: {
    connectionId: { type: 'string' },
    sourceId: { type: 'string' },
    userContent: { type: 'string', description: 'Draft reply text supplied by the user.' }
   },
   required: ['connectionId', 'sourceId', 'userContent'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const connectionId = String(args.connectionId ?? '').trim();
   const sourceId = String(args.sourceId ?? '').trim();
   const userContent = String(args.userContent ?? '').trim();
   if (!connectionId || !sourceId || !userContent) {
    throw new AppError('INVALID_INPUT', 'Provide connectionId, sourceId, and non-empty userContent');
   }
   const row = ctx.store.get<SourceItem>('sources', sourceKey({ connectionId, type: 'gmail', id: sourceId }));
   if (!row || row.data.type !== 'gmail') {
    throw new AppError('NOT_FOUND', 'Import the Gmail message before creating a reply draft');
   }
   const draft = new DraftService(ctx.store, ctx.clock, ctx.ids).create(row.data, userContent);
   const reviewUrl = `${ctx.baseUrl}/?view=replies&draft=${encodeURIComponent(draft.id)}`;
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.draft.create',
    message: `Reply draft created via Remote MCP for ${draft.to.join(', ')} (confirmation required)`,
    status: 'pending'
   });
   return {
    draft,
    status: 'draft',
    confirmationRequired: true,
    reviewUrl,
    notice: 'Draft saved only. Sending email is disabled in MCP — open reviewUrl to review and confirm explicitly.'
   };
  }
 },
 {
  name: 'orbitdesk_list_routes',
  scope: 'orbitdesk:read',
  description: 'List priority-ordered calendar routing rules and category rules for this tenant.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ctx => ({
   routes: ctx.store.list<RoutingRule>('routes').map(r => ({ ...r.data, version: r.version })),
   categoryRules: new TaskService(ctx.store, ctx.clock, ctx.ids).listCategoryRules()
  })
 },
 {
  name: 'orbitdesk_preview_route',
  scope: 'orbitdesk:read',
  description: 'Dry-run preview a routing rule or task override without writing any calendar events.',
  inputSchema: {
   type: 'object',
   properties: {
    taskId: { type: 'string' },
    rule: { type: 'object' }
   },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const routing = new RoutingService(ctx.store, ctx.clock, ctx.ids);
   if (typeof args.taskId === 'string' && args.taskId) {
    const task = new TaskService(ctx.store, ctx.clock, ctx.ids).get(args.taskId);
    return { preview: routing.preview(task) };
   }
   const ruleObj = (args.rule ?? {}) as { label?: string; decision?: RouteDecision };
   if (!ruleObj.decision) throw new AppError('INVALID_INPUT', 'Provide taskId or rule.decision');
   const now = ctx.clock.iso();
   const synthetic: Task = {
    id: 'route-preview',
    version: 1,
    title: typeof ruleObj.label === 'string' && ruleObj.label ? ruleObj.label : 'Route preview',
    notes: '',
    status: 'open',
    kind: 'manual',
    officialDue: { kind: 'unknown' },
    sourceRefs: [],
    confidence: 'clear',
    createdAt: now,
    updatedAt: now,
    override: normalizeDecision(ruleObj.decision)
   };
   return { preview: routing.preview(synthetic) };
  }
 },
 {
  name: 'orbitdesk_save_route',
  scope: 'orbitdesk:write',
  description: 'Create or update a priority-ordered calendar routing rule for this tenant.',
  inputSchema: {
   type: 'object',
   properties: {
    rule: { type: 'object' },
    version: { type: 'integer' }
   },
   required: ['rule'],
   additionalProperties: false
  },
  run: (ctx, args) => {
   const routing = new RoutingService(ctx.store, ctx.clock, ctx.ids);
   const expected = typeof args.version === 'number' && args.version > 0 ? args.version : null;
   const saved = routing.saveRule(args.rule as RoutingRule, expected);
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.route.save',
    message: `Routing rule saved via Remote MCP: ${saved.label.slice(0, 80)}`,
    status: 'success'
   });
   return { rule: saved };
  }
 },
 {
  name: 'orbitdesk_list_activity',
  scope: 'orbitdesk:read',
  description: 'List recent secret-free workspace activity entries (newest first).',
  inputSchema: {
   type: 'object',
   properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 20)));
   const activity = ctx.store
    .list<Activity>('activity')
    .map(r => r.data)
    .sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1))
    .slice(0, limit);
   return { count: activity.length, activity };
  }
 },
 {
  name: 'orbitdesk_sync_now',
  scope: 'orbitdesk:sync',
  description:
   'Run a fast parallel async sync across this tenant’s active Google accounts (Gmail, strictly read-only Classroom, and Calendar list).',
  inputSchema: {
   type: 'object',
   properties: { maxMessages: { type: 'integer', minimum: 1, maximum: 50 } },
   additionalProperties: false
  },
  run: async (ctx, args) => {
   const connections = ctx.store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(c => c.status === 'active' && !c.paused);
   const tasksSvc = new TaskService(ctx.store, ctx.clock, ctx.ids);
   const maxMessages = Math.min(50, Math.max(1, Number(args.maxMessages ?? 20)));
   let imported = 0;
   let calendarsUpdated = 0;
   const errors: string[] = [];

   for (const conn of connections) {
    try {
     const { accessToken } = await getGoogleAccessToken(ctx.env, ctx.tenant.tenantId, conn.id, {
      fetchImpl: ctx.fetchImpl,
      now: () => ctx.nowMs
     });
     const jobs: Promise<void>[] = [];
     if (conn.capabilities.includes('mail.read')) {
      jobs.push(
       syncGmailAsync({
        connectionId: conn.id,
        accessToken,
        maxMessages,
        clock: ctx.clock,
        fetchImpl: ctx.fetchImpl
       }).then(res => {
        for (const item of res.items) {
         tasksSvc.importSource(item);
         imported++;
        }
       })
      );
     }
     if (conn.capabilities.includes('classroom.read')) {
      jobs.push(
       syncClassroomAsync({
        connectionId: conn.id,
        accessToken,
        clock: ctx.clock,
        fetchImpl: ctx.fetchImpl
       }).then(res => {
        for (const item of res.items) {
         tasksSvc.importSource(item);
         imported++;
        }
       })
      );
     }
     if (conn.capabilities.includes('calendar.list')) {
      jobs.push(
       listCalendarsAsync({
        connectionId: conn.id,
        accessToken,
        fetchImpl: ctx.fetchImpl
       }).then(cals => {
        for (const c of cals) {
         const key = `cal:${conn.id}:${ctx.ids.hash(c.id)}`;
         const existing = ctx.store.get<CalendarView>('calendars', key);
         ctx.store.put('calendars', key, c, existing?.version ?? null);
         calendarsUpdated++;
        }
       })
      );
     }
     await Promise.all(jobs);
     const existingConn = ctx.store.get<ConnectionView>('edge_connections', conn.id);
     if (existingConn) {
      ctx.store.put(
       'edge_connections',
       conn.id,
       { ...existingConn.data, lastSync: ctx.clock.iso(), error: undefined },
       existingConn.version
      );
     }
    } catch (e) {
     errors.push(e instanceof AppError ? e.message : 'Account sync failed');
    }
   }

   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.sync_now',
    message: `Synced ${connections.length} account(s): ${imported} source(s), ${calendarsUpdated} calendar(s)`,
    status: errors.length ? 'blocked' : 'success'
   });
   return { accounts: connections.length, imported, calendarsUpdated, errors };
  }
 },
 {
  name: 'orbitdesk_update_settings',
  scope: 'orbitdesk:write',
  description:
   'Update safe OrbitDesk workspace settings. Never accepts raw API keys and refuses aiEnabled:true without aiConsent:true.',
  inputSchema: {
   type: 'object',
   properties: {
    timeZone: { type: 'string' },
    automationEnabled: { type: 'boolean' },
    aiEnabled: { type: 'boolean' },
    aiConsent: { type: 'boolean' },
    aiProvider: { type: 'string', enum: [...PROVIDER_IDS] },
    aiModel: { type: 'string' },
    aiBillingTier: { type: 'string', enum: ['free', 'byok_payg'] },
    aiAutoExtract: { type: 'boolean' },
    retentionDays: { type: 'integer', minimum: 1, maximum: 3650 }
   },
   additionalProperties: false
  },
  run: (ctx, args) => {
   const forbiddenKeyPattern = /(api[-_]?key|secret|token|password|credential)/i;
   for (const key of Object.keys(args)) {
    if (forbiddenKeyPattern.test(key)) {
     throw new AppError('INVALID_INPUT', 'Raw API keys and credentials are never accepted in settings');
    }
   }
   const current = readSettings(ctx.store);
   const nextTimeZone = typeof args.timeZone === 'string' && args.timeZone ? args.timeZone : current.timeZone;
   try {
    new Intl.DateTimeFormat('en', { timeZone: nextTimeZone }).format(0);
   } catch {
    throw new AppError('INVALID_INPUT', 'Enter a valid IANA time zone');
   }
   const nextAiEnabled = typeof args.aiEnabled === 'boolean' ? args.aiEnabled : current.aiEnabled;
   const nextAiConsent = typeof args.aiConsent === 'boolean' ? args.aiConsent : current.aiConsent;
   if (nextAiEnabled && !nextAiConsent) {
    throw new AppError('INVALID_INPUT', 'Explicit aiConsent:true is required before enabling AI');
   }
   if (args.aiModel !== undefined && (typeof args.aiModel !== 'string' || !AI_MODEL_PATTERN.test(args.aiModel))) {
    throw new AppError('INVALID_INPUT', 'Enter a valid AI model identifier');
   }
   const next: Settings = {
    ...current,
    timeZone: nextTimeZone,
    automationEnabled:
     typeof args.automationEnabled === 'boolean' ? args.automationEnabled : current.automationEnabled,
    aiEnabled: nextAiEnabled,
    aiConsent: nextAiConsent,
    retentionDays:
     typeof args.retentionDays === 'number' && Number.isInteger(args.retentionDays) && args.retentionDays >= 1 && args.retentionDays <= 3650
      ? args.retentionDays
      : current.retentionDays,
    ...(isAiProviderId(args.aiProvider) ? { aiProvider: args.aiProvider } : {}),
    ...(typeof args.aiModel === 'string' ? { aiModel: args.aiModel } : {}),
    ...(args.aiBillingTier === 'free' || args.aiBillingTier === 'byok_payg'
     ? { aiBillingTier: args.aiBillingTier }
     : {}),
    ...(typeof args.aiAutoExtract === 'boolean' ? { aiAutoExtract: args.aiAutoExtract } : {})
   };
   const existing = ctx.store.get<Settings>('settings', 'owner');
   ctx.store.put('settings', 'owner', next, existing?.version ?? null);
   writeActivity(ctx.store, ctx.clock, ctx.ids, {
    kind: 'mcp.settings.save',
    message: 'Settings updated via Remote MCP',
    status: 'success'
   });
   return { settings: next };
  }
 },
 // --- Google Tasks tools (opt-in least-privilege) ---
];
