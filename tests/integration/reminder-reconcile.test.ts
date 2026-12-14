import {it,expect} from 'vitest';
import {MemoryRecordStore} from '../../src/storage/record-store.js';
import {AppService} from '../../src/app/service.js';
import {MemorySecrets} from '../../src/accounts/secret-store.js';
import {OAuthBroker} from '../../src/accounts/oauth.js';
import {TaskService} from '../../src/tasks/task-service.js';
import {AppError,type Codec,type ConnectionView,type Destination,type RpcResponse,type SecretStore,type SourceItem,type Task} from '../../src/shared/contracts.js';
import type {CalendarEvent,CalendarPort,ManagedCalendarEvent} from '../../src/providers/google-calendar.js';

const owner='owner@example.com';
const actor={kind:'user' as const,email:owner};
const clock={now:()=>Date.parse('2026-11-20T00:00:00Z'),iso:()=>'2026-11-20T00:00:00.000Z'};
const codec:Codec={encodeBase64Url:s=>Buffer.from(s).toString('base64url'),decodeBase64Url:s=>Buffer.from(s,'base64url').toString('utf8'),encodeBase64:s=>Buffer.from(s).toString('base64')};
const http={fetch:()=>({status:0,json:null})};
function hexIds(){let n=0;return {next:()=>'id'+(++n),hash:(v:string)=>Buffer.from(v).toString('hex')}}
function okValue<T=unknown>(result:RpcResponse):T{if(!result.ok)throw Error('expected ok: '+result.error.code+' '+result.error.message);return result.value as T}

function fakeBroker(){
 return new OAuthBroker({owner,secrets:new MemorySecrets() as SecretStore,clock,ids:hexIds(),factory:{service:()=>({
  authorizationUrl:()=>'https://accounts.google.com/o/oauth2/v2/auth?fixture=1',exchange:()=>true,
  identity:()=>({sub:'sub-rem',email:'owner@example.com',emailVerified:true,scopes:['openid','https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/calendar','https://www.googleapis.com/auth/userinfo.email']}),
  accessToken:()=>'tok',reset:()=>{}
 })}});
}

function fakeCalendarPort(){
 const events=new Map<string,CalendarEvent>();
 const writes:{method:string;destination:Destination;body?:ManagedCalendarEvent;etag?:string;id?:string}[]=[];
 const key=(destination:Destination,id:string)=>destination.connectionId+'|'+destination.calendarId+'|'+id;
 const port:CalendarPort={
  listCalendars:(connectionId:string)=>[
   {connectionId,id:'main-cal',summary:'Main Calendar',accessRole:'owner',writable:true},
   {connectionId,id:'reminders-cal',summary:'OrbitDesk Reminders',accessRole:'owner',writable:true},
   {connectionId,id:'external-readonly',summary:'University Calendar',accessRole:'reader',writable:false}
  ],
  get:(destination,id)=>structuredClone(events.get(key(destination,id))??null),
  insert:(destination,body)=>{
   const k=key(destination,body.id);
   if(events.has(k))throw new AppError('ALREADY_EXISTS','exists');
   const event:CalendarEvent={...structuredClone(body),etag:'"1"'};
   events.set(k,event);writes.push({method:'POST',destination,body:structuredClone(body),id:body.id});
   return structuredClone(event);
  },
  update:(destination,body,etag)=>{
   const k=key(destination,body.id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   const event:CalendarEvent={...structuredClone(body),etag:'"2"'};
   events.set(k,event);writes.push({method:'PATCH',destination,body:structuredClone(body),etag,id:body.id});
   return structuredClone(event);
  },
  delete:(destination,id,etag)=>{
   const k=key(destination,id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   if(current.status==='cancelled')throw new AppError('REMOTE_CONFLICT','already deleted elsewhere');
   events.set(k,{...current,status:'cancelled'});writes.push({method:'DELETE',destination,etag,id});
  },
  restore:(destination,body,etag)=>{
   const k=key(destination,body.id),current=events.get(k);
   if(!current||current.etag!==etag)throw new AppError('REMOTE_CONFLICT','conflict');
   if(current.status!=='cancelled')throw new AppError('REMOTE_CONFLICT','not cancelled');
   const event:CalendarEvent={...structuredClone(body),etag:'"2"'};
   events.set(k,event);writes.push({method:'POST',destination,body:structuredClone(body),etag,id:body.id});
   return structuredClone(event);
  }
 };
 return {port,events,writes};
}

function setup(){
 const store=new MemoryRecordStore(clock);
 const broker=fakeBroker();
 const pending=broker.beginConnection(owner,['mail.read','calendar.list','calendar.read','calendar.write']);
 const conn:ConnectionView=broker.completeConnection(owner,{pendingId:pending.pendingId,serviceName:pending.serviceName,code:'x'}).connection!;
 const mainCal:Destination={connectionId:conn.id,calendarId:'main-cal'};
 const remindersCal:Destination={connectionId:conn.id,calendarId:'reminders-cal'};
 store.put('settings','owner',{timeZone:'Asia/Kolkata',automationEnabled:true,aiEnabled:false,aiConsent:false,accountDefaults:{[conn.id]:{mode:'automatic',destinations:[mainCal]}},retentionDays:90,remindersCalendar:remindersCal},null);
 const fake=fakeCalendarPort();
 const ids=hexIds();
 const service=new AppService({owner,store,clock,ids,codec,http,broker,calendars:fake.port,syncPort:{page:()=>({checkpoint:null,done:true,consumedCalls:1,items:0,gmailChecked:true})}});
 const tasks=new TaskService(store,clock,ids);
 return {store,service,fake,conn,mainCal,remindersCal,tasks};
}

it('examCreatesOneMainEventAnd14DedicatedReminderEventsIdempotently',()=>{
 const env=setup();
 const src:SourceItem={
  connectionId:env.conn.id,id:'exam-1',type:'gmail',
  title:'Final Examination Schedule',text:'Your Signals final exam is on 2026-11-28T10:00:00+05:30.',
  receivedAt:clock.iso(),updatedAt:clock.iso()
 };
 env.tasks.importSource(src);
 env.service.runScheduledSync();

 const mainEvents=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|main-cal|')&&e.status!=='cancelled');
 const reminderEvents=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled');
 expect(mainEvents).toHaveLength(1);
 expect(reminderEvents).toHaveLength(14);

 // Second sync is strictly idempotent: no duplicate writes!
 const writeCountAfterFirst=env.fake.writes.length;
 env.service.runScheduledSync();
 expect(env.fake.writes).toHaveLength(writeCountAfterFirst);
});

it('waitsForCategoryDecisionBeforeSchedulingRemindersWhileStillPlacingMainEvent',()=>{
 const env=setup();
 const src:SourceItem={
  connectionId:env.conn.id,id:'unclear-1',type:'gmail',
  title:'Important student notice',text:'Action required: confirm registration by 2026-11-26.',
  receivedAt:clock.iso(),updatedAt:clock.iso()
 };
 const imported=env.tasks.importSource(src)!;
 expect(imported.category).toBe('other');
 env.service.runScheduledSync();

 // Main calendar gets the clearly dated item; reminders wait for explicit category!
 const mainEvents=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|main-cal|')&&e.status!=='cancelled');
 const reminderEvents=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled');
 expect(mainEvents).toHaveLength(1);
 expect(reminderEvents).toHaveLength(0);

 // Once owner picks category 'interview', next sync schedules the 2 interview reminders!
 okValue<Task>(env.service.handle(actor,{type:'task.update',requestId:'cat-1',payload:{id:imported.id,version:imported.version,patch:{category:'interview'}}}));
 env.service.runScheduledSync();
 const afterCategory=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled');
 expect(afterCategory).toHaveLength(2);
});

it('rescheduleAndCompletionCleanUpObsoleteReminderEvents',()=>{
 const env=setup();
 const src:SourceItem={
  connectionId:env.conn.id,id:'int-1',type:'gmail',
  title:'Technical Interview Invitation',text:'Your interview is on 2026-11-26T14:00:00+05:30.',
  receivedAt:clock.iso(),updatedAt:clock.iso()
 };
 const task=env.tasks.importSource(src)!;
 env.service.runScheduledSync();
 const firstReminders=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled').map(([,e])=>e.id);
 expect(firstReminders).toHaveLength(2);

 // Reschedule to 2026-11-28 -> old 2 reminder events deleted, new 2 created!
 const updated=okValue<Task>(env.service.handle(actor,{type:'task.update',requestId:'plan-1',payload:{id:task.id,version:task.version,patch:{plannedDue:{kind:'instant',at:'2026-11-28T08:30:00.000Z',zone:'Asia/Kolkata'}}}}));
 env.service.runScheduledSync();
 const secondReminders=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled').map(([,e])=>e.id);
 expect(secondReminders).toHaveLength(2);
 expect(secondReminders.some(id=>firstReminders.includes(id))).toBe(false);

 // Complete task -> main event AND all 2 reminder events cleanly deleted!
 okValue<Task>(env.service.handle(actor,{type:'task.complete',requestId:'done-1',payload:{id:updated.id,version:updated.version}}));
 env.service.runScheduledSync();
 const activeMain=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|main-cal|')&&e.status!=='cancelled');
 const activeRem=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled');
 expect(activeMain).toHaveLength(0);
 expect(activeRem).toHaveLength(0);
});

it('linkedExistingCalendarEventStaysReadOnlyWhileRemindersGoToRemindersCalendar',()=>{
 const env=setup();
 const existingKey=env.conn.id+'|external-readonly|univ-exam-1';
 env.fake.events.set(existingKey,{
  id:'univ-exam-1',etag:'"ext1"',summary:'University Midterm',
  start:{dateTime:'2026-11-27T04:30:00.000Z',timeZone:'Asia/Kolkata'},
  end:{dateTime:'2026-11-27T06:30:00.000Z',timeZone:'Asia/Kolkata'}
 });
 const created=okValue<Task>(env.service.handle(actor,{
  type:'task.create',requestId:'linked-1',
  payload:{title:'Midterm Exam',due:{kind:'instant',at:'2026-11-27T04:30:00.000Z',zone:'Asia/Kolkata'},category:'exam'}
 }));
 okValue<Task>(env.service.handle(actor,{
  type:'task.update',requestId:'linked-2',
  payload:{id:created.id,version:created.version,patch:{linkedEvent:{connectionId:env.conn.id,calendarId:'external-readonly',eventId:'univ-exam-1',summary:'University Midterm'}}}
 }));
 env.service.runScheduledSync();

 // Linked external calendar was NEVER written to, and no duplicate event created on main-cal!
 expect(env.fake.writes.some(w=>w.destination.calendarId==='external-readonly')).toBe(false);
 expect(env.fake.writes.some(w=>w.destination.calendarId==='main-cal')).toBe(false);
 // Reminders were placed on the dedicated reminders calendar (20th to 27th = 7 days -> 14 reminders, minus any <= nowMs)!
 const activeRem=[...env.fake.events.entries()].filter(([k,e])=>k.includes('|reminders-cal|')&&e.status!=='cancelled');
 expect(activeRem.length).toBeGreaterThanOrEqual(13);
});
