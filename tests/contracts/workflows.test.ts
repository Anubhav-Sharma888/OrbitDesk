import {it,expect} from 'vitest';
import {OAuthBroker,scopesFor} from '../../src/accounts/oauth.js';
import {MemorySecrets} from '../../src/accounts/secret-store.js';
import type {Capability} from '../../src/shared/contracts.js';
function setup(options:{granted?:string[]}={}){
let n=0; const workflows:string[]=[];const resets:string[]=[];
const granted=options.granted??['https://www.googleapis.com/auth/gmail.readonly'];
const broker=new OAuthBroker({owner:'owner@example.test',secrets:new MemorySecrets(),clock:{now:()=>0,iso:()=>new Date(0).toISOString()},ids:{next:()=>String(++n),hash:s=>s},factory:{service:(name:string,_caps?:unknown,workflow?:string)=>{workflows.push(workflow??'manual');return {authorizationUrl:()=> 'https://accounts.google.com/auth',exchange:()=>true,identity:()=>({sub:'subject',email:'a@example.test',emailVerified:true,scopes:[...granted]}),accessToken:()=>name,reset:()=>{resets.push(name)}}}}});
const connect=(workflow:'manual'|'agent',capabilities:Capability[]=['mail.read'])=>{const p=broker.beginConnection('owner@example.test',capabilities,'a@example.test',workflow);return broker.completeConnection('owner@example.test',{pendingId:p.pendingId,serviceName:p.serviceName,code:'x'})};
return {broker,connect,workflows,resets};
}
it('manualGrantDoesNotAuthorizeBackgroundWork',()=>{const t=setup();const id=t.connect('manual').connection!.id;expect(()=>t.broker.access(id,'mail.read','agent')).toThrow();});
it('backgroundGrantRejectsPrivilegesBeyondTheRequest',()=>{
 // Carryover is disabled for the agent workflow and unexpected data scopes
 // reject the whole grant: nothing is stored and the partial token is reset.
 const t=setup({granted:['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/gmail.compose','https://www.googleapis.com/auth/calendar.events']});
 expect(()=>t.connect('agent')).toThrow(/privileges beyond the background request/);
 expect(t.resets.length).toBeGreaterThan(0); // the partial agent token was discarded
 expect(t.broker.listConnections('owner@example.test').some(c=>c.backgroundReady)).toBe(false);
});
it('backgroundGrantAcceptsIdentityScopeEquivalents',()=>{
 // Google may return short identity scope names ('email','profile','openid')
 // alongside the data scopes; equivalents are recognized, not rejected. The
 // agent flow requires an existing direct connection, and the direct
 // capabilities must be preserved by the background completion.
 const t=setup({granted:['openid','email','https://www.googleapis.com/auth/gmail.readonly']});
 const manual=t.connect('manual');
 expect(manual.connection?.capabilities).toEqual(['mail.read']);
 const result=t.connect('agent');
 expect(result.status).toBe('connected');
 expect(result.connection?.backgroundReady).toBe(true);
 expect(result.connection?.backgroundCapabilities).toEqual(['mail.read']);
 expect(result.connection?.capabilities).toEqual(['mail.read']); // direct capabilities preserved
 expect(t.broker.access('google:subject','mail.read','agent')).toContain('agent');
});
it('agentClassroomGrantAcceptsItsCompanionScope',()=>{
 // scopesFor requests classroom.courses.readonly alongside
 // classroom.coursework.me.readonly — the companion must be in the requested
 // set, or every agent classroom grant would reject as SCOPE_MISMATCH. The
 // agent flow also requires an existing direct connection first.
 const t=setup({granted:['https://www.googleapis.com/auth/classroom.coursework.me.readonly','https://www.googleapis.com/auth/classroom.courses.readonly']});
 t.connect('manual');
 const result=t.connect('agent',['classroom.read']);
 expect(result.status).toBe('connected');
 expect(result.connection?.backgroundCapabilities).toEqual(['classroom.read']);
 expect(t.broker.access('google:subject','classroom.read','agent')).toContain('agent');
});
it('backgroundGrantRejectsDataScopesOutsideTheCapabilityMap',()=>{
 // A granted data scope that OrbitDesk has no capability mapping for (for
 // example gmail.modify) is not an identity equivalent and not requested —
 // the whole grant is rejected and nothing is stored.
 const t=setup({granted:['openid','https://www.googleapis.com/auth/gmail.modify']});
 expect(()=>t.connect('agent')).toThrow(/privileges beyond the background request/);
 expect(t.broker.listConnections('owner@example.test').some(c=>c.backgroundReady)).toBe(false);
});
it('separateBackgroundGrantSurvivesManualRelinkAndDisconnectClearsBoth',()=>{const t=setup();const id=t.connect('manual').connection!.id;t.connect('agent');const agent=t.broker.access(id,'mail.read','agent');expect(agent).toContain('agent');t.connect('manual');expect(t.broker.access(id,'mail.read','agent')).toBe(agent);expect(t.broker.listConnections('owner@example.test')[0].backgroundReady).toBe(true);t.broker.disconnect('owner@example.test',id);expect(()=>t.broker.access(id,'mail.read','agent')).toThrow();expect(t.resets).toContain(agent);});
it('agentGrantRequiresExistingManualAccount',()=>{const t=setup();expect(()=>t.connect('agent')).toThrow();});
it('recognizesLegacyGmailSendScopeWhenMailSendRequested',()=>{
 expect(scopesFor(['mail.send'])).toContain('https://www.googleapis.com/auth/gmail.compose');
 expect(scopesFor(['mail.send'])).not.toContain('https://www.googleapis.com/auth/gmail.send');
 const t=setup({granted:['https://www.googleapis.com/auth/gmail.send']});
 expect(()=>t.connect('agent',['mail.read'])).toThrow(/privileges beyond the background request/);
 const manual=t.connect('manual',['mail.send']);
 expect(manual.status).toBe('connected');
 expect(manual.connection?.capabilities).toEqual(['mail.send']);
 const agent=t.connect('agent',['mail.send']);
 expect(agent.status).toBe('connected');
 expect(agent.connection?.backgroundCapabilities).toEqual(['mail.send']);
});
