#!/usr/bin/env node
// OrbitDesk Edge — Interactive Self-Host Onboarding CLI
// Version is read dynamically from package.json.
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
import { createVapidKeyPairNode } from './generate-vapid.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');

const MIN_NODE_MAJOR = 24;
const ALLOWED_MODES = new Set(['self_hosted', 'beta_multi_tenant']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_INLINE_RE = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;

export const DEFAULT_DRY_RUN_WORKER_URL = 'https://orbitdesk-edge.<your-subdomain>.workers.dev';
export const REDACTED_D1_DATABASE_ID = 'REDACTED_D1_DATABASE_ID_PREVIEW';

/**
 * Reads the current OrbitDesk version from `package.json` so CLI banners never drift.
 */
export function readPackageVersion(repoRoot = DEFAULT_REPO_ROOT) {
  try {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to unknown if package.json is absent in an isolated fixture dir.
  }
  return '0.0.0';
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function normalizeSubdomainCandidate(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/\.workers\.dev\.?$/i, '');
  if (!cleaned || !SUBDOMAIN_LABEL_RE.test(cleaned)) return null;
  if (/^replace[-_]with/i.test(cleaned)) return null;
  if (cleaned === 'your-subdomain' || cleaned === 'subdomain') return null;
  return cleaned;
}

function extractSubdomainFromJson(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = extractSubdomainFromJson(item);
      if (found) return found;
    }
    return null;
  }
  for (const key of ['workers_dev_subdomain', 'workersDevSubdomain', 'subdomain']) {
    if (typeof parsed[key] === 'string') {
      const candidate = normalizeSubdomainCandidate(parsed[key]);
      if (candidate) return candidate;
    }
  }
  for (const nestedKey of ['account', 'result', 'accounts']) {
    if (parsed[nestedKey] && typeof parsed[nestedKey] === 'object') {
      const found = extractSubdomainFromJson(parsed[nestedKey]);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Pure helper that attempts to extract the user's `workers.dev` account subdomain
 * from `wrangler whoami` output (text, table, URL, or JSON).
 *
 * @param {string} whoamiOutput Raw stdout/stderr from `wrangler whoami`
 * @returns {string | null} Normalized lowercase subdomain label (without `.workers.dev`), or null
 */
export function parseWorkersSubdomain(whoamiOutput) {
  if (typeof whoamiOutput !== 'string' || !whoamiOutput.trim()) {
    return null;
  }

  const stripped = whoamiOutput.replace(ANSI_ESCAPE_RE, '').trim();

  // 1. Try JSON output if provided.
  if (stripped.startsWith('{') || stripped.startsWith('[')) {
    try {
      const found = extractSubdomainFromJson(JSON.parse(stripped));
      if (found) return found;
    } catch {
      // Fall through to text parsing.
    }
  }

  // 2. Match explicit labeled subdomain line (e.g. "Subdomain: alice-dev.workers.dev" or table row).
  const labeledPatterns = [
    /workers\.dev\s+subdomain\s*(?:is)?\s*[:│|=]\s*([a-z0-9][a-z0-9-]{0,61}[a-z0-9]?)(?:\.workers\.dev)?\b/i,
    /(?:^|[\n│|])\s*subdomain\s*[:│|=]\s*([a-z0-9][a-z0-9-]{0,61}[a-z0-9]?)(?:\.workers\.dev)?\b/im,
  ];
  for (const re of labeledPatterns) {
    const match = re.exec(stripped);
    if (match) {
      const candidate = normalizeSubdomainCandidate(match[1]);
      if (candidate) return candidate;
    }
  }

  // 3. Match `https://<worker>.<subdomain>.workers.dev` or `https://<subdomain>.workers.dev`.
  const hostMatch = /(?:https?:\/\/|\*\.)(?:([a-z0-9-]+)\.)?([a-z0-9-]+)\.workers\.dev\b/i.exec(
    stripped
  );
  if (hostMatch) {
    const candidate = normalizeSubdomainCandidate(hostMatch[2]);
    if (candidate) return candidate;
  }

  // 4. Fallback bare `<subdomain>.workers.dev` (prefer rightmost label before `.workers.dev`).
  const bareMatch = /\b(?:[a-z0-9-]+\.)?([a-z0-9][a-z0-9-]{0,61}[a-z0-9]?)\.workers\.dev\b/i.exec(
    stripped
  );
  if (bareMatch) {
    const candidate = normalizeSubdomainCandidate(bareMatch[1]);
    if (candidate) return candidate;
  }

  return null;
}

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
  const zohoRedirectUri = `${origin}/oauth/zoho/callback`;
  const healthUrl = `${origin}/api/health`;
  const mcpUrl = `${origin}/mcp`;

  return [
    '=== Google Cloud Console OAuth 2.0 Checklist (Free / Testing Mode) ===',
    '1. Open https://console.cloud.google.com/ and select or create a project.',
    '2. Enable APIs (APIs & Services -> Library) — 9 Google Workspace APIs:',
    '   Core APIs (3 — required):',
    '   - Gmail API',
    '   - Google Calendar API',
    '   - Google Classroom API (read-only)',
    '   Optional APIs (6 — enable only what you use):',
    '   - Google Docs API',
    '   - Google Sheets API',
    '   - Google Slides API',
    '   - Google Drive API',
    '   - Google Tasks API',
    '   - People API / Contacts',
    '3. Configure OAuth consent screen (Google Auth Platform -> Audience / OAuth consent screen):',
    '   - User Type: External -> starts in "Testing" (₹0 / $0, no CASA audit).',
    '   - Test users: add your Google email address (and up to 100 testers in beta mode).',
    '   - Permanent Sign-In (Stop 7-Day Expiry): click "Publish App" (Testing -> In production, unverified, ₹0) in Google Auth Platform -> Audience so Google refresh tokens never expire every 7 days.',
    '4. Create OAuth Client ID (APIs & Services -> Credentials -> Create Credentials -> OAuth client ID):',
    '   - Application type: Web application',
    `   - Authorized JavaScript origin: ${origin}`,
    `   - Authorized redirect URI:      ${redirectUri}`,
    `   - Optional Zoho Mail callback:  ${zohoRedirectUri} (if configuring ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET)`,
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

function getHelpText(repoRoot = DEFAULT_REPO_ROOT) {
  const version = readPackageVersion(repoRoot);
  return [
    `OrbitDesk Edge Self-Host Setup CLI (v${version})`,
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

  const version = readPackageVersion(repoRoot);
  const ok = nodeOk && templateExists && migrationExists;

  const lines = [
    `OrbitDesk Edge Setup v${version} — Preflight Diagnostics (--check)`,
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

  const version = readPackageVersion(repoRoot);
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
    `[dry-run] OrbitDesk Edge 6-Step Self-Host Setup Plan (v${version})`,
    '  1. Preflight check: verify Node.js >= 24 and Cloudflare auth (`wrangler whoami`, auto-detecting `workers.dev` subdomain when available).',
    '  2. D1 database & config: run `wrangler d1 create orbitdesk-db` (or use existing database_id) and render `wrangler.toml` from `wrangler.template.toml` (OWNER_EMAIL and optional GEMINI_FREE_PLAN_CONFIRMED live in `[vars]`, never duplicated as secrets; refuses to overwrite existing `wrangler.toml` without confirmation; supports placeholder URL until first deploy).',
    '  3. Apply SQL schema: run `wrangler d1 execute orbitdesk-db --remote --file=migrations/0001_init.sql`.',
    '  4. Master encryption key: auto-generate 32-byte base64url `ORBITDESK_MASTER_KEY` and pipe via stdin to `wrangler secret put ORBITDESK_MASTER_KEY` (value is NEVER printed).',
    `  5. Google OAuth, optional VAPID & secrets: print Google Cloud Console checklist (${normalizedOrigin}/oauth/google/callback, 9 Workspace APIs + optional Zoho callback) and run \`wrangler secret put\` for GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, optional GEMINI_API_KEY, and optional Web Push VAPID keys (auto-generated ES256 VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT piped via stdin; private key is NEVER printed). Note: OWNER_EMAIL and GEMINI_FREE_PLAN_CONFIRMED are configured in wrangler.toml [vars], NOT as secrets.`,
    `  6. Build, deploy & verify: run \`npm run build:edge\`, \`wrangler deploy --config wrangler.toml\` (or \`npm run deploy\`), and verify \`GET ${normalizedOrigin}/api/health\` (if using a placeholder URL, deploy first, copy the real workers.dev URL into ORBITDESK_BASE_URL + GCP Redirect URI, and re-deploy).`,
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

function putSecretViaStdin(
  wranglerCmd,
  repoRoot,
  secretName,
  secretValue,
  { successMessage } = {}
) {
  const result = runWrangler(wranglerCmd, ['secret', 'put', secretName], {
    repoRoot,
    input: `${secretValue}\n`,
  });
  if (result.error || result.status !== 0) {
    const safeErr = scrubSecret(result.stderr || '', secretValue);
    process.stderr.write(`Failed to upload ${secretName} secret.\n`);
    if (safeErr.trim()) process.stderr.write(`${safeErr}\n`);
    return false;
  }
  if (successMessage) {
    process.stdout.write(`${successMessage}\n`);
  }
  return true;
}

async function promptYesNo(rl, question, defaultYes = false) {
  const hint = defaultYes ? '(Y/n)' : '(y/N)';
  const answer = (await rl.question(`${question} ${hint}: `)).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

async function runInteractiveSetup(repoRoot = DEFAULT_REPO_ROOT) {
  const version = readPackageVersion(repoRoot);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(`\nOrbitDesk Edge Self-Host Setup CLI (v${version})\n`);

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
    const detectedSubdomain = parseWorkersSubdomain(`${whoami.stdout || ''}\n${whoami.stderr || ''}`);
    const suggestedWorkerUrl = detectedSubdomain
      ? `https://orbitdesk-edge.${detectedSubdomain}.workers.dev`
      : null;
    process.stdout.write(
      suggestedWorkerUrl
        ? `Cloudflare account authenticated (detected workers.dev subdomain: ${detectedSubdomain}).\n`
        : 'Cloudflare account authenticated.\n'
    );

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

    const workerUrlPrompt = suggestedWorkerUrl
      ? `Public Worker HTTPS URL (Enter for ${suggestedWorkerUrl}): `
      : 'Public Worker HTTPS URL (Enter to use placeholder & update after first deploy): ';
    const workerUrlInput = (await rl.question(workerUrlPrompt)).trim();
    let workerOrigin = DEFAULT_DRY_RUN_WORKER_URL;
    let deferredWorkerUrl = false;
    if (!workerUrlInput) {
      if (suggestedWorkerUrl) {
        workerOrigin = normalizeWorkerOrigin(suggestedWorkerUrl);
      } else {
        workerOrigin = DEFAULT_DRY_RUN_WORKER_URL;
        deferredWorkerUrl = true;
        process.stdout.write(
          'Using placeholder ORBITDESK_BASE_URL for now. Post-deploy steps: run `npm run deploy` (`npx wrangler deploy --config wrangler.toml`) first -> copy your real `https://orbitdesk-edge.<subdomain>.workers.dev` URL -> update ORBITDESK_BASE_URL in wrangler.toml and Google Cloud Redirect URI -> re-deploy.\n'
        );
      }
    } else {
      workerOrigin = normalizeWorkerOrigin(workerUrlInput);
    }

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
      allowPlaceholderUrl: deferredWorkerUrl,
    });

    let wroteWranglerToml = false;
    if (existsSync(wranglerTomlPath)) {
      const confirmedOverwrite = await promptYesNo(
        rl,
        'wrangler.toml already exists. Overwrite it with the rendered configuration?',
        false
      );
      if (confirmedOverwrite) {
        writeFileSync(wranglerTomlPath, renderedToml, 'utf8');
        wroteWranglerToml = true;
        process.stdout.write('Updated wrangler.toml.\n');
      } else {
        process.stdout.write('Kept existing wrangler.toml without overwriting.\n');
      }
    } else {
      writeFileSync(wranglerTomlPath, renderedToml, 'utf8');
      wroteWranglerToml = true;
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
    if (
      !putSecretViaStdin(wranglerCmd, repoRoot, 'ORBITDESK_MASTER_KEY', masterKey, {
        successMessage:
          'Generated 32-byte base64url ORBITDESK_MASTER_KEY and uploaded via stdin (secret value hidden).',
      })
    ) {
      return 1;
    }

    // Step 5: Print Google Cloud Console checklist & run wrangler secret put prompts
    process.stdout.write('\n[Step 5/6] Google Cloud Console OAuth checklist & Cloudflare secrets\n');
    process.stdout.write(`${buildGcpChecklist(workerOrigin)}\n\n`);
    await rl.question('Press Enter once your Google Cloud OAuth 2.0 Web Client is ready...');

    if (ownerEmail) {
      process.stdout.write(
        'OWNER_EMAIL is already configured in wrangler.toml [vars] (skipping secret upload to avoid Cloudflare [vars]/secret collision).\n'
      );
    } else {
      process.stdout.write(
        'Note: In beta_multi_tenant mode, OWNER_EMAIL stays commented out in wrangler.toml [vars]. Set it in [vars] only if you want an admin override — never mix [vars] and secret bindings.\n'
      );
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
          'Confirm Gemini free plan (`GEMINI_FREE_PLAN_CONFIRMED = "true"` in wrangler.toml [vars])?',
          true
        )
      ) {
        if (wroteWranglerToml && existsSync(wranglerTomlPath)) {
          const currentToml = readFileSync(wranglerTomlPath, 'utf8');
          const updatedToml = renderWranglerConfig(currentToml, {
            geminiFreePlanConfirmed: true,
          });
          if (updatedToml !== currentToml) {
            writeFileSync(wranglerTomlPath, updatedToml, 'utf8');
            process.stdout.write(
              'Enabled GEMINI_FREE_PLAN_CONFIRMED = "true" in wrangler.toml [vars] (not uploaded as a secret).\n'
            );
          } else {
            process.stdout.write(
              'GEMINI_FREE_PLAN_CONFIRMED is already set or not templated; verify it under wrangler.toml [vars].\n'
            );
          }
        } else {
          process.stdout.write(
            'Reminder: uncomment `GEMINI_FREE_PLAN_CONFIRMED = "true"` under [vars] in wrangler.toml (do NOT upload it as a secret).\n'
          );
        }
      }
    }

    if (
      await promptYesNo(
        rl,
        'Auto-generate & upload optional Web Push VAPID secrets for browser/PWA alerts?',
        false
      )
    ) {
      let vapidSubject = ownerEmail ? `mailto:${ownerEmail}` : '';
      if (!vapidSubject) {
        const subjectInput = (
          await rl.question('VAPID_SUBJECT contact URI (e.g. mailto:you@example.com): ')
        ).trim();
        if (!subjectInput || (!subjectInput.startsWith('mailto:') && !subjectInput.startsWith('https://'))) {
          process.stderr.write('Invalid VAPID_SUBJECT. Expected a mailto: or https:// URI.\n');
          return 1;
        }
        vapidSubject = subjectInput;
      }

      const vapid = createVapidKeyPairNode();
      const vapidOk =
        putSecretViaStdin(wranglerCmd, repoRoot, 'VAPID_PUBLIC_KEY', vapid.publicKey, {
          successMessage: 'Uploaded VAPID_PUBLIC_KEY secret via stdin.',
        }) &&
        putSecretViaStdin(wranglerCmd, repoRoot, 'VAPID_PRIVATE_KEY', vapid.privateKey, {
          successMessage:
            'Generated ES256 VAPID_PRIVATE_KEY and uploaded via stdin (private key hidden).',
        }) &&
        putSecretViaStdin(wranglerCmd, repoRoot, 'VAPID_SUBJECT', vapidSubject, {
          successMessage: 'Uploaded VAPID_SUBJECT secret via stdin.',
        });
      if (!vapidOk) {
        return 1;
      }
    }

    // Step 6: Build, deploy, and verify /api/health
    process.stdout.write('\n[Step 6/6] Build, deploy & verify health\n');
    const buildRes = runCommand('npm', ['run', 'build:edge'], { repoRoot, inheritStdio: true });
    if (buildRes.error || buildRes.status !== 0) {
      process.stderr.write('`npm run build:edge` failed.\n');
      return 1;
    }

    const deployRes = runWrangler(wranglerCmd, ['deploy', '--config', 'wrangler.toml'], {
      repoRoot,
      inheritStdio: true,
    });
    if (deployRes.error || deployRes.status !== 0) {
      process.stderr.write('`wrangler deploy --config wrangler.toml` failed.\n');
      return 1;
    }

    if (deferredWorkerUrl) {
      process.stdout.write('\n[Post-deploy action required]\n');
      process.stdout.write(
        '1. Copy the deployed `https://orbitdesk-edge.<subdomain>.workers.dev` URL printed by `wrangler deploy --config wrangler.toml` above.\n'
      );
      process.stdout.write('2. Update `ORBITDESK_BASE_URL` in `wrangler.toml` with that exact HTTPS origin.\n');
      process.stdout.write(
        '3. Update Google Cloud Console -> Authorized JavaScript origin & redirect URI (`<your-url>/oauth/google/callback`).\n'
      );
      process.stdout.write(
        '4. Re-run `npm run deploy` (`npx wrangler deploy --config wrangler.toml`) and check `GET <your-url>/api/health`.\n'
      );
      return 0;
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
    process.stdout.write(`${getHelpText(repoRoot)}\n`);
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
