import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const EDGE_RPC_SHIM = `<script>(function(){
if(window.google&&window.google.script&&window.google.script.run)return;
window.__orbitdeskEdge=true;
window.google={script:{run:{
  withSuccessHandler:function(ok){
    var fail=function(){};
    var chain={
      withFailureHandler:function(fn){fail=fn;return chain;},
      rpc:function(cmd){
        fetch('/api/rpc',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(cmd)})
          .then(function(r){
            var timing=r.headers.get('server-timing');
            if(timing)window.__orbitdeskLastTiming=timing;
            return r.json().catch(function(){return {ok:false,error:{code:'INVALID_RESPONSE',message:'Edge server returned HTTP '+r.status}};});
          })
          .then(ok,function(e){fail(e||{message:'Edge server unreachable.'});});
      }
    };
    return chain;
  }
}}};
})();</script>`;

async function loadUiHtml() {
  const prebuilt = 'dist/apps-script/Index.html';
  let html;
  if (existsSync(prebuilt)) {
    html = await readFile(prebuilt, 'utf8');
  } else if (existsSync('src/ui/index.html') && existsSync('src/ui/main.ts')) {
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
    html = (await readFile('src/ui/index.html', 'utf8'))
      .replace(/<link\b[^>]*href=["']\/styles\.css["'][^>]*>/i, `<style>${css}</style>`)
      .replace(/<script\b[^>]*src=["']\/client\.js["'][^>]*>\s*<\/script>/i, `<script>${js}</script>`);
  } else {
    html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>OrbitDesk Edge</title><body><h1>OrbitDesk Edge</h1><p>UI bundle unavailable.</p></body></html>';
  }

  // Inject lightweight google.script.run -> /api/rpc shim before the app script.
  if (/<script>/i.test(html)) {
    return html.replace(/<script>/i, `${EDGE_RPC_SHIM}\n<script>`);
  }
  return html.replace(/<\/body>/i, `${EDGE_RPC_SHIM}\n</body>`);
}

function fmtSize(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

await mkdir('dist/edge', { recursive: true });
const edgeHtml = await loadUiHtml();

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

// Sanity-check no raw API key patterns slipped into edge bundle.
const workerCode = await readFile('dist/edge/worker.mjs', 'utf8');
const workerBytes = Buffer.byteLength(workerCode, 'utf8');
const workerGzip = gzipSync(workerCode).byteLength;
const nodeBytes = (await readFile('dist/edge/node-server.mjs')).byteLength;

console.log(`Built dist/edge/worker.mjs: ${fmtSize(workerBytes)} raw, ${fmtSize(workerGzip)} gzipped (includes embedded v3 Living Orbit UI).`);
console.log(`Built dist/edge/node-server.mjs: ${fmtSize(nodeBytes)} raw.`);

if (workerResult.errors.length || nodeResult.errors.length) {
  process.exit(1);
}
// Ensure wrangler/build artifacts never contain hardcoded sample keys.
for (const forbidden of ['AIzaSy', 'gsk_']) {
  if (workerCode.includes(forbidden)) {
    throw new Error(`Security check failed: unexpected key prefix "${forbidden}" found in dist/edge/worker.mjs`);
  }
}
