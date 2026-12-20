// OrbitDesk MCP Server (stdio transport, JSON-RPC 2.0)
// Exposes OrbitDesk's multi-account workspace (Gmail, Google Calendar,
// Google Classroom, tasks, routing, drafts, and selective permission planning)
// to Antigravity, Gemini CLI, Claude Desktop, and other MCP stdio clients.
//
// Safety boundaries:
// - Zero credentials or OAuth tokens are read, stored, or returned.
// - Never exposes an email-send tool: replies require explicit human approval
//   inside the OrbitDesk UI.
// - Modes:
//   * export (--export <file> or ORBITDESK_EXPORT_FILE): loads a credential-free
//     OrbitDesk JSON export snapshot in read-only mode (mutations fail closed).
//   * demo   (--demo or default): runs the real AppService on clearly labeled
//     "(sample)" data with simulated providers and zero network access.
// - All protocol output goes to stdout; diagnostics go strictly to stderr.

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AppError,
  type Capability,
  type Clock,
  type Codec,
  type Ids,
  type RecordRow,
  type RpcResponse,
  type UiState,
} from '../shared/contracts.js';
import { GOOGLE_SCOPES, scopesFor } from '../accounts/oauth.js';
import { MemoryRecordStore } from '../storage/record-store.js';
import { createAppService } from '../app/service.js';
import { createDemoBackend, DEMO_OWNER } from '../app/demo-backend.js';

export type McpMode = 'demo' | 'export';
export type GmailAccess = 'off' | 'read' | 'read_send';
export type CalendarAccess = 'off' | 'list' | 'read' | 'read_write';
export type ClassroomAccess = 'off' | 'read';
export type TasksAccess = 'off' | 'read' | 'read_write';
export type DriveAccess = 'off' | 'read';
export type DocsAccess = 'off' | 'read' | 'read_write';
export type SheetsAccess = 'off' | 'read' | 'read_write';
export type ContactsAccess = 'off' | 'read';
export type SlidesAccess = 'off' | 'read';

export interface AppPermissionSelection {
  gmail: GmailAccess;
  calendar: CalendarAccess;
  classroom: ClassroomAccess;
  tasks?: TasksAccess;
  drive?: DriveAccess;
  docs?: DocsAccess;
  sheets?: SheetsAccess;
  contacts?: ContactsAccess;
  slides?: SlidesAccess;
}

export interface OrbitDeskMcpContext {
  mode: McpMode;
  sourceLabel: string;
  getState(): UiState;
  callRpc(type: string, payload?: Record<string, unknown>): RpcResponse;
}

const SUPPORTED_PROTOCOLS = ['2025-03-26', '2024-11-05'] as const;
const SERVER_INFO = { name: 'orbitdesk-mcp', version: '0.1.0' };
const MAX_LIMIT = 100;

export function capabilitiesFromApps(sel: AppPermissionSelection): Capability[] {
  const caps: Capability[] = [];
  if (sel.gmail === 'read') caps.push('mail.read');
  if (sel.gmail === 'read_send') caps.push('mail.read', 'mail.send');
  if (sel.calendar === 'list') caps.push('calendar.list');
  if (sel.calendar === 'read') caps.push('calendar.list', 'calendar.read');
  if (sel.calendar === 'read_write') caps.push('calendar.list', 'calendar.read', 'calendar.write');
  if (sel.classroom === 'read') caps.push('classroom.read');
  if (sel.tasks === 'read') caps.push('tasks.read');
  if (sel.tasks === 'read_write') caps.push('tasks.read', 'tasks.write');
  if (sel.drive === 'read') caps.push('drive.read');
  if (sel.docs === 'read') caps.push('docs.read');
  if (sel.docs === 'read_write') caps.push('docs.read', 'docs.write');
  if (sel.sheets === 'read') caps.push('sheets.read');
  if (sel.sheets === 'read_write') caps.push('sheets.read', 'sheets.write');
  if (sel.contacts === 'read') caps.push('contacts.read');
  if (sel.slides === 'read') caps.push('slides.read');
  return caps;
}

export function appsFromCapabilities(caps: Capability[]): AppPermissionSelection {
  const set = new Set(caps);
  const gmail: GmailAccess = set.has('mail.read') && set.has('mail.send')
    ? 'read_send'
    : set.has('mail.read')
      ? 'read'
      : 'off';
  const calendar: CalendarAccess = set.has('calendar.write')
    ? 'read_write'
    : set.has('calendar.read')
      ? 'read'
      : set.has('calendar.list')
        ? 'list'
        : 'off';
  const classroom: ClassroomAccess = set.has('classroom.read') ? 'read' : 'off';
  const tasks: TasksAccess = set.has('tasks.write') ? 'read_write' : set.has('tasks.read') ? 'read' : 'off';
  const drive: DriveAccess = set.has('drive.read') ? 'read' : 'off';
  const docs: DocsAccess = set.has('docs.write') ? 'read_write' : set.has('docs.read') ? 'read' : 'off';
  const sheets: SheetsAccess = set.has('sheets.write') ? 'read_write' : set.has('sheets.read') ? 'read' : 'off';
  const contacts: ContactsAccess = set.has('contacts.read') ? 'read' : 'off';
  const slides: SlidesAccess = set.has('slides.read') ? 'read' : 'off';
  return {
    gmail,
    calendar,
    classroom,
    ...(tasks !== 'off' ? { tasks } : {}),
    ...(drive !== 'off' ? { drive } : {}),
    ...(docs !== 'off' ? { docs } : {}),
    ...(sheets !== 'off' ? { sheets } : {}),
    ...(contacts !== 'off' ? { contacts } : {}),
    ...(slides !== 'off' ? { slides } : {}),
  };
}

function summarizeAccount(a: UiState['accounts'][number]) {
  return {
    id: a.id,
    email: a.email,
    label: a.label,
    status: a.status,
    paused: a.paused,
    capabilities: a.capabilities,
    apps: appsFromCapabilities(a.capabilities),
    backgroundReady: Boolean(a.backgroundReady),
    backgroundCapabilities: a.backgroundCapabilities ?? [],
    backgroundApps: appsFromCapabilities(a.backgroundCapabilities ?? []),
    lastSync: a.lastSync ?? null,
    error: a.error ?? null,
    freshnessWarning: a.freshnessWarning ?? null,
  };
}

function isReviewTask(t: UiState['tasks'][number]): boolean {
  return (
    t.status === 'open' &&
    (t.confidence === 'review' || t.officialDue.kind === 'unknown' || !t.category || t.category === 'other')
  );
}

const nodeClock: Clock = { now: () => Date.now(), iso: () => new Date().toISOString() };
const nodeIds: Ids = {
  next: () => randomUUID(),
  hash: (value: string) => createHash('sha256').update(value, 'utf8').digest('hex'),
};
const nodeCodec: Codec = {
  encodeBase64: (v: string) => Buffer.from(v, 'utf8').toString('base64'),
  encodeBase64Url: (v: string) => Buffer.from(v, 'utf8').toString('base64url'),
  decodeBase64Url: (v: string) => Buffer.from(v, 'base64url').toString('utf8'),
};

const exportRecordSchema = z.object({
  kind: z.string().min(1).max(60),
  id: z.string().min(1).max(300),
  version: z.number().int().positive(),
  updatedAt: z.string().min(1).max(40),
  data: z.record(z.string(), z.unknown()),
});
const exportBundleSchema = z.object({
  format: z.literal('orbitdesk-export'),
  version: z.number().int().positive(),
  records: z.array(exportRecordSchema),
});

export function createExportContext(exportFilePath: string): OrbitDeskMcpContext {
  const raw = readFileSync(exportFilePath, 'utf8');
  const parsedJson = JSON.parse(raw) as unknown;
  const bundle = exportBundleSchema.parse(parsedJson);
  const allowedKinds = new Set([
    'settings',
    'conversations',
    'messages',
    'tasks',
    'drafts',
    'routes',
    'calendars',
    'activity',
    'sources',
    'category_rules',
  ]);
  const rows: RecordRow[] = bundle.records
    .filter(r => allowedKinds.has(r.kind))
    .map(r => ({
      kind: r.kind,
      id: r.id,
      version: r.version,
      updatedAt: r.updatedAt,
      data: r.data,
    }));
  const store = new MemoryRecordStore(nodeClock, rows);
  const owner = 'export-snapshot@orbitdesk.local';
  const service = createAppService({
    owner,
    store,
    clock: nodeClock,
    ids: nodeIds,
    codec: nodeCodec,
    http: {
      fetch() {
        throw new AppError('BLOCKED_URL', 'Export snapshot mode is offline and read-only');
      },
    },
    aiConfig: () => ({ enabled: false }),
    setupChecks: () => ['Read-only export snapshot loaded; live Google accounts are not attached to MCP'],
    mode: 'live',
  });
  const callRpc = (type: string, payload: Record<string, unknown> = {}): RpcResponse => {
    if (type !== 'state.get' && type !== 'route.preview') {
      return {
        ok: false,
        error: {
          code: 'READ_ONLY_SNAPSHOT',
          message:
            'This MCP server is running on a read-only OrbitDesk JSON export snapshot. Make edits in OrbitDesk directly, or launch with --demo for simulated sandbox writes.',
        },
      };
    }
    return service.handle({ kind: 'user', email: owner }, {
      type,
      requestId: randomUUID(),
      payload,
    });
  };
  return {
    mode: 'export',
    sourceLabel: exportFilePath,
    getState: () => {
      const res = callRpc('state.get');
      if (!res.ok) throw new AppError(res.error.code, res.error.message);
      return res.state;
    },
    callRpc,
  };
}

export function createDemoContext(): OrbitDeskMcpContext {
  const backend = createDemoBackend();
  return {
    mode: 'demo',
    sourceLabel: 'Built-in sample workspace (no live Google accounts, zero network calls)',
    getState: () => {
      const res = backend.handle({ type: 'state.get', requestId: randomUUID(), payload: {} });
      if (!res.ok) throw new AppError(res.error.code, res.error.message);
      return res.state;
    },
    callRpc: (type: string, payload: Record<string, unknown> = {}) =>
      backend.handle({ type, requestId: randomUUID(), payload }),
  };
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(ctx: OrbitDeskMcpContext, args: Record<string, unknown>): unknown;
}

const okJson = (data: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});

const errText = (message: string) => ({
  isError: true,
  content: [{ type: 'text', text: message }],
});

function buildSummary(ctx: OrbitDeskMcpContext) {
  const s = ctx.getState();
  const open = s.tasks.filter(t => t.status === 'open');
  const review = open.filter(isReviewTask);
  return {
    mode: ctx.mode,
    source: ctx.sourceLabel,
    owner: ctx.mode === 'demo' ? DEMO_OWNER : s.app.owner,
    note:
      ctx.mode === 'demo'
        ? 'Sample data only. No live Google account is connected and no email can be sent.'
        : 'Credential-free OrbitDesk export snapshot. Accounts and tokens are excluded from exports by design.',
    counts: {
      accounts: s.accounts.length,
      calendars: s.calendars.length,
      openTasks: open.length,
      needsReview: review.length,
      completedTasks: s.tasks.filter(t => t.status === 'complete').length,
      dismissedTasks: s.tasks.filter(t => t.status === 'dismissed').length,
      drafts: s.drafts.filter(d => d.status === 'draft').length,
      gmailSources: s.sources.filter(x => x.type === 'gmail').length,
      classroomSources: s.sources.filter(x => x.type === 'classroom').length,
      routingRules: s.routes.length,
    },
    settings: {
      timeZone: s.settings.timeZone,
      automationEnabled: s.settings.automationEnabled,
      aiEnabled: s.settings.aiEnabled,
      remindersCalendar: s.settings.remindersCalendar ?? null,
    },
  };
}

export const TOOLS: ToolDef[] = [
  {
    name: 'orbitdesk_workspace_summary',
    description:
      'Return a high-level summary of the OrbitDesk workspace (mode, account count, open/review task counts, Classroom/Gmail source counts, drafts, automation and AI safety flags).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: ctx => buildSummary(ctx),
  },
  {
    name: 'orbitdesk_list_accounts',
    description:
      'List connected Google accounts (personal, work, education) with their selective per-app permissions (Gmail, Calendar, Classroom), background grant readiness, and sync health. Never returns credentials or tokens.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: ctx => {
      const s = ctx.getState();
      return {
        mode: ctx.mode,
        note:
          ctx.mode === 'export'
            ? 'Connection metadata is excluded from JSON exports by design; connect accounts inside OrbitDesk.'
            : 'Simulated sample accounts (no live Google grants).',
        accounts: s.accounts.map(summarizeAccount),
      };
    },
  },
  {
    name: 'orbitdesk_plan_connection',
    description:
      'Generate a least-privilege Google OAuth connection plan for adding a personal, work (Google Workspace), or education (Google Classroom) account with selective per-app permissions. Returns exact scopes and setup notes; never requests secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        email: { type: 'string', description: 'Google account email address to connect.' },
        accountType: {
          type: 'string',
          enum: ['personal', 'work', 'education', 'custom'],
          description: 'Optional preset role.',
        },
        gmail: { type: 'string', enum: ['off', 'read', 'read_send'] },
        calendar: { type: 'string', enum: ['off', 'list', 'read', 'read_write'] },
        classroom: { type: 'string', enum: ['off', 'read'] },
        tasks: { type: 'string', enum: ['off', 'read', 'read_write'] },
        drive: { type: 'string', enum: ['off', 'read'] },
        docs: { type: 'string', enum: ['off', 'read', 'read_write'] },
        sheets: { type: 'string', enum: ['off', 'read', 'read_write'] },
        contacts: { type: 'string', enum: ['off', 'read'] },
        slides: { type: 'string', enum: ['off', 'read'] },
        workflow: { type: 'string', enum: ['manual', 'agent'] },
      },
      required: ['email'],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const email = String(args.email ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AppError('INVALID_EMAIL', 'Provide a valid Google email address.');
      }
      const role = (args.accountType as string | undefined) ?? 'custom';
      const preset: AppPermissionSelection =
        role === 'personal'
          ? { gmail: 'read_send', calendar: 'read_write', classroom: 'off' }
          : role === 'work'
            ? { gmail: 'read', calendar: 'read', classroom: 'off' }
            : role === 'education'
              ? { gmail: 'read', calendar: 'off', classroom: 'read' }
              : { gmail: 'read', calendar: 'off', classroom: 'off' };
      const apps: AppPermissionSelection = {
        gmail: (args.gmail as GmailAccess | undefined) ?? preset.gmail,
        calendar: (args.calendar as CalendarAccess | undefined) ?? preset.calendar,
        classroom: (args.classroom as ClassroomAccess | undefined) ?? preset.classroom,
        ...(args.tasks !== undefined ? { tasks: args.tasks as TasksAccess } : {}),
        ...(args.drive !== undefined ? { drive: args.drive as DriveAccess } : {}),
        ...(args.docs !== undefined ? { docs: args.docs as DocsAccess } : {}),
        ...(args.sheets !== undefined ? { sheets: args.sheets as SheetsAccess } : {}),
        ...(args.contacts !== undefined ? { contacts: args.contacts as ContactsAccess } : {}),
        ...(args.slides !== undefined ? { slides: args.slides as SlidesAccess } : {}),
      };
      const capabilities = capabilitiesFromApps(apps);
      if (!capabilities.length) {
        throw new AppError('INVALID_CAPABILITY', 'Enable at least one Google Workspace app.');
      }
      const workflow = args.workflow === 'agent' ? 'agent' : 'manual';
      const owner = ctx.getState().app.owner.toLowerCase();
      const isSecondary = email !== owner;
      const scopes = scopesFor(capabilities);
      const notes: string[] = [
        'In Testing OAuth status, add this exact email under GCP Console → Google Auth platform → Audience → Test users first.',
      ];
      if (isSecondary) {
        notes.push(
          'Secondary account: copy OrbitDesk’s "Continue to Google" URL into a single-account Incognito/private window signed ONLY into this account to avoid Google’s multi-login redirect bug.'
        );
      }
      if (role === 'education' || /\.(edu|edu\.[a-z]{2}|ac\.[a-z]{2})$/i.test(email)) {
        notes.push(
          'Education/Workspace domain: if Google returns admin_policy_enforced or access_blocked, the institution admin must allowlist the OAuth client ID (no code workaround exists).'
        );
      }
      if (apps.classroom === 'read') {
        notes.push(
          'Google Classroom access is strictly read-only (personal task tracking). OrbitDesk never submits coursework or alters grades.'
        );
      }
      if (workflow === 'agent') {
        notes.push(
          'Background (scheduled) grants use the separate agent OAuth client and strictly reject any scope beyond your selection.'
        );
      }
      return {
        email,
        accountType: role,
        workflow,
        isSecondary,
        apps,
        capabilities,
        googleScopes: scopes,
        capabilityScopeMap: Object.fromEntries(capabilities.map(c => [c, GOOGLE_SCOPES[c]])),
        unsupportedAppsNote:
          'Microsoft/Outlook and WhatsApp are excluded by design. Meet is not implemented yet. Drive, Contacts, and Slides are strictly read-only.',
        setupNotes: notes,
      };
    },
  },
  {
    name: 'orbitdesk_list_tasks',
    description:
      'List OrbitDesk tasks with optional filtering by status, review queue, category, source kind (manual/gmail/classroom), or connected account ID.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'complete', 'dismissed', 'all'] },
        needsReview: { type: 'boolean' },
        category: {
          type: 'string',
          enum: ['assignment', 'book_return', 'exam', 'interview', 'meeting', 'other'],
        },
        kind: { type: 'string', enum: ['manual', 'gmail', 'classroom'] },
        connectionId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
      },
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const s = ctx.getState();
      const status = (args.status as string | undefined) ?? 'open';
      const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 50)));
      const tasks = s.tasks
        .filter(t => (status === 'all' ? true : t.status === status))
        .filter(t => (args.needsReview === true ? isReviewTask(t) : true))
        .filter(t => (args.category ? t.category === args.category : true))
        .filter(t => (args.kind ? t.kind === args.kind : true))
        .filter(t =>
          args.connectionId ? t.sourceRefs.some(r => r.connectionId === args.connectionId) : true
        )
        .slice(0, limit);
      return { mode: ctx.mode, count: tasks.length, tasks };
    },
  },
  {
    name: 'orbitdesk_get_task',
    description: 'Fetch a single task by ID along with its linked Gmail/Classroom source previews.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const s = ctx.getState();
      const task = s.tasks.find(t => t.id === args.id);
      if (!task) throw new AppError('NOT_FOUND', `Task not found: ${String(args.id)}`);
      const sources = task.sourceRefs
        .map(ref => s.sources.find(x => x.id === ref.id && x.connectionId === ref.connectionId))
        .filter(Boolean);
      return { mode: ctx.mode, task, sources };
    },
  },
  {
    name: 'orbitdesk_list_sources',
    description:
      'List imported Gmail messages and Google Classroom coursework across connected accounts. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['gmail', 'classroom'] },
        connectionId: { type: 'string' },
        query: { type: 'string', description: 'Optional case-insensitive title/body filter.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT },
      },
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const s = ctx.getState();
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 30)));
      const sources = s.sources
        .filter(x => (args.type ? x.type === args.type : true))
        .filter(x => (args.connectionId ? x.connectionId === args.connectionId : true))
        .filter(x => (!q ? true : (x.title + ' ' + x.text + ' ' + (x.sender ?? '')).toLowerCase().includes(q)))
        .slice(0, limit);
      return { mode: ctx.mode, count: sources.length, sources };
    },
  },
  {
    name: 'orbitdesk_list_calendars',
    description: 'List authorized Google Calendar destinations across connected accounts with writable flags.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: ctx => ({ mode: ctx.mode, calendars: ctx.getState().calendars }),
  },
  {
    name: 'orbitdesk_list_drafts',
    description:
      'List versioned Gmail reply drafts (including imported review lock status). OrbitDesk MCP never sends emails directly.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: ctx => ({ mode: ctx.mode, drafts: ctx.getState().drafts }),
  },
  {
    name: 'orbitdesk_list_routes',
    description: 'List priority-ordered calendar routing rules and category phrase rules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: ctx => {
      const s = ctx.getState();
      return { mode: ctx.mode, routes: s.routes, categoryRules: s.categoryRules ?? [] };
    },
  },
  {
    name: 'orbitdesk_list_activity',
    description: 'List recent secret-free workspace activity log entries (newest first).',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT } },
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit ?? 20)));
      const items = [...ctx.getState().activity].reverse().slice(0, limit);
      return { mode: ctx.mode, count: items.length, activity: items };
    },
  },
  {
    name: 'orbitdesk_preview_route',
    description: 'Dry-run evaluate a calendar routing rule without creating or modifying any calendar events.',
    inputSchema: {
      type: 'object',
      properties: {
        rule: { type: 'object', description: 'OrbitDesk RoutingRule object.' },
      },
      required: ['rule'],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const res = ctx.callRpc('route.preview', { rule: args.rule });
      if (!res.ok) throw new AppError(res.error.code, res.error.message);
      return { mode: ctx.mode, preview: res.value };
    },
  },
  {
    name: 'orbitdesk_create_task',
    description:
      'Create a manual task inside the OrbitDesk demo sandbox. Fails closed in read-only export snapshot mode.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        notes: { type: 'string' },
        dueDate: { type: 'string', description: 'Optional YYYY-MM-DD date-only official deadline.' },
        category: {
          type: 'string',
          enum: ['assignment', 'book_return', 'exam', 'interview', 'meeting', 'other'],
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const due =
        typeof args.dueDate === 'string' && args.dueDate
          ? { kind: 'date', date: args.dueDate }
          : { kind: 'unknown' };
      const res = ctx.callRpc('task.create', {
        title: String(args.title ?? ''),
        ...(typeof args.notes === 'string' ? { notes: args.notes } : {}),
        due,
        ...(args.category ? { category: args.category } : {}),
      });
      if (!res.ok) throw new AppError(res.error.code, res.error.message);
      return { mode: ctx.mode, created: res.value };
    },
  },
  {
    name: 'orbitdesk_create_reply_draft',
    description:
      'Create a versioned Gmail reply draft from an imported Gmail source (demo sandbox only; read-only in export snapshot mode). Never sends email — owner must review and confirm in OrbitDesk UI.',
    inputSchema: {
      type: 'object',
      properties: {
        connectionId: { type: 'string' },
        sourceId: { type: 'string' },
        userContent: { type: 'string', description: 'Explicit owner-supplied reply message content.' },
      },
      required: ['connectionId', 'sourceId', 'userContent'],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const res = ctx.callRpc('draft.create', {
        connectionId: String(args.connectionId ?? ''),
        sourceId: String(args.sourceId ?? ''),
        userContent: String(args.userContent ?? ''),
      });
      if (!res.ok) throw new AppError(res.error.code, res.error.message);
      return {
        mode: ctx.mode,
        draft: res.value,
        note: 'Draft saved only. Sending requires explicit exact-version owner confirmation in OrbitDesk UI.',
      };
    },
  },
];

const RESOURCES = [
  {
    uri: 'orbitdesk://workspace/summary',
    name: 'Workspace Summary',
    description: 'High-level OrbitDesk counts, mode, and safety flags.',
    mimeType: 'application/json',
  },
  {
    uri: 'orbitdesk://workspace/accounts',
    name: 'Connected Accounts & App Permissions',
    description: 'Per-account selective Gmail, Calendar, and Classroom permissions (no credentials).',
    mimeType: 'application/json',
  },
];

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export function handleMcpMessage(
  ctx: OrbitDeskMcpContext,
  rawMessage: unknown
): JsonRpcResponse | null {
  if (!rawMessage || typeof rawMessage !== 'object' || Array.isArray(rawMessage)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }
  const msg = rawMessage as Partial<JsonRpcRequest>;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC envelope' } };
  }
  // Notifications carry no id and expect no reply.
  if (msg.id === undefined) return null;
  const id = msg.id;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  switch (msg.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested)
        ? requested
        : SUPPORTED_PROTOCOLS[0];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: SERVER_INFO,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS.map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const tool = TOOLS.find(t => t.name === name);
      if (!tool) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
      }
      const args = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Record<string, unknown>) : {};
      try {
        return { jsonrpc: '2.0', id, result: okJson(tool.run(ctx, args)) };
      } catch (e) {
        const message = e instanceof AppError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : 'Tool execution failed';
        return { jsonrpc: '2.0', id, result: errText(message) };
      }
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
    case 'resources/read': {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      if (uri === 'orbitdesk://workspace/summary') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(buildSummary(ctx), null, 2) }],
          },
        };
      }
      if (uri === 'orbitdesk://workspace/accounts') {
        const accounts = ctx.getState().accounts.map(summarizeAccount);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ mode: ctx.mode, accounts }, null, 2) }],
          },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${uri}` } };
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

export function resolveContextFromArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): OrbitDeskMcpContext {
  const expIdx = argv.indexOf('--export');
  const exportFile = expIdx >= 0 && argv[expIdx + 1] ? argv[expIdx + 1] : env.ORBITDESK_EXPORT_FILE;
  if (exportFile && !argv.includes('--demo')) {
    return createExportContext(exportFile);
  }
  return createDemoContext();
}

export function startStdioServer(ctx: OrbitDeskMcpContext): void {
  process.stderr.write(`[orbitdesk-mcp] started mode=${ctx.mode} source="${ctx.sourceLabel}"\n`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const err: JsonRpcResponse = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
      process.stdout.write(JSON.stringify(err) + '\n');
      return;
    }
    const response = handleMcpMessage(ctx, parsed);
    if (response) process.stdout.write(JSON.stringify(response) + '\n');
  });
}

// Run when invoked directly as a CLI script (not when imported by unit tests).
const isDirect =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  (process.argv[1].endsWith('server.mjs') || process.argv[1].endsWith('server.ts'));

if (isDirect) {
  startStdioServer(resolveContextFromArgs(process.argv.slice(2)));
}
