import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  renderGuidedSetupHtml,
  renderSetupStatusJson,
  type SetupStatusSnapshot,
} from '../../src/edge/routes/setup-page.js';

function makeSnapshot(overrides: Partial<SetupStatusSnapshot> = {}): SetupStatusSnapshot {
  return {
    ready: false,
    version: '4.1.0',
    mode: 'self_hosted',
    baseUrl: 'https://orbitdesk-edge.example.workers.dev',
    baseUrlInferred: true,
    googleRedirectUri: 'https://orbitdesk-edge.example.workers.dev/oauth/google/callback',
    zohoRedirectUri: 'https://orbitdesk-edge.example.workers.dev/oauth/zoho/callback',
    checks: {
      d1: true,
      masterKey: 'bootstrapped',
      vapid: 'bootstrapped',
      googleOAuth: false,
      owner: 'unclaimed',
      aiKey: false,
    },
    ...overrides,
  };
}

describe('p10-setup-page: renderSetupStatusJson', () => {
  it('returns 200 JSON with strict no-store and security headers', async () => {
    const snapshot = makeSnapshot();
    const res = renderSetupStatusJson(snapshot);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');

    const body = (await res.json()) as SetupStatusSnapshot;
    expect(body).toEqual(snapshot);
  });

  it('strips any accidental secret or PII/email fields from the JSON payload', async () => {
    const dirtySnapshot = {
      ...makeSnapshot({ ready: true }),
      ownerEmail: 'founder@example.com',
      googleClientSecret: 'GOCSPX-super-secret-value',
      masterKeyValue: 'deadbeefcafebabe',
      geminiApiKey: 'AIzaSy-secret-key',
    } as unknown as SetupStatusSnapshot;

    const res = renderSetupStatusJson(dirtySnapshot);
    const raw = await res.text();

    expect(raw).not.toContain('founder@example.com');
    expect(raw).not.toContain('GOCSPX-super-secret-value');
    expect(raw).not.toContain('deadbeefcafebabe');
    expect(raw).not.toContain('AIzaSy-secret-key');
    expect(raw).not.toContain('ownerEmail');
    expect(raw).not.toContain('googleClientSecret');

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      'baseUrl',
      'baseUrlInferred',
      'checks',
      'googleRedirectUri',
      'mode',
      'ready',
      'version',
      'zohoRedirectUri',
    ]);
  });
});

describe('p10-setup-page: renderGuidedSetupHtml', () => {
  it('returns 200 Haven v4.0 HTML with strict CSP, zero <script> tags, and required headers', async () => {
    const res = renderGuidedSetupHtml(makeSnapshot());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');

    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

    const html = await res.text();
    expect(html.toLowerCase()).not.toContain('<script');
    expect(html).toContain('Plus Jakarta Sans');
    expect(html).toContain('DM Sans');
    expect(html).toContain('JetBrains Mono');
    expect(html).toContain('prefers-color-scheme: dark');
  });

  it('includes exact redirect URIs, Google Cloud Console deep links, Publish App 7-day fix, and Cloudflare secret steps', async () => {
    const snapshot = makeSnapshot();
    const html = await renderGuidedSetupHtml(snapshot).text();

    // Redirect URIs & base URL
    expect(html).toContain(snapshot.baseUrl);
    expect(html).toContain(snapshot.googleRedirectUri);
    expect(html).toContain(snapshot.zohoRedirectUri);
    expect(html).toContain('Auto-detected');

    // Google Cloud Console deep links
    expect(html).toContain('https://console.cloud.google.com/apis/library');
    expect(html).toContain('https://console.cloud.google.com/auth/audience');
    expect(html).toContain('https://console.cloud.google.com/apis/credentials');

    // Core 3 + Optional 6 APIs
    expect(html).toContain('Gmail API');
    expect(html).toContain('Google Calendar API');
    expect(html).toContain('Google Classroom API');
    expect(html).toContain('Google Docs API');
    expect(html).toContain('Google Sheets API');
    expect(html).toContain('Google Slides API');
    expect(html).toContain('Google Drive API');
    expect(html).toContain('Google Tasks API');
    expect(html).toContain('People API');

    // Publish App 7-day weekly re-login fix callout
    expect(html).toContain('Publish App');
    expect(html).toContain('In production, unverified');
    expect(html).toContain('7-day weekly re-login');
    expect(html).toContain('100-user cap');
    expect(html).toContain('Go to OrbitDesk');

    // Cloudflare Dashboard & CLI instructions
    expect(html).toContain('Workers &amp; Pages');
    expect(html).toContain('orbitdesk-edge');
    expect(html).toContain('Variables and Secrets');
    expect(html).toContain('wrangler secret put GOOGLE_CLIENT_ID');
    expect(html).toContain('wrangler secret put GOOGLE_CLIENT_SECRET');
    expect(html).toContain('wrangler secret put ORBITDESK_MASTER_KEY');
  });

  it('renders both self_hosted and beta_multi_tenant mode guidance and highlights active mode', async () => {
    const selfHostedHtml = await renderGuidedSetupHtml(makeSnapshot({ mode: 'self_hosted' })).text();
    expect(selfHostedHtml).toContain('self_hosted');
    expect(selfHostedHtml).toContain('beta_multi_tenant');
    expect(selfHostedHtml).toContain('automatically claims ownership');
    expect(selfHostedHtml).toContain('OWNER_EMAIL');
    expect(selfHostedHtml).toContain('GEMINI_API_KEY');
    expect(selfHostedHtml).toContain('BYOK');
    expect(selfHostedHtml).toContain('Personal Self-Hosted (self_hosted)');

    const betaHtml = await renderGuidedSetupHtml(
      makeSnapshot({
        mode: 'beta_multi_tenant',
        checks: {
          d1: true,
          masterKey: 'secret',
          vapid: 'secret',
          googleOAuth: true,
          owner: 'multi_tenant',
          aiKey: true,
        },
      })
    ).text();
    expect(betaHtml).toContain('Shared Beta (beta_multi_tenant)');
    expect(betaHtml).toContain('Shared Beta (Multi-tenant)');
  });

  it('switches CTA and checklist badges between not-ready and ready snapshots', async () => {
    const notReadyHtml = await renderGuidedSetupHtml(
      makeSnapshot({
        ready: false,
        baseUrlInferred: true,
        checks: {
          d1: false,
          masterKey: 'bootstrapped',
          vapid: 'bootstrapped',
          googleOAuth: false,
          owner: 'unclaimed',
          aiKey: false,
        },
      })
    ).text();

    expect(notReadyHtml).toContain('href="/setup"');
    expect(notReadyHtml).toContain('Re-check Setup Status');
    expect(notReadyHtml).toContain('href="/?demo=1"');
    expect(notReadyHtml).toContain('Preview Demo Workspace');
    expect(notReadyHtml).toContain('Check binding');
    expect(notReadyHtml).toContain('Auto-bootstrapped');
    expect(notReadyHtml).toContain('Required &mdash; 5 min setup');
    expect(notReadyHtml).toContain('iOS 16.4+ PWAs');
    expect(notReadyHtml).toContain('Settings &rarr; AI &amp; Keys');

    const readyHtml = await renderGuidedSetupHtml(
      makeSnapshot({
        ready: true,
        baseUrlInferred: false,
        checks: {
          d1: true,
          masterKey: 'secret',
          vapid: 'secret',
          googleOAuth: true,
          owner: 'env',
          aiKey: true,
        },
      })
    ).text();

    expect(readyHtml).toContain('href="/"');
    expect(readyHtml).toContain('Open OrbitDesk &rarr;');
    expect(readyHtml).toContain('Ready to Launch');
    expect(readyHtml).toContain('Cloudflare Secret');
    expect(readyHtml).toContain('Configured &#10003;');
    expect(readyHtml).toContain('Locked via OWNER_EMAIL');
    expect(readyHtml).not.toContain('Auto-detected');
  });

  it('strictly HTML-escapes malicious baseUrl, redirect URIs, and version inputs', async () => {
    const xssPayload = 'https://evil.example/"><script>alert("xss")</script><img src=x onerror=\'alert(1)\'>';
    const malicious = makeSnapshot({
      version: '4.1.0<script>alert(1)</script>',
      baseUrl: xssPayload,
      googleRedirectUri: `${xssPayload}/oauth/google/callback`,
      zohoRedirectUri: `${xssPayload}/oauth/zoho/callback`,
    });

    const html = await renderGuidedSetupHtml(malicious).text();

    expect(html.toLowerCase()).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain(escapeHtml(xssPayload));
    expect(html).toContain(escapeHtml('4.1.0<script>alert(1)</script>'));
  });
});
