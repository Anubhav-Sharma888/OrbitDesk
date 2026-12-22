import {createHash} from 'node:crypto';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {authCallback,doGet,rpc} from '../../src/app/entrypoints.js';
import {productionBroker} from '../../src/app/runtime.js';
import {installAppScriptFakes} from '../helpers/appsscript-fakes.js';

const owner='owner@example.com';
const secondary='secondary@example.com';
const redirect='https://script.google.com/macros/s/test-deployment/exec/oauth/secondary';
let env:ReturnType<typeof installAppScriptFakes>;
beforeEach(()=>{
 env=installAppScriptFakes(owner);
 env.properties.GOOGLE_SECONDARY_CALLBACK_URL=redirect;
 env.properties.ORBITDESK_OAUTH_STATE_KEY='03'.repeat(32);
 env.onRequest(()=>({status:200,json:{sub:'secondary-id',email:secondary,email_verified:true}}));
});
afterEach(()=>env.restore());

function begin(workflow:'manual'|'agent'='manual'){
 return new URL(productionBroker().beginConnection(owner,['mail.read'],secondary,workflow).authorizationUrl);
}
function visit(state:string,code='test-code'){
 return doGet({pathInfo:'oauth/secondary',parameter:{state,code}}).getContent();
}

it('links a secondary account without the owner browser session, using the original redirect and saved PKCE verifier',()=>{
 const url=begin();
 expect(url.searchParams.get('redirect_uri')).toBe(redirect);
 expect(url.searchParams.get('code_challenge_method')).toBe('S256');
 // Only the public callback path may run without an authenticated owner.
 env.setActiveUser('secondary@example.com');
 expect(doGet({}).getContent()).toContain('Owner access required');
 expect(rpc({type:'state.get',requestId:'secondary',payload:{}})).toMatchObject({ok:false,error:{code:'UNAUTHORIZED'}});
 const state=url.searchParams.get('state')!;
 expect(visit(state.slice(0,-1)+(state.endsWith('A')?'B':'A'))).toContain('could not');
 expect(env.exchanges).toHaveLength(0);
 expect(visit(state)).toContain('Google account connected');
 expect(env.exchanges).toHaveLength(1);
 const exchange=env.exchanges[0]!;
 expect(exchange.redirectUri).toBe(redirect);
 expect(exchange.callback.codeVerifier_).toMatch(/^[A-Za-z0-9_-]{43}$/);
 expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(exchange.callback.codeVerifier_).digest('base64url'));
 expect(url.toString()).not.toContain(exchange.callback.codeVerifier_!);
 expect(productionBroker().listConnections(owner)).toMatchObject([{email:secondary,capabilities:['mail.read'],backgroundReady:false}]);
 expect(visit(state)).toContain('could not');
 expect(env.exchanges).toHaveLength(1);
});

it('keeps owner authorization on the existing callback and rejects the wrong secondary account',()=>{
 const broker=productionBroker();
 const legacy=broker.beginConnection(owner,['mail.read'],owner);
 expect(new URL(legacy.authorizationUrl).searchParams.get('redirect_uri')).toBeNull();
 expect(visit(legacy.pendingId)).toContain('could not');
 const url=begin();
 const id=url.searchParams.get('state')!.split('.')[0]!;
 expect(authCallback({parameter:{pendingId:id,serviceName:'orbitdesk_manual_'+id,code:'test-code'}}).getContent()).toContain('could not');
 expect(env.exchanges).toHaveLength(0);
 env.onRequest(()=>({status:200,json:{sub:'wrong',email:'wrong@example.com',email_verified:true}}));
 expect(visit(url.searchParams.get('state')!)).toContain('could not');
 expect(broker.listConnections(owner)).toEqual([]);
});

it('links a separate secondary background grant and requires an existing direct connection',()=>{
 const agentWithoutDirect=begin('agent');
 expect(visit(agentWithoutDirect.searchParams.get('state')!)).toContain('could not');
 expect(visit(begin().searchParams.get('state')!)).toContain('Google account connected');
 expect(visit(begin('agent').searchParams.get('state')!)).toContain('Google account connected');
 expect(productionBroker().listConnections(owner)).toMatchObject([{email:secondary,capabilities:['mail.read'],backgroundCapabilities:['mail.read'],backgroundReady:true}]);
});

it('rejects an expired callback without changing existing owner grants',()=>{
 const broker=productionBroker();
 const legacy=broker.beginConnection(owner,['mail.read'],owner);
 env.onRequest(()=>({status:200,json:{sub:'owner-id',email:owner,email_verified:true}}));
 expect(authCallback({parameter:{pendingId:legacy.pendingId,serviceName:legacy.serviceName,code:'owner-code'}}).getContent()).toContain('Google account connected');
 const state=begin().searchParams.get('state')!;
 const id=state.split('.')[0]!;
 const key='pending:'+id;
 const expired={...JSON.parse(env.properties[key]!),expires:0};
 env.properties[key]=JSON.stringify(expired);
 expect(visit(state)).toContain('could not');
 expect(env.exchanges).toHaveLength(1);
 expect(broker.listConnections(owner)).toMatchObject([{email:owner,capabilities:['mail.read']}]);
});

it('accepts trailing slash in oauth/secondary/ pathInfo and rejects non-callback paths',()=>{
 const url=begin();
 const state=url.searchParams.get('state')!;
 // Trailing slash normalized
 expect(doGet({pathInfo:'oauth/secondary/',parameter:{state,code:'test-code'}}).getContent()).toContain('Google account connected');
 // Any other path fails closed for non-owner
 env.setActiveUser('attacker@example.com');
 expect(doGet({pathInfo:'admin'}).getContent()).toContain('Owner access required');
 expect(doGet({pathInfo:'oauth/other'}).getContent()).toContain('Owner access required');
});

it('rejects malformed, oversized, or simultaneous code and error parameters fail-closed',()=>{
 const url=begin();
 const state=url.searchParams.get('state')!;
 // Missing both code and error
 expect(doGet({pathInfo:'oauth/secondary',parameter:{state}}).getContent()).toContain('could not');
 // Both code and error supplied
 expect(doGet({pathInfo:'oauth/secondary',parameter:{state,code:'code-1',error:'access_denied'}}).getContent()).toContain('could not');
 // Code over 4096 bytes
 expect(doGet({pathInfo:'oauth/secondary',parameter:{state,code:'a'.repeat(4097)}}).getContent()).toContain('could not');
 // Error over 200 bytes
 expect(doGet({pathInfo:'oauth/secondary',parameter:{state,error:'e'.repeat(201)}}).getContent()).toContain('could not');
 // Duplicate parameters (HTTP Parameter Pollution)
 expect(doGet({pathInfo:'oauth/secondary',parameter:{state,code:'test-code'},parameters:{state:[state],code:['test-code','malicious-code']}}).getContent()).toContain('could not');
 expect(env.exchanges).toHaveLength(0);
});

 it('rejects secondary background grants with unsolicited extra scopes like mail.send',()=>{
  const broker=productionBroker();
  expect(visit(begin().searchParams.get('state')!)).toContain('Google account connected');
  const agentUrl=begin('agent');
  const state=agentUrl.searchParams.get('state')!;
  // Simulate Google returning an unrequested send scope in the token response
  env.setGrantedScope('https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose');
  expect(visit(state)).toContain('could not');
  const connection=broker.listConnections(owner).find(c=>c.email===secondary);
  expect(connection?.backgroundReady).toBe(false);
  expect(connection?.backgroundCapabilities??[]).toEqual([]);
 });
