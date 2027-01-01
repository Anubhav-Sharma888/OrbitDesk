import {it,expect,beforeAll} from 'vitest';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {installAppScriptFakes} from '../helpers/appsscript-fakes.js';
let code:string;
beforeAll(()=>{execFileSync('node',['scripts/build.mjs'],{cwd:process.cwd(),stdio:'pipe'});code=readFileSync('dist/apps-script/Code.gs','utf8')});
it('deployedAppsScriptBundleDefinesTheGlobalEntrypointsAndVendorLibrary',()=>{
 // The deployed Code.gs concatenates the vendored OAuth2 library, the bundled
 // server IIFE and the four global wrappers; verify those statically because
 // behavior is exercised against the ESM twin built from the same entrypoint.
 for(const name of ['doGet','rpc','authCallback','scheduledSync'])expect(code).toContain(`function ${name}(argument) { return WorkEnvoyServer.${name}(argument); }`);
 expect(code).toContain('WorkEnvoyServer');
 expect(code.toLowerCase()).toContain('oauth2');
});
it('serverEntryPointsFailClosedForAnEmptyActiveIdentity',async()=>{
 // Import the ESM twin (same entrypoint as the deployed bundle) with mocked
 // Apps Script globals; the rpc guard must derive identity only from the
 // session and must never leak restricted properties.
 const secretMarker=['private','restricted','value'].join('-');
 const html=(s:string)=>({getContent:()=>s,setTitle(){return this},addMetaTag(){return this}});
 (globalThis as any).HtmlService={createHtmlOutput:html,createTemplateFromFile:()=>({evaluate(){return this},setTitle(){return this},addMetaTag(){return this}})};
 (globalThis as any).ContentService={createTextOutput:html};
 (globalThis as any).PropertiesService={getScriptProperties:()=>({getProperty:(key:string)=>key==='OWNER_EMAIL'?'owner@example.com':secretMarker})};
 (globalThis as any).Session={getActiveUser:()=>({getEmail:()=>''}),getEffectiveUser:()=>({getEmail:()=>'owner@example.com'})};
 const server=await import('../../dist/testable/server.mjs');
 for(const name of ['doGet','rpc','authCallback','scheduledSync'])expect(typeof (server as any)[name]).toBe('function');
 const result=(server as any).rpc({type:'state.get',requestId:'r1',payload:{}});
 expect(result).toMatchObject({ok:false,error:{code:'UNAUTHORIZED'}});
 expect((server as any).doGet().getContent()).toContain('Owner access required');
 expect(JSON.stringify(result)).not.toContain(secretMarker);
});

it('the deployed secondary callback exchanges a PKCE code through the vendored OAuth2 library',()=>{
 const owner='owner@example.test',email='secondary@example.test';
 const redirectUri='https://script.google.com/macros/s/callback-deployment/exec/oauth/secondary';
 const env=installAppScriptFakes(owner);
 try{
  env.properties.STORAGE_SPREADSHEET_ID='sheet-1';
  env.properties.GOOGLE_SECONDARY_CALLBACK_URL=redirectUri;
  env.properties.WORKENVOY_OAUTH_STATE_KEY='ab'.repeat(32);
  env.onRequest(call=>call.url==='https://oauth2.googleapis.com/token'
   ? {status:200,json:{access_token:'fixture-token',expires_in:3600,scope:'https://www.googleapis.com/auth/gmail.readonly'}}
   : {status:200,json:{sub:'secondary-id',email,email_verified:true}});
  const stateToken={withMethod:()=>stateToken,withArgument:()=>stateToken,withTimeout:()=>stateToken,createToken:()=>'legacy-state-token'};
  const globals=globalThis as Record<string,unknown>;
  const script=Object.assign(Object.fromEntries(['PropertiesService','SpreadsheetApp','Session','LockService','CacheService','Utilities','UrlFetchApp','ContentService'].map(name=>[name,globals[name]])),{
   ScriptApp:{newStateToken:()=>stateToken}
  });
  runInNewContext(code,script);
  const deployed=script as typeof script & {
   rpc(command:unknown):{ok:boolean;value:{authorizationUrl:string}};
   doGet(event:unknown):{getContent():string};
  };
  const connect=deployed.rpc({type:'account.connect',requestId:'connect-1',payload:{email,capabilities:['mail.read']}});
  expect(connect.ok).toBe(true);
  const url=new URL(connect.value.authorizationUrl);
  const state=url.searchParams.get('state');
  expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
  expect(state).toMatch(/^[\w-]+\.[\w-]{43}$/);
  env.setActiveUser(email);
  expect(deployed.doGet({pathInfo:'oauth/secondary',parameter:{state,code:'fixture-code'}}).getContent()).toContain('Google account connected');
  const exchange=env.requestsTo('oauth2.googleapis.com')[0]?.payload as unknown as Record<string,string>;
  expect(exchange).toMatchObject({code:'fixture-code',redirect_uri:redirectUri});
  expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(exchange.code_verifier).digest('base64url'));
 }finally{env.restore()}
});
