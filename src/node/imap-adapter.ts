/**
 * Optional Node.js self-host IMAP/SMTP adapter contract.
 *
 * Strictly dependency-free with zero Cloudflare Worker imports so
 * `dist/edge/worker.mjs` remains 100% pure and edge-compatible.
 * Never store plaintext passwords here — reference environment variable names only.
 */

export type ImapAuthMethod = 'app_password' | 'oauth2';

export interface ImapMailboxConfig {
 id: string;
 label: string;
 email: string;
 imapHost: string;
 imapPort: number;
 imapTls: boolean;
 smtpHost: string;
 smtpPort: number;
 smtpTls: boolean;
 authMethod: ImapAuthMethod;
 username: string;
 /** Name of an environment variable holding the app password or OAuth token (never the literal secret). */
 secretEnvVar: string;
 /** Explicitly opt in to plaintext ports (143/25) strictly for loopback hosts during local development. */
 allowLocalPlaintext?: boolean;
 folders?: string[];
}

export type ImapConfigValidationResult =
 | { ok: true; normalized: ImapMailboxConfig; warnings: string[] }
 | { ok: false; errors: string[]; warnings: string[] };

export interface ImapAdapterDocStatus {
 provider: 'imap_smtp';
 mode: 'node_self_host_only';
 implemented: false;
 edgeCompatible: false;
 tlsRequired: true;
 supportsDraftOnly: true;
 autonomousSendAllowed: false;
 requiredEnvVars: string[];
 notes: string[];
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$|^(?:localhost|127\.0\.0\.1|::1)$/i;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const SECRET_VALUE_PREFIX_RE = /^(?:AIza|sk-|ghp_|GOCSPX-|gsk_|xox[bp]-)/i;

function isLoopbackHost(host: string): boolean {
 const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
 return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function isValidPort(port: unknown): port is number {
 return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function hasControlChars(value: string): boolean {
 return /[\r\n\0]/.test(value);
}

/**
 * Validates a self-hosted Node.js IMAP/SMTP mailbox configuration.
 * Enforces TLS for all non-loopback endpoints and rejects plaintext port 143/25
 * unless `allowLocalPlaintext === true` on a loopback host.
 */
export function validateImapConfig(input: Partial<ImapMailboxConfig>): ImapConfigValidationResult {
 const errors: string[] = [];
 const warnings: string[] = [];

 const id = typeof input.id === 'string' ? input.id.trim() : '';
 if (!SAFE_ID_RE.test(id)) {
  errors.push('id must be 2-64 alphanumeric, dash, or underscore characters.');
 }

 const label = typeof input.label === 'string' ? input.label.trim() : '';
 if (!label || label.length > 80 || hasControlChars(label)) {
  errors.push('label must be a non-empty single-line string (max 80 chars).');
 }

 const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
 if (!EMAIL_RE.test(email) || email.length > 320 || hasControlChars(email)) {
  errors.push('email must be a valid email address.');
 }

 const imapHost = typeof input.imapHost === 'string' ? input.imapHost.trim().toLowerCase() : '';
 if (!imapHost || hasControlChars(imapHost) || imapHost.includes('://') || !HOST_RE.test(imapHost)) {
  errors.push('imapHost must be a valid hostname (no URL scheme or path).');
 }

 const smtpHost = typeof input.smtpHost === 'string' ? input.smtpHost.trim().toLowerCase() : '';
 if (!smtpHost || hasControlChars(smtpHost) || smtpHost.includes('://') || !HOST_RE.test(smtpHost)) {
  errors.push('smtpHost must be a valid hostname (no URL scheme or path).');
 }

 const imapPort = input.imapPort;
 if (!isValidPort(imapPort)) {
  errors.push('imapPort must be an integer between 1 and 65535.');
 }

 const smtpPort = input.smtpPort;
 if (!isValidPort(smtpPort)) {
  errors.push('smtpPort must be an integer between 1 and 65535.');
 }

 const allowLocalPlaintext = input.allowLocalPlaintext === true;
 const imapLocal = isLoopbackHost(imapHost);
 const smtpLocal = isLoopbackHost(smtpHost);

 const imapTls = input.imapTls === true;
 const smtpTls = input.smtpTls === true;

 if (!imapTls) {
  if (allowLocalPlaintext && imapLocal) {
   warnings.push('IMAP TLS is disabled for a local loopback host.');
  } else {
   errors.push('imapTls must be true for non-local hosts (plaintext IMAP is rejected).');
  }
 }
 if (imapPort === 143 && !(allowLocalPlaintext && imapLocal)) {
  errors.push('Plaintext IMAP port 143 is rejected unless allowLocalPlaintext is true on localhost.');
 }

 if (!smtpTls) {
  if (allowLocalPlaintext && smtpLocal) {
   warnings.push('SMTP TLS is disabled for a local loopback host.');
  } else {
   errors.push('smtpTls must be true for non-local hosts (plaintext SMTP is rejected).');
  }
 }
 if (smtpPort === 25 && !(allowLocalPlaintext && smtpLocal)) {
  errors.push('Plaintext SMTP port 25 is rejected unless allowLocalPlaintext is true on localhost.');
 }

 const authMethod: ImapAuthMethod | null =
  input.authMethod === 'app_password' || input.authMethod === 'oauth2' ? input.authMethod : null;
 if (!authMethod) {
  errors.push('authMethod must be "app_password" or "oauth2".');
 }

 const username = typeof input.username === 'string' ? input.username.trim() : '';
 if (!username || username.length > 320 || hasControlChars(username)) {
  errors.push('username must be a non-empty single-line string.');
 }

 const secretEnvVar = typeof input.secretEnvVar === 'string' ? input.secretEnvVar.trim() : '';
 if (!secretEnvVar || SECRET_VALUE_PREFIX_RE.test(secretEnvVar) || !ENV_VAR_NAME_RE.test(secretEnvVar)) {
  errors.push('secretEnvVar must be an uppercase environment variable name (e.g. IMAP_WORK_SECRET), never a literal secret.');
 }

 let folders: string[] | undefined;
 if (input.folders !== undefined) {
  if (!Array.isArray(input.folders) || input.folders.length > 50) {
   errors.push('folders must be an array of up to 50 folder names.');
  } else {
   const cleaned: string[] = [];
   for (const raw of input.folders) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 128 || hasControlChars(raw)) {
     errors.push('Each folder name must be a non-empty single-line string (max 128 chars).');
     break;
    }
    cleaned.push(raw.trim());
   }
   folders = cleaned;
  }
 }

 if (errors.length > 0) {
  return { ok: false, errors, warnings };
 }

 return {
  ok: true,
  normalized: {
   id,
   label,
   email,
   imapHost,
   imapPort: imapPort as number,
   imapTls,
   smtpHost,
   smtpPort: smtpPort as number,
   smtpTls,
   authMethod: authMethod as ImapAuthMethod,
   username,
   secretEnvVar,
   ...(allowLocalPlaintext ? { allowLocalPlaintext: true } : {}),
   ...(folders ? { folders } : {})
  },
  warnings
 };
}

/**
 * Returns the truthful capability & deployment contract for the optional Node.js IMAP/SMTP adapter.
 * Raw TCP sockets are unsupported inside the default Cloudflare Worker edge bundle.
 */
export function createImapAdapterDocStatus(config?: Partial<ImapMailboxConfig>): ImapAdapterDocStatus {
 const requiredEnvVars: string[] = [];
 if (config?.secretEnvVar && ENV_VAR_NAME_RE.test(config.secretEnvVar.trim())) {
  requiredEnvVars.push(config.secretEnvVar.trim());
 }
 return {
  provider: 'imap_smtp',
  mode: 'node_self_host_only',
  implemented: false,
  edgeCompatible: false,
  tlsRequired: true,
  supportsDraftOnly: true,
  autonomousSendAllowed: false,
  requiredEnvVars,
  notes: [
   'Run IMAP/SMTP connectors only in a dedicated Node.js self-host process (never in dist/edge/worker.mjs).',
   'Provide credentials exclusively via environment variables referenced by secretEnvVar.',
   'TLS is mandatory on all non-loopback hosts; plaintext ports 143 and 25 are rejected by default.',
   'Prefer Zoho Mail REST OAuth 2.0 (src/edge/zoho-async.ts) when connecting Zoho Mail on Cloudflare Workers.'
  ]
 };
}
