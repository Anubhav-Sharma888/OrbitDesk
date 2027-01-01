// WorkEnvoy Live Remote MCP Tool Schemas & Definitions (40 allowlisted tools, zero email-send tools).
// Zero Node-only imports (pure Web Crypto + Fetch + URL — Workers-safe).

import {
 AppError,
 type Activity,
 type AiBillingTier,
 type AiProviderId,
 type AiUsage,
 type Capability,
 type Category,
 type Clock,
 type ConnectionView,
 type CalendarView,
 type Destination,
 type Due,
 type Ids,
 type ReplyDraft,
 type RouteDecision,
 type RoutingRule,
 type Settings,
 type SourceItem,
 type Task
} from '../../shared/contracts.js';
import { GOOGLE_SCOPES, scopesFor } from '../../accounts/oauth.js';
import { TaskService } from '../../tasks/task-service.js';
import { DraftService } from '../../conversations/drafts.js';
import { RoutingService, normalizeDecision } from '../../routing/rules.js';
import { dueTimes, managedEventId } from '../../routing/reconcile.js';
import { sourceKey } from '../../tasks/correlate.js';
import type { CalendarTime } from '../../providers/google-calendar.js';
import {
 AI_MODEL_PATTERN,
 PROVIDER_CATALOG,
 PROVIDER_IDS,
 isAiProviderId,
 isRetryableQuotaError,
 parseApiKeyPool,
 validateCustomBaseUrl,
 type AiMessage,
 type AiToolDefinition
} from '../../ai/provider.js';
import { EdgeD1Store, EdgeSecretVault, sha256Hex } from '../../edge/d1-store.js';
import { MAX_RAW_ATTACHMENT_BYTES } from '../../edge/attachments.js';
import {
 loadTenantAiKeyMap,
 scrubSecretList,
 type StoredTenantAiKeyRecord
} from '../../edge/ai-keys.js';
import { assertWithinWeeklySpendCap, recordAiUsageEvent } from '../../edge/ai-usage.js';
import { computeNextRoutineRunIso, listRoutines, saveRoutine } from '../../edge/routines.js';
import {
 appendSheetRowAsync,
 callUniversalAiAsync,
 completeGoogleTaskAsync,
 createDocAsync,
 createGmailDraftAsync,
 createGoogleTaskAsync,
 getDocTextAsync,
 getSheetValuesAsync,
 getSlidesTextAsync,
 listCalendarEventsLiveAsync,
 listCalendarsAsync,
 listClassroomLiveAsync,
 listGmailMessagesLiveAsync,
 listTaskListsAsync,
 listTasksAsync,
 patchCalendarEventLiveAsync,
 readGmailAttachmentAsync,
 readGmailMessageLiveAsync,
 readGmailThreadLiveAsync,
 searchContactsAsync,
 searchDriveFilesAsync,
 syncClassroomAsync,
 syncGmailAsync,
 upsertCalendarEventAsync
} from '../../edge/google-async.js';
import { getGoogleAccessToken, getMicrosoftAccessToken, getZohoAccessToken, type WorkEnvoyScope } from '../../edge/oauth21.js';
import {
 createZohoDraftAsync,
 listZohoMessagesLiveAsync,
 readZohoMessageLiveAsync
} from '../../edge/zoho-async.js';
import {
 createMicrosoftDraftAsync,
 listMicrosoftMessagesLiveAsync,
 readMicrosoftMessageLiveAsync
} from '../../edge/microsoft-async.js';
import { sanitizeUntrustedSnippet, sanitizeUntrustedText } from '../../edge/agent/helpers.js';
import type { EdgeEnv, TenantContext } from '../../edge/types.js';

export const MAX_LIMIT = 100;
export const MAX_AGENT_ROUNDS = 6;
export const CATEGORIES: readonly Category[] = ['assignment', 'book_return', 'exam', 'interview', 'meeting', 'other'];

import { syncTenantAsync } from '../../edge/sync.js';
export {
  AppError,
  GOOGLE_SCOPES,
  scopesFor,
  TaskService,
  DraftService,
  RoutingService,
  normalizeDecision,
  dueTimes,
  managedEventId,
  sourceKey,
  AI_MODEL_PATTERN,
  PROVIDER_CATALOG,
  PROVIDER_IDS,
  isAiProviderId,
  isRetryableQuotaError,
  parseApiKeyPool,
  validateCustomBaseUrl,
  EdgeD1Store,
  EdgeSecretVault,
  sha256Hex,
  MAX_RAW_ATTACHMENT_BYTES,
  loadTenantAiKeyMap,
  scrubSecretList,
  assertWithinWeeklySpendCap,
  recordAiUsageEvent,
  computeNextRoutineRunIso,
  listRoutines,
  saveRoutine,
  appendSheetRowAsync,
  callUniversalAiAsync,
  completeGoogleTaskAsync,
  createDocAsync,
  createGmailDraftAsync,
  createGoogleTaskAsync,
  getDocTextAsync,
  getSheetValuesAsync,
  getSlidesTextAsync,
  listCalendarEventsLiveAsync,
  listCalendarsAsync,
  listClassroomLiveAsync,
  listGmailMessagesLiveAsync,
  listTaskListsAsync,
  listTasksAsync,
  patchCalendarEventLiveAsync,
  readGmailAttachmentAsync,
  readGmailMessageLiveAsync,
  readGmailThreadLiveAsync,
  searchContactsAsync,
  searchDriveFilesAsync,
  syncClassroomAsync,
  syncGmailAsync,
  upsertCalendarEventAsync,
  getGoogleAccessToken,
  getMicrosoftAccessToken,
  getZohoAccessToken,
  createZohoDraftAsync,
  listZohoMessagesLiveAsync,
  readZohoMessageLiveAsync,
  createMicrosoftDraftAsync,
  listMicrosoftMessagesLiveAsync,
  readMicrosoftMessageLiveAsync,
  sanitizeUntrustedSnippet,
  sanitizeUntrustedText,
  syncTenantAsync,
};
export type {
  Activity,
  AiBillingTier,
  AiProviderId,
  AiUsage,
  Capability,
  Category,
  Clock,
  ConnectionView,
  CalendarView,
  Destination,
  Due,
  Ids,
  ReplyDraft,
  RouteDecision,
  RoutingRule,
  Settings,
  SourceItem,
  Task,
  CalendarTime,
  AiMessage,
  AiToolDefinition,
  StoredTenantAiKeyRecord,
  WorkEnvoyScope,
  EdgeEnv,
  TenantContext,
};

export function hasScope(tenant: TenantContext, required: WorkEnvoyScope): boolean {
 return tenant.scopes.includes(required);
}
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

export interface ToolContext {
 env: EdgeEnv;
 tenant: TenantContext;
 store: EdgeD1Store;
 clock: Clock;
 ids: Ids;
 baseUrl: string;
 fetchImpl?: typeof fetch;
 nowMs: number;
}

export interface RemoteToolDef {
 name: string;
 scope: WorkEnvoyScope;
 description: string;
 inputSchema: Record<string, unknown>;
 run(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown> | unknown;
}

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
 const gmail: GmailAccess =
  set.has('mail.read') && set.has('mail.send') ? 'read_send' : set.has('mail.read') ? 'read' : 'off';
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
  ...(slides !== 'off' ? { slides } : {})
 };
}

export async function resolveAuthorizedGrant(
 ctx: ToolContext,
 connectionIdArg: unknown,
 requiredAnyOf: Capability[]
): Promise<{ connectionId: string; accessToken: string; email: string }> {
 let connectionId = typeof connectionIdArg === 'string' && connectionIdArg.trim() ? connectionIdArg.trim() : '';
 if (!connectionId) {
  const active = ctx.store
   .list<ConnectionView>('edge_connections')
   .map(r => r.data)
   .filter(c => c.status === 'active' && !c.paused);
  const matching = active.find(c => c.capabilities.some(cap => requiredAnyOf.includes(cap)));
  if (!matching) {
   throw new AppError(
    'CAPABILITY_REQUIRED',
    `Connect or re-authorize a Google account with ${requiredAnyOf.join(' or ')} permission first.`
   );
  }
  connectionId = matching.id;
 }
 const { accessToken, grant } = await getGoogleAccessToken(ctx.env, ctx.tenant.tenantId, connectionId, {
  fetchImpl: ctx.fetchImpl,
  now: () => ctx.nowMs
 });
 if (!grant.capabilities.some(cap => requiredAnyOf.includes(cap))) {
  throw new AppError(
   'CAPABILITY_REQUIRED',
   `This Google connection is missing required permission: ${requiredAnyOf.join(' or ')}.`
  );
 }
 return { connectionId, accessToken, email: grant.email };
}

export function resolveTargetConnections(
 ctx: ToolContext,
 connectionIdArg: unknown,
 connectionIdsArg: unknown,
 requiredAnyOf: Capability[]
): ConnectionView[] {
 const active = ctx.store
  .list<ConnectionView>('edge_connections')
  .map(r => r.data)
  .filter(c => c.status === 'active' && !c.paused);
 const requestedIds: string[] = [];
 if (typeof connectionIdArg === 'string' && connectionIdArg.trim()) {
  requestedIds.push(connectionIdArg.trim());
 } else if (Array.isArray(connectionIdsArg)) {
  for (const v of connectionIdsArg) {
   if (typeof v === 'string' && v.trim()) requestedIds.push(v.trim());
  }
 }
 const uniqueRequested = [...new Set(requestedIds)];
 if (uniqueRequested.length > 0) {
  const byId = new Map(active.map(c => [c.id, c]));
  const matched: ConnectionView[] = [];
  for (const id of uniqueRequested) {
   const found = byId.get(id);
   if (!found) {
    throw new AppError('NO_CONNECTION', `Connection "${id}" is not active for this tenant.`);
   }
   if (!found.capabilities.some(cap => requiredAnyOf.includes(cap))) {
    throw new AppError(
     'CAPABILITY_REQUIRED',
     `Connection "${id}" is missing required permission: ${requiredAnyOf.join(' or ')}.`
    );
   }
   matched.push(found);
  }
  return matched;
 }
 const matching = active.filter(c => c.capabilities.some(cap => requiredAnyOf.includes(cap)));
 if (matching.length === 0) {
  throw new AppError(
   'CAPABILITY_REQUIRED',
   `Connect or re-authorize a Google account with ${requiredAnyOf.join(' or ')} permission first.`
  );
 }
 return matching;
}

export function normalizeCalendarTimeInput(raw: unknown, defaultTimeZone: string): CalendarTime | undefined {
 if (typeof raw === 'string') {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
   ? { date: trimmed }
   : { dateTime: trimmed, timeZone: defaultTimeZone };
 }
 if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
  const obj = raw as Record<string, unknown>;
  const out: CalendarTime = {};
  if (typeof obj.date === 'string' && obj.date.trim()) out.date = obj.date.trim();
  if (typeof obj.dateTime === 'string' && obj.dateTime.trim()) out.dateTime = obj.dateTime.trim();
  if (typeof obj.timeZone === 'string' && obj.timeZone.trim()) out.timeZone = obj.timeZone.trim();
  if (out.dateTime && !out.timeZone) out.timeZone = defaultTimeZone;
  if (out.date || out.dateTime) return out;
 }
 return undefined;
}

export function isServerEnvAiAllowed(env: EdgeEnv, tenantEmail?: string): boolean {
 if (env.WORKENVOY_MODE !== 'beta_multi_tenant') return true;
 if (!tenantEmail) return true;
 const owner = typeof env.OWNER_EMAIL === 'string' ? env.OWNER_EMAIL.trim().toLowerCase() : '';
 if (!owner) return false;
 return tenantEmail.trim().toLowerCase() === owner;
}

export function classifyAiErrorStatus(err: unknown): '429' | '503' | 'error' {
 if (err instanceof AppError) {
  if (err.code === 'AI_RATE_LIMITED' || /\bHTTP 429\b/i.test(err.message)) return '429';
  if (err.code === 'AI_UNAVAILABLE' && /\bHTTP 503\b/i.test(err.message)) return '503';
 }
 return 'error';
}

export function sumAiUsage(a: AiUsage | undefined, b: AiUsage | undefined): AiUsage | undefined {
 if (!b) return a;
 const bPrompt = Math.max(0, Math.floor(Number.isFinite(b.promptTokens) ? b.promptTokens : 0));
 const bCompletion = Math.max(0, Math.floor(Number.isFinite(b.completionTokens) ? b.completionTokens : 0));
 const bTotal = Math.max(0, Math.floor(Number.isFinite(b.totalTokens) ? b.totalTokens : 0));
 const bThoughts =
  b.thoughtsTokens !== undefined && Number.isFinite(b.thoughtsTokens)
   ? Math.max(0, Math.floor(b.thoughtsTokens))
   : undefined;
 if (!a) {
  return {
   promptTokens: bPrompt,
   completionTokens: bCompletion,
   totalTokens: bTotal,
   ...(bThoughts !== undefined ? { thoughtsTokens: bThoughts } : {})
  };
 }
 const hasThoughts = a.thoughtsTokens !== undefined || bThoughts !== undefined;
 return {
  promptTokens: a.promptTokens + bPrompt,
  completionTokens: a.completionTokens + bCompletion,
  totalTokens: a.totalTokens + bTotal,
  ...(hasThoughts ? { thoughtsTokens: (a.thoughtsTokens ?? 0) + (bThoughts ?? 0) } : {})
 };
}

export function collectScrubSecrets(
 env: EdgeEnv,
 tenantAiKeys?: Partial<Record<AiProviderId, StoredTenantAiKeyRecord>>
): Set<string> {
 const secrets = new Set<string>();
 if (typeof env.GOOGLE_CLIENT_SECRET === 'string' && env.GOOGLE_CLIENT_SECRET.length >= 6) {
  secrets.add(env.GOOGLE_CLIENT_SECRET);
 }
 if (typeof env.WORKENVOY_MASTER_KEY === 'string' && env.WORKENVOY_MASTER_KEY.length >= 6) {
  secrets.add(env.WORKENVOY_MASTER_KEY);
 }
 const envMap = env as unknown as Record<string, unknown>;
 const getEnv = (k: string): string | undefined =>
  typeof envMap[k] === 'string' && (envMap[k] as string).trim() ? (envMap[k] as string).trim() : undefined;
 for (const id of PROVIDER_IDS) {
  const meta = PROVIDER_CATALOG[id];
  const prefix = id === 'custom' ? 'AI' : id.toUpperCase();
  const rawList = parseApiKeyPool(
   id === 'custom' ? getEnv('AI_API_KEY') : getEnv(meta.keyProperty),
   id === 'custom' ? getEnv('AI_API_KEYS') : getEnv(`${prefix}_API_KEYS`),
   [getEnv(`${prefix}_API_KEY_2`), getEnv(`${prefix}_API_KEY_3`)]
  );
  for (const k of rawList) secrets.add(k);
  const vk = tenantAiKeys?.[id]?.apiKeys;
  if (vk) {
   for (const k of vk) secrets.add(k);
  }
 }
 return secrets;
}

export function readSettings(store: EdgeD1Store): Settings {
 const data = store.get<Partial<Settings>>('settings', 'owner')?.data ?? {};
 const rc = data.remindersCalendar;
 const remindersCalendar =
  rc && typeof rc.connectionId === 'string' && rc.connectionId && typeof rc.calendarId === 'string' && rc.calendarId
   ? { connectionId: rc.connectionId, calendarId: rc.calendarId }
   : null;
 return {
  timeZone: typeof data.timeZone === 'string' && data.timeZone ? data.timeZone : 'Asia/Kolkata',
  automationEnabled: data.automationEnabled === true,
  aiEnabled: data.aiEnabled === true,
  aiConsent: data.aiConsent === true,
  accountDefaults: data.accountDefaults && typeof data.accountDefaults === 'object' ? data.accountDefaults : {},
  retentionDays:
   typeof data.retentionDays === 'number' && Number.isFinite(data.retentionDays) ? data.retentionDays : 90,
  ...(remindersCalendar ? { remindersCalendar } : {}),
  ...(isAiProviderId(data.aiProvider) ? { aiProvider: data.aiProvider } : {}),
  ...(typeof data.aiModel === 'string' && AI_MODEL_PATTERN.test(data.aiModel) ? { aiModel: data.aiModel } : {}),
  ...(data.aiBillingTier === 'free' || data.aiBillingTier === 'byok_payg'
   ? { aiBillingTier: data.aiBillingTier }
   : {}),
  ...(typeof data.aiAutoExtract === 'boolean' ? { aiAutoExtract: data.aiAutoExtract } : {})
 };
}

export function writeActivity(store: EdgeD1Store, clock: Clock, ids: Ids, entry: Omit<Activity, 'id' | 'at'>): void {
 store.put('activity', ids.next(), { ...entry, at: clock.iso() }, null);
}

export function isReviewTask(t: Task): boolean {
 return (
  t.status === 'open' &&
  (Boolean(t.importedUnreviewed) ||
   t.confidence === 'review' ||
   t.officialDue.kind === 'unknown' ||
   !t.category ||
   t.category === 'other')
 );
}

export function parseDue(value: unknown): Due | undefined {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
 const v = value as Record<string, unknown>;
 if (v.kind === 'unknown') return { kind: 'unknown' };
 if (v.kind === 'date' && typeof v.date === 'string') return { kind: 'date', date: v.date };
 if (v.kind === 'instant' && typeof v.at === 'string' && typeof v.zone === 'string') {
  return { kind: 'instant', at: v.at, zone: v.zone };
 }
 return undefined;
}

export function asCategory(value: unknown): Category | undefined {
 return typeof value === 'string' && (CATEGORIES as readonly string[]).includes(value)
  ? (value as Category)
  : undefined;
}

export function buildSummary(ctx: ToolContext) {
 const tasks = new TaskService(ctx.store, ctx.clock, ctx.ids).list();
 const open = tasks.filter(t => t.status === 'open');
 const review = open.filter(isReviewTask);
 const sources = ctx.store.list<SourceItem>('sources').map(r => r.data);
 const calendars = ctx.store.list<CalendarView>('calendars').map(r => r.data);
 const drafts = ctx.store.list<ReplyDraft>('drafts').map(r => r.data);
 const routes = ctx.store.list<RoutingRule>('routes').map(r => r.data);
 const accounts = ctx.store.list<ConnectionView>('edge_connections').map(r => r.data);
 const settings = readSettings(ctx.store);
 return {
  mode: ctx.env.WORKENVOY_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted',
  tenant: { email: ctx.tenant.email, scopes: ctx.tenant.scopes },
  counts: {
   accounts: accounts.length,
   calendars: calendars.length,
   writableCalendars: calendars.filter(c => c.writable && ['owner', 'writer'].includes(c.accessRole)).length,
   openTasks: open.length,
   needsReview: review.length,
   completedTasks: tasks.filter(t => t.status === 'complete').length,
   dismissedTasks: tasks.filter(t => t.status === 'dismissed').length,
   drafts: drafts.filter(d => d.status === 'draft').length,
   gmailSources: sources.filter(x => x.type === 'gmail').length,
   classroomSources: sources.filter(x => x.type === 'classroom').length,
   routingRules: routes.length
  },
  settings: {
   timeZone: settings.timeZone,
   automationEnabled: settings.automationEnabled,
   aiEnabled: settings.aiEnabled,
   aiConsent: settings.aiConsent,
   aiProvider: settings.aiProvider ?? 'gemini',
   aiModel: settings.aiModel ?? ctx.env.GEMINI_MODEL ?? PROVIDER_CATALOG[settings.aiProvider ?? 'gemini'].defaultModel,
   aiAutoExtract: settings.aiAutoExtract === true,
   remindersCalendar: settings.remindersCalendar ?? null
  },
  safety: {
   classroomReadOnly: true,
   emailSendRequiresHumanApproval: true,
   writableCalendarsOnly: true
  }
 };
}

