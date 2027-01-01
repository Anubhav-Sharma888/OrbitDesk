import {AppError} from '../shared/contracts.js';
import {requireOwner,configuredOwner,productionBroker,safeError,AppsHttp,appsClock,appsIds,appsCodec,scriptAtomic,ScriptSecrets} from './runtime.js';
import {AppService,type AppServiceDeps} from './service.js';
import {SheetRecordStore,AppsSheetPort} from '../storage/sheets-store.js';
import {GoogleTransport} from '../providers/transport.js';
import {GmailAdapter} from '../providers/gmail.js';
import {ClassroomAdapter} from '../providers/classroom.js';
import {GoogleCalendar} from '../providers/google-calendar.js';
import {GmailReplyPort} from '../replies/send.js';
import {ImportService} from '../sync/imports.js';
import {TaskService} from '../tasks/task-service.js';
import {AI_MODEL_PATTERN,PROVIDER_CATALOG,PROVIDER_IDS,isAiProviderId,parseApiKeyPool,validateCustomBaseUrl,type AiProviderConfig} from '../ai/provider.js';
import type {AiBillingTier,AiProviderId,AiProviderStatusItem,AiStatus,Clock,Codec,HttpPort,Ids,RecordStore,Capability,Settings} from '../shared/contracts.js';
import type {OAuthBroker} from '../accounts/oauth.js';
import type {SyncPort} from '../sync/scheduler.js';

function hasValidKey(key:string|null|undefined):boolean {return Boolean(key&&!/[\r\n]/.test(key))}
function hasValidModel(model:string|undefined):boolean {return Boolean(model&&AI_MODEL_PATTERN.test(model))}
function providerPrefix(id:AiProviderId):string {return id==='custom'?'AI':id.toUpperCase()}
function safeCustomBaseUrl(raw:string|null|undefined):string|undefined {
 if(!raw||!raw.trim())return undefined;
 try{return validateCustomBaseUrl(raw)}catch{return undefined}
}
function isModelOfAnotherPreset(provider:AiProviderId,model:string):boolean {
 if(PROVIDER_CATALOG[provider].models.includes(model))return false;
 return PROVIDER_IDS.some(id=>id!==provider&&PROVIDER_CATALOG[id].models.includes(model));
}
function resolveSelectedProvider(secrets:ScriptSecrets,settings:Settings):AiProviderId {
 if(isAiProviderId(settings.aiProvider))return settings.aiProvider;
 const prop=secrets.get('AI_PROVIDER');
 if(isAiProviderId(prop))return prop;
 for(const id of PROVIDER_IDS){
  if(id==='custom')continue;
  if(hasValidKey(secrets.get(PROVIDER_CATALOG[id].keyProperty)))return id;
 }
 if(hasValidKey(secrets.get('AI_API_KEY'))&&safeCustomBaseUrl(secrets.get('AI_BASE_URL')))return 'custom';
 return 'gemini';
}
function resolveProviderKeyAndFlags(secrets:ScriptSecrets,id:AiProviderId,selectedProp:string|null){
 const meta=PROVIDER_CATALOG[id];
 const prefix=providerPrefix(id);
 const allowUnified=id==='custom'||selectedProp===id;
 const dedicatedKey=id==='custom'?undefined:(secrets.get(meta.keyProperty)??undefined);
 const dedicatedCsv=id==='custom'?undefined:(secrets.get(prefix+'_API_KEYS')??undefined);
 const numbered=[secrets.get(prefix+'_API_KEY_2')??undefined,secrets.get(prefix+'_API_KEY_3')??undefined];
 const unifiedSingle=allowUnified?(secrets.get('AI_API_KEY')??undefined):undefined;
 const unifiedCsv=allowUnified?(secrets.get('AI_API_KEYS')??undefined):undefined;
 const unifiedNumbered=allowUnified?[secrets.get('AI_API_KEY_2')??undefined,secrets.get('AI_API_KEY_3')??undefined]:[];
 const keyPool=parseApiKeyPool(dedicatedKey??unifiedSingle,dedicatedCsv??unifiedCsv,[...numbered,...unifiedNumbered]);
 const apiKey=keyPool[0];
 const baseUrl=id==='custom'?safeCustomBaseUrl(secrets.get('AI_BASE_URL')):undefined;
 const modelProp=secrets.get(prefix+'_MODEL')??(allowUnified?(secrets.get('AI_MODEL')??undefined):undefined);
 const tierProp=secrets.get(prefix+'_BILLING_TIER')??(allowUnified?(secrets.get('AI_BILLING_TIER')??undefined):undefined);
 const freePlanConfirmed=secrets.get(prefix+'_FREE_PLAN_CONFIRMED')==='true'||(allowUnified&&secrets.get('AI_FREE_PLAN_CONFIRMED')==='true');
 const paygConfirmed=secrets.get(prefix+'_PAYG_CONFIRMED')==='true'||(allowUnified&&secrets.get('AI_PAYG_CONFIRMED')==='true');
 return {apiKey,keyPool,baseUrl,modelProp,tierProp,freePlanConfirmed,paygConfirmed};
}
function resolveProviderConfig(secrets:ScriptSecrets,settings:Settings):AiProviderConfig {
 const provider=resolveSelectedProvider(secrets,settings);
 const meta=PROVIDER_CATALOG[provider];
 const selectedProp=secrets.get('AI_PROVIDER');
 const {apiKey,baseUrl,modelProp,tierProp,freePlanConfirmed,paygConfirmed}=resolveProviderKeyAndFlags(secrets,provider,selectedProp);
 const billingTier:AiBillingTier=settings.aiBillingTier==='byok_payg'||settings.aiBillingTier==='free'
  ?settings.aiBillingTier
  :(tierProp==='byok_payg'?'byok_payg':(tierProp==='free'?'free':(meta.supportsFreeTier?'free':'byok_payg')));
 const candidateSettingModel=settings.aiModel&&hasValidModel(settings.aiModel)&&!isModelOfAnotherPreset(provider,settings.aiModel)?settings.aiModel:undefined;
 const model=candidateSettingModel??(hasValidModel(modelProp)?modelProp:meta.defaultModel);
 return {
  provider,
  enabled:settings.aiEnabled,
  consent:settings.aiConsent,
  apiKey,
  model,
  billingTier,
  freePlanConfirmed,
  paygConfirmed,
  ...(provider==='custom'&&baseUrl?{baseUrl}:{})
 };
}
function resolveAiStatus(secrets:ScriptSecrets,settings:Settings):AiStatus {
 const selectedProp=secrets.get('AI_PROVIDER');
 const config=resolveProviderConfig(secrets,settings);
 const configuredProviders:AiProviderId[]=[];
 const providers:AiProviderStatusItem[]=[];
 const customBaseUrl=safeCustomBaseUrl(secrets.get('AI_BASE_URL'));
 for(const id of PROVIDER_IDS){
  const meta=PROVIDER_CATALOG[id];
  const info=resolveProviderKeyAndFlags(secrets,id,selectedProp);
  const tier:AiBillingTier=info.tierProp==='byok_payg'?'byok_payg':(info.tierProp==='free'?'free':(meta.supportsFreeTier?'free':'byok_payg'));
  const model=hasValidModel(info.modelProp)?info.modelProp:meta.defaultModel;
  const tierConfirmed=tier==='byok_payg'?info.paygConfirmed:info.freePlanConfirmed;
  const needsUrl=id==='custom'&&!info.baseUrl;
  const ready=Boolean(hasValidKey(info.apiKey)&&hasValidModel(model)&&!needsUrl&&tierConfirmed);
  if(ready)configuredProviders.push(id);
  providers.push({
   id,
   label:meta.label,
   defaultModel:meta.defaultModel,
   models:[...meta.models],
   keyProperty:meta.keyProperty,
   configured:ready,
   supportsFreeTier:meta.supportsFreeTier,
   ...(id==='custom'?{requiresBaseUrl:true}:{})
  });
 }
 const tier:AiBillingTier=config.billingTier??'free';
 const tierConfirmed=tier==='byok_payg'?config.paygConfirmed===true:config.freePlanConfirmed===true;
 const configured=Boolean(
  hasValidKey(config.apiKey)&&
  hasValidModel(config.model)&&
  (config.provider!=='custom'||Boolean(config.baseUrl))&&
  tierConfirmed
 );
 const activeMeta=PROVIDER_CATALOG[config.provider];
 const availableModels=activeMeta.models.length?[...activeMeta.models]:(config.model?[config.model]:[]);
 return {
  provider:config.provider,
  model:config.model??activeMeta.defaultModel,
  tier,
  configured,
  freePlanConfirmed:config.freePlanConfirmed===true,
  paygConfirmed:config.paygConfirmed===true,
  availableModels,
  configuredProviders,
  managedPaygAvailable:false,
  providers,
  customBaseUrlConfigured:Boolean(customBaseUrl)
 };
}

export function doGet(event?:{pathInfo?:string;parameter?:Record<string,string>;parameters?:Record<string,string[]>}):GoogleAppsScript.HTML.HtmlOutput|GoogleAppsScript.Content.TextOutput {
 const path=event?.pathInfo?.replace(/\/+$/,'');
 if(path==='oauth/secondary'){
  try{
   if(event?.parameters){
    for(const [k,v] of Object.entries(event.parameters)){
     if(Array.isArray(v)&&v.length>1)throw new AppError('DUPLICATE_PARAMETER','Duplicate query parameter '+k+' is not allowed');
    }
   }
   const result=productionBroker().completeSecondaryConnection(configuredOwner(),event?.parameter??{});
   return ContentService.createTextOutput(result.status==='connected'?'Google account connected. Return to WorkEnvoy and refresh account status.':'Access was not granted. Your other accounts were not changed.');
  }catch{return ContentService.createTextOutput('Connection could not be completed. Return to WorkEnvoy and start a new connection request.')}
 }
 try {requireOwner();return HtmlService.createTemplateFromFile('Index').evaluate().setTitle('WorkEnvoy').addMetaTag('viewport','width=device-width, initial-scale=1')}
 catch {return ContentService.createTextOutput('Owner access required. Open WorkEnvoy while signed into its owner account.')}
}

// WorkEnvoy storage property: the private Google Sheet holding every
// app-owned record is configured through the Script Property
// 'STORAGE_SPREADSHEET_ID' (spreadsheet ID only; credentials stay in their own
// restricted properties). SheetRecordStore opens the first worksheet of that
// spreadsheet under the script lock and writes the record header row on first
// save, so a fresh empty worksheet needs no manual setup.
const STORAGE_SPREADSHEET_ID='STORAGE_SPREADSHEET_ID';
function openStore():RecordStore {
 const id=PropertiesService.getScriptProperties().getProperty(STORAGE_SPREADSHEET_ID);
 if(!id)throw new AppError('SETUP_REQUIRED','Set the STORAGE_SPREADSHEET_ID script property to the private WorkEnvoy spreadsheet');
 const sheet=SpreadsheetApp.openById(id).getSheets()[0];
 if(!sheet)throw new AppError('SETUP_REQUIRED','The storage spreadsheet needs at least one worksheet');
 return new SheetRecordStore(new AppsSheetPort(sheet),appsClock,scriptAtomic);
}

// Bounded bridge between the scheduler's page allowance and the stateful
// import services. Each provider request is charged against the reserved call
// budget; import checkpoints stay in the store, so the port reports a null
// checkpoint and relies on ImportService's durable resume state. Providers are
// selected from the connection's effective capabilities in the selected
// workflow: a Gmail-only account never touches Classroom and vice versa;
// combined accounts give both providers bounded fair progress every page.
function importSyncPort(store:RecordStore,broker:OAuthBroker,http:HttpPort,clock:Clock,ids:Ids,codec:Codec,workflow:'manual'|'agent',owner:string):SyncPort {
 const transport=new GoogleTransport(broker,http,workflow);
 const imports=new ImportService(store,new GmailAdapter(transport,codec,clock),new ClassroomAdapter(transport,clock),new TaskService(store,clock,ids),clock);
 const effectiveCaps=(connectionId:string):Set<Capability>=>{
  const account=broker.listConnections(owner).find(c=>c.id===connectionId);
  return new Set(account?workflow==='agent'?account.backgroundCapabilities??[]:account.capabilities:[]);
 };
 return {
  page:(connectionId,_checkpoint,allowance)=>{
   const caps=effectiveCaps(connectionId);
   const useGmail=caps.has('mail.read'),useClassroom=caps.has('classroom.read');
   if(!useGmail&&!useClassroom)return {checkpoint:null,done:true,consumedCalls:0,items:0,gmailChecked:false};
   if(useGmail&&useClassroom){
    const share=Math.max(1,Math.floor(allowance.maxCalls/2));
    const gmail=imports.syncGmail(connectionId,{maxRequests:Math.min(share,allowance.maxCalls)});
    const remaining=allowance.maxCalls-gmail.requests;
    const classroom=remaining>0?imports.syncClassroom(connectionId,{maxRequests:Math.min(Math.max(1,share),remaining)}):{requests:0,imported:0,hasMore:true};
    return {checkpoint:null,done:!gmail.hasMore&&!classroom.hasMore,consumedCalls:gmail.requests+classroom.requests,items:gmail.imported+classroom.imported,gmailChecked:!gmail.hasMore};
   }
   if(useGmail){const gmail=imports.syncGmail(connectionId,{maxRequests:allowance.maxCalls});return {checkpoint:null,done:!gmail.hasMore,consumedCalls:gmail.requests,items:gmail.imported,gmailChecked:!gmail.hasMore};}
   const classroom=imports.syncClassroom(connectionId,{maxRequests:allowance.maxCalls});
   return {checkpoint:null,done:!classroom.hasMore,consumedCalls:classroom.requests,items:classroom.imported,gmailChecked:false};
  }
 };
}

// Apps Script globals do not survive between executions, so the service is
// rebuilt for every invocation; SheetRecordStore reopens the same spreadsheet
// each time and every command runs inside store.atomic (script lock), which
// serializes concurrent web app and trigger executions. No CacheService
// memoization is needed. `workflow` selects which OAuth grant the sync pages
// use: 'manual' for the Sync now button, 'agent' for scheduled triggers
// (background work needs its own authorized background grant).
function liveService(owner:string,workflow:'manual'|'agent'):AppService {
 const secrets=new ScriptSecrets();
 const store=openStore();
 const validCustomUrl=safeCustomBaseUrl(secrets.get('AI_BASE_URL'));
 const extraHosts=validCustomUrl?[new URL(validCustomUrl).hostname.toLowerCase()]:[];
 const http:HttpPort=new AppsHttp(extraHosts);
 const broker=productionBroker();
 const deps:AppServiceDeps={
  owner,store,clock:appsClock,ids:appsIds,codec:appsCodec,http,
  broker,
  // Sends are always direct, owner-instructed actions: they keep the manual
  // grant even in a trigger context.
  sendPort:new GmailReplyPort(new GoogleTransport(broker,http,'manual')),
  syncPort:importSyncPort(store,broker,http,appsClock,appsIds,appsCodec,workflow,owner),
  // Scheduled calendar operations use the explicitly authorized background
  // workflow; missing, paused or insufficient background grants fail closed
  // (OAuthBroker.access has no fallback to manual credentials).
  calendars:new GoogleCalendar(new GoogleTransport(broker,http,workflow)),
  aiProviderConfig:(settings)=>resolveProviderConfig(secrets,settings),
  aiStatus:(settings)=>resolveAiStatus(secrets,settings),
  setupChecks:()=>{
   const properties=PropertiesService.getScriptProperties().getProperties();
   const required:string[]=[];
   if(!properties.GOOGLE_CLIENT_ID||!properties.GOOGLE_CLIENT_SECRET)required.push('Google sign-in credentials are missing from restricted script properties');
   return required;
  }
 };
 return new AppService(deps);
}

export function rpc(command:unknown):unknown {
 try {
  // The actor is derived here from the authenticated session and passed to the
  // service; payload fields can never supply identity or send authority.
  const owner=requireOwner();
  const service=liveService(owner,'manual');
  return service.handle({kind:'user',email:owner},command);
 } catch(e){return {ok:false,error:safeError(e)}}
}

export function authCallback(e:{parameter:Record<string,string>}):GoogleAppsScript.HTML.HtmlOutput {
 try {
  // Apps Script validates the signed state token before dispatching this callback.
  // The pending request is additionally owner-bound, expiring and single-use.
  const owner=configuredOwner();
  if(Session.getEffectiveUser().getEmail().toLowerCase()!==owner)throw Error('Wrong callback execution identity');
  const result=productionBroker().completeConnection(owner,e.parameter);
  return HtmlService.createHtmlOutput(result.status==='connected'?'<h1>Google account connected</h1><p>Return to WorkEnvoy and refresh account status.</p>':'<h1>Access was not granted</h1><p>Your other accounts were not changed.</p>');
 } catch {return HtmlService.createHtmlOutput('<h1>Connection could not be completed</h1><p>Return to WorkEnvoy and start a new connection request.</p>')}
}

// Time-driven trigger entrypoint. It installs nothing itself and honors the
// settings.automationEnabled gate (default off). Scheduled pages use the
// 'agent' background grant; overlapping rounds fail with status 'busy'.
export function scheduledSync(_e?:unknown):unknown {
 const result=runScheduledSync();
 const {status,pages,items}=result;
 console.info(`status=${status} pages=${pages} items=${items}`);
 return result;
}

function runScheduledSync() {
 let owner:string;
 try{owner=configuredOwner()}
 catch{return {status:'setup_required',pages:0,items:0}}
 try{return liveService(owner,'agent').runScheduledSync()}
 catch(e){
  const error=safeError(e);
  if(error.code==='BUSY')return {status:'busy',pages:0,items:0};
  if(error.code==='SETUP_REQUIRED')return {status:'setup_required',pages:0,items:0};
  return {status:'error',pages:0,items:0,error};
 }
}
