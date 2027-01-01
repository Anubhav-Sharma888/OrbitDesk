import {AppError,type SecretStore,type Capability,type HttpPort,type HttpRequest,type HttpResponse,type Codec} from '../shared/contracts.js';
import {OAuthBroker,scopesFor,type OAuthFactory,type GoogleIdentity} from '../accounts/oauth.js';
declare const OAuth2:any;
let lock:GoogleAppsScript.Lock.Lock|undefined;
let depth=0;
export function scriptAtomic<T>(work:()=>T):T {
 if(depth){depth++;try{return work()}finally{depth--}}
 lock??=LockService.getScriptLock();
 if(!lock.tryLock(3000))throw new AppError('BUSY','This workspace operation is already running; try again shortly');
 depth++;
 try{return work()}finally{depth--;lock.releaseLock()}
}
export class ScriptSecrets implements SecretStore {
 private properties=PropertiesService.getScriptProperties();
 get(key:string):string|null{return this.properties.getProperty(key)}
 set(key:string,value:string):void{this.properties.setProperty(key,value)}
 remove(key:string):void{this.properties.deleteProperty(key)}
 keys(prefix:string):string[]{return Object.keys(this.properties.getProperties()).filter(k=>k.startsWith(prefix))}
 atomic<T>(work:()=>T):T{return scriptAtomic(work)}
}
// Outbound application requests are restricted to the documented provider
// endpoints. AppsHttp is the guarded sink for those requests (defense in depth
// on top of GoogleTransport's origin and path whitelists, and it also covers
// the OAuth identity lookup); the vendored OAuth2.gs library performs its own
// token exchange calls against pinned, constant Google endpoints. Redirects
// are disabled and the scheme is fixed to https.
const outboundHosts:Record<string,boolean>={
 'gmail.googleapis.com':true,
 'www.googleapis.com':true,
 'classroom.googleapis.com':true,
 'openidconnect.googleapis.com':true,
 'api.groq.com':true,
 'generativelanguage.googleapis.com':true,
 'api.openai.com':true,
 'api.anthropic.com':true,
 'openrouter.ai':true,
 'api.deepseek.com':true,
 'api.mistral.ai':true,
 'api.x.ai':true,
 'api.together.xyz':true,
 'api.fireworks.ai':true,
 'tasks.googleapis.com':true,
 'docs.googleapis.com':true,
 'sheets.googleapis.com':true,
 'slides.googleapis.com':true,
 'people.googleapis.com':true
};
export function outboundHostAllowed(host:string):boolean {return outboundHosts[String(host).toLowerCase().replace(/\.$/,'')]===true}
// All application endpoints are portless: any explicit :port after the host is rejected.
export function outboundUrlAllowed(raw:string):boolean {
 if(!/^https:\/\//i.test(raw))return false;
 const host=raw.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i);
 return host!==null&&outboundHostAllowed(host[1]);
}
// Validates the optional account-chooser hint before it reaches the
// authorization URL: a plausible email of at most 200 characters, else ignored.
export function loginHintParam(params:Record<string,string>):string|null {
 const hint=params&&typeof params.hint==='string'?params.hint.trim():'';
 return hint&&hint.length<=200&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hint)?hint:null;
}
export class AppsHttp implements HttpPort {
 private extraHosts:Set<string>;
 constructor(extraAllowedHosts:readonly string[]=[]){
  this.extraHosts=new Set(
   extraAllowedHosts
    .map(h=>String(h).trim().toLowerCase().replace(/\.$/,''))
    .filter(h=>h.length>0&&h.includes('.')&&/^[a-z0-9.-]+$/.test(h))
  );
 }
 private allowed(raw:string):boolean {
  if(outboundUrlAllowed(raw))return true;
  if(!this.extraHosts.size||!/^https:\/\//i.test(raw))return false;
  const host=raw.match(/^https:\/\/([^/:?#]+)(?:[/?#]|$)/i);
  return host!==null&&this.extraHosts.has(host[1].toLowerCase().replace(/\.$/,''));
 }
 fetch(outbound:HttpRequest):HttpResponse {
  const target=String(outbound.url);
  if(!this.allowed(target))throw new AppError('BLOCKED_URL','Outbound requests are restricted to the documented provider endpoints');
  const cleanHeaders:Record<string,string>={'Content-Type':'application/json'};
  for(const [k,v] of Object.entries(outbound.headers)){
   const name=String(k).replace(/[^A-Za-z0-9\-]/g,'');
   const value=String(v).replace(/[\r\n]/g,' ');
   if(name.length===0)continue;
   cleanHeaders[name]=value;
  }
  const response=UrlFetchApp.fetch(target,{method:outbound.method.toLowerCase() as GoogleAppsScript.URL_Fetch.HttpMethod,headers:cleanHeaders,payload:outbound.body,muteHttpExceptions:true,followRedirects:false,validateHttpsCertificates:true});
  let json:unknown=null;try{const content=response.getContentText();json=content?JSON.parse(content):null}catch{json=null}
  const headers:Record<string,string>={};for(const [k,v]of Object.entries(response.getAllHeaders()))headers[k]=String(v);
  return {status:response.getResponseCode(),json,headers};
 }
}
export const appsClock={now:()=>Date.now(),iso:()=>new Date().toISOString()};
export const appsIds={next:()=>Utilities.getUuid(),hash:(value:string)=>Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,value,Utilities.Charset.UTF_8).map(v=>(v+256)%256).map(v=>v.toString(16).padStart(2,'0')).join('')};
export const appsCodec:Codec={
 encodeBase64Url:(s)=>Utilities.base64EncodeWebSafe(s,Utilities.Charset.UTF_8).replace(/=+$/,''),
 decodeBase64Url:(s)=>Utilities.newBlob(Utilities.base64DecodeWebSafe(s)).getDataAsString('UTF-8'),
 encodeBase64:(s)=>Utilities.base64Encode(s,Utilities.Charset.UTF_8)
};
export function configuredOwner():string {
 const owner=PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL')??'';
 if(!owner)throw new AppError('SETUP_REQUIRED','Set the private owner email before deployment');
 return owner.toLowerCase();
}
export function requireOwner():string {
 const actor=Session.getActiveUser().getEmail().toLowerCase();
 if(!actor||actor!==configuredOwner())throw new AppError('UNAUTHORIZED','Owner guard requires your signed-in owner account');
 return actor;
}
export class AppsOAuthFactory {
 service(name:string,capabilities:Capability[]=[],workflow:'manual'|'agent'='manual',redirectUri?:string){
  const properties=PropertiesService.getScriptProperties();
  const prefix=workflow==='agent'?'GOOGLE_AGENT':'GOOGLE';
  const clientId=properties.getProperty(prefix+'_CLIENT_ID'),clientSecret=properties.getProperty(prefix+'_CLIENT_SECRET');
  if(!clientId||!clientSecret)throw new AppError('SETUP_REQUIRED','Google sign-in credentials need configuration');
  lock??=LockService.getScriptLock();
  const service=OAuth2.createService(name)
   .setAuthorizationBaseUrl('https://accounts.google.com/o/oauth2/v2/auth')
   .setTokenUrl('https://oauth2.googleapis.com/token')
   .setClientId(clientId).setClientSecret(clientSecret).setCallbackFunction('authCallback')
   .setScope(scopesFor(capabilities).join(' ')).setParam('access_type','offline')
   .setParam('prompt','consent select_account')
   // Incremental scope carryover is intentional for direct (manual)
   // authorizations only. The background workflow must request exactly the
   // scopes selected for it — carryover would silently widen the scheduled
   // worker's privileges with the direct connection's calendar/send scopes.
   .setParam('include_granted_scopes',workflow==='agent'?'false':'true')
   .setPropertyStore(properties).setCache(CacheService.getScriptCache()).setLock(lock);
  if(redirectUri)service.setRedirectUri(redirectUri);
  return {
   authorizationUrl:(params:Record<string,string>)=>{
    if(redirectUri){
     // The OAuth2 library applies custom params after its default state.
     // This path validates an WorkEnvoy-signed state at /exec/oauth/secondary.
     service.setCodeVerififer(params.codeVerifier_).setParam('state',params.state);
    }else service.generateCodeVerifier();
    service.setCodeChallengeMethod('S256');
    // Bind Google's account chooser to the owner's hinted account when the hint
    // is plausible; setParam values become authorization URL query parameters,
    // while the params object itself is stored in the single-use state token.
    const hint=loginHintParam(params);
    if(hint)service.setParam('login_hint',hint);
    return service.getAuthorizationUrl(redirectUri?{}:params) as string},
   exchange:(callback:Record<string,string>)=>service.handleCallback({parameter:callback}) as boolean,
   identity:():GoogleIdentity=>{
    const response=new AppsHttp().fetch({url:'https://openidconnect.googleapis.com/v1/userinfo',method:'GET',headers:{Authorization:'Bearer '+service.getAccessToken()},followRedirects:false});
    if(response.status!==200||!response.json||typeof response.json!=='object')throw new AppError('IDENTITY_UNVERIFIED','Google identity could not be verified');
    const info=response.json as Record<string,unknown>;
    const token=service.getToken();
    return {sub:typeof info.sub==='string'?info.sub:'',email:typeof info.email==='string'?info.email:'',emailVerified:info.email_verified===true,scopes:typeof token?.scope==='string'?token.scope.split(/\s+/):[]};
   },
   accessToken:()=>service.getAccessToken() as string,
   reset:()=>{service.reset()}
  };
 }
}
function secondaryCallback(){
 const properties=PropertiesService.getScriptProperties();
 const redirectUri=properties.getProperty('GOOGLE_SECONDARY_CALLBACK_URL');
 const key=properties.getProperty('WORKENVOY_OAUTH_STATE_KEY');
 if(!redirectUri&&!key)return undefined;
 if(!redirectUri||!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec\/oauth\/secondary$/.test(redirectUri)||!key||!/^[a-f0-9]{64}$/i.test(key)){
  throw new AppError('SETUP_REQUIRED','The secondary Google callback needs configuration');
 }
 return {redirectUri,derive:(purpose:'state'|'verifier',id:string)=>
  Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature('workenvoy-secondary-oauth:'+purpose+':'+id,key)).replace(/=+$/,'')
 };
}
export function productionBroker():OAuthBroker {return new OAuthBroker({owner:configuredOwner(),secrets:new ScriptSecrets(),factory:new AppsOAuthFactory(),clock:appsClock,ids:appsIds,secondaryCallback})}
export function safeError(error:unknown):{code:string;message:string} {
 return error instanceof AppError?{code:error.code,message:error.message}:{code:'INTERNAL_ERROR',message:'The operation could not be completed'};
}
