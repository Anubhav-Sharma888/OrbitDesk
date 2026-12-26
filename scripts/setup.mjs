#!/usr/bin/env node
// OrbitDesk Edge — Interactive Self-Host Onboarding CLI (v3.1.0)
// Pure Node 24+ built-ins, zero external dependencies.
//
// Usage:
//   node scripts/setup.mjs             # Interactive 6-step guided Cloudflare Workers + D1 setup
//   node scripts/setup.mjs --check     # Non-interactive preflight diagnostics (zero secrets/IDs printed)
//   node scripts/setup.mjs --dry-run   # Print 6-step plan, redacted config preview, and GCP checklist

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');

const MIN_NODE_MAJOR = 24;
const ALLOWED_MODES = new Set(['self_hosted', 'beta_multi_tenant']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_INLINE_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export const DEFAULT_DRY_RUN_WORKER_URL = 'https://orbitdesk-edge.<your-subdomain>.workers.dev';
export const REDACTED_D1_DATABASE_ID = 'REDACTED_D1_DATABASE_ID_PREVIEW';

/**
 * Generates a cryptographically strong 32-byte AES-256-GCM master key
 * encoded as unpadded base64url (43 characters, 256 bits of entropy).
 */
export function generateMasterKey() {
  return randomBytes(32).toString('base64url');
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function assertSingleLine(name, value) {
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${name} must not be empty`);
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(`${name} must not contain newline characters`);
  }
  return trimmed;
}

/**
 * Normalizes a Worker HTTPS origin URL (or template placeholder) by removing
 * trailing slashes and any path/query/hash portion.
 */
function normalizeWorkerOrigin(workerUrl, { allowPlaceholder = false } = {}) {
  const trimmed = assertSingleLine('workerUrl', workerUrl).replace(/\/+$/, '');
  if (!trimmed.startsWith('https://')) {
    throw new Error('workerUrl must start with "https://"');
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('workerUrl must be a valid https:// origin');
    }
    return parsed.origin;
  } catch {
    if (allowPlaceholder) {
      const placeholderMatch = /^(https:\/\/[A-Za-z0-9._<>-]+(?::\d+)?)(?:\/.*)?$/.exec(trimmed);
      if (placeholderMatch) {
        return placeholderMatch[1];
      }
    }
    throw new Error(`Invalid workerUrl: "${workerUrl}". Expected an https:// origin.`);
  }
}

/**
 * Renders a concrete `wrangler.toml` string from `wrangler.template.toml`
 * without ever embedding secrets.
 *
 * @param {string} template Raw contents of `wrangler.template.toml`
 * @param {{
 *   databaseId?: string,
 *   databaseName?: string,
 *   workerName?: string,
 *   baseUrl?: string,
 *   mode?: 'self_hosted' | 'beta_multi_tenant',
 *   ownerEmail?: string | null,
 *   maxBetaTenants?: number | string,
 *   geminiFreePlanConfirmed?: boolean,
 *   allowPlaceholderUrl?: boolean,
 * }} [opts]
 */
export function renderWranglerConfig(template, opts = {}) {
  if (typeof template !== 'string' || !template.trim()) {
    throw new Error('Wrangler template content must be a non-empty string');
  }

  let output = template;

  if (opts.workerName !== undefined) {
    const workerName = assertSingleLine('workerName', opts.workerName);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) {
      throw new Error(`Invalid workerName "${workerName}". Use lowercase letters, digits, and hyphens.`);
    }
    if (!/^name\s*=\s*"[^"]*"/m.test(output)) {
      throw new Error('Template is missing `name = "..."`');
    }
    output = output.replace(/^name\s*=\s*"[^"]*"/m, () => `name = "${escapeTomlString(workerName)}"`);
  }

  if (opts.databaseName !== undefined) {
    const databaseName = assertSingleLine('databaseName', opts.databaseName);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(databaseName)) {
      throw new Error(
        `Invalid databaseName "${databaseName}". Use letters, digits, hyphens, or underscores.`
      );
    }
    if (!/^database_name\s*=\s*"[^"]*"/m.test(output)) {
      throw new Error('Template is missing `database_name = "..."`');
    }
    output = output.replace(
      /^database_name\s*=\s*"[^"]*"/m,
      () => `database_name = "${escapeTomlString(databaseName)}"`
    );
  }

  if (opts.databaseId !== undefined) {
    const databaseId = assertSingleLine('databaseId', opts.databaseId);
    if (!/^database_id\s*=\s*"[^"]*"/m.test(output)) {
      throw new Error('Template is missing `database_id = "..."`');
    }
    output = output.replace(
      /^database_id\s*=\s*"[^"]*"/m,
      () => `database_id = "${escapeTomlString(databaseId)}"`
    );
  }

  if (opts.mode !== undefined) {
    const mode = assertSingleLine('mode', opts.mode);
    if (!ALLOWED_MODES.has(mode)) {
      throw new Error(`Invalid mode "${mode}". Expected "self_hosted" or "beta_multi_tenant".`);
    }
    if (!/^ORBITDESK_MODE\s*=\s*"[^"]*"/m.test(output)) {
      throw new Error('Template is missing `ORBITDESK_MODE = "..."`');
    }
    output = output.replace(
      /^ORBITDESK_MODE\s*=\s*"[^"]*"/m,
      () => `ORBITDESK_MODE = "${escapeTomlString(mode)}"`
    );
  }

  if (opts.baseUrl !== undefined) {
    const normalizedBaseUrl = normalizeWorkerOrigin(opts.baseUrl, {
      allowPlaceholder: Boolean(opts.allowPlaceholderUrl),
    });
    if (!/^ORBITDESK_BASE_URL\s*=\s*"[^"]*"/m.test(output)) {
      throw new Error('Template is missing `ORBITDESK_BASE_URL = "..."`');
    }
    output = output.replace(
      /^ORBITDESK_BASE_URL\s*=\s*"[^"]*"/m,
      () => `ORBITDESK_BASE_URL = "${escapeTomlString(normalizedBaseUrl)}"`
    );
  }

  if (opts.ownerEmail !== undefined) {
    if (opts.ownerEmail === null || opts.ownerEmail === '') {
      output = output.replace(/^OWNER_EMAIL\s*=\s*"[^"]*"/m, (line) => `# ${line}`);
    } else {
      const ownerEmail = assertSingleLine('ownerEmail', opts.ownerEmail);
      if (!/^OWNER_EMAIL\s*=\s*"[^"]*"/m.test(output)) {
        throw new Error('Template is missing `OWNER_EMAIL = "..."`');
      }
      output = output.replace(
        /^OWNER_EMAIL\s*=\s*"[^"]*"/m,
        () => `OWNER_EMAIL = "${escapeTomlString(ownerEmail)}"`
      );
    }
  } else if (opts.mode === 'beta_multi_tenant') {
    output = output.replace(
      /^OWNER_EMAIL\s*=\s*"REPLACE_WITH_YOUR_EMAIL@example\.com"/m,
      (line) => `# ${line}`
    );
  }

  if (opts.maxBetaTenants !== undefined) {
    const parsedMax = Number.parseInt(String(opts.maxBetaTenants), 10);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 100) {
      throw new Error('maxBetaTenants must be an integer between 1 and 100');
    }
    output = output.replace(
      /^#\s*MAX_BETA_TENANTS\s*=\s*"[^"]*"/m,
      () => `MAX_BETA_TENANTS = "${parsedMax}"`
    );
  }

  if (opts.geminiFreePlanConfirmed === true) {
    output = output.replace(
      /^#\s*GEMINI_FREE_PLAN_CONFIRMED\s*=\s*"[^"]*"/m,
      () => 'GEMINI_FREE_PLAN_CONFIRMED = "true"'
    );
  }

  return output;
}

function extractFromJsonCandidate(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = extractFromJsonCandidate(item);
      if (found) return found;
    }
    return null;
  }

  if (Array.isArray(parsed.d1_databases)) {
    const nested = extractFromJsonCandidate(parsed.d1_databases);
    if (nested) return nested;
  }

  const candidateId = parsed.database_id ?? parsed.uuid ?? parsed.id;
  if (typeof candidateId === 'string' && UUID_RE.test(candidateId.trim())) {
    const candidateName = parsed.database_name ?? parsed.name;
    return {
      databaseId: candidateId.trim(),
      databaseName:
        typeof candidateName === 'string' && candidateName.trim()
          ? candidateName.trim()
          : 'orbitdesk-db',
    };
  }

  if (parsed.result && typeof parsed.result === 'object') {
    return extractFromJsonCandidate(parsed.result);
  }

  return null;
}

/**
 * Parses `wrangler d1 create <db>` stdout across Wrangler v3/v4 TOML, JSONC,
 * and raw JSON formats.
 *
 * @param {string} output Raw command stdout/stderr from `wrangler d1 create`
 * @returns {{ databaseId: string, databaseName: string } | null}
 */
export function parseD1CreateOutput(output) {
  if (typeof output !== 'string' || !output.trim()) {
    return null;
  }

  // 1. Try parsing full output as JSON directly.
  const trimmed = output.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const found = extractFromJsonCandidate(JSON.parse(trimmed));
      if (found) return found;
    } catch {
      // Fall through to embedded block parsing.
    }
  }

  // 2. Try parsing embedded JSON/JSONC block (e.g. Wrangler v4 default output).
  const firstBrace = output.indexOf('{');
  const lastBrace = output.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const jsonSlice = output.slice(firstBrace, lastBrace + 1);
    const withoutLineComments = jsonSlice.replace(/^\s*\/\/.*$/gm, '');
    try {
      const found = extractFromJsonCandidate(JSON.parse(withoutLineComments));
      if (found) return found;
    } catch {
      // Fall through to TOML/regex parsing.
    }
  }

  // 3. Parse TOML or key-value fields (`database_id = "..."` / `"database_id": "..."` / `"uuid": "..."`).
  const idMatch =
    /(?:^|[\s{,])["']?(?:database_id|uuid)["']?\s*[:=]\s*["']([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']/im.exec(
      output
    );

  const nameMatch =
    /(?:^|[\s{,])["']?(?:database_name|name)["']?\s*[:=]\s*["']([^"'\r\n]+)["']/im.exec(output) ??
    /Successfully created DB ['"]([^'"\r\n]+)['"]/i.exec(output);

  if (idMatch) {
    return {
      databaseId: idMatch[1],
      databaseName: nameMatch ? nameMatch[1].trim() : 'orbitdesk-db',
    };
  }

  // 4. Fallback: explicit D1 creation confirmation paired with a UUID.
  if (/created.*d1|successfully created db/i.test(output)) {
    const uuidMatch = UUID_INLINE_RE.exec(output);
    if (uuidMatch) {
      return {
        databaseId: uuidMatch[1],
        databaseName: nameMatch ? nameMatch[1].trim() : 'orbitdesk-db',
      };
    }
  }

  return null;
}

/**
 * Builds the concise copy-paste Google Cloud Console OAuth 2.0 Web Client checklist
 * aligned with OrbitDesk Edge (`docs/deploy-cloudflare-free.md` and `src/edge/oauth21.ts`).
 *
 * @param {string} workerUrl Deployed Worker origin (e.g. `https://orbitdesk-edge.alice.workers.dev`)
 * @returns {string}
 */
export function buildGcpChecklist(workerUrl) {
  const origin = normalizeWorkerOrigin(workerUrl, { allowPlaceholder: true });
  const redirectUri = `${origin}/oauth/google/callback`;
  const healthUrl = `${origin}/api/health`;
  const mcpUrl = `${origin}/mcp`;

  return [
    '=== Google Cloud Console OAuth 2.0 Checklist (Free / Testing Mode) ===',
    '1. Open https://console.cloud.google.com/ and select or create a project.',
    '2. Enable APIs (APIs & Services -> Library):',
    '   - Gmail API',
    '   - Google Calendar API',
    '   - Google Classroom API (read-only)',
    '3. Configure OAuth consent screen (APIs & Services -> OAuth consent screen):',
    '   - User Type: External -> keep Publishing status in "Testing" (₹0 / $0, no CASA audit).',
    '   - Test users: add your Google email address (and up to 100 testers in beta mode).',
    '4. Create OAuth Client ID (APIs & Services -> Credentials -> Create Credentials -> OAuth client ID):',
    '   - Application type: Web application',
    `   - Authorized JavaScript origin: ${origin}`,
    `   - Authorized redirect URI:      ${redirectUri}`,
    '5. Copy the generated Client ID & Client Secret for the `wrangler secret put` prompts below.',
    '   NEVER paste OAuth secrets, API keys, or master keys into `wrangler.toml` or Git.',
    `   Health check URL: ${healthUrl}`,
    `   Remote MCP URL:   ${mcpUrl}`,
  ].join('\n');
}

export function isNodeVersionSupported(version = process.versions.node) {
  const major = Number.parseInt(String(version).split('.')[0], 10);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}

export function parseArgs(argv) {
  const parsed = {
    check: false,
    dryRun: false,
    help: false,
    workerUrl: null,
    mode: null,
    ownerEmail: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      parsed.check = true;
    } else if (arg === '--dry-run' || arg === '-n') {
      parsed.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--worker-url' && argv[i + 1]) {
      parsed.workerUrl = argv[++i];
    } else if (arg.startsWith('--worker-url=')) {
      parsed.workerUrl = arg.slice('--worker-url='.length);
    } else if (arg === '--mode' && argv[i + 1]) {
      parsed.mode = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      parsed.mode = arg.slice('--mode='.length);
    } else if (arg === '--owner-email' && argv[i + 1]) {
      parsed.ownerEmail = argv[++i];
    } else if (arg.startsWith('--owner-email=')) {
      parsed.ownerEmail = arg.slice('--owner-email='.length);
    } else {
      throw new Error(`Unknown flag: ${arg}. Run with --help for usage.`);
    }
  }

  return parsed;
}

function getHelpText() {
  return [
    'OrbitDesk Edge Self-Host Setup CLI',
    '',
    'Usage:',
    '  node scripts/setup.mjs [options]',
    '',
    'Options:',
    '  --check                Non-interactive preflight diagnostics (prints zero secrets/IDs)',
    '  --dry-run, -n          Print the 6-step setup plan, redacted config preview, and GCP checklist',
    '  --worker-url <url>     Optional Worker HTTPS URL for --dry-run preview',
    '  --mode <mode>          Optional ORBITDESK_MODE (self_hosted | beta_multi_tenant) for --dry-run',
    '  --owner-email <email>  Optional OWNER_EMAIL placeholder for --dry-run preview',
    '  --help, -h             Show this help message',
  ].join('\n');
}

function detectWrangler(repoRoot = DEFAULT_REPO_ROOT) {
  const spawnOpts = {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 8000,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  };

  const direct = spawnSync('wrangler', ['--version'], spawnOpts);
  if (!direct.error && direct.status === 0) {
    const version = (direct.stdout || direct.stderr || '').trim().split(/\r?\n/)[0] || 'available';
    return { available: true, command: 'wrangler', version };
  }

  const localNpx = spawnSync('npx', ['--no-install', 'wrangler', '--version'], spawnOpts);
  if (!localNpx.error && localNpx.status === 0) {
    const version = (localNpx.stdout || localNpx.stderr || '').trim().split(/\r?\n/)[0] || 'available';
    return { available: true, command: 'npx', version };
  }

  return { available: false, command: 'npx', version: null };
}

function runCommand(cmd, args, { repoRoot = DEFAULT_REPO_ROOT, input, inheritStdio = false } = {}) {
  const result = spawnSync(cmd, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    input,
    stdio: inheritStdio ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  return result;
}

function runWrangler(wranglerCmd, wranglerArgs, options = {}) {
  if (wranglerCmd === 'npx') {
    return runCommand('npx', ['wrangler', ...wranglerArgs], options);
  }
  return runCommand('wrangler', wranglerArgs, options);
}

/**
 * Non-interactive preflight diagnostics.
 * Never reads or prints any contents, database IDs, or secrets from `wrangler.toml`.
 */
export function runPreflightCheck({ repoRoot = DEFAULT_REPO_ROOT, checkWrangler = detectWrangler } = {}) {
  const nodeVersion = process.versions.node;
  const nodeOk = isNodeVersionSupported(nodeVersion);
  const templatePath = resolve(repoRoot, 'wrangler.template.toml');
  const migrationPath = resolve(repoRoot, 'migrations/0001_init.sql');
  const wranglerTomlPath = resolve(repoRoot, 'wrangler.toml');

  const templateExists = existsSync(templatePath);
  const migrationExists = existsSync(migrationPath);
  // Existence check ONLY — never read or print wrangler.toml!
  const wranglerTomlExists = existsSync(wranglerTomlPath);
  const wrangler = checkWrangler(repoRoot);

  const ok = nodeOk && templateExists && migrationExists;

  const lines = [
    'OrbitDesk Edge Setup — Preflight Diagnostics (--check)',
    `  [${nodeOk ? 'PASS' : 'FAIL'}] Node.js version: v${nodeVersion} (requires >= ${MIN_NODE_MAJOR})`,
    `  [${templateExists ? 'PASS' : 'FAIL'}] wrangler.template.toml: ${templateExists ? 'present' : 'missing'}`,
    `  [${migrationExists ? 'PASS' : 'FAIL'}] migrations/0001_init.sql: ${migrationExists ? 'present' : 'missing'}`,
    `  [${wrangler.available ? 'PASS' : 'WARN'}] wrangler CLI: ${
      wrangler.available
        ? `available (${wrangler.version})`
        : 'not installed globally (interactive setup can invoke via `npx wrangler`)'
    }`,
    `  [INFO] wrangler.toml: ${
      wranglerTomlExists
        ? 'already exists (contents hidden; interactive mode will prompt before overwriting)'
        : 'not created yet (will be generated from wrangler.template.toml)'
    }`,
    '',
    ok
      ? 'Preflight check passed. Run `node scripts/setup.mjs --dry-run` to preview or `node scripts/setup.mjs` to start setup.'
      : 'Preflight check failed. Resolve the [FAIL] item(s) above before running setup.',
  ];

  return {
    ok,
    checks: {
      nodeOk,
      nodeVersion,
      templateExists,
      migrationExists,
      wranglerAvailable: wrangler.available,
      wranglerVersion: wrangler.version,
      wranglerTomlExists,
    },
    output: lines.join('\n'),
  };
}

/**
 * Generates the exact 6-step guided setup plan, redacted `wrangler.toml` preview,
 * and copy-paste Google Cloud Console OAuth checklist without mutating files or calling Cloudflare.
 */
export function runDryRun({
  repoRoot = DEFAULT_REPO_ROOT,
  workerUrl = DEFAULT_DRY_RUN_WORKER_URL,
  mode = 'self_hosted',
  ownerEmail = 'you@example.com',
} = {}) {
  const templatePath = resolve(repoRoot, 'wrangler.template.toml');
  if (!existsSync(templatePath)) {
    throw new Error(`Missing required template: ${templatePath}`);
  }

  const normalizedOrigin = normalizeWorkerOrigin(workerUrl, { allowPlaceholder: true });
  const templateRaw = readFileSync(templatePath, 'utf8');
  const previewConfig = renderWranglerConfig(templateRaw, {
    databaseId: REDACTED_D1_DATABASE_ID,
    baseUrl: normalizedOrigin,
    mode,
    ownerEmail: mode === 'self_hosted' ? ownerEmail : null,
    allowPlaceholderUrl: true,
  });
  const gcpChecklist = buildGcpChecklist(normalizedOrigin);

  const plan = [
    '[dry-run] OrbitDesk Edge 6-Step Self-Host Setup Plan',
    '  1. Preflight check: verify Node.js >= 24 and Cloudflare auth (`wrangler whoami`).',
    '  2. D1 database & config: run `wrangler d1 create orbitdesk-db` (or use existing database_id) and render `wrangler.toml` from `wrangler.template.toml` (refuses to overwrite existing `wrangler.toml` without confirmation).',
    '  3. Apply SQL schema: run `wrangler d1 execute orbitdesk-db --remote --file=migrations/0001_init.sql`.',
    '  4. Master encryption key: auto-generate 32-byte base64url `ORBITDESK_MASTER_KEY` and pipe via stdin to `wrangler secret put ORBITDESK_MASTER_KEY` (value is NEVER printed).',
    `  5. Google OAuth & secrets: print Google Cloud Console checklist (${normalizedOrigin}/oauth/google/callback) and run \`wrangler secret put\` for OWNER_EMAIL, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and optional GEMINI_API_KEY + GEMINI_FREE_PLAN_CONFIRMED.`,
    `  6. Build, deploy & verify: run \`npm run build:edge\`, \`wrangler deploy\`, and verify \`GET ${normalizedOrigin}/api/health\`.`,
    '',
    '--- Generated wrangler.toml preview (database_id redacted, zero secrets) ---',
    previewConfig.trimEnd(),
    '--- End wrangler.toml preview ---',
    '',
    gcpChecklist,
    '',
    '[dry-run] Complete. No files were modified and no Cloudflare commands were executed.',
  ].join('\n');

  return {
    output: plan,
    previewConfig,
    gcpChecklist,
    redirectUri: `${normalizedOrigin}/oauth/google/callback`,
  };
}

function scrubSecret(text, secret) {
  if (!text || !secret) return text || '';
  return text.split(secret).join('[REDACTED]');
}

async function promptYesNo(rl, question, defaultYes = false) {
  const hint = defaultYes ? '(Y/n)' : '(y/N)';
  const answer = (await rl.question(`${question} ${hint}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function runInteractiveSetup(repoRoot = DEFAULT_REPO_ROOT) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Step 1: Preflight check (node >= 24, wrangler whoami)
    process.stdout.write('\n[Step 1/6] Preflight check\n');
    const preflight = runPreflightCheck({ repoRoot });
    process.stdout.write(`${preflight.output}\n\n`);
    if (!preflight.ok) {
      return 1;
    }

    const wranglerInfo = detectWrangler(repoRoot);
    const wranglerCmd = wranglerInfo.command;

    process.stdout.write('Checking Cloudflare authentication (`wrangler whoami`)...\n');
    const whoami = runWrangler(wranglerCmd, ['whoami'], { repoRoot });
    if (whoami.error || whoami.status !== 0) {
      process.stderr.write(
        'Cloudflare authentication check failed. Run `npx wrangler login` and re-run `node scripts/setup.mjs`.\n'
      );
      return 1;
    }
    process.stdout.write('Cloudflare account authenticated.\n');

    // Step 2: Create D1 database or accept existing database_id; render wrangler.toml
    process.stdout.write('\n[Step 2/6] Cloudflare D1 database & wrangler.toml\n');
    const modeInput = (
      await rl.question('Hosting mode [self_hosted / beta_multi_tenant] (default: self_hosted): ')
    ).trim();
    const mode = modeInput || 'self_hosted';
    if (!ALLOWED_MODES.has(mode)) {
      process.stderr.write(`Invalid mode "${mode}". Expected "self_hosted" or "beta_multi_tenant".\n`);
      return 1;
    }

    const workerUrlInput = (
      await rl.question(
        'Public Worker HTTPS URL (e.g. https://orbitdesk-edge.<subdomain>.workers.dev): '
      )
    ).trim();
    const workerOrigin = normalizeWorkerOrigin(workerUrlInput);

    let ownerEmail = null;
    if (mode === 'self_hosted') {
      const emailInput = (await rl.question('Owner Google email address (OWNER_EMAIL): ')).trim();
      if (!emailInput || !emailInput.includes('@')) {
        process.stderr.write('A valid OWNER_EMAIL is required for self_hosted mode.\n');
        return 1;
      }
      ownerEmail = emailInput;
    }

    const createNewD1 = await promptYesNo(
      rl,
      'Create a new Cloudflare D1 database (`orbitdesk-db`) now?',
      true
    );

    let databaseId = '';
    let databaseName = 'orbitdesk-db';
    if (createNewD1) {
      process.stdout.write('Running `wrangler d1 create orbitdesk-db`...\n');
      const d1Create = runWrangler(wranglerCmd, ['d1', 'create', 'orbitdesk-db'], { repoRoot });
      const combined = `${d1Create.stdout || ''}\n${d1Create.stderr || ''}`;
      if (d1Create.error || d1Create.status !== 0) {
        process.stderr.write('Failed to create D1 database via Wrangler.\n');
        if (d1Create.stderr) process.stderr.write(`${d1Create.stderr}\n`);
        return 1;
      }
      const parsedD1 = parseD1CreateOutput(combined);
      if (parsedD1) {
        databaseId = parsedD1.databaseId;
        if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(parsedD1.databaseName)) {
          databaseName = parsedD1.databaseName;
        }
        process.stdout.write(`Detected new D1 database "${databaseName}" (database_id captured).\n`);
      } else {
        const manualId = (
          await rl.question('Could not auto-parse database_id. Paste the D1 database_id UUID: ')
        ).trim();
        databaseId = manualId;
      }
    } else {
      databaseId = (await rl.question('Enter existing D1 database_id UUID: ')).trim();
    }

    if (!UUID_RE.test(databaseId)) {
      process.stderr.write('Invalid D1 database_id. Expected a standard UUID.\n');
      return 1;
    }

    const templatePath = resolve(repoRoot, 'wrangler.template.toml');
    const wranglerTomlPath = resolve(repoRoot, 'wrangler.toml');
    const renderedToml = renderWranglerConfig(readFileSync(templatePath, 'utf8'), {
      databaseId,
      databaseName,
      baseUrl: workerOrigin,
      mode,
      ownerEmail,
    });

    if (existsSync(wranglerTomlPath)) {
      const confirmedOverwrite = await promptYesNo(
        rl,
        'wrangler.toml already exists. Overwrite it with the rendered configuration?',
        false
      );
      if (confirmedOverwrite) {
        writeFileSync(wranglerTomlPath, renderedToml, 'utf8');
        process.stdout.write('Updated wrangler.toml.\n');
      } else {
        process.stdout.write('Kept existing wrangler.toml without overwriting.\n');
      }
    } else {
      writeFileSync(wranglerTomlPath, renderedToml, 'utf8');
      process.stdout.write('Created wrangler.toml from wrangler.template.toml.\n');
    }

    // Step 3: Apply SQL schema
    process.stdout.write('\n[Step 3/6] Apply D1 SQL schema\n');
    const migrate = runWrangler(
      wranglerCmd,
      ['d1', 'execute', databaseName, '--remote', '--file=migrations/0001_init.sql'],
      { repoRoot, inheritStdio: true }
    );
    if (migrate.error || migrate.status !== 0) {
      process.stderr.write('Failed to apply migrations/0001_init.sql to remote D1.\n');
      return 1;
    }

    // Step 4: Auto-generate ORBITDESK_MASTER_KEY and pipe via stdin (NEVER print value!)
    process.stdout.write('\n[Step 4/6] Generate & upload ORBITDESK_MASTER_KEY\n');
    const masterKey = generateMasterKey();
    const putMaster = runWrangler(wranglerCmd, ['secret', 'put', 'ORBITDESK_MASTER_KEY'], {
      repoRoot,
      input: `${masterKey}\n`,
    });
    if (putMaster.error || putMaster.status !== 0) {
      const safeErr = scrubSecret(putMaster.stderr || '', masterKey);
      process.stderr.write('Failed to upload ORBITDESK_MASTER_KEY secret.\n');
      if (safeErr.trim()) process.stderr.write(`${safeErr}\n`);
      return 1;
    }
    process.stdout.write(
      'Generated 32-byte base64url ORBITDESK_MASTER_KEY and uploaded via stdin (secret value hidden).\n'
    );

    // Step 5: Print Google Cloud Console checklist & run wrangler secret put prompts
    process.stdout.write('\n[Step 5/6] Google Cloud Console OAuth checklist & Cloudflare secrets\n');
    process.stdout.write(`${buildGcpChecklist(workerOrigin)}\n\n`);
    await rl.question('Press Enter once your Google Cloud OAuth 2.0 Web Client is ready...');

    if (ownerEmail) {
      const putOwner = runWrangler(wranglerCmd, ['secret', 'put', 'OWNER_EMAIL'], {
        repoRoot,
        input: `${ownerEmail}\n`,
      });
      if (putOwner.error || putOwner.status !== 0) {
        process.stderr.write('Failed to set OWNER_EMAIL secret.\n');
        return 1;
      }
      process.stdout.write('Uploaded OWNER_EMAIL secret.\n');
    } else if (await promptYesNo(rl, 'Set optional OWNER_EMAIL secret?', false)) {
      const putOwner = runWrangler(wranglerCmd, ['secret', 'put', 'OWNER_EMAIL'], {
        repoRoot,
        inheritStdio: true,
      });
      if (putOwner.error || putOwner.status !== 0) {
        process.stderr.write('Failed to set OWNER_EMAIL secret.\n');
        return 1;
      }
    }

    for (const secretName of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) {
      process.stdout.write(`Setting secret ${secretName} via Wrangler...\n`);
      const res = runWrangler(wranglerCmd, ['secret', 'put', secretName], {
        repoRoot,
        inheritStdio: true,
      });
      if (res.error || res.status !== 0) {
        process.stderr.write(`Failed to set ${secretName} secret.\n`);
        return 1;
      }
    }

    if (await promptYesNo(rl, 'Configure optional GEMINI_API_KEY secret for AI features?', false)) {
      const putGemini = runWrangler(wranglerCmd, ['secret', 'put', 'GEMINI_API_KEY'], {
        repoRoot,
        inheritStdio: true,
      });
      if (putGemini.error || putGemini.status !== 0) {
        process.stderr.write('Failed to set GEMINI_API_KEY secret.\n');
        return 1;
      }

      if (
        await promptYesNo(
          rl,
          'Confirm Gemini free plan (`GEMINI_FREE_PLAN_CONFIRMED=true`)?',
          true
        )
      ) {
        const putConfirm = runWrangler(
          wranglerCmd,
          ['secret', 'put', 'GEMINI_FREE_PLAN_CONFIRMED'],
          {
            repoRoot,
            input: 'true\n',
          }
        );
        if (putConfirm.error || putConfirm.status !== 0) {
          process.stderr.write('Failed to set GEMINI_FREE_PLAN_CONFIRMED secret.\n');
          return 1;
        }
        process.stdout.write('Uploaded GEMINI_FREE_PLAN_CONFIRMED secret.\n');
      }
    }

    // Step 6: Build, deploy, and verify /api/health
    process.stdout.write('\n[Step 6/6] Build, deploy & verify health\n');
    const buildRes = runCommand('npm', ['run', 'build:edge'], { repoRoot, inheritStdio: true });
    if (buildRes.error || buildRes.status !== 0) {
      process.stderr.write('`npm run build:edge` failed.\n');
      return 1;
    }

    const deployRes = runWrangler(wranglerCmd, ['deploy'], { repoRoot, inheritStdio: true });
    if (deployRes.error || deployRes.status !== 0) {
      process.stderr.write('`wrangler deploy` failed.\n');
      return 1;
    }

    const healthUrl = `${workerOrigin}/api/health`;
    process.stdout.write(`Verifying ${healthUrl}...\n`);
    const healthResp = await fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!healthResp.ok) {
      process.stderr.write(`Health check failed with HTTP ${healthResp.status}.\n`);
      return 1;
    }
    const healthJson = await healthResp.json();
    if (!healthJson || healthJson.ok !== true || healthJson.d1 !== 'ok') {
      process.stderr.write('Health check returned unhealthy payload.\n');
      return 1;
    }

    process.stdout.write(
      `Health check OK: mode=${String(healthJson.mode)} version=${String(healthJson.version)} d1=${String(healthJson.d1)}\n`
    );
    process.stdout.write(`\nOrbitDesk Edge is live at ${workerOrigin}\n`);
    process.stdout.write(`Remote MCP endpoint: ${workerOrigin}/mcp\n`);
    return 0;
  } finally {
    rl.close();
  }
}

export async function main(argv = process.argv.slice(2), repoRoot = DEFAULT_REPO_ROOT) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (args.help) {
    process.stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  if (args.check) {
    const report = runPreflightCheck({ repoRoot });
    process.stdout.write(`${report.output}\n`);
    return report.ok ? 0 : 1;
  }

  if (args.dryRun) {
    try {
      const dryRun = runDryRun({
        repoRoot,
        ...(args.workerUrl ? { workerUrl: args.workerUrl } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
        ...(args.ownerEmail ? { ownerEmail: args.ownerEmail } : {}),
      });
      process.stdout.write(`${dryRun.output}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  return runInteractiveSetup(repoRoot);
}

function isDirectExecution() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  const entryPath = resolve(process.argv[1]);
  const selfPath = resolve(fileURLToPath(import.meta.url));
  if (process.platform === 'win32') {
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  }
  return entryPath === selfPath;
}

if (isDirectExecution()) {
  const exitCode = await main();
  process.exit(exitCode);
}
