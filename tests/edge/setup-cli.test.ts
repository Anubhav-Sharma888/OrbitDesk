import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface SetupModule {
  DEFAULT_DRY_RUN_WORKER_URL: string;
  REDACTED_D1_DATABASE_ID: string;
  readPackageVersion: (repoRoot?: string) => string;
  generateMasterKey: () => string;
  parseWorkersSubdomain: (whoamiOutput: string) => string | null;
  renderWranglerConfig: (
    template: string,
    opts?: {
      databaseId?: string;
      databaseName?: string;
      workerName?: string;
      baseUrl?: string;
      mode?: 'self_hosted' | 'beta_multi_tenant';
      ownerEmail?: string | null;
      maxBetaTenants?: number | string;
      geminiFreePlanConfirmed?: boolean;
      allowPlaceholderUrl?: boolean;
    }
  ) => string;
  parseD1CreateOutput: (
    output: string
  ) => { databaseId: string; databaseName: string } | null;
  buildGcpChecklist: (workerUrl: string) => string;
  isNodeVersionSupported: (version?: string) => boolean;
}

const ROOT = resolve(process.cwd());
const SETUP_SCRIPT = resolve(ROOT, 'scripts/setup.mjs');
const WRANGLER_TEMPLATE = resolve(ROOT, 'wrangler.template.toml');
const WRANGLER_TOML = resolve(ROOT, 'wrangler.toml');

const setupModuleUrl = pathToFileURL(SETUP_SCRIPT).href;
const setupMod = (await import(setupModuleUrl)) as SetupModule;

function runSetupCli(args: string[]) {
  return execFileSync(process.execPath, [SETUP_SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('scripts/setup.mjs pure helpers', () => {
  it('generateMasterKey() returns unique, valid 32-byte base64url keys', () => {
    const keys = new Set<string>();
    for (let i = 0; i < 16; i += 1) {
      const key = setupMod.generateMasterKey();
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(key, 'base64url').length).toBe(32);
      keys.add(key);
    }
    expect(keys.size).toBe(16);
  });

  it('renderWranglerConfig() replaces database_id, base URL, owner email, and mode cleanly', () => {
    const template = readFileSync(WRANGLER_TEMPLATE, 'utf8');
    const rendered = setupMod.renderWranglerConfig(template, {
      databaseId: '11111111-2222-3333-4444-555555555555',
      baseUrl: 'https://workenvoy-edge.alice.workers.dev///',
      mode: 'self_hosted',
      ownerEmail: 'alice@example.com',
      geminiFreePlanConfirmed: true,
    });

    expect(rendered).toContain('database_id = "11111111-2222-3333-4444-555555555555"');
    expect(rendered).toContain('WORKENVOY_MODE = "self_hosted"');
    expect(rendered).toContain('WORKENVOY_BASE_URL = "https://workenvoy-edge.alice.workers.dev"');
    expect(rendered).toContain('OWNER_EMAIL = "alice@example.com"');
    expect(rendered).toContain('GEMINI_FREE_PLAN_CONFIRMED = "true"');
    expect(rendered).not.toContain('REPLACE_WITH_YOUR_D1_DATABASE_ID');
    expect(rendered).not.toContain('REPLACE_WITH_SUBDOMAIN');
    expect(rendered).not.toContain('REPLACE_WITH_YOUR_EMAIL@example.com');
  });

  it('renderWranglerConfig() supports beta_multi_tenant mode and comments placeholder OWNER_EMAIL', () => {
    const template = readFileSync(WRANGLER_TEMPLATE, 'utf8');
    const rendered = setupMod.renderWranglerConfig(template, {
      databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      baseUrl: 'https://workenvoy-beta.example.workers.dev',
      mode: 'beta_multi_tenant',
      maxBetaTenants: 50,
    });

    expect(rendered).toContain('WORKENVOY_MODE = "beta_multi_tenant"');
    expect(rendered).toContain('MAX_BETA_TENANTS = "50"');
    expect(rendered).toContain('# OWNER_EMAIL = "REPLACE_WITH_YOUR_EMAIL@example.com"');
  });

  it('renderWranglerConfig() rejects invalid mode, non-HTTPS URLs, and newline injection', () => {
    const template = readFileSync(WRANGLER_TEMPLATE, 'utf8');

    expect(() =>
      setupMod.renderWranglerConfig(template, {
        mode: 'invalid_mode' as 'self_hosted',
      })
    ).toThrow(/Invalid mode/i);

    expect(() =>
      setupMod.renderWranglerConfig(template, {
        baseUrl: 'http://insecure.workers.dev',
      })
    ).toThrow(/https:\/\//i);

    expect(() =>
      setupMod.renderWranglerConfig(template, {
        databaseId: 'abc\nWORKENVOY_MASTER_KEY = "oops"',
      })
    ).toThrow(/newline/i);
  });

  it('parseD1CreateOutput() parses Wrangler TOML, JSONC, and raw JSON outputs', () => {
    const tomlOutput = `
✅ Successfully created DB 'workenvoy-db' in region ENAM
Created your new D1 database.

[[d1_databases]]
binding = "DB" # available in your Worker on env.DB
database_name = "workenvoy-db"
database_id = "12345678-1234-4321-abcd-1234567890ef"
`;
    expect(setupMod.parseD1CreateOutput(tomlOutput)).toEqual({
      databaseId: '12345678-1234-4321-abcd-1234567890ef',
      databaseName: 'workenvoy-db',
    });

    const jsoncOutput = `
✅ Successfully created DB 'workenvoy-db' in region WNAM
Created your new D1 database.

{
  // Copy into wrangler.jsonc
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "workenvoy-db",
      "database_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    }
  ]
}
`;
    expect(setupMod.parseD1CreateOutput(jsoncOutput)).toEqual({
      databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      databaseName: 'workenvoy-db',
    });

    const rawJsonOutput = JSON.stringify({
      uuid: '0f1e2d3c-4b5a-6789-abcd-ef0123456789',
      name: 'workenvoy-custom',
      created_at: '2026-04-01T00:00:00Z',
    });
    expect(setupMod.parseD1CreateOutput(rawJsonOutput)).toEqual({
      databaseId: '0f1e2d3c-4b5a-6789-abcd-ef0123456789',
      databaseName: 'workenvoy-custom',
    });

    expect(setupMod.parseD1CreateOutput('database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"')).toBeNull();
    expect(setupMod.parseD1CreateOutput('')).toBeNull();
  });

  it('parseWorkersSubdomain() extracts workers.dev subdomains across wrangler whoami formats', () => {
    expect(
      setupMod.parseWorkersSubdomain('Workers.dev Subdomain: Alice-Dev.workers.dev\nAccount ID: abc')
    ).toBe('alice-dev');
    expect(setupMod.parseWorkersSubdomain('│ Subdomain │ my-team.workers.dev │')).toBe('my-team');
    expect(
      setupMod.parseWorkersSubdomain('Subdomain: \u001b[36mmy-org-123\u001b[0m')
    ).toBe('my-org-123');
    expect(
      setupMod.parseWorkersSubdomain('Deployed to https://workenvoy-edge.builder99.workers.dev')
    ).toBe('builder99');
    expect(setupMod.parseWorkersSubdomain('https://solo-dev.workers.dev')).toBe('solo-dev');
    expect(
      setupMod.parseWorkersSubdomain(JSON.stringify({ account: { subdomain: 'json-sub.workers.dev' } }))
    ).toBe('json-sub');

    // Placeholders, missing info, or invalid input return null
    expect(
      setupMod.parseWorkersSubdomain('https://workenvoy-edge.<your-subdomain>.workers.dev')
    ).toBeNull();
    expect(
      setupMod.parseWorkersSubdomain('https://workenvoy-edge.REPLACE_WITH_SUBDOMAIN.workers.dev')
    ).toBeNull();
    expect(
      setupMod.parseWorkersSubdomain('You are logged in with an OAuth Token, no subdomain shown.')
    ).toBeNull();
    expect(setupMod.parseWorkersSubdomain('')).toBeNull();
  });

  it('buildGcpChecklist() produces the exact Google OAuth callback URL, all 9 Workspace APIs, and Zoho note', () => {
    const checklist = setupMod.buildGcpChecklist('https://workenvoy-edge.alice.workers.dev/');

    expect(checklist).toContain('https://workenvoy-edge.alice.workers.dev/oauth/google/callback');
    expect(checklist).toContain('Authorized JavaScript origin: https://workenvoy-edge.alice.workers.dev');
    expect(checklist).toContain('Core APIs (3');
    expect(checklist).toContain('Gmail API');
    expect(checklist).toContain('Google Calendar API');
    expect(checklist).toContain('Google Classroom API');
    expect(checklist).toContain('Optional APIs (6');
    expect(checklist).toContain('Google Docs API');
    expect(checklist).toContain('Google Sheets API');
    expect(checklist).toContain('Google Slides API');
    expect(checklist).toContain('Google Drive API');
    expect(checklist).toContain('Google Tasks API');
    expect(checklist).toContain('People API / Contacts');
    expect(checklist).toContain('https://workenvoy-edge.alice.workers.dev/oauth/zoho/callback');
    expect(checklist).toContain('Testing');
    expect(checklist).toContain('Publish App');
    expect(checklist).toContain('7-Day Expiry');
    expect(checklist).toContain('In production');
    expect(checklist).toContain('Google Auth Platform -> Audience');
    expect(checklist).toContain('https://workenvoy-edge.alice.workers.dev/api/health');
    expect(checklist).toContain('https://workenvoy-edge.alice.workers.dev/mcp');
  });

  it('readPackageVersion() matches package.json dynamically', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(setupMod.readPackageVersion(ROOT)).toBe(pkg.version);
  });
});

describe('scripts/setup.mjs CLI flags', () => {
  it('runs --check with exit 0, zero file mutations, and zero leaked secrets or DB IDs', () => {
    const templateBefore = readFileSync(WRANGLER_TEMPLATE, 'utf8');
    const tomlExistedBefore = existsSync(WRANGLER_TOML);
    const tomlMtimeBefore = tomlExistedBefore ? statSync(WRANGLER_TOML).mtimeMs : null;

    const stdout = runSetupCli(['--check']);

    expect(stdout).toContain('Preflight Diagnostics (--check)');
    expect(stdout).toContain('[PASS] Node.js version:');
    expect(stdout).toContain('[PASS] wrangler.template.toml: present');
    expect(stdout).toContain('[PASS] migrations/0001_init.sql: present');
    expect(stdout).toContain('wrangler CLI:');
    expect(stdout).toContain('wrangler.toml:');

    // Zero UUIDs, API keys, or secret assignments leaked
    expect(stdout).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(stdout).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
    expect(stdout).not.toMatch(/\bsk-[0-9A-Za-z_-]{10,}/);
    expect(stdout).not.toMatch(/\.apps\.googleusercontent\.com/);

    // Zero file mutations
    expect(readFileSync(WRANGLER_TEMPLATE, 'utf8')).toBe(templateBefore);
    expect(existsSync(WRANGLER_TOML)).toBe(tomlExistedBefore);
    if (tomlExistedBefore) {
      expect(statSync(WRANGLER_TOML).mtimeMs).toBe(tomlMtimeBefore);
    }
  }, 30_000);

  it('runs --dry-run with exit 0, 6-step plan, redacted preview, exact redirect URI, and zero file mutations', () => {
    const templateBefore = readFileSync(WRANGLER_TEMPLATE, 'utf8');
    const tomlExistedBefore = existsSync(WRANGLER_TOML);
    const tomlMtimeBefore = tomlExistedBefore ? statSync(WRANGLER_TOML).mtimeMs : null;

    const stdout = runSetupCli([
      '--dry-run',
      '--worker-url',
      'https://workenvoy-edge.demo.workers.dev',
    ]);

    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(stdout).toContain(`[dry-run] WorkEnvoy Edge 6-Step Self-Host Setup Plan (v${pkg.version})`);
    expect(stdout).toContain('1. Preflight check');
    expect(stdout).toContain('2. D1 database & config');
    expect(stdout).toContain('3. Apply SQL schema');
    expect(stdout).toContain('4. Master encryption key');
    expect(stdout).toContain('5. Google OAuth, optional VAPID & secrets');
    expect(stdout).toContain('6. Build, deploy & verify');
    expect(stdout).toContain(`database_id = "${setupMod.REDACTED_D1_DATABASE_ID}"`);
    expect(stdout).toContain('https://workenvoy-edge.demo.workers.dev/oauth/google/callback');
    expect(stdout).toContain('GET https://workenvoy-edge.demo.workers.dev/api/health');
    expect(stdout).toContain('VAPID_PUBLIC_KEY');
    expect(stdout).toContain('VAPID_PRIVATE_KEY');
    expect(stdout).toContain('VAPID_SUBJECT');
    expect(stdout).toContain('private key is NEVER printed');
    expect(stdout).toContain('OWNER_EMAIL and GEMINI_FREE_PLAN_CONFIRMED are configured in wrangler.toml [vars], NOT as secrets');
    expect(stdout).toContain('No files were modified');

    // Guard against [vars] vs Secret collision regressions and wrangler.jsonc deploy collision in setup.mjs source
    const setupSource = readFileSync(SETUP_SCRIPT, 'utf8');
    expect(setupSource).not.toContain("['secret', 'put', 'OWNER_EMAIL']");
    expect(setupSource).not.toContain("['secret', 'put', 'GEMINI_FREE_PLAN_CONFIRMED']");
    expect(setupSource).not.toMatch(/putSecretViaStdin\([^)]*'OWNER_EMAIL'/);
    expect(setupSource).not.toMatch(/putSecretViaStdin\([^)]*'GEMINI_FREE_PLAN_CONFIRMED'/);
    expect(setupSource).toContain("['deploy', '--config', 'wrangler.toml']");

    // Zero real UUIDs or secret tokens leaked
    expect(stdout).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(stdout).not.toMatch(/AIza[0-9A-Za-z_-]{10,}/);
    expect(stdout).not.toMatch(/\bsk-[0-9A-Za-z_-]{10,}/);
    expect(stdout).not.toMatch(/\.apps\.googleusercontent\.com/);

    // Zero file mutations
    expect(readFileSync(WRANGLER_TEMPLATE, 'utf8')).toBe(templateBefore);
    expect(existsSync(WRANGLER_TOML)).toBe(tomlExistedBefore);
    if (tomlExistedBefore) {
      expect(statSync(WRANGLER_TOML).mtimeMs).toBe(tomlMtimeBefore);
    }
  }, 30_000);

  it('prints usage with dynamic version for --help and exits non-zero on unknown flags', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const helpOutput = runSetupCli(['--help']);
    expect(helpOutput).toContain(`v${pkg.version}`);
    expect(helpOutput).toContain('--check');
    expect(helpOutput).toContain('--dry-run');

    expect(() => runSetupCli(['--unknown-flag'])).toThrow();
  });
});
