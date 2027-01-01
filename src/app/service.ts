import {z} from 'zod';
import {AppError,type Activity,type AiBillingTier,type AiProviderId,type AiStatus,type CalendarView,type ChatMessage,type Clock,type Codec,type ConnectionView,type Due,type HttpPort,type Ids,type RecordStore,type ReplyDraft,type RpcResponse,type Settings,type SourceItem,type Task,type UiState,type Destination,type RouteDecision,type Category} from '../shared/contracts.js';
import {TaskService} from '../tasks/task-service.js';
import {ConversationService} from '../conversations/conversations.js';
import {DraftService} from '../conversations/drafts.js';
import {ReplyService,type ReplySendPort} from '../replies/send.js';
import {RoutingService,decideRoute,normalizeDecision} from '../routing/rules.js';
import {CalendarReconciler} from '../routing/reconcile.js';
import {SyncScheduler,type SyncPort,type SyncRound} from '../sync/scheduler.js';
import {ExportService} from '../storage/exports.js';
import type {GroqConfiguration} from '../ai/groq.js';
import {AI_MODEL_PATTERN,PROVIDER_CATALOG,PROVIDER_IDS,createAiProvider,isAiProviderId,validateAiConfig,type AiProvider,type AiProviderConfig} from '../ai/provider.js';
import {DEFAULT_GEMINI_MODEL} from '../ai/gemini.js';
import {WorkEnvoyAgent,extractActionableItems,scrubSecrets,type AgentRunResult} from '../ai/agent.js';
import {AiProposalService} from '../ai/proposals.js';
import {sourceKey} from '../tasks/correlate.js';
import {addMemoryFact,buildMemoryState,clearAllMemory,clearMemoryProfile,deleteMemoryFact,mergeAutoProfilePatch,normalizeMemoryScope,recordDraftRefinePreference,saveMemoryProfile,type DraftRefineStyle} from '../shared/memory.js';
import type {OAuthBroker} from '../accounts/oauth.js';
import type {CalendarPort} from '../providers/google-calendar.js';

// Central application service. The only trusted actor is the owner derived
// server-side (entrypoints pass the requireOwner() result); command payloads
// can never supply identity or instruction authority. Every state-changing
// command executes inside one RecordStore.atomic so request dedup, version
// checks and the activity row commit or roll back together — except
// draft.send, whose pending write must be durable BEFORE the Gmail call
// (operations.md), so ReplyService manages its own atomic boundaries.

export interface AppServiceDeps {
 owner:string;
 store:RecordStore;
 clock:Clock;
 ids:Ids;
 codec:Codec;
 http:HttpPort;
 broker?:OAuthBroker; // account connections; omitted => account commands fail closed
 sendPort?:ReplySendPort; // Gmail send port; omitted => draft.send fails closed with no pending write
 syncPort?:SyncPort; // bounded import pages; omitted => sync commands fail closed
 calendars?:Pick<CalendarPort,'listCalendars'>; // calendar list port for preview verification and cache refresh; the reconcile stage additionally requires a full writable port (writableCalendarPort guard)
 aiConfig?:(settings:Settings)=>GroqConfiguration|AiProviderConfig|null; // derives Groq or multi-provider AI config (keys stay in restricted Script Properties, never Sheets)
 aiProviderConfig?:(settings:Settings)=>AiProviderConfig|null; // explicit multi-provider BYOK AI config selector
 aiStatus?:(settings:Settings)=>AiStatus; // non-secret AI provider readiness projection (booleans & model names only)
 agentRunner?:(input:{conversationId:string;text:string;requestId:string;settings:Settings;history:ChatMessage[]})=>AgentRunResult; // optional local agent runner (e.g. demo simulation)
 setupChecks?:()=>string[]; // readiness seam (credentials, storage probe); a nonempty result sets app.setupRequired and app.storageReady=false
 mode?:'live'|'demo';
}

type ActivityDraft=Omit<Activity,'id'|'at'>;
interface Outcome {value?:unknown;activity?:ActivityDraft}
type Actor={kind:string;email:string};
// Structural mirror of the scheduler's 'sync_accounts' record (not exported by
// src/sync/scheduler.ts). lastSuccessAt exists only after a fully completed
// page; failures add nextAttemptAt/error while preserving lastSuccessAt.
interface SyncHealthRecord {checkpoint?:unknown;lastSuccessAt?:string;lastGmailSuccessAt?:string;gmailSkipped?:boolean;lastAttemptAt?:string;nextAttemptAt?:number;failures?:number;error?:string}

const requestIdPattern=/^[-A-Za-z0-9_:.]{1,128}$/;
const idPattern=/^[-A-Za-z0-9_:.]{1,300}$/;
const requestId=z.string().regex(requestIdPattern);
const recordId=z.string().regex(idPattern);
const due=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('unknown')}).strict(),
 z.object({kind:z.literal('date'),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).strict(),
 z.object({kind:z.literal('instant'),at:z.string().min(1).max(40),zone:z.string().min(1).max(100)}).strict()
]);
const destinationSchema=z.object({connectionId:z.string().min(1).max(150),calendarId:z.string().min(1).max(1024)}).strict();
const categorySchema=z.enum(['assignment','book_return','exam','interview','meeting','other']);
const linkedEventSchema=z.object({connectionId:z.string().min(1).max(150),calendarId:z.string().min(1).max(1024),eventId:z.string().min(1).max(1024),summary:z.string().max(300).optional()}).strict();
const decision=z.object({mode:z.enum(['automatic','review','ignore']),destinations:z.array(destinationSchema).max(9)}).strict();
const rule=z.object({
 id:recordId.or(z.literal('')).optional(),
 version:z.number().int().optional(),
 label:z.string().max(200),
 sourceConnectionIds:z.array(z.string().max(150)).max(9),
 priority:z.number(),
 enabled:z.boolean(),
 conditions:z.object({sender:z.string().max(500).optional(),courseId:z.string().max(300).optional(),keyword:z.string().max(500).optional()}).strict(),
 decision
}).strict();
const aiModelPattern=AI_MODEL_PATTERN;
const aiProviderSchema=z.enum([...PROVIDER_IDS] as [AiProviderId,...AiProviderId[]]);
const settings=z.object({
 timeZone:z.string().min(1).max(100),
 automationEnabled:z.boolean(),
 aiEnabled:z.boolean(),
 aiConsent:z.boolean(),
 accountDefaults:z.record(z.string().max(150),decision),
 retentionDays:z.number().int().min(1).max(3650),
 remindersCalendar:destinationSchema.nullable().optional(),
 aiProvider:aiProviderSchema.optional(),
 aiModel:z.string().regex(aiModelPattern).optional(),
 aiBillingTier:z.enum(['free','byok_payg']).optional(),
 aiAutoExtract:z.boolean().optional(),
 memoryEnabled:z.boolean().optional()
}).strict();
const envelope=z.object({type:z.string().max(60),requestId,payload:z.record(z.string(),z.unknown())}).strict();
const commandSchemas:Record<string,z.ZodType>={
 'state.get':z.object({}).strict(),
 'sync.now':z.object({}).strict(),
 'task.create':z.object({title:z.string().max(500),notes:z.string().max(12000).optional(),due:due.optional(),plannedDue:due.optional(),category:categorySchema.optional()}).strict(),
 'task.update':z.object({id:recordId,version:z.number().int().positive(),patch:z.object({title:z.string().optional(),notes:z.string().optional(),officialDue:due.optional(),override:decision.nullable().optional(),plannedDue:z.union([due,z.null()]).optional(),category:categorySchema.optional(),linkedEvent:linkedEventSchema.nullable().optional()}).strict()}).strict(),
 'task.complete':z.object({id:recordId,version:z.number().int().positive()}).strict(),
 'task.dismiss':z.object({id:recordId,version:z.number().int().positive()}).strict(),
 'task.restore':z.object({id:recordId,version:z.number().int().positive()}).strict(),
 'conversation.create':z.object({title:z.string().max(200)}).strict(),
 'message.append':z.object({conversationId:recordId,text:z.string().max(12000)}).strict(),
 'agent.run':z.object({conversationId:recordId,text:z.string().min(1).max(12000)}).strict(),
 'draft.create':z.object({sourceId:recordId,connectionId:recordId,userContent:z.string().max(16000)}).strict(),
 'draft.save':z.object({id:recordId,version:z.number().int().positive(),to:z.array(z.string().max(254)).min(1).max(10),body:z.string().max(16000),userContent:z.string().max(16000)}).strict(),
 'draft.send':z.object({id:recordId,version:z.number().int().positive(),instruction:z.string().max(40)}).strict(),
 'draft.rephrase':z.object({id:recordId,version:z.number().int().positive(),tone:z.enum(['clear','friendly','formal']).optional()}).strict(),
 'account.connect':z.object({capabilities:z.array(z.enum(['mail.read','mail.send','calendar.list','calendar.read','calendar.write','classroom.read','tasks.read','tasks.write','drive.read','docs.read','docs.write','sheets.read','sheets.write','contacts.read','slides.read'])).min(1).max(15),email:z.string().max(254).optional(),workflow:z.enum(['manual','agent']).optional()}).strict(),
 'account.pause':z.object({id:recordId,paused:z.boolean()}).strict(),
 'account.disconnect':z.object({id:recordId}).strict(),
 'route.save':z.object({rule,version:z.number().int().min(0).optional()}).strict(),
 'route.preview':z.object({rule}).strict(),
 'settings.save':z.object({settings}).strict(),
 'task.addToCalendar':z.object({id:recordId,destination:z.object({connectionId:z.string().min(1).max(150),calendarId:z.string().min(1).max(1024)}).strict()}).strict(),
 'category.train':z.object({phrase:z.string().min(2).max(100),category:z.enum(['assignment','book_return','exam','interview','meeting','other'])}).strict(),
 'export.create':z.object({}).strict(),
 'import.preview':z.object({bundle:z.unknown()}).strict(),
 'import.apply':z.object({previewId:recordId}).strict(),
 'memory.toggle':z.object({enabled:z.boolean()}).strict(),
 'memory.profile.save':z.object({scope:z.string().max(150),profile:z.record(z.string(),z.unknown()).optional(),label:z.string().max(120).optional(),identity:z.string().max(600).optional(),writingVoice:z.string().max(600).optional(),keyPeople:z.union([z.array(z.string().max(200)).max(20),z.string().max(2000)]).optional(),activeProjects:z.union([z.array(z.string().max(200)).max(20),z.string().max(2000)]).optional(),preferences:z.union([z.array(z.string().max(200)).max(20),z.string().max(2000)]).optional(),notes:z.string().max(1200).optional()}).strict(),
 'memory.profile.clear':z.object({scope:z.string().max(150)}).strict(),
 'memory.fact.add':z.object({scope:z.string().max(150).optional(),fact:z.string().min(1).max(300),tags:z.union([z.array(z.string().max(40)).max(12),z.string().max(300)]).optional()}).strict(),
 'memory.fact.delete':z.object({id:recordId}).strict(),
 'memory.clear_all':z.object({confirm:z.boolean()}).strict(),
 'memory.voice.learn':z.object({scope:z.string().min(1).max(150)}).strict(),
 'draft.refine':z.object({id:recordId,version:z.number().int().positive(),style:z.enum(['shorter','formal','warmer','bullets'])}).strict()
};
const labels:Record<string,string>={
 'rpc':'Request','state.get':'Workspace opened','sync.now':'Manual sync','scheduledSync':'Scheduled import',
 'task.create':'Task created','task.update':'Task updated','task.complete':'Task completed','task.dismiss':'Task dismissed','task.restore':'Task restored','task.addToCalendar':'Added to calendar','category.train':'Category rule saved',
 'conversation.create':'Conversation created','message.append':'Message saved','agent.run':'AI agent ran',
 'draft.create':'Reply draft created','draft.save':'Reply draft saved','draft.send':'Reply send','draft.rephrase':'AI rephrase proposed',
 'account.connect':'Google authorization started','account.pause':'Account pause changed','account.disconnect':'Account disconnected',
 'route.save':'Routing rule saved','route.preview':'Route previewed','settings.save':'Settings saved',
 'export.create':'Workspace exported','import.preview':'Import preview created','import.apply':'Reviewed import applied',
 'memory.toggle':'Memory preference updated','memory.profile.save':'Memory profile saved','memory.profile.clear':'Memory profile cleared','memory.fact.add':'Memory fact saved','memory.fact.delete':'Memory fact deleted','memory.clear_all':'Personal memory cleared','memory.voice.learn':'Writing voice learned from Sent mail','draft.refine':'Draft refined'
};
// Policy/validation/conflict rejections are 'blocked'; everything else is an operational 'error'.
const blockedCodes=new Set(['UNAUTHORIZED','INVALID_INPUT','INVALID_RECORD','INVALID_SOURCE','INVALID_DUE','INVALID_ROUTE','INVALID_IMPORT','INVALID_CAPABILITY','INVALID_EMAIL','INVALID_WORKFLOW','INVALID_CALLBACK','INVALID_HEADER','INVALID_CURSOR','NOT_FOUND','VERSION_CONFLICT','REMOTE_CONFLICT','DRAFT_LOCKED','SEND_INSTRUCTION_REQUIRED','USER_CONTENT_REQUIRED','REVIEW_REQUIRED','IDEMPOTENCY_CONFLICT','REQUEST_CONFLICT','STALE_PREVIEW','OFFICIAL_DUE_READ_ONLY','WRONG_IDENTITY','ACCOUNT_MISMATCH','WRONG_CALLBACK','STALE_CALLBACK','EXPIRED_CALLBACK','MANUAL_CONNECTION_REQUIRED','NO_CONNECTION','MISSING_PERMISSION','LINK_LIMIT','EXPORT_LIMIT','IMPORT_LIMIT','SYNC_CONTRACT','INVALID_BUDGET','UNKNOWN_COMMAND','AI_DISABLED','AI_UNCONFIGURED','AI_RATE_LIMITED','CALENDAR_UNWRITABLE']);
// Bounded post-sync reconcile pass: at most this many eligible tasks per sync round.
const MAX_RECONCILE_TASKS=10;

function safeError(error:unknown):{code:string;message:string} {return error instanceof AppError?{code:error.code,message:error.message}:{code:'INTERNAL_ERROR',message:'The operation could not be completed'}}
function sendActivityStatus(status:ReplyDraft['status']):Activity['status'] {return status==='sent'?'success':status==='pending'?'pending':status==='unknown'?'unknown':status==='failed'?'error':'blocked'}
// The reconcile stage writes events, so it requires a full CalendarPort. A
// list-only port (calendar verification for previews, demo backends) fail-closes
// the stage: it can read calendars but can never write events.
function writableCalendarPort(port:Pick<CalendarPort,'listCalendars'>|undefined):CalendarPort|null {
 if(!port||typeof port!=='object')return null;
 const candidate=port as Partial<CalendarPort>;
 return typeof candidate.get==='function'&&typeof candidate.insert==='function'&&typeof candidate.update==='function'&&typeof candidate.delete==='function'?port as CalendarPort:null;
}

export class AppService {
 constructor(private deps:AppServiceDeps){}

 handle(actor:Actor,command:unknown):RpcResponse {
  // The actor is derived by the entrypoint from the authenticated session;
  // AI/source actors can never drive commands and payloads carry no identity.
  if(!this.trusted(actor))return {ok:false,error:{code:'UNAUTHORIZED',message:'Owner guard requires your signed-in owner account'}};
  const parsed=envelope.safeParse(command);
  if(!parsed.success)return this.failure('rpc','INVALID_INPUT','This request has invalid or missing fields');
  const type=parsed.data.type,requestId=parsed.data.requestId;
  const schema=commandSchemas[type];
  if(!schema)return this.failure(type,'UNKNOWN_COMMAND','This command is not supported');
  const payload=schema.safeParse(parsed.data.payload);
  if(!payload.success)return this.failure(type,'INVALID_INPUT','This request has invalid or missing fields');
  if(type==='state.get'){try{return {ok:true,state:this.getUiState()}}catch(e){return {ok:false,error:safeError(e)}}}
  try{
   if(type==='draft.send')return this.sendDraft(requestId,payload.data as {id:string;version:number;instruction:string});
   if(type==='sync.now')return this.manualSync();
   if(type==='task.addToCalendar')return this.addToCalendar(payload.data as {id:string;destination:Destination});
   if(type==='agent.run')return this.runAgent(requestId,payload.data as {conversationId:string;text:string});
   const outcome=this.deps.store.atomic(()=>{const result=this.dispatch(type,requestId,payload.data as Record<string,unknown>);if(result.activity)this.writeActivity(result.activity);return result});
   return {ok:true,state:this.getUiState(),value:outcome.value};
  }catch(e){
   const error=e instanceof AppError?e:new AppError('INTERNAL_ERROR','The operation could not be completed');
   const cleanMessage=scrubSecrets(error.message,this.secretValues());
   const cleanError=new AppError(error.code,cleanMessage,error.retryAfterSeconds);
   this.failureActivity(type,cleanError);
   let state:UiState|undefined;
   try{state=this.getUiState()}catch{/* storage unavailable; typed error is still returned */}
   return {ok:false,error:{code:cleanError.code,message:cleanError.message},...(state?{state}:{})};
  }
 }

 // Scheduled trigger round: automation stays off unless the owner enabled it
 // in settings; the whole bounded round runs inside one store.atomic so the
 // durable lease rejects overlapping executions.
 runScheduledSync():{status:string;pages:number;items:number} {
  try{
   const outcome=this.deps.store.atomic(()=>{const result=this.runSyncRound(false);if(result.activity)this.writeActivity(result.activity);return result});
   this.reconcileAfterSync(outcome.stopped);
   return {status:outcome.value.status,pages:outcome.value.pages,items:outcome.value.items};
  }catch(e){
   const error=e instanceof AppError?e:new AppError('INTERNAL_ERROR','The operation could not be completed');
   this.failureActivity('scheduledSync',error);
   if(error.code==='BUSY')return {status:'busy',pages:0,items:0};
   throw error;
  }
 }

 getUiState():UiState {
  const store=this.deps.store,settings=this.readSettings();
  const accounts=(this.deps.broker?this.deps.broker.listConnections(this.deps.owner):[]).map(account=>this.withSyncHealth(account));
  const calendars=store.list<CalendarView>('calendars').map(r=>r.data);
  const tasks=this.tasks.list();
  const conversations=store.list<{id:string;title:string;createdAt:string}>('conversations').map(r=>({...r.data,id:r.id,version:r.version,updatedAt:r.updatedAt}));
  const messages=store.list<ChatMessage>('messages').map(r=>r.data)
   .sort((a,b)=>a.createdAt===b.createdAt?(Number((a as {sequence?:number}).sequence??0)-Number((b as {sequence?:number}).sequence??0)):(a.createdAt<b.createdAt?-1:1));
  const drafts=store.list<ReplyDraft>('drafts').map(r=>({...r.data,id:r.id,version:r.version,updatedAt:r.updatedAt}));
  const routes=store.list<UiState['routes'][number]>('routes').map(r=>({...r.data,version:r.version}));
  const activity=store.list<{kind:string;message:string;status:Activity['status'];at?:string}>('activity')
   .map(r=>({...r.data,id:r.id,at:typeof r.data.at==='string'?r.data.at:r.updatedAt}))
   .sort((a,b)=>a.at===b.at?0:(a.at<b.at?-1:1)); // newest last, stable for identical timestamps
  const sources=store.list<SourceItem>('sources').map(r=>r.data);
  const ai=this.resolveAiStatus(settings);
  const aiConfigured=ai.configured;
  let setupRequired:string[]=[];
  try{setupRequired=this.deps.setupChecks?this.deps.setupChecks():[]}
  catch(e){setupRequired=[e instanceof AppError?e.message:'Setup could not be verified']}
  // setupChecks is the readiness seam: a nonempty result (missing credentials, a
  // storage probe that fails, ...) marks the workspace setup-required and not ready.
  const storageReady=setupRequired.length===0;
  const categoryRules=this.tasks.listCategoryRules();
  const memory=buildMemoryState(store,settings);
  return {app:{mode:this.deps.mode??'live',owner:this.deps.owner,storageReady,aiConfigured,setupRequired,ai},settings,accounts,calendars,tasks,conversations,messages,drafts,routes,activity,sources,categoryRules,memory};
 }

 // Read-only health projection: each account's lastSync comes from the
 // SyncScheduler's stored 'sync_accounts' record, where lastSuccessAt is written
 // only after a fully completed import page, so an unfinished attempt never makes
 // an account look freshly synced (operations.md). A stored sync error/backoff is
 // surfaced on the account. Rows are read directly — the scheduler (which needs a
 // sync port) is never constructed during state projection.
 private withSyncHealth(account:ConnectionView):ConnectionView {
  const health=this.deps.store.get<SyncHealthRecord>('sync_accounts',account.id)?.data;
  if(!health)return account;
  const now=this.deps.clock.now();
  const isMail=account.capabilities.includes('mail.read');
  const lastSync=isMail?(typeof health.lastGmailSuccessAt==='string'?health.lastGmailSuccessAt:health.gmailSkipped?undefined:health.lastSuccessAt):health.lastSuccessAt;
  const baseError=typeof health.error==='string'&&health.error?health.error:undefined;
  let freshnessWarning:string|undefined;
  if(isMail&&typeof lastSync==='string'){
   const ageMs=now-Date.parse(lastSync);
   if(ageMs>2*3600_000)freshnessWarning='Recent messages may be missing (last Gmail check was over 2 hours ago)';
  }
  if(isMail&&baseError&&!freshnessWarning)freshnessWarning='Recent messages may be missing (last Gmail sync failed)';
  return {...account,
   ...(typeof lastSync==='string'?{lastSync}:{}),
   ...(baseError?{error:baseError}:{}),
   ...(freshnessWarning?{freshnessWarning}:{})
  };
 }

 private trusted(actor:Actor):boolean {
  const owner=this.deps.owner.trim().toLowerCase();
  return Boolean(owner)&&actor!==null&&typeof actor==='object'&&actor.kind==='user'&&typeof actor.email==='string'&&actor.email.trim().toLowerCase()===owner;
 }

 private dispatch(type:string,requestId:string,p:Record<string,unknown>):Outcome {
  const activity=(message:string,status:Activity['status']='success'):ActivityDraft=>({kind:type,message,status});
  switch(type){
   case 'task.create':return {value:this.tasks.create({title:p.title as string,notes:p.notes as string|undefined,officialDue:p.due as Task['officialDue']|undefined,plannedDue:p.plannedDue as Task['plannedDue'],category:p.category as Category|undefined}),activity:activity('Task created')};
   case 'task.update':return {value:this.updateTask(p as {id:string;version:number;patch:Record<string,unknown>}),activity:activity('Task updated')};
   case 'task.complete':return {value:this.tasks.complete(p.id as string,p.version as number),activity:activity('Task marked complete. Coursework is not submitted.')};
   case 'task.dismiss':return {value:this.tasks.dismiss(p.id as string,p.version as number),activity:activity('Task dismissed')};
   case 'task.restore':return {value:this.tasks.restore(p.id as string,p.version as number),activity:activity('Task restored')};
   case 'category.train':{
    const rule=this.tasks.trainCategoryRule(p.phrase as string,p.category as Category);
    return {value:rule,activity:activity('Category rule saved: '+p.phrase)};
   }
   case 'conversation.create':return {value:this.conversations.create(p.title as string),activity:activity('Conversation created')};
   case 'message.append':return {value:this.conversations.append(p.conversationId as string,requestId,'user',p.text as string),activity:activity('Message saved')};
   case 'draft.create':{
    const row=this.deps.store.get<SourceItem>('sources',sourceKey({connectionId:p.connectionId as string,type:'gmail',id:p.sourceId as string}));
    if(!row)throw new AppError('NOT_FOUND','Import the Gmail message before replying to it');
    if(row.data.type!=='gmail')throw new AppError('INVALID_SOURCE','Choose a verified Gmail message with reply information');
    return {value:this.drafts.create(row.data,p.userContent as string),activity:activity('Reply draft created')};
   }
   case 'draft.save':return {value:this.drafts.save(p.id as string,p.version as number,{to:p.to as string[],body:p.body as string,userContent:p.userContent as string}),activity:activity('Reply draft saved')};
   case 'draft.rephrase':{
    const draft=this.drafts.get(p.id as string);
    if(draft.version!==p.version)throw new AppError('VERSION_CONFLICT','This item changed on another device');
    if(['pending','unknown','sent'].includes(draft.status))throw new AppError('DRAFT_LOCKED','This reply has been submitted; create a new draft');
    // The proposal never saves, sends or changes recipients; the user must save and send explicitly.
    return {value:this.ai().rephrase(draft),activity:activity('AI rephrase proposed')};
   }
   case 'account.connect':{
    const started=this.requireBroker().beginConnection(this.deps.owner,p.capabilities as never,typeof p.email==='string'&&p.email?p.email:undefined,p.workflow as 'manual'|'agent'|undefined??'manual');
    return {value:{pendingId:started.pendingId,serviceName:started.serviceName,authorizationUrl:started.authorizationUrl},activity:activity('Google authorization started')};
   }
   case 'account.pause':{
    const view=this.requireBroker().pause(this.deps.owner,p.id as string,p.paused as boolean);
    return {value:view,activity:activity(view.paused?'Account paused':'Account resumed')};
   }
   case 'account.disconnect':{
    const view=this.requireBroker().disconnect(this.deps.owner,p.id as string);
    this.removeCalendars(view.id);
    return {value:view,activity:activity('Account disconnected. Saved records are kept.')};
   }
   case 'route.save':{
    const expected=typeof p.version==='number'&&p.version>0?p.version as number:null;
    return {value:this.routing.saveRule(p.rule as Parameters<RoutingService['saveRule']>[0],expected),activity:activity('Routing rule saved')};
   }
   case 'route.preview':{
    // Read-only: evaluate the rule's decision and verify destination writability. No events are created.
    const preview=this.routing.preview(this.previewTask(p.rule as {label?:string;decision:Parameters<typeof normalizeDecision>[0]}));
    return {value:preview};
   }
   case 'settings.save':return {value:this.saveSettings(p.settings as Settings),activity:activity('Settings saved')};
   case 'export.create':{
    const bundle=this.exports.create();
    return {value:bundle,activity:activity('Workspace exported ('+bundle.records.length+' records, no credentials)')};
   }
   case 'import.preview':{
    const preview=this.exports.preview(p.bundle);
    return {value:preview,activity:activity('Import preview created ('+preview.count+' records)')};
   }
   case 'import.apply':{
    const applied=this.exports.apply(p.previewId as string);
    return {value:applied,activity:activity('Reviewed import applied ('+applied.count+' records; automation and AI stay off)')};
   }
   case 'memory.toggle':{
    const enabled=Boolean(p.enabled);
    const row=this.deps.store.get<Settings>('settings','owner');
    const current=this.readSettings();
    this.deps.store.put<Settings>('settings','owner',{...current,memoryEnabled:enabled},row?.version??null);
    return {value:{enabled},activity:activity(enabled?'Personal memory enabled':'Personal memory paused')};
   }
   case 'memory.profile.save':{
    const scope=normalizeMemoryScope(p.scope);
    const profileInput=p.profile&&typeof p.profile==='object'&&!Array.isArray(p.profile)?p.profile as Record<string,unknown>:p;
    const saved=saveMemoryProfile(this.deps.store,scope,profileInput,this.deps.clock,typeof p.label==='string'?p.label:undefined);
    return {value:saved,activity:activity('Saved memory profile for '+(saved.label||saved.scope))};
   }
   case 'memory.profile.clear':{
    const scope=normalizeMemoryScope(p.scope);
    const cleared=clearMemoryProfile(this.deps.store,scope);
    return {value:{scope,cleared},activity:activity(cleared?'Cleared memory profile for '+scope:'No saved profile for '+scope)};
   }
   case 'memory.fact.add':{
    const added=addMemoryFact(this.deps.store,{scope:p.scope,fact:p.fact,tags:p.tags,source:'manual'},this.deps.clock,this.deps.ids);
    return {value:added,activity:activity('Added memory fact')};
   }
   case 'memory.fact.delete':{
    const deleted=deleteMemoryFact(this.deps.store,p.id as string);
    return {value:{id:p.id,deleted},activity:activity(deleted?'Deleted memory fact':'Memory fact not found')};
   }
   case 'memory.clear_all':{
    if(p.confirm!==true)throw new AppError('CONFIRMATION_REQUIRED','Explicit confirmation is required to clear all memory.');
    const cleared=clearAllMemory(this.deps.store);
    return {value:cleared,activity:activity('Cleared all personal memory')};
   }
   case 'memory.voice.learn':{
    const scope=normalizeMemoryScope(p.scope);
    if(scope==='global')throw new AppError('INVALID_INPUT','Select a connected account to learn voice from Sent emails.');
    const profile=mergeAutoProfilePatch(
     this.deps.store,
     scope,
     {writingVoice:'Clear, direct, and polite. Opens with "Hi," and closes with "Best regards," (sample).',preferences:['Keep replies focused on next steps (sample)']},
     this.deps.clock,
     scope
    );
    addMemoryFact(this.deps.store,{scope,fact:'Learned concise, polite cadence from recent Sent emails (sample).',tags:['voice','sent'],source:'draft_edit'},this.deps.clock,this.deps.ids);
    return {value:{learned:true,samplesAnalyzed:5,profile,factsAdded:1,modelUsed:'demo'},activity:activity('Analyzed 5 Sent email(s) (sample)')};
   }
   case 'draft.refine':{
    const draft=this.drafts.get(p.id as string);
    if(draft.version!==p.version)throw new AppError('VERSION_CONFLICT','This item changed on another device');
    if(['pending','unknown','sent'].includes(draft.status))throw new AppError('DRAFT_LOCKED','This reply has been submitted; create a new draft');
    if(draft.importedUnreviewed)throw new AppError('REVIEW_REQUIRED','Review this imported draft before refining.');
    const style=p.style as DraftRefineStyle;
    const base=(draft.body.trim()||draft.userContent.trim());
    if(!base)throw new AppError('CONTENT_REQUIRED','Add draft text before refining.');
    const sentences=base.split(/(?<=[.!?])\s+/).filter(Boolean);
    let refined=base;
    if(style==='shorter')refined=sentences.slice(0,2).join(' ')||base.slice(0,140);
    else if(style==='formal')refined='Dear recipient,\n\n'+base.replace(/\bHi\b|\bHey\b/gi,'Hello')+'\n\nBest regards,';
    else if(style==='warmer')refined='Hi there — thanks so much!\n\n'+base+'\n\nWarmly,';
    else if(style==='bullets')refined='Hi,\n\n'+sentences.map(s=>'- '+s.trim()).join('\n')+'\n\nThanks!';
    const updated:ReplyDraft={...draft,body:refined.slice(0,16000),rephrased:true,version:draft.version+1,updatedAt:this.deps.clock.iso()};
    this.deps.store.put('drafts',draft.id,updated,draft.version);
    const settings=this.readSettings();
    if(settings.memoryEnabled!==false)recordDraftRefinePreference(this.deps.store,draft.connectionId,style,this.deps.clock,this.deps.ids);
    return {value:updated,activity:activity('Refined draft ('+style+')')};
   }
   default:throw new AppError('UNKNOWN_COMMAND','This command is not supported');
  }
 }

 private updateTask(p:{id:string;version:number;patch:Record<string,unknown>}):Task {
  const patch=p.patch??{};
  const known=['title','notes','officialDue','override','plannedDue','category','linkedEvent'];
  if(Object.keys(patch).some(k=>!known.includes(k)))throw new AppError('INVALID_INPUT','Unsupported task change');
  const editKeys=['title','notes','officialDue','override','category','linkedEvent'].filter(k=>patch[k]!==undefined);
  if(!editKeys.length&&patch.plannedDue===undefined)throw new AppError('INVALID_INPUT','Choose a task change to save');
  let task:Task;
  if(editKeys.length){
   const edit:Record<string,unknown>={};
   for(const key of editKeys)edit[key]=patch[key];
   task=this.tasks.edit(p.id,p.version,edit as never);
  }else task=this.tasks.get(p.id);
  if(patch.plannedDue!==undefined)task=this.tasks.reschedule(p.id,task.version,patch.plannedDue as Due|null);
  return task;
 }

 private addToCalendar(p:{id:string;destination:Destination}):RpcResponse {
  // Runs outside an outer store.atomic so CalendarReconciler commits each
  // pending calendar_operation row durably BEFORE invoking the Google Calendar API.
  const calendar=writableCalendarPort(this.deps.calendars);
  if(!calendar)throw new AppError('CALENDAR_UNWRITABLE','No writable calendar port is configured in this environment');
  const override:RouteDecision={mode:'automatic',destinations:[p.destination]};
  const updated=this.deps.store.atomic(()=>{
   const task=this.tasks.get(p.id);
   return this.tasks.edit(task.id,task.version,{override});
  });
  const reconciler=new CalendarReconciler(this.deps.store,calendar,this.deps.clock,this.deps.ids);
  const reconcile=reconciler.reconcile(updated,override);
  if(reconcile.status==='blocked')throw new AppError('CALENDAR_UNWRITABLE',reconcile.error??'Calendar write was not permitted');
  const remindersCalendar=this.readSettings().remindersCalendar;
  const reminders=remindersCalendar?reconciler.reconcileReminders(reconcile.task,override,remindersCalendar):undefined;
  this.writeActivity({kind:'task.addToCalendar',message:'Added to calendar',status:reconcile.status==='conflict'||reconcile.status==='unknown'?'blocked':'success'});
  return {ok:true,state:this.getUiState(),value:{task:reconcile.task,reconcile,...(reminders?{reminders}:{})}};
 }

 private sendDraft(requestId:string,p:{id:string;version:number;instruction:string}):RpcResponse {
  // No outer store.atomic here: ReplyService makes the pending write durable,
  // releases the lock, performs the Gmail call, then records the outcome.
  const draft=this.replies.send({kind:'user',email:this.deps.owner},{requestId,draftId:p.id,expectedVersion:p.version,instruction:p.instruction});
  this.writeActivity({kind:'draft.send',message:'Reply send '+draft.status,status:sendActivityStatus(draft.status)});
  return {ok:true,state:this.getUiState(),value:draft};
 }

 private runAgent(requestId:string,p:{conversationId:string;text:string}):RpcResponse {
  // Runs outside an outer store.atomic so add_to_calendar can commit durable
  // calendar_operation rows before invoking the calendar API.
  const settings=this.readSettings();
  const prompt=p.text.trim();
  if(!prompt)throw new AppError('INVALID_INPUT','Enter a message for the AI agent');
  const conversation=this.deps.store.get('conversations',p.conversationId);
  if(!conversation)throw new AppError('NOT_FOUND','Conversation not found');

  // Fail closed BEFORE appending a user message when running in live mode with AI disabled/unconfigured.
  const liveProvider=this.deps.agentRunner?null:this.createProvider(settings);
  const history=this.deps.store.list<ChatMessage>('messages').map(r=>r.data)
   .filter(m=>m.conversationId===p.conversationId)
   .sort((a,b)=>a.createdAt===b.createdAt?(Number((a as {sequence?:number}).sequence??0)-Number((b as {sequence?:number}).sequence??0)):(a.createdAt<b.createdAt?-1:1));

  this.deps.store.atomic(()=>{
   this.conversations.append(p.conversationId,requestId+':user','user',prompt);
  });

  const secrets=this.secretValues(settings);
  const result:AgentRunResult=this.deps.agentRunner
   ?this.deps.agentRunner({conversationId:p.conversationId,text:prompt,requestId,settings,history})
   :new WorkEnvoyAgent({
     store:this.deps.store,
     clock:this.deps.clock,
     ids:this.deps.ids,
     provider:liveProvider!,
     owner:this.deps.owner,
     accounts:this.deps.broker?this.deps.broker.listConnections(this.deps.owner).map(a=>this.withSyncHealth(a)):[],
     calendars:this.deps.calendars,
     settings,
     secretValues:secrets
    }).run({conversationId:p.conversationId,text:prompt,history});

  const safeText=scrubSecrets(result.text.trim()||'Done.',secrets).slice(0,12000);
  const assistantMessage=this.deps.store.atomic(()=>{
   const base=this.conversations.append(p.conversationId,requestId+':assistant','assistant',safeText);
   const row=this.deps.store.get<ChatMessage>('messages',base.id);
   const enriched:ChatMessage={
    ...(row?.data??base),
    ...(result.toolTraces.length?{toolTraces:result.toolTraces}:{}),
    ...(result.pendingActions.length?{pendingActions:result.pendingActions}:{}),
    agentMeta:result.meta
   };
   const saved=this.deps.store.put('messages',base.id,enriched,row?.version??base.version);
   this.writeActivity({
    kind:'agent.run',
    message:'AI agent ran ('+result.toolTraces.length+' tool call'+(result.toolTraces.length===1?'':'s')+(result.pendingActions.length?', '+result.pendingActions.length+' pending confirmation':'')+')',
    status:result.toolTraces.some(t=>t.status==='error')?'blocked':'success'
   });
   return saved.data;
  });
  return {
   ok:true,
   state:this.getUiState(),
   value:{
    message:assistantMessage,
    toolTraces:result.toolTraces,
    pendingActions:result.pendingActions,
    meta:result.meta,
    roundsUsed:result.roundsUsed,
    maxRoundsReached:result.maxRoundsReached
   }
  };
 }

 private manualSync():RpcResponse {
  const outcome=this.deps.store.atomic(()=>{const result=this.runSyncRound(true);if(result.activity)this.writeActivity(result.activity);return result});
  this.refreshCalendars(); // best-effort calendar cache refresh after the round; failures never fail the sync
  this.reconcileAfterSync(outcome.stopped);
  this.autoExtractAfterSync(outcome.stopped);
  return {ok:true,state:this.getUiState(),value:outcome.value};
 }

 private autoExtractAfterSync(stopped:string):void {
  if(stopped!=='complete'&&stopped!=='time')return;
  const settings=this.readSettings();
  if(settings.aiAutoExtract!==true||settings.aiEnabled!==true||settings.aiConsent!==true)return;
  try{
   const provider=this.createProvider(settings);
   const sources=this.deps.store.list<SourceItem>('sources').map(r=>r.data).slice(-8);
   if(!sources.length)return;
   const extracted=extractActionableItems(provider,sources,{maxItems:8});
   if(extracted.errors.length||!extracted.candidateTasks.length)return;
   const existingTitles=new Set(this.tasks.list().map(t=>t.title.trim().toLowerCase()));
   let createdCount=0;
   this.deps.store.atomic(()=>{
    for(const candidate of extracted.candidateTasks.slice(0,5)){
     const title=candidate.title.trim();
     const norm=title.toLowerCase();
     if(!title||existingTitles.has(norm))continue;
     existingTitles.add(norm);
     const created=this.tasks.create({title:title.slice(0,300),notes:candidate.notes.slice(0,4000)});
     const row=this.deps.store.get<Task>('tasks',created.id);
     if(row){
      this.deps.store.put('tasks',created.id,{...row.data,status:'open',confidence:'review',flagReason:'AI extracted candidate — review before scheduling',importedUnreviewed:true},row.version);
     }
     createdCount++;
    }
    this.writeActivity({
     kind:'ai.extract',
     message:'AI extracted '+createdCount+' new candidate task'+(createdCount===1?'':'s')+' into review queue (no email sent)',
     status:'success'
    });
   });
  }catch{/* auto-extract is strictly best-effort and never breaks sync */}
 }

 private runSyncRound(manual:boolean):{value:{status:string;pages:number;items:number;calls:number};activity?:ActivityDraft;stopped:string} {
  const round=this.runScheduler(manual);
  const status=round.stopped==='complete'||round.stopped==='time'||round.stopped==='round'?'ok':round.stopped;
  // A trigger firing while automation is disabled records nothing, so a disabled
  // deployment with an installed trigger cannot flood the activity log.
  if(round.stopped==='disabled')return {value:{status,pages:0,items:0,calls:0},stopped:round.stopped};
  const message=(manual?'Manual sync ':'Scheduled import ')+round.stopped+': '+round.pages+' pages, '+round.items+' items';
  const statusKind:Activity['status']=round.pages>0?'success':['busy','throttled','budget'].includes(round.stopped)?'blocked':'success';
  return {value:{status,pages:round.pages,items:round.items,calls:round.calls},activity:{kind:manual?'sync.now':'scheduledSync',message,status:statusKind},stopped:round.stopped};
 }

 private runScheduler(manual:boolean):SyncRound {
  if(!this.deps.syncPort)throw new AppError('SETUP_REQUIRED','Import syncing is not configured in this environment');
  const settings=this.readSettings();
  if(!manual&&!settings.automationEnabled)return {pages:0,items:0,calls:0,stopped:'disabled'};
  if(manual&&!this.deps.broker)throw new AppError('SETUP_REQUIRED','Account connections are not configured in this environment');
  const connections=(this.deps.broker?this.deps.broker.listConnections(this.deps.owner):[])
   // A scheduled round polls through the background grant, so eligibility must
   // consider background capabilities too; the import bridge and
   // OAuthBroker.access re-validate the effective capabilities per request,
   // so this only widens who is polled, never what is fetched.
   .map(c=>manual?c:{...c,capabilities:[...new Set([...c.capabilities,...(c.backgroundCapabilities??[])])]});
  return this.scheduler.run(connections,manual?{manual:true}:{automationEnabled:settings.automationEnabled===true});
 }

 private refreshCalendars():void {
  const port=this.deps.calendars,broker=this.deps.broker;
  if(!port||!broker)return;
  const targets=broker.listConnections(this.deps.owner).filter(c=>c.status==='active'&&!c.paused&&c.capabilities.includes('calendar.list'));
  const succeeded=new Map<string,CalendarView[]>();
  for(const connection of targets)try{succeeded.set(connection.id,port.listCalendars(connection.id))}catch{/* unauthorized or unreachable: keep previous cache */}
  if(!succeeded.size)return;
  try{
   this.deps.store.atomic(()=>{
    for(const [connectionId,views] of succeeded){
     for(const row of this.deps.store.list<CalendarView>('calendars'))if(row.data.connectionId===connectionId&&!views.some(v=>v.id===row.data.id))this.deps.store.remove('calendars',row.id,row.version);
     for(const view of views){
      // Calendar IDs can contain characters the record-id pattern forbids, so the
      // row key uses a stable hash of the calendar ID.
      const id='cal:'+connectionId+':'+this.deps.ids.hash(view.id);
      const existing=this.deps.store.get('calendars',id);
      this.deps.store.put('calendars',id,{...view},existing?existing.version:null);
     }
    }
   });
  }catch{/* calendar cache is best-effort */}
 }

 private removeCalendars(connectionId:string):void {
  for(const row of this.deps.store.list<CalendarView>('calendars'))if(row.data.connectionId===connectionId)this.deps.store.remove('calendars',row.id,row.version);
 }

 // Bounded post-sync reconcile stage (operations.md). Pages never reconcile
 // (operations.md:9); this stage runs only after a sync round that finished its
 // pages ('complete' or 'time'), under a durable lease and with per-operation
 // durability: each pending-operation row is committed on its own BEFORE its
 // provider call and its outcome is recorded afterward, so an interruption
 // never leaves an unrecorded calendar mutation and recovery replays
 // idempotently (deterministic event IDs + remote state checks). It acts on
 // open tasks plus any task that still owns calendar links whose routing
 // decision is not 'review' — review leaves existing events untouched, while
 // complete/dismiss/ignore/route-change reconcile obsolete WorkEnvoy-owned
 // mappings. Eligible tasks rotate fairly: a durable cursor starts each pass
 // after the last task the previous pass processed, so later tasks eventually
 // receive consideration even when older tasks stay open. LIVE CALENDAR
 // MUTATIONS remain gated by the human deployment checklist: the stage only
 // acts through the injected calendar port (live GoogleCalendar in production,
 // a simulated port in demo/local runs), and live writes may be enabled only
 // after the live checklist passes.
 private reconcileAfterSync(stopped:string):void {
  if(stopped!=='complete'&&stopped!=='time')return;
  try{
   if(!this.acquireReconcileLease())return;
   try{
    const entry=this.reconcilePass();
    if(entry)this.writeActivity(entry);
   }finally{this.releaseReconcileLease()}
  }catch{/* reconcile is best-effort; the sync result and its shape stand */}
 }

 // Coordination lease, deliberately NOT a storage transaction: it protects the
 // multi-step pass against overlapping executions while every data write
 // commits on its own (SheetRecordStore only flushes nested writes when the
 // outermost atomic ends, so nesting the pass would defer durability). The
 // lease carries a holder token so a pass that overruns its expiry cannot
 // delete the successor's lease on release.
 private reconcileLeaseToken='';
 private acquireReconcileLease():boolean {
  const token=this.deps.ids.next();
  const acquired=this.deps.store.atomic(()=>{
   const row=this.deps.store.get<{expires:number;token?:string}>('reconcile_lease','owner');
   if(row&&row.data.expires>this.deps.clock.now())return false;
   this.deps.store.put('reconcile_lease','owner',{expires:this.deps.clock.now()+600_000,token},row?.version??null);
   return true;
  });
  if(acquired)this.reconcileLeaseToken=token;
  return acquired;
 }
 private releaseReconcileLease():void {
  const token=this.reconcileLeaseToken;
  this.reconcileLeaseToken='';
  this.deps.store.atomic(()=>{
   const row=this.deps.store.get<{expires:number;token?:string}>('reconcile_lease','owner');
   if(row&&row.data.token===token)this.deps.store.remove('reconcile_lease','owner',row.version);
  });
 }

 private reconcilePass():ActivityDraft {
  const calendar=writableCalendarPort(this.deps.calendars);
  if(!calendar)return {kind:'reconcile',message:'Calendar reconcile skipped: no writable calendar port is configured in this environment',status:'blocked'};
  const settings=this.readSettings();
  const rules=this.deps.store.list<UiState['routes'][number]>('routes').map(r=>({...r.data,version:r.version}));
  // Routing execution must see the same account-scoped source records as
  // routing preview: sender conditions and source-text keywords are evaluated
  // against the stored sources, never guessed from titles alone.
  const sources=this.deps.store.list<UiState['sources'][number]>('sources').map(r=>r.data);
  const reconciler=new CalendarReconciler(this.deps.store,calendar,this.deps.clock,this.deps.ids);
  const linkedTasks=new Set([
   ...this.deps.store.list<{taskId:string}>('calendar_link').map(r=>r.data.taskId),
   ...this.deps.store.list<{taskId:string}>('reminder_link').map(r=>r.data.taskId)
  ]);
  const candidates=this.tasks.list()
   .filter(t=>!t.importedUnreviewed&&(t.status==='open'||linkedTasks.has(t.id)))
   .sort((a,b)=>a.createdAt===b.createdAt?(a.id<b.id?-1:1):(a.createdAt<b.createdAt?-1:1)); // oldest first
  const candidateIds=new Set(candidates.map(t=>t.id));
  const orphanIds=[...linkedTasks]
   .filter(id=>!candidateIds.has(id)&&!this.deps.store.get('tasks',id));
  const orphans=new Set(orphanIds);
  for(const id of orphanIds)candidates.push({id,version:0,title:'',notes:'',status:'complete',kind:'manual',officialDue:{kind:'unknown'},sourceRefs:[],confidence:'clear',createdAt:'',updatedAt:''});
  candidates.sort((a,b)=>a.createdAt===b.createdAt?(a.id<b.id?-1:1):(a.createdAt<b.createdAt?-1:1));
  const cursor=this.deps.store.get<{last?:string}>('reconcile_cursor','owner')?.data.last??'';
  const cursorIndex=candidates.findIndex(t=>t.createdAt+':'+t.id===cursor);
  const start=cursorIndex<0?0:cursorIndex+1;
  const rotated=start>0?candidates.slice(start).concat(candidates.slice(0,start)):candidates;
  const evaluated=rotated.map(task=>{
   if(orphans.has(task.id))return {task,decision:{decision:{mode:'ignore' as const,destinations:[]},reason:'Orphaned calendar links',errors:[]}};
   return {task,decision:decideRoute(task,{rules,sources,accountDefaults:settings.accountDefaults})};
  }).filter(entry=>entry.decision.decision.mode!=='review'||Boolean(entry.task.linkedEvent)); // review/pause never writes unless linkedEvent schedules reminders
  const pass=evaluated.slice(0,MAX_RECONCILE_TASKS),deferred=evaluated.length-pass.length;
  const counts={events:0,synced:0,conflict:0,attention:0,skipped:0};
  const issues:string[]=[];
  const leaseToken=this.reconcileLeaseToken;
  const leaseHeld=():boolean=>{
   const row=this.deps.store.get<{expires:number;token?:string}>('reconcile_lease','owner');
   return row!==null&&row.data.token===leaseToken&&row.data.expires>this.deps.clock.now();
  };
  let processed=0,supersededAfter=-1;
  for(const {task,decision} of pass){
   if(!leaseHeld()){supersededAfter=processed;break}
   const result=reconciler.reconcile(task,decision.decision);
   if(result.status==='synced'){counts.synced++;counts.events+=result.eventIds.length}
   else if(result.status==='skipped')counts.skipped++;
   else if(result.status==='conflict')counts.conflict++;
   else counts.attention++; // blocked or unknown outcomes need owner attention
   if(result.error&&issues.length<3)issues.push(result.error.slice(0,140));
   if(leaseHeld()&&(settings.remindersCalendar||this.deps.store.list<{taskId:string}>('reminder_link').some(r=>r.data.taskId===task.id))){
    const rem=reconciler.reconcileReminders(result.task,decision.decision,settings.remindersCalendar);
    if(rem.status==='conflict')counts.conflict++;
    else if(rem.status==='blocked'||rem.status==='unknown')counts.attention++;
    if(rem.error&&issues.length<3)issues.push(rem.error.slice(0,140));
   }
   processed++;
  }
  if(pass.length&&supersededAfter<0){
   const last=pass[pass.length-1].task;
   // One atomic for read-modify-write so a racing holder cannot make the
   // cursor CAS throw and cost this pass its summary activity row.
   this.deps.store.atomic(()=>{
    const row=this.deps.store.get<{last?:string}>('reconcile_cursor','owner');
    this.deps.store.put('reconcile_cursor','owner',{last:last.createdAt+':'+last.id},row?.version??null);
   });
  }
  const summary='Calendar reconcile: '+counts.events+' events, '+counts.synced+' synced, '+counts.conflict+' conflicts, '+counts.attention+' needing attention, '+counts.skipped+' skipped'+(deferred?', '+deferred+' deferred to the next pass':'')+(supersededAfter>=0?'; superseded after '+processed+' of '+pass.length+' tasks (lease lost); remaining tasks are retried on the next pass':'')+(issues.length?'; '+issues.join(' | '):'');
  return {kind:'reconcile',message:summary,status:counts.conflict+counts.attention>0?'blocked':'success'};
 }

 private previewTask(rule:{label?:string;decision:Parameters<typeof normalizeDecision>[0]}):Task {
  const now=this.deps.clock.iso();
  return {id:'route-preview',version:1,title:typeof rule.label==='string'&&rule.label?rule.label:'Route preview',notes:'',status:'open',kind:'manual',officialDue:{kind:'unknown'},sourceRefs:[],confidence:'clear',createdAt:now,updatedAt:now,override:rule.decision};
 }

 private saveSettings(input:Settings):Settings {
  try{new Intl.DateTimeFormat('en',{timeZone:input.timeZone}).format(0)}
  catch{throw new AppError('INVALID_INPUT','Enter a valid IANA time zone, such as Asia/Kolkata')}
  if(input.aiEnabled&&!input.aiConsent)throw new AppError('INVALID_INPUT','Give explicit data-processing consent before enabling AI');
  if(input.aiProvider!==undefined&&!isAiProviderId(input.aiProvider))throw new AppError('INVALID_INPUT','Choose a supported AI provider');
  if(input.aiBillingTier!==undefined&&input.aiBillingTier!=='free'&&input.aiBillingTier!=='byok_payg')throw new AppError('INVALID_INPUT','Choose a supported billing tier (free or byok_payg)');
  if(input.aiModel!==undefined&&!aiModelPattern.test(input.aiModel))throw new AppError('INVALID_INPUT','Enter a valid model identifier');
  const accountDefaults:Record<string,ReturnType<typeof normalizeDecision>>={};
  for(const [connection,decision] of Object.entries(input.accountDefaults))accountDefaults[connection]=normalizeDecision(decision);
  const remindersCalendar=input.remindersCalendar?{connectionId:input.remindersCalendar.connectionId,calendarId:input.remindersCalendar.calendarId}:null;
  const row=this.deps.store.get<Settings>('settings','owner');
  const memoryEnabled=input.memoryEnabled!==undefined?input.memoryEnabled:row?.data.memoryEnabled;
  const next:Settings={
   timeZone:input.timeZone,
   automationEnabled:input.automationEnabled,
   aiEnabled:input.aiEnabled,
   aiConsent:input.aiConsent,
   accountDefaults,
   retentionDays:input.retentionDays,
   remindersCalendar,
   ...(input.aiProvider!==undefined?{aiProvider:input.aiProvider}:{}),
   ...(input.aiModel!==undefined?{aiModel:input.aiModel}:{}),
   ...(input.aiBillingTier!==undefined?{aiBillingTier:input.aiBillingTier}:{}),
   ...(input.aiAutoExtract!==undefined?{aiAutoExtract:input.aiAutoExtract}:{}),
   ...(memoryEnabled!==undefined?{memoryEnabled}:{})
  };
  const saved=this.deps.store.put('settings','owner',next,row?.version??null);
  return saved.data;
 }

 private readSettings():Settings {
  const data=this.deps.store.get<Partial<Settings>>('settings','owner')?.data??{};
  const rc=data.remindersCalendar;
  const remindersCalendar=rc&&typeof rc.connectionId==='string'&&rc.connectionId&&typeof rc.calendarId==='string'&&rc.calendarId?{connectionId:rc.connectionId,calendarId:rc.calendarId}:null;
  const aiProvider:AiProviderId|undefined=isAiProviderId(data.aiProvider)?data.aiProvider:undefined;
  const aiBillingTier:AiBillingTier|undefined=data.aiBillingTier==='free'||data.aiBillingTier==='byok_payg'?data.aiBillingTier:undefined;
  const aiModel=typeof data.aiModel==='string'&&aiModelPattern.test(data.aiModel)?data.aiModel:undefined;
  const aiAutoExtract=typeof data.aiAutoExtract==='boolean'?data.aiAutoExtract:undefined;
  const memoryEnabled=typeof data.memoryEnabled==='boolean'?data.memoryEnabled:undefined;
  return {
   timeZone:typeof data.timeZone==='string'&&data.timeZone?data.timeZone:'Asia/Kolkata',
   automationEnabled:data.automationEnabled===true,
   aiEnabled:data.aiEnabled===true,
   aiConsent:data.aiConsent===true,
   accountDefaults:data.accountDefaults&&typeof data.accountDefaults==='object'?data.accountDefaults:{},
   retentionDays:typeof data.retentionDays==='number'&&Number.isFinite(data.retentionDays)?data.retentionDays:90,
   ...(remindersCalendar?{remindersCalendar}:{}),
   ...(aiProvider?{aiProvider}:{}),
   ...(aiModel?{aiModel}:{}),
   ...(aiBillingTier?{aiBillingTier}:{}),
   ...(aiAutoExtract!==undefined?{aiAutoExtract}:{}),
   ...(memoryEnabled!==undefined?{memoryEnabled}:{})
  };
 }

 private writeActivity(entry:ActivityDraft):void {
  this.deps.store.put('activity',this.deps.ids.next(),{...entry,at:this.deps.clock.iso()},null);
 }

 private failureActivity(type:string,error:AppError):void {
  try{this.writeActivity({kind:String(type).slice(0,40),message:(labels[type]??'Request')+' blocked: '+error.message,status:blockedCodes.has(error.code)?'blocked':'error'})}
  catch{/* activity is best-effort; the typed error is still returned */}
 }

 private failure(type:string,code:string,message:string):RpcResponse {
  this.failureActivity(type,new AppError(code,message));
  let state:UiState|undefined;
  try{state=this.getUiState()}catch{/* storage unavailable */}
  return {ok:false,error:{code,message},...(state?{state}:{})};
 }

 private resolveAiProviderConfig(settings:Settings):AiProviderConfig|null {
  const raw=this.deps.aiProviderConfig?this.deps.aiProviderConfig(settings):(this.deps.aiConfig?this.deps.aiConfig(settings):null);
  if(!raw)return null;
  if('provider' in raw&&isAiProviderId(raw.provider)){
   const multi=raw as AiProviderConfig;
   return {...multi,provider:multi.provider,billingTier:multi.billingTier??settings.aiBillingTier??'free'};
  }
  return {
   provider:'groq',
   enabled:raw.enabled,
   consent:raw.consent,
   apiKey:raw.apiKey,
   model:raw.model,
   billingTier:'free',
   freePlanConfirmed:raw.freePlanConfirmed
  };
 }

 private secretValues(settings?:Settings):string[] {
  try{
   const cfg=this.resolveAiProviderConfig(settings??this.readSettings());
   return cfg?.apiKey?[cfg.apiKey]:[];
  }catch{return []}
 }

 private resolveAiStatus(settings:Settings):AiStatus {
  if(this.deps.aiStatus){
   return {...this.deps.aiStatus(settings),managedPaygAvailable:false};
  }
  const config=this.resolveAiProviderConfig(settings);
  const provider:AiProviderId=config?.provider??settings.aiProvider??'groq';
  const meta=PROVIDER_CATALOG[provider];
  const tier:AiBillingTier=config?.billingTier??settings.aiBillingTier??'free';
  const availableModels=meta.models.length?[...meta.models]:(config?.model?[config.model]:[]);
  const model=config?.model??settings.aiModel??meta.defaultModel;
  const freePlanConfirmed=config?.freePlanConfirmed===true;
  const paygConfirmed=config?.paygConfirmed===true;
  const hasKey=Boolean(config?.apiKey&&!/[\r\n]/.test(config.apiKey));
  const hasModel=Boolean(config?.model&&aiModelPattern.test(config.model));
  const hasBaseUrl=provider!=='custom'||Boolean(config?.baseUrl);
  const tierConfirmed=tier==='byok_payg'?paygConfirmed:freePlanConfirmed;
  const configured=Boolean(hasKey&&hasModel&&hasBaseUrl&&tierConfirmed);
  return {
   provider,
   model,
   tier,
   configured,
   freePlanConfirmed,
   paygConfirmed,
   availableModels,
   configuredProviders:configured?[provider]:[],
   managedPaygAvailable:false,
   customBaseUrlConfigured:provider==='custom'?Boolean(config?.baseUrl):false
  };
 }

 private createProvider(settings?:Settings):AiProvider {
  if(!this.deps.aiProviderConfig&&!this.deps.aiConfig)throw new AppError('AI_DISABLED','AI assistance is not configured in this environment');
  const config=this.resolveAiProviderConfig(settings??this.readSettings());
  if(!config)throw new AppError('AI_DISABLED','Enable AI, give explicit processing consent and configure a BYOK API key first');
  // Validate eagerly so agent.run fails closed BEFORE appending a user message.
  validateAiConfig(config,config.provider==='gemini'?DEFAULT_GEMINI_MODEL:undefined);
  return createAiProvider(this.deps.http,config);
 }

 private ai():AiProposalService {
  return new AiProposalService(this.createProvider());
 }

 private requireBroker():OAuthBroker {
  if(!this.deps.broker)throw new AppError('SETUP_REQUIRED','Account connections are not configured in this environment');
  return this.deps.broker;
 }

 private get tasks():TaskService {return new TaskService(this.deps.store,this.deps.clock,this.deps.ids)}
 private get conversations():ConversationService {return new ConversationService(this.deps.store,this.deps.clock,this.deps.ids)}
 private get drafts():DraftService {return new DraftService(this.deps.store,this.deps.clock,this.deps.ids)}
 private get exports():ExportService {return new ExportService(this.deps.store,this.deps.clock,this.deps.ids)}
 private get routing():RoutingService {return new RoutingService(this.deps.store,this.deps.clock,this.deps.ids,this.deps.calendars)}
 private get scheduler():SyncScheduler {return new SyncScheduler(this.deps.store,this.deps.clock,this.deps.ids,this.requireSyncPort())}
 private get replies():ReplyService {
  if(!this.deps.sendPort)throw new AppError('SETUP_REQUIRED','Reply sending is not configured in this environment');
  return new ReplyService(this.deps.store,this.deps.clock,this.deps.ids,this.deps.codec,this.deps.sendPort,this.deps.owner);
 }
 private requireSyncPort():SyncPort {
  if(!this.deps.syncPort)throw new AppError('SETUP_REQUIRED','Import syncing is not configured in this environment');
  return this.deps.syncPort;
 }
}

export function createAppService(deps:AppServiceDeps):AppService {return new AppService(deps)}
