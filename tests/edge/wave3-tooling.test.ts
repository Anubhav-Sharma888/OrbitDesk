import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(process.cwd());
const BUMP_SCRIPT = resolve(ROOT, 'scripts/bump-version.mjs');
const WRANGLER_TEMPLATE = resolve(ROOT, 'wrangler.template.toml');
const STYLES_CSS = resolve(ROOT, 'src/ui/styles.css');
const STYLES_DIR = resolve(ROOT, 'src/ui/styles');

function runBump(args: string[]) {
  return execFileSync(process.execPath, [BUMP_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('scripts/bump-version.mjs', () => {
  it('prints atomic dry-run plan for all 6 version files without mutating them', () => {
    const pkgBefore = readFileSync(resolve(ROOT, 'package.json'), 'utf8');
    const workerBefore = readFileSync(resolve(ROOT, 'src/edge/worker.ts'), 'utf8');
    const remoteBefore = readFileSync(resolve(ROOT, 'src/mcp/remote.ts'), 'utf8');
    const gradleBefore = readFileSync(resolve(ROOT, 'android/app/build.gradle'), 'utf8');
    const deployDocBefore = readFileSync(resolve(ROOT, 'docs/deploy-cloudflare-free.md'), 'utf8');
    const readmeBefore = readFileSync(resolve(ROOT, 'README.md'), 'utf8');

    const output = runBump(['3.0.1', '9', '--dry-run']);

    expect(output).toContain('[dry-run]');
    expect(output).toContain('package.json');
    expect(output).toContain('src/edge/worker.ts');
    expect(output).toContain('EDGE_VERSION');
    expect(output).toContain('src/mcp/remote.ts');
    expect(output).toContain('REMOTE_SERVER_INFO.version');
    expect(output).toContain('android/app/build.gradle');
    expect(output).toContain('versionCode');
    expect(output).toContain('docs/deploy-cloudflare-free.md');
    expect(output).toContain('3.0.1');
    expect(output).toContain('README.md');

    expect(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).toBe(pkgBefore);
    expect(readFileSync(resolve(ROOT, 'src/edge/worker.ts'), 'utf8')).toBe(workerBefore);
    expect(readFileSync(resolve(ROOT, 'src/mcp/remote.ts'), 'utf8')).toBe(remoteBefore);
    expect(readFileSync(resolve(ROOT, 'android/app/build.gradle'), 'utf8')).toBe(gradleBefore);
    expect(readFileSync(resolve(ROOT, 'docs/deploy-cloudflare-free.md'), 'utf8')).toBe(deployDocBefore);
    expect(readFileSync(resolve(ROOT, 'README.md'), 'utf8')).toBe(readmeBefore);
  });

  it('auto-increments versionCode when omitted in --dry-run', () => {
    const gradle = readFileSync(resolve(ROOT, 'android/app/build.gradle'), 'utf8');
    const currentCode = Number(/versionCode\s+(\d+)/.exec(gradle)?.[1] ?? '0');
    const output = runBump(['3.1.0-beta.1', '--dry-run']);
    expect(output).toContain(`3.1.0-beta.1`);
    expect(output).toContain(`versionCode ${currentCode} -> ${currentCode + 1}`);
  });

  it('rejects invalid semver and invalid versionCode strictly', () => {
    expect(() => runBump(['v3.0.0', '--dry-run'])).toThrow();
    expect(() => runBump(['3.0', '--dry-run'])).toThrow();
    expect(() => runBump(['3.0.0', '0', '--dry-run'])).toThrow();
    expect(() => runBump(['3.0.0', '-2', '--dry-run'])).toThrow();
  });
});

describe('wrangler.template.toml', () => {
  it('contains required public placeholders and zero real IDs or secrets', () => {
    const toml = readFileSync(WRANGLER_TEMPLATE, 'utf8');

    expect(toml).toContain('name = "workenvoy"');
    expect(toml).toContain('database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"');
    expect(toml).toContain('crons = ["*/10 * * * *"]');
    expect(toml).toContain('[vars]');
    expect(toml).toContain('ORBITDESK_MODE = "self_hosted"');
    expect(toml).toContain('wrangler secret put ORBITDESK_MASTER_KEY');
    expect(toml).toContain('wrangler secret put GOOGLE_CLIENT_ID');
    expect(toml).toContain('wrangler secret put GOOGLE_CLIENT_SECRET');
    expect(toml).toContain('# ANDROID_PACKAGE_NAME = "com.orbitdesk.app"');
    expect(toml).toContain('# ANDROID_APP_CERT_SHA256 =');
    expect(toml).toContain('wrangler secret put ZOHO_CLIENT_ID');
    expect(toml).toContain('wrangler secret put ZOHO_CLIENT_SECRET');
    expect(toml).toContain('wrangler secret put MICROSOFT_CLIENT_ID');
    expect(toml).toContain('wrangler secret put MICROSOFT_CLIENT_SECRET');

    // No real UUID database IDs anywhere
    expect(toml).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    // No secret API key prefixes
    expect(toml).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
    expect(toml).not.toMatch(/\bsk-[0-9A-Za-z_-]{10,}/);
    expect(toml).not.toMatch(/\bg[s]k_[0-9A-Za-z_-]{10,}/);
    expect(toml).not.toMatch(/\.apps\.googleusercontent\.com/);
    // No assigned secrets in [vars]
    expect(toml).not.toMatch(/^\s*(ORBITDESK_MASTER_KEY|GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|ZOHO_CLIENT_SECRET|GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GROQ_API_KEY)\s*=/m);
  });
});

describe('Wave 3A UI styles compliance', () => {
  it('defines required Haven v3.0 classes with zero gradients and zero sub-11px fonts', () => {
    const entryCss = readFileSync(STYLES_CSS, 'utf8');
    const partialFiles = readdirSync(STYLES_DIR)
      .filter(name => name.endsWith('.css'))
      .sort();
    expect(partialFiles.length).toBeGreaterThan(0);
    for (const file of partialFiles) {
      expect(entryCss).toContain(`./styles/${file}`);
    }
    const css = [
      entryCss,
      ...partialFiles.map(file => readFileSync(resolve(STYLES_DIR, file), 'utf8')),
    ].join('\n');
    for (const selector of [
      '.setup-checklist',
      '.setup-step',
      '.setup-step.is-done',
      '.offline-banner',
      '.voice-mic-btn',
      '.voice-mic-btn.is-listening',
      '.danger-zone-card',
      '.admin-policy-card',
    ]) {
      expect(css).toContain(selector);
    }

    const cssWithoutAlphaMasks = css
      .split(/\r?\n/)
      .filter(line => !/^\s*(-webkit-)?mask-image\s*:/i.test(line))
      .join('\n');
    expect(cssWithoutAlphaMasks).not.toMatch(/linear-gradient|radial-gradient|conic-gradient|text-shadow/i);
    const fontSizes = Array.from(css.matchAll(/font-size\s*:\s*([0-9.]+)px/gi), m => Number(m[1]));
    expect(fontSizes.every(px => px >= 11)).toBe(true);
  });
});
