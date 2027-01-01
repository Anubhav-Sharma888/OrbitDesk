import {it,expect} from 'vitest';
import {MemoryRecordStore} from '../../src/storage/record-store.js';
import {SheetRecordStore,type SheetPort} from '../../src/storage/sheets-store.js';
import {ExportService} from '../../src/storage/exports.js';
import {AppService} from '../../src/app/service.js';
import {TaskService} from '../../src/tasks/task-service.js';
import {GoogleTransport} from '../../src/providers/transport.js';
import {GoogleCalendar,type CalendarEvent,type CalendarPort,type ManagedCalendarEvent} from '../../src/providers/google-calendar.js';
import {MemorySecrets} from '../../src/accounts/secret-store.js';
import {OAuthBroker} from '../../src/accounts/oauth.js';
import {SyncScheduler} from '../../src/sync/scheduler.js';
import {AppError,type Codec,type ConnectionView,type Destination,type HttpRequest,type HttpResponse,type RpcResponse,type SecretStore,type SourceItem,type Task} from '../../src/shared/contracts.js';

const owner='owner@example.com';
const actor={kind:'user' as const,email:owner};
const codec:Codec={encodeBase64Url:s=>Buffer.from(s).toString('base64url'),decodeBase64Url:s=>Buffer.from(s,'base64url').toString('utf8'),encodeBase64:s=>Buffer.from(s).toString('base64')};
const http={fetch:()=>({status:0,json:null})};
function hexIds(){let n=0;return {next:()=>'id'+(++n),hash:(v:string)=>Buffer.from(v).toString('hex')}}
function okValue<T=unknown>(result:RpcResponse):T{if(!result.ok)throw Error('expected ok: '+result.error.code+' '+result.error.message);return result.value as T}

function fakeSheet():{sheet:SheetPort;rows:unknown[][]} {
 const rows:unknown[][]=[];
 return {
  rows,
  sheet:{
   readRows:()=>rows.map(r=>[...r]),
   writeRows:(next:unknown[][])=>{rows.length=0;for(const r of next)rows.push([...r])}
  }
 };
}

function fakeCalendarPort(onInsert?:(destination:Destination,body:ManagedCalendarEvent)=>void){
 const events=new Map<string,CalendarEvent>();
 const writes:{method:string;destination?:Destination;body?:ManagedCalendarEvent;etag?:string}[]=[];
 const key=(destination:Destination,id:string)=>destination.connectionId+'|'+destination.calendarId+'|'+id;
 const port:CalendarPort={
  listCalendars:(connectionId:string)=>[
   {connectionId,id:connectionId+'-calendar',summary:'Primary',accessRole:'owner',writable:true},
   {connectionId,id:connectionId+'-reminders',summary:'WorkEnvoy Reminders',accessRole:'owner',writable:true}
  ],
  get:(destination,id)=>structuredClone(events.get(key(destination,id))??null),
  insert:(destination,body)=>{
   onInsert?.(destination,body);
   const k=key(destination,body.id);
   if(events.has(k))throw new AppError('ALREADY_EXISTS','exists');
   const event:CalendarEvent={...structuredClone(body),etag:'"1"'};
   events.set(k,event);writes.push({method:'POST',destination,body:structuredClone(body)});
   return structuredClone(event);
  },
  update:(destination,body,etag)=>{
   const k=key(destination,body.id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   const event:CalendarEvent={...structuredClone(body),etag:'"2"'};
   events.set(k,event);writes.push({method:'PATCH',destination,body:structuredClone(body),etag});
   return structuredClone(event);
  },
  delete:(destination,id,etag)=>{
   const k=key(destination,id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   if(current.status==='cancelled')throw new AppError('REMOTE_CONFLICT','already deleted elsewhere');
   events.set(k,{...current,status:'cancelled'});writes.push({method:'DELETE',destination,etag});
  },
  restore:(destination,body,etag)=>{
   const k=key(destination,body.id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   if(current.status!=='cancelled')throw new AppError('REMOTE_CONFLICT','not cancelled');
   const event:CalendarEvent={...structuredClone(body),etag:'"2"'};
   events.set(k,event);writes.push({method:'POST',destination,body:structuredClone(body),etag});
   return structuredClone(event);
  }
 };
 return {port,events,writes};
}

it('googleCalendarPayloadPreservesSourceTimeUnspecifiedOnly',()=>{
 const calls:HttpRequest[]=[];
 const ownership={workenvoy:'v1' as const,taskId:'task-1',routeKey:'route-1'};
 const transport=new GoogleTransport({access:()=>'token-a'} as never,{fetch:(r:HttpRequest):HttpResponse=>{
  calls.push(r);
  if(r.url.includes('/users/me/calendarList'))return {status:200,json:{items:[{id:'cal-1',accessRole:'owner'}]}};
  if(r.method==='POST')return {status:200,json:{...JSON.parse(String(r.body)),etag:'"1"'}};
  return {status:404,json:{}};
 }} as never);
 const calendar=new GoogleCalendar(transport);
 calendar.insert(
  {connectionId:'a',calendarId:'cal-1'},
  {
   id:'odplaceholder1',
   summary:'Submit report',
   description:'8 PM IST default · source time unspecified',
   start:{dateTime:'2026-11-25T14:30:00.000Z',timeZone:'Asia/Kolkata'},
   end:{dateTime:'2026-11-25T15:00:00.000Z',timeZone:'Asia/Kolkata'},
   extendedProperties:{private:{...ownership,sourceTimeUnspecified:'true',untrustedKey:'drop-me'}}
  }
 );
 const post=calls.find(c=>c.method==='POST')!;
 const sent=JSON.parse(String(post.body));
 expect(sent.extendedProperties.private).toEqual({...ownership,sourceTimeUnspecified:'true'});
});

it('taskAddToCalendarCommitsPendingOperationBeforeProviderWriteOnSheetStore',()=>{
 const clock={now:()=>Date.parse('2026-11-20T00:00:00Z'),iso:()=>'2026-11-20T00:00:00.000Z'};
 const {sheet,rows}=fakeSheet();
 const store=new SheetRecordStore(sheet,clock,work=>work());
 const ids=hexIds();
 let pendingSeenInSheetAtInsertTime=false;
 const fake=fakeCalendarPort(()=>{
  // Inspect the durable Sheet rows right when CalendarPort.insert runs!
  pendingSeenInSheetAtInsertTime=rows.some(r=>r[0]==='calendar_operation'&&typeof r[4]==='string'&&r[4].includes('"status":"pending"'));
 });
 const service=new AppService({owner,store,clock,ids,codec,http,calendars:fake.port});
 const created=okValue<Task>(service.handle(actor,{type:'task.create',requestId:'create-1',payload:{title:'Midterm Exam',due:{kind:'date',date:'2026-11-28'}}}));
 const res=service.handle(actor,{type:'task.addToCalendar',requestId:'add-1',payload:{id:created.id,destination:{connectionId:'acc-1',calendarId:'acc-1-calendar'}}});
 expect(res.ok).toBe(true);
 expect(pendingSeenInSheetAtInsertTime).toBe(true);
 expect(fake.writes.filter(w=>w.method==='POST')).toHaveLength(1);
});

it('taskUpdateSavesCategoryPreservesAcrossReimportAndRoundTripsInExports',()=>{
 const clock={now:()=>Date.parse('2026-11-20T00:00:00Z'),iso:()=>'2026-11-20T00:00:00.000Z'};
 const store=new MemoryRecordStore(clock);
 const ids=hexIds();
 const tasks=new TaskService(store,clock,ids);
 const service=new AppService({owner,store,clock,ids,codec,http});
 const src:SourceItem={connectionId:'acc-1',id:'m1',type:'gmail',title:'Department notice',text:'Action required: confirm slot by 2026-11-28',receivedAt:clock.iso(),updatedAt:clock.iso()};
 const imported=tasks.importSource(src)!;
 expect(imported.category).toBe('other');
 expect(imported.confidence).toBe('review');

 const updated=okValue<Task>(service.handle(actor,{type:'task.update',requestId:'upd-1',payload:{id:imported.id,version:imported.version,patch:{category:'interview'}}}));
 expect(updated.category).toBe('interview');
 expect(updated.confidence).toBe('clear');

 // Re-import newer update from same source — owner-chosen category must survive!
 const reimported=tasks.importSource({...src,updatedAt:'2026-11-21T00:00:00.000Z',text:'Action required: updated slot details by 2026-11-28'})!;
 expect(reimported.category).toBe('interview');

 // Export + import preview must accept triaged task fields cleanly.
 const exporter=new ExportService(store,clock,ids);
 const bundle=exporter.create();
 const otherStore=new MemoryRecordStore(clock);
 const otherExporter=new ExportService(otherStore,clock,hexIds());
 const preview=otherExporter.preview(bundle);
 expect(preview.count).toBe(1);
 otherExporter.apply(preview.previewId);
 expect(otherStore.get<Task>('tasks',imported.id)!.data.category).toBe('interview');
 expect(otherStore.get<Task>('tasks',imported.id)!.data.flagReason).toBeTruthy();
});

it('skippedGmailPageDoesNotRefreshGmailFreshnessAndErrorWarnsOfMissingMail',()=>{
 let now=Date.parse('2026-11-20T00:00:00Z');
 const clock={now:()=>now,iso:()=>new Date(now).toISOString()};
 const store=new MemoryRecordStore(clock);
 const ids=hexIds();
 const broker=new OAuthBroker({owner,secrets:new MemorySecrets() as SecretStore,clock,ids,factory:{service:()=>({
  authorizationUrl:()=>'https://accounts.google.com/o/oauth2/v2/auth?fixture=1',exchange:()=>true,
  identity:()=>({sub:'sub-1',email:'owner@example.com',emailVerified:true,scopes:['openid','https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/userinfo.email']}),
  accessToken:()=>'tok',reset:()=>{}
 })}});
 const pending=broker.beginConnection(owner,['mail.read']);
 const conn:ConnectionView=broker.completeConnection(owner,{pendingId:pending.pendingId,serviceName:pending.serviceName,code:'x'}).connection!;

 // First sync actually checked Gmail at T=0.
 const schedulerChecked=new SyncScheduler(store,clock,ids,{page:()=>({checkpoint:null,done:true,consumedCalls:1,items:1,gmailChecked:true})});
 schedulerChecked.run([conn],{manual:true});
 const t0=clock.iso();

 // Advance 3 hours; next execution skips Gmail (gmailChecked: false).
 now+=3*3600_000;
 const schedulerSkipped=new SyncScheduler(store,clock,ids,{page:()=>({checkpoint:null,done:true,consumedCalls:0,items:0,gmailChecked:false})});
 schedulerSkipped.run([conn],{manual:true});

 const service=new AppService({owner,store,clock,ids,codec,http,broker});
 const state=service.getUiState();
 const view=state.accounts.find(a=>a.id===conn.id)!;
 // Freshness indicator must still show the last actual Gmail check (t0), NOT now!
 expect(view.lastSync).toBe(t0);
 expect(view.freshnessWarning).toContain('Recent messages may be missing');

 // Also when a recent Gmail check fails immediately (age < 2h), warn that recent mail may be missing!
 now=Date.parse('2026-11-20T00:10:00Z');
 store.put('sync_accounts',conn.id,{checkpoint:null,failures:1,lastSuccessAt:t0,lastGmailSuccessAt:t0,error:'Provider usage limit'},store.get('sync_accounts',conn.id)!.version);
 const failedView=service.getUiState().accounts.find(a=>a.id===conn.id)!;
 expect(failedView.error).toBe('Provider usage limit');
 expect(failedView.freshnessWarning).toContain('Recent messages may be missing');
});

it('linkedSourceUpdateReschedulesWithoutOverwritingPlanAndCancellationDismissesTask',()=>{
 const clock={now:()=>Date.parse('2026-11-20T00:00:00Z'),iso:()=>'2026-11-20T00:00:00.000Z'};
 const store=new MemoryRecordStore(clock);
 const ids=hexIds();
 const tasks=new TaskService(store,clock,ids);
 const baseSource:SourceItem={
  connectionId:'acc-1',id:'cw-1',type:'classroom',courseId:'c1',courseworkId:'cw-1',
  title:'Signals Lab 4',text:'Submit Signals Lab 4',
  officialDue:{kind:'date',date:'2026-11-25'},
  receivedAt:'2026-11-20T00:00:00.000Z',updatedAt:'2026-11-20T00:00:00.000Z'
 };
 const initial=tasks.importSource(baseSource)!;
 const planned=tasks.reschedule(initial.id,initial.version,{kind:'date',date:'2026-11-24'});

 // Source reschedules officialDue -> lastChange recorded, personal plannedDue preserved!
 const rescheduled=tasks.importSource({
  ...baseSource,
  officialDue:{kind:'date',date:'2026-11-28'},
  updatedAt:'2026-11-21T00:00:00.000Z'
 })!;
 expect(rescheduled.officialDue).toEqual({kind:'date',date:'2026-11-28'});
 expect(rescheduled.plannedDue).toEqual({kind:'date',date:'2026-11-24'});
 expect(rescheduled.lastChange).toContain('Rescheduled');

 // Source cancels the linked item -> task dismissed and lastChange recorded!
 const cancelled=tasks.importSource({
  ...baseSource,
  officialDue:{kind:'date',date:'2026-11-28'},
  submissionState:'DELETED',
  updatedAt:'2026-11-22T00:00:00.000Z'
 })!;
 expect(cancelled.status).toBe('dismissed');
 expect(cancelled.lastChange).toContain('Cancelled');
});
