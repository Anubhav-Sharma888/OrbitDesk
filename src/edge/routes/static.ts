import {
  buildAssetLinksJson,
  buildOfflineSafeServiceWorker,
  renderPrivacyPolicyHtml,
  renderTermsOfServiceHtml,
} from './compliance.js';
import type { EdgeEnv } from '../types.js';

const BOOT_JS =
  "(function(){try{var t=localStorage.getItem('orbitdesk_theme');var mode=(t==='dark'||t==='light')?t:(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.dataset.theme=mode;var m=document.querySelector('meta[name=\"theme-color\"]');if(m)m.setAttribute('content',mode==='dark'?'#0F1616':'#F3F6F5');if(window.OrbitDeskNative&&typeof window.OrbitDeskNative.setThemeMode==='function'){window.OrbitDeskNative.setThemeMode(mode);}}catch(e){document.documentElement.dataset.theme='light';}})();";

const SW_JS = buildOfflineSafeServiceWorker('orbitdesk-shell-v5');

const DEFAULT_FALLBACK_HTML =
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OrbitDesk Edge</title><body style="background:#0a0d16;color:#f5f7ff;font-family:system-ui,sans-serif;padding:40px"><h1>OrbitDesk Edge</h1><p>Build with <code>npm run build:edge</code> to embed the v3 Living Orbit UI.</p><p><a href="/oauth/login" style="color:#10e8b8">Sign in with Google</a></p></body></html>';

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">' +
  '<stop stop-color="#006194"/><stop offset="1" stop-color="#006A61"/></linearGradient></defs>' +
  '<rect width="64" height="64" rx="16" fill="url(#g)"/>' +
  '<circle cx="32" cy="32" r="10" fill="#F7F9FF"/>' +
  '<ellipse cx="32" cy="32" rx="22" ry="9" transform="rotate(-24 32 32)" stroke="#86F2E4" stroke-width="3.2"/>' +
  '<circle cx="49" cy="24" r="3.6" fill="#FFB2B7"/></svg>';

const MANIFEST_JSON = JSON.stringify({
  name: 'OrbitDesk',
  short_name: 'OrbitDesk',
  description: 'Unified command center for 9 Google Workspace apps, BYOK Gemini AI Agent, and Remote MCP.',
  start_url: '/',
  display: 'standalone',
  background_color: '#F3F6F5',
  theme_color: '#1A6F67',
  orientation: 'portrait-primary',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
});

export function syncHexHash(input: string): string {
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0x9e3779b1];
  return seeds
    .map((seed, idx) => {
      let h = seed >>> 0;
      for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 0x01000193 + idx * 2) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    })
    .join('');
}

export function securityHeaders(
  extra: Record<string, string> = {},
  scriptSrcHashes: string[] = []
): Record<string, string> {
  const scriptSrc =
    scriptSrcHashes.length > 0
      ? `'self' ${scriptSrcHashes.map(h => `'sha256-${h}'`).join(' ')}`
      : "'self'";
  return {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'content-security-policy':
      `default-src 'self'; connect-src 'self'; font-src https://fonts.gstatic.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; script-src ${scriptSrc}; img-src 'self' data: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com https://accounts.zoho.com https://accounts.zoho.in https://accounts.zoho.eu https://accounts.zoho.com.au https://accounts.zoho.jp https://accounts.zoho.sa https://accounts.zohocloud.ca`,
    ...extra,
  };
}

export function jsonResp(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: securityHeaders({
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    }),
  });
}

export interface CachedHtmlMeta {
  etag: string;
  scriptHashes: string[];
}

const htmlMetaCache = new Map<string, CachedHtmlMeta>();

export function computeWeakEtag(content: string): string {
  return `W/"${content.length.toString(16)}-${syncHexHash(content).slice(0, 16)}"`;
}

export function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, '');
  const target = normalize(etag);
  return header
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || normalize(part) === target);
}

function extractInlineScriptContents(html: string): string[] {
  const scripts: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const body = match[2] ?? '';
    if (body.length > 0) scripts.push(body);
  }
  return scripts;
}

export async function getHtmlMeta(html: string): Promise<CachedHtmlMeta> {
  const key = `${html.length}:${syncHexHash(html)}`;
  const cached = htmlMetaCache.get(key);
  if (cached) return cached;
  const etag = computeWeakEtag(html);
  const inlineScripts = extractInlineScriptContents(html);
  const scriptHashes: string[] = [];
  const enc = new TextEncoder();
  const seen = new Set<string>();
  for (const scriptBody of inlineScripts) {
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(scriptBody));
    const bytes = new Uint8Array(digest);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = btoa(bin);
    if (!seen.has(b64)) {
      seen.add(b64);
      scriptHashes.push(b64);
    }
  }
  const meta: CachedHtmlMeta = { etag, scriptHashes };
  if (htmlMetaCache.size > 16) htmlMetaCache.clear();
  htmlMetaCache.set(key, meta);
  return meta;
}

const BOOT_JS_ETAG = computeWeakEtag(BOOT_JS);
const SW_JS_ETAG = computeWeakEtag(SW_JS);

export interface StaticRouteOptions {
  version: string;
  uiHtml?: string;
}

export async function handleStaticRoute(
  request: Request,
  env: EdgeEnv,
  options: StaticRouteOptions
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  // Health check — zero secrets exposed. Uses O(1) LIMIT 1 probe instead of full COUNT(*).
  if (path === '/api/health' && method === 'GET') {
    let d1: 'ok' | 'error' = 'ok';
    try {
      await env.DB.prepare('SELECT 1 AS ok FROM tenants LIMIT 1').first();
    } catch {
      d1 = 'error';
    }
    const mode = env.ORBITDESK_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted';
    return jsonResp(
      { ok: d1 === 'ok', mode, version: options.version, d1 },
      d1 === 'ok' ? 200 : 503
    );
  }

  // Public compliance pages (Haven v3.0, zero inline scripts)
  if (path === '/privacy' && (method === 'GET' || method === 'HEAD')) {
    const html = renderPrivacyPolicyHtml(env.ORBITDESK_BASE_URL);
    const etag = computeWeakEtag(html);
    const headers = securityHeaders({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      etag,
    });
    if (ifNoneMatchMatches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers,
    });
  }

  if (path === '/terms' && (method === 'GET' || method === 'HEAD')) {
    const html = renderTermsOfServiceHtml(env.ORBITDESK_BASE_URL);
    const etag = computeWeakEtag(html);
    const headers = securityHeaders({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      etag,
    });
    if (ifNoneMatchMatches(request.headers.get('if-none-match'), etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers,
    });
  }

  // Android App Links Digital Asset Links (returns [] safely when unconfigured)
  if (path === '/.well-known/assetlinks.json' && (method === 'GET' || method === 'HEAD')) {
    const rawFingerprints = env.ANDROID_APP_CERT_SHA256 ?? '';
    const fingerprints = rawFingerprints
      .split(',')
      .map(part => part.trim())
      .filter(Boolean);
    const pkg = env.ANDROID_PACKAGE_NAME?.trim() || 'com.orbitdesk.app';
    let payload: unknown[] = [];
    if (fingerprints.length > 0) {
      try {
        payload = buildAssetLinksJson(pkg, fingerprints);
      } catch {
        payload = [];
      }
    }
    return new Response(method === 'HEAD' ? null : JSON.stringify(payload), {
      status: 200,
      headers: securityHeaders({
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      }),
    });
  }

  // Embedded v3 Living Orbit UI
  if ((path === '/' || path === '/index.html') && (method === 'GET' || method === 'HEAD')) {
    const html = options.uiHtml || DEFAULT_FALLBACK_HTML;
    const meta = await getHtmlMeta(html);
    const headers = securityHeaders(
      {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'private, no-cache',
        'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
        etag: meta.etag,
      },
      meta.scriptHashes
    );
    if (ifNoneMatchMatches(request.headers.get('if-none-match'), meta.etag)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers,
    });
  }

  // External theme/native boot script (CSP script-src 'self' friendly)
  if (path === '/boot.js' && (method === 'GET' || method === 'HEAD')) {
    const headers = securityHeaders({
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=3600',
      etag: BOOT_JS_ETAG,
    });
    if (ifNoneMatchMatches(request.headers.get('if-none-match'), BOOT_JS_ETAG)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === 'HEAD' ? null : BOOT_JS, {
      status: 200,
      headers,
    });
  }

  if (path === '/favicon.ico' && method === 'GET') {
    return new Response(null, { status: 204, headers: securityHeaders() });
  }

  // PWA icon, manifest & safe shell service worker (never caches /api/*, /oauth/*, or /mcp)
  if (path === '/icon.svg' && (method === 'GET' || method === 'HEAD')) {
    return new Response(method === 'HEAD' ? null : ICON_SVG, {
      status: 200,
      headers: securityHeaders({
        'content-type': 'image/svg+xml; charset=utf-8',
        'cache-control': 'public, max-age=86400',
      }),
    });
  }

  if (path === '/manifest.webmanifest' && (method === 'GET' || method === 'HEAD')) {
    return new Response(method === 'HEAD' ? null : MANIFEST_JSON, {
      status: 200,
      headers: securityHeaders({
        'content-type': 'application/manifest+json; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      }),
    });
  }

  if (path === '/sw.js' && (method === 'GET' || method === 'HEAD')) {
    const headers = securityHeaders({
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
      etag: SW_JS_ETAG,
    });
    if (ifNoneMatchMatches(request.headers.get('if-none-match'), SW_JS_ETAG)) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(method === 'HEAD' ? null : SW_JS, {
      status: 200,
      headers,
    });
  }

  return null;
}
