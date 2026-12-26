import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const EDGE_PWA_HEAD_TAGS = `  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">`;

async function buildFreshEdgeUiHtml() {
  // Always compile fresh from src/ui/* so dist/edge/worker.mjs never embeds a stale dist/apps-script/Index.html.
  const [uiBuild, shimBuild, cssBuild, indexHtml] = await Promise.all([
    build({
      entryPoints: ['src/ui/main.ts'],
      bundle: true,
      format: 'iife',
      target: 'es2020',
      platform: 'browser',
      minify: true,
      write: false,
      logLevel: 'silent',
    }),
    build({
      entryPoints: ['src/ui/edge-shim.ts'],
      bundle: true,
      format: 'iife',
      target: 'es2020',
      platform: 'browser',
      minify: true,
      write: false,
      logLevel: 'silent',
    }),
    build({
      entryPoints: ['src/ui/styles.css'],
      bundle: true,
      minify: true,
      write: false,
      logLevel: 'silent',
    }),
    readFile('src/ui/index.html', 'utf8'),
  ]);

  const js = uiBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const shimJs = shimBuild.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const css = cssBuild.outputFiles[0].text.trim();
  let html = indexHtml;

  // Replace the inline theme boot script with /boot.js for edge only (src/ui/index.html stays intact for Apps Script).
  const inlineBootPattern = /<script>((?:(?!<\/script>)[\s\S])*?orbitdesk_theme(?:(?!<\/script>)[\s\S])*?)<\/script>/i;
  if (!inlineBootPattern.test(html)) {
    throw new Error('Expected inline orbitdesk_theme boot script in src/ui/index.html');
  }
  html = html.replace(inlineBootPattern, () => '<script src="/boot.js"></script>');

  // Inject PWA manifest & icon links only for Edge / standalone web (never Apps Script iframe).
  html = html.replace(/<\/head>/i, () => `${EDGE_PWA_HEAD_TAGS}\n</head>`);
  html = html.replace(/<link\b[^>]*href=["']\/styles\.css["'][^>]*>/i, () => `<style>${css}</style>`);

  // Deterministic injection immediately before the app script marker.
  const shimTag = `<script data-orbitdesk-shim>${shimJs}</script>`;
  const appTag = `<script data-orbitdesk-app>${js}</script>`;
  const appScriptPattern = /<script\b[^>]*src=["']\/client\.js["'][^>]*>\s*<\/script>/i;
  if (appScriptPattern.test(html)) {
    html = html.replace(appScriptPattern, () => `${shimTag}\n${appTag}`);
  } else {
    html = html.replace(/<\/body>/i, () => `${shimTag}\n${appTag}\n</body>`);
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

console.log(`Built dist/edge/worker.mjs: ${fmtSize(workerBytes)} raw, ${fmtSize(workerGzip)} gzipped (includes minified Haven v3.0 UI & edge-shim).`);
console.log(`Built dist/edge/node-server.mjs: ${fmtSize(nodeBytes)} raw.`);

if (workerResult.errors.length || nodeResult.errors.length) {
  process.exit(1);
}
for (const forbidden of ['AIzaSy', 'gsk_']) {
  if (workerCode.includes(forbidden)) {
    throw new Error(`Security check failed: unexpected key prefix "${forbidden}" found in dist/edge/worker.mjs`);
  }
}
