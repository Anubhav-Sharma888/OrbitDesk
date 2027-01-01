export type Capability = 'mail.read'|'mail.send'|'calendar.list'|'calendar.read'|'calendar.write'|'classroom.read'|'tasks.read'|'tasks.write'|'drive.read'|'docs.read'|'docs.write'|'sheets.read'|'sheets.write'|'contacts.read'|'slides.read';
export type Category = 'assignment'|'book_return'|'exam'|'interview'|'meeting'|'other';
export type Due = {kind:'unknown'}|{kind:'date';date:string}|{kind:'instant';at:string;zone:string};
export type Destination = {connectionId:string;calendarId:string};
export type RouteDecision = {mode:'automatic'|'review'|'ignore';destinations:Destination[]};
export interface SourceRef {connectionId:string;type:'gmail'|'classroom';id:string;courseId?:string;courseworkId?:string;url?:string}
export interface LinkedCalendarEvent {connectionId:string;calendarId:string;eventId:string;summary?:string}
export interface CategoryRule {id:string;category:Category;phrase:string;createdAt:string}
export interface Task {id:string;version:number;title:string;notes:string;status:'open'|'complete'|'dismissed';kind:'manual'|'gmail'|'classroom';officialDue:Due;plannedDue?:Due;sourceRefs:SourceRef[];confidence:'clear'|'review';category?:Category;flagReason?:string;lastChange?:string;linkedEvent?:LinkedCalendarEvent;override?:RouteDecision;importedUnreviewed?:boolean;createdAt:string;updatedAt:string}
export interface Conversation {id:string;title:string;version:number;createdAt:string;updatedAt:string;allowedConnectionIds?:string[]}
export type AiProviderId = 'gemini'|'openai'|'anthropic'|'groq'|'openrouter'|'deepseek'|'mistral'|'xai'|'together'|'fireworks'|'custom';
export type AiBillingTier = 'free'|'byok_payg';
export interface AiProviderStatusItem {id:AiProviderId;label:string;defaultModel:string;models:string[];keyProperty:string;configured:boolean;supportsFreeTier:boolean;requiresBaseUrl?:boolean}
export interface AiKeyPoolEntryMeta {provider:AiProviderId;configured:boolean;keyCount:number;tier:AiBillingTier;model?:string;fallbackModels?:string[];baseUrlConfigured:boolean;source:'user_vault'|'server_env'|'none';freePlanConfirmed:boolean;paygConfirmed:boolean;updatedAt?:string}
export interface AiStatus {provider:AiProviderId;model:string;tier:AiBillingTier;configured:boolean;freePlanConfirmed:boolean;paygConfirmed:boolean;availableModels:string[];configuredProviders:AiProviderId[];managedPaygAvailable:false;providers?:AiProviderStatusItem[];customBaseUrlConfigured?:boolean}
export type RoutineFrequency = 'once'|'hourly'|'daily'|'weekdays'|'weekly'|'monthly';
export interface RoutineRunHistoryEntry {runAt:string;status:'ok'|'error';summary:string;conversationId?:string}
export interface ScheduledRoutine {id:string;version:number;title:string;prompt:string;enabled:boolean;frequency:RoutineFrequency;timeOfDay:string;dayOfWeek?:number;intervalHours?:number;runDate?:string;dayOfMonth?:number;allowCalendarWrite?:boolean;timeZone:string;allowedConnectionIds?:string[];conversationId?:string;lastRunAt?:string;lastRunDateKey?:string;lastRunStatus?:'success'|'error'|'skipped';lastRunSummary?:string;runHistory?:RoutineRunHistoryEntry[];nextRunAt?:string;createdAt:string;updatedAt:string}
export interface AgentToolTrace {id:string;tool:string;args:Record<string,unknown>;summary:string;status:'ok'|'error'|'needs_confirmation'}
export type AgentPendingAction =
 | {kind:'confirm_send_draft';draftId:string;to:string[];subject:string;bodyPreview:string;version:number;gmailDraftId?:string;gmailDraftUrl?:string}
 | {kind:'confirm_agent_action';id:string;tool:string;title:string;summary:string;args:Record<string,unknown>;status:'pending'|'executed'|'dismissed'|'failed';allowCalendarWriteRequested?:boolean;resultSummary?:string}
 | {kind:'calendar_event_saved';connectionId:string;calendarId:string;calendarSummary:string;eventId:string;summary:string;start:string;end:string;timeZone:string;action:'created'|'updated';htmlLink?:string}
 | {kind:'classroom_turn_in_link';connectionId:string;courseName:string;title:string;submissionState:'NEW'|'CREATED'|'RECLAIMED_BY_STUDENT';late?:boolean;dueText?:string;url:string};
export type AiCurrency = 'INR'|'USD';
export interface AiUsage {promptTokens:number;completionTokens:number;totalTokens:number;thoughtsTokens?:number}
export interface AiUsageBudget {dailyRequestLimit:number;monthlyTokenLimit:number;contextWindowOverride?:number;currency?:AiCurrency;inrPerUsd?:number;weeklySpendCapEnabled?:boolean;weeklySpendCapAmount?:number}
export interface AiSpendAlert {id:string;milestoneUsd:number;spendUsd:number;currency:AiCurrency;inrPerUsd:number;weekKey:string;createdAt:string;dismissed?:boolean}
export interface AiProviderUsageRow {provider:string;model:string;tier:AiBillingTier;requestsToday:number;tokensToday:number;requestsMonth:number;tokensMonth:number;promptTokensMonth:number;completionTokensMonth:number;thoughtsTokensMonth:number;errors429Today:number;errors503Today:number}
export interface AiUsageSummary {dateKey:string;monthKey:string;activeProvider:string;activeModel:string;activeTier:AiBillingTier;contextWindowLimit:number;lastTurnTokens:number;lastPromptTokens:number;lastCompletionTokens:number;requestsToday:number;tokensToday:number;requestsMonth:number;tokensMonth:number;dailyRequestLimit:number;monthlyTokenLimit:number;dailyRequestPct:number;monthlyTokenPct:number;contextPct:number;budget:AiUsageBudget;providers:AiProviderUsageRow[];note:string;currency:AiCurrency;inrPerUsd:number;weekKey:string;weekStartIso:string;weekResetLabel:string;weeklySpendUsd:number;weeklyCapEnabled:boolean;weeklyCapAmount:number|null;weeklyCapUsd:number|null;weeklyRemainingUsd:number|null;weeklySpendPct:number;weeklyCapReached:boolean;nextMilestoneUsd:number;notifiedMilestonesUsd:number[];activeSpendAlerts:AiSpendAlert[]}
export interface AgentMeta {provider:string;model:string;mode:'live'|'demo';usage?:AiUsage}
export interface ChatMessage {id:string;conversationId:string;role:'user'|'assistant';text:string;version:number;createdAt:string;toolTraces?:AgentToolTrace[];pendingActions?:AgentPendingAction[];agentMeta?:AgentMeta}
export interface ReplyDraft {id:string;version:number;connectionId:string;sourceId:string;threadId:string;messageId:string;references:string;subject:string;to:string[];body:string;userContent:string;status:'draft'|'authorized'|'pending'|'sent'|'unknown'|'failed';rephrased:boolean;draftMode?:'curate'|'exact';importedUnreviewed?:boolean;gmailDraftId?:string;gmailDraftUrl?:string;createdAt:string;updatedAt:string}
export interface RoutingRule {id:string;version:number;label:string;sourceConnectionIds:string[];priority:number;enabled:boolean;conditions:{sender?:string;courseId?:string;keyword?:string};decision:RouteDecision}
export interface ConnectionView {id:string;email:string;label:string;status:'active'|'reconnect'|'blocked'|'disconnected';capabilities:Capability[];paused:boolean;provider?:'google'|'zoho'|'microsoft';backgroundReady?:boolean;backgroundCapabilities?:Capability[];lastSync?:string;error?:string;freshnessWarning?:string}
export interface CalendarView {connectionId:string;id:string;summary:string;accessRole:string;writable:boolean}
export interface SourceItem {connectionId:string;id:string;type:'gmail'|'classroom';title:string;text:string;receivedAt:string;updatedAt:string;url?:string;sender?:string;threadId?:string;rfcMessageId?:string;references?:string;courseId?:string;courseworkId?:string;officialDue?:Due;submissionState?:string}
export interface Activity {id:string;at:string;kind:string;message:string;status:'success'|'pending'|'blocked'|'warning'|'unknown'|'error'}
export interface MemoryProfile {scope:string;label?:string;identity:string;writingVoice:string;keyPeople:string[];activeProjects:string[];preferences:string[];notes:string;source:'manual'|'auto'|'mixed';updatedAt:string}
export interface MemoryFact {id:string;scope:string;fact:string;tags:string[];source:'chat'|'draft_edit'|'manual';createdAt:string;updatedAt:string}
export interface MemoryState {enabled:boolean;profiles:MemoryProfile[];facts:MemoryFact[]}
export interface Settings {timeZone:string;automationEnabled:boolean;aiEnabled:boolean;aiConsent:boolean;accountDefaults:Record<string,RouteDecision>;retentionDays:number;remindersCalendar?:Destination|null;aiProvider?:AiProviderId;aiModel?:string;aiBillingTier?:AiBillingTier;aiAutoExtract?:boolean;strictQuarantineReader?:boolean;memoryEnabled?:boolean}
export interface UiState {app:{mode:'demo'|'live';owner:string;storageReady:boolean;aiConfigured:boolean;setupRequired:string[];ai?:AiStatus};settings:Settings;accounts:ConnectionView[];calendars:CalendarView[];tasks:Task[];conversations:Conversation[];messages:ChatMessage[];drafts:ReplyDraft[];routes:RoutingRule[];activity:Activity[];sources:SourceItem[];categoryRules?:CategoryRule[];routines?:ScheduledRoutine[];aiKeyMeta?:AiKeyPoolEntryMeta[];aiUsage?:AiUsageSummary;memory?:MemoryState}
export interface Command {type:string;requestId:string;payload:Record<string,unknown>}
export type RpcResponse = {ok:true;state:UiState;value?:unknown}|{ok:false;error:{code:string;message:string};state?:UiState};
export interface RecordRow<T=unknown> {kind:string;id:string;version:number;updatedAt:string;data:T}
export interface RecordStore {get<T=unknown>(kind:string,id:string):RecordRow<T>|null;list<T=unknown>(kind:string):RecordRow<T>[];put<T>(kind:string,id:string,data:T,expectedVersion:number|null):RecordRow<T>;remove(kind:string,id:string,expectedVersion:number):void;atomic<T>(work:()=>T):T}
export interface Clock {now():number;iso():string}
export interface Ids {next():string;hash(value:string):string}
export interface SecretStore {get(key:string):string|null;set(key:string,value:string):void;remove(key:string):void;keys(prefix:string):string[];atomic<T>(work:()=>T):T}
export interface HttpRequest {url:string;method:'GET'|'POST'|'PATCH'|'DELETE';headers:Record<string,string>;body?:string;followRedirects:false}
export interface HttpResponse {status:number;json:unknown;headers?:Record<string,string>}
export interface HttpPort {fetch(request:HttpRequest):HttpResponse}
export interface Codec {encodeBase64Url(value:string):string;decodeBase64Url(value:string):string;encodeBase64(value:string):string}
export class AppError extends Error {constructor(public code:string,message:string,public retryAfterSeconds?:number){super(message);this.name='AppError'}}
