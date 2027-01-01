// Builds the self-contained offline sample-mode HTML asset bundled into the Android WebView APK.
// Reproducible locally and in GitHub Actions CI.
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const outDir = resolve(root, 'android/app/src/main/assets');
const outFile = resolve(outDir, 'workenvoy.html');

await mkdir(outDir, { recursive: true });

const demoBuild = await build({
  entryPoints: [resolve(root, 'src/app/demo-backend.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'WorkEnvoyDemo',
  platform: 'browser',
  target: 'es2020',
  alias: {
    'node:crypto': resolve(root, 'android/demo-crypto-shim.js'),
  },
  write: false,
  logLevel: 'silent',
});

const uiBuild = await build({
  entryPoints: [resolve(root, 'src/ui/main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  write: false,
  logLevel: 'silent',
});

const cssBuild = await build({
  entryPoints: [resolve(root, 'src/ui/styles.css')],
  bundle: true,
  minify: true,
  write: false,
  logLevel: 'silent',
});

const demoJs = demoBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const uiJs = uiBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = cssBuild.outputFiles[0].text;
let html = await readFile(resolve(root, 'src/ui/index.html'), 'utf8');

const shim = `<script>${demoJs}</script>
<script>
(function(){
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function') {
    crypto.randomUUID = function(){
      if (typeof crypto.getRandomValues === 'function') {
        var b = new Uint8Array(16);
        crypto.getRandomValues(b);
        b[6] = (b[6] & 15) | 64;
        b[8] = (b[8] & 63) | 128;
        var h = Array.from(b, function(x){ return x.toString(16).padStart(2, '0'); }).join('');
        return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
      }
      return 'demo-'+Date.now().toString(16)+'-'+Math.random().toString(16).slice(2,12);
    };
  }
  var backend = window.WorkEnvoyDemo.createDemoBackend();
  function invoke(cmd, ok, fail) {
    try {
      var res = backend.handle(cmd);
      setTimeout(function(){ if (ok) ok(res); }, 0);
    } catch (err) {
      setTimeout(function(){ if (fail) fail(err); }, 0);
    }
  }
  function runner(ok, fail) {
    return {
      withSuccessHandler: function(h){ return runner(h, fail); },
      withFailureHandler: function(h){ return runner(ok, h); },
      rpc: function(cmd){ invoke(cmd, ok, fail); }
    };
  }
  window.google = { script: { run: runner(null, null) } };
})();
</script>`;

html = html
  .replace(/<link\b[^>]*rel=["']manifest["'][^>]*>/i, '')
  .replace(/<link\b[^>]*href=["']\/styles\.css["'][^>]*>/i, () => `<style>${css}</style>`)
  .replace(/<script\b[^>]*src=["']\/client\.js["'][^>]*>\s*<\/script>/i, () => `${shim}\n<script data-workenvoy-app>${uiJs}</script>`);

await writeFile(outFile, html, 'utf8');
console.log(`Built android/app/src/main/assets/workenvoy.html (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KiB).`);
