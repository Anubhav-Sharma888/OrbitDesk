import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const EDGE_PWA_HEAD_TAGS = `  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">`;

const EDGE_RPC_SHIM = `<script>(function(){
if(window.google&&window.google.script&&window.google.script.run)return;
window.__orbitdeskEdge=true;
window.google={script:{run:{
  withSuccessHandler:function(ok){
    var fail=function(){};
    var chain={
      withFailureHandler:function(fn){fail=fn;return chain;},
      rpc:function(cmd){
        var headers={'content-type':'application/json'};
        try{
          var token=window.OrbitDeskNative&&typeof window.OrbitDeskNative.getSessionToken==='function'?window.OrbitDeskNative.getSessionToken():'';
          if(token)headers['authorization']='Bearer '+token;
        }catch(e){}
        if(cmd&&cmd.type==='draft.send'&&cmd.payload&&cmd.payload.instruction==='send'){
          headers['x-orbitdesk-confirm']='send';
        }
        fetch('/api/rpc',{method:'POST',credentials:'same-origin',headers:headers,body:JSON.stringify(cmd)})
          .then(function(r){
            var timing=r.headers.get('server-timing');
            if(timing)window.__orbitdeskLastTiming=timing;
            return r.json().catch(function(){
              if(r.status===401)return {ok:false,error:{code:'UNAUTHENTICATED',message:'Sign in with Google to open your OrbitDesk workspace.'}};
              return {ok:false,error:{code:'INVALID_RESPONSE',message:'Edge server returned HTTP '+r.status}};
            });
          })
          .then(ok,function(e){fail(e||{message:'Edge server unreachable.'});});
      }
    };
    return chain;
  }
}}};
})();</script>`;

async function buildFreshEdgeUiHtml() {
  // Always compile fresh from src/ui/* so dist/edge/worker.mjs never embeds a stale dist/apps-script/Index.html.
  const uiBuild = await build({
    entryPoints: ['src/ui/main.ts'],
    bundle: true,
    format: 'iife',
    target: 'es2020',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
  });
  const js = uiBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const css = await readFile('src/ui/styles.css', 'utf8');
  let html = await readFile('src/ui/index.html', 'utf8');

  // Inject PWA manifest & icon links only for Edge / standalone web (never Apps Script iframe).
  html = html.replace(/<\/head>/i, () => `${EDGE_PWA_HEAD_TAGS}\n</head>`);
  html = html.replace(/<link\b[^>]*href=["']\/styles\.css["'][^>]*>/i, () => `<style>${css}</style>`);

  // Deterministic injection immediately before the app script marker (never touches inline <head> scripts).
  const appScriptPattern = /<script\b[^>]*src=["']\/client\.js["'][^>]*>\s*<\/script>/i;
  if (appScriptPattern.test(html)) {
    html = html.replace(appScriptPattern, () => `${EDGE_RPC_SHIM}\n<script data-orbitdesk-app>${js}</script>`);
  } else {
    html = html.replace(/<\/body>/i, () => `${EDGE_RPC_SHIM}\n<script data-orbitdesk-app>${js}</script>\n</body>`);
  }
  return html;
}

function fmtSize(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

await mkdir('dist/edge', { recursive: true });
const edgeHtml = await buildFreshEdgeUiHtml();

const workerResult = await build({
  entryPoints: ['src/edge/worker.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'browser', 'import', 'default'],
  outfile: 'dist/edge/worker.mjs',
  define: {
    __ORBITDESK_UI_HTML__: JSON.stringify(edgeHtml),
  },
  minify: true,
  logLevel: 'info',
});

const nodeResult = await build({
  entryPoints: ['src/edge/node-server.ts'],
  bundle: true,
  format: 'esm',
  target: 'node24',
  platform: 'node',
  outfile: 'dist/edge/node-server.mjs',
  define: {
    __ORBITDESK_UI_HTML__: JSON.stringify(edgeHtml),
  },
  logLevel: 'info',
});

const workerCode = await readFile('dist/edge/worker.mjs', 'utf8');
const workerBytes = Buffer.byteLength(workerCode, 'utf8');
const workerGzip = gzipSync(workerCode).byteLength;
const nodeBytes = (await readFile('dist/edge/node-server.mjs')).byteLength;

console.log(`Built dist/edge/worker.mjs: ${fmtSize(workerBytes)} raw, ${fmtSize(workerGzip)} gzipped (includes fresh embedded v3 Living Orbit UI).`);
console.log(`Built dist/edge/node-server.mjs: ${fmtSize(nodeBytes)} raw.`);

if (workerResult.errors.length || nodeResult.errors.length) {
  process.exit(1);
}
for (const forbidden of ['AIzaSy', 'gsk_']) {
  if (workerCode.includes(forbidden)) {
    throw new Error(`Security check failed: unexpected key prefix "${forbidden}" found in dist/edge/worker.mjs`);
  }
}
