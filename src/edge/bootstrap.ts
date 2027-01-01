import { base64UrlEncode } from './d1-store.js';
import { generateVapidKeyPair, getVapidConfig } from './push-send.js';
import type { D1Database, EdgeEnv, EdgeMode } from './types.js';

const CREATE_BOOTSTRAP_CONFIG_SQL =
  'CREATE TABLE IF NOT EXISTS bootstrap_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TEXT NOT NULL);';

const BOOTSTRAP_KEY_MASTER = 'master_key';
const BOOTSTRAP_KEY_VAPID_PUBLIC = 'vapid_public_key';
const BOOTSTRAP_KEY_VAPID_PRIVATE = 'vapid_private_key';
const BOOTSTRAP_KEY_CLAIMED_OWNER = 'claimed_owner_email';

const AI_KEY_ENV_FIELDS: ReadonlyArray<keyof EdgeEnv> = [
  'AI_API_KEY',
  'AI_API_KEYS',
  'GEMINI_API_KEY',
  'GEMINI_API_KEYS',
  'OPENAI_API_KEY',
  'OPENAI_API_KEYS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_API_KEYS',
  'GROQ_API_KEY',
  'GROQ_API_KEYS',
  'OPENROUTER_API_KEY',
  'OPENROUTER_API_KEYS',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_API_KEYS',
  'MISTRAL_API_KEY',
  'MISTRAL_API_KEYS',
  'XAI_API_KEY',
  'XAI_API_KEYS',
  'TOGETHER_API_KEY',
  'TOGETHER_API_KEYS',
  'FIREWORKS_API_KEY',
  'FIREWORKS_API_KEYS',
];

const ensuredDbs = new WeakSet<D1Database>();
const inMemoryFallbackDbs = new WeakMap<D1Database, Map<string, string>>();

export interface BootstrapMeta {
  baseUrl: string;
  baseUrlInferred: boolean;
  masterKeySource: 'secret' | 'bootstrapped' | 'missing';
  vapidSource: 'secret' | 'bootstrapped' | 'missing';
  googleOAuthConfigured: boolean;
  ownerEmailConfigured: boolean;
  ownerSource: 'env' | 'claimed' | 'unclaimed';
  aiKeyConfigured: boolean;
  mode: EdgeMode;
  ready: boolean;
}

export interface EffectiveEnvResult {
  env: EdgeEnv;
  meta: BootstrapMeta;
}

export interface OwnerClaimResult {
  claimed: boolean;
  ownerEmail: string;
}

/**
 * Returns true if a config value is empty or looks like an unconfigured template placeholder
 * (e.g. `REPLACE_WITH_...`, `00000000-...`, or `example.com`).
 */
export function isPlaceholderValue(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^replace_with_/i.test(trimmed)) return true;
  if (/^00000000-0000-0000-0000-000000000000$/i.test(trimmed)) return true;
  if (/^00000000-/i.test(trimmed)) return true;
  if (/(?:^|[@./])example\.com(?:$|[/?#:])/i.test(trimmed)) return true;
  return false;
}

function isLocalDevHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]';
}

function parseSafeOrigin(raw: string | undefined, allowLocalHttp: boolean): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || isPlaceholderValue(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname) return null;
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (allowLocalHttp && parsed.protocol === 'http:' && isLocalDevHost(parsed.hostname)) {
    return parsed.origin;
  }
  return null;
}

/**
 * Resolves the canonical public origin for this WorkEnvoy Edge deployment.
 * Uses `env.WORKENVOY_BASE_URL` when it is a valid non-placeholder HTTPS URL,
 * otherwise infers `new URL(request.url).origin` (strictly `https:` or local dev
 * `http://127.0.0.1` / `http://localhost`, rejecting credentials and malformed URLs).
 */
export function resolveBaseUrl(env: Partial<EdgeEnv>, request?: Request): string {
  const fromEnv = parseSafeOrigin(env.WORKENVOY_BASE_URL, false);
  if (fromEnv) return fromEnv;

  if (request && typeof request.url === 'string') {
    const fromRequest = parseSafeOrigin(request.url, true);
    if (fromRequest) return fromRequest;
  }

  return '';
}

function isInMemoryMockTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table:\s*bootstrap_config/i.test(msg) || /Unsupported SQL in InMemoryD1Database/i.test(msg);
}

/**
 * Idempotently ensures the `bootstrap_config` table exists on `db`.
 * Cached per-`D1Database` via `WeakSet` so it runs at most once per isolate.
 * Returns `true` when SQL `bootstrap_config` is ready, or `false` if unavailable
 * (e.g. minimal `InMemoryD1Database` mock without `bootstrap_config`).
 */
export async function ensureBootstrapSchema(db: D1Database): Promise<boolean> {
  if (!db) return false;
  if (ensuredDbs.has(db)) return true;
  if (inMemoryFallbackDbs.has(db)) return false;

  try {
    if (typeof db.exec === 'function') {
      await db.exec(CREATE_BOOTSTRAP_CONFIG_SQL);
    } else {
      await db.prepare(CREATE_BOOTSTRAP_CONFIG_SQL).run();
    }
    await db.prepare('SELECT key FROM bootstrap_config LIMIT 1').first();
    ensuredDbs.add(db);
    return true;
  } catch (err) {
    if (isInMemoryMockTableError(err)) {
      inMemoryFallbackDbs.set(db, new Map());
    }
    return false;
  }
}

async function readBootstrapValue(db: D1Database, key: string): Promise<string | null> {
  if (!db) return null;
  const sqlReady = await ensureBootstrapSchema(db);
  if (sqlReady) {
    try {
      const row = await db
        .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
        .bind(key)
        .first<{ value?: unknown }>();
      return typeof row?.value === 'string' && row.value.length > 0 ? row.value : null;
    } catch {
      return null;
    }
  }
  const fallback = inMemoryFallbackDbs.get(db);
  if (fallback) {
    return fallback.get(key) ?? null;
  }
  return null;
}

async function getOrCreateBootstrapValue(
  db: D1Database,
  key: string,
  createValue: () => string | Promise<string>,
  nowIso: string
): Promise<string | null> {
  if (!db) return null;
  const sqlReady = await ensureBootstrapSchema(db);
  if (sqlReady) {
    try {
      const existing = await db
        .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
        .bind(key)
        .first<{ value?: unknown }>();
      if (typeof existing?.value === 'string' && existing.value.length > 0) {
        return existing.value;
      }
      const candidate = await createValue();
      await db
        .prepare('INSERT OR IGNORE INTO bootstrap_config (key, value, created_at) VALUES (?, ?, ?)')
        .bind(key, candidate, nowIso)
        .run();
      const winner = await db
        .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
        .bind(key)
        .first<{ value?: unknown }>();
      return typeof winner?.value === 'string' && winner.value.length > 0 ? winner.value : null;
    } catch {
      return null;
    }
  }

  const fallback = inMemoryFallbackDbs.get(db);
  if (fallback) {
    const existing = fallback.get(key);
    if (existing) return existing;
    const candidate = await createValue();
    if (!fallback.has(key)) {
      fallback.set(key, candidate);
    }
    return fallback.get(key) ?? null;
  }

  return null;
}

async function getOrCreateBootstrappedVapidPair(
  db: D1Database,
  nowIso: string
): Promise<{ publicKey: string; privateKey: string } | null> {
  if (!db) return null;
  const sqlReady = await ensureBootstrapSchema(db);
  if (sqlReady) {
    try {
      const [existingPub, existingPriv] = await Promise.all([
        db
          .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
          .bind(BOOTSTRAP_KEY_VAPID_PUBLIC)
          .first<{ value?: unknown }>(),
        db
          .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
          .bind(BOOTSTRAP_KEY_VAPID_PRIVATE)
          .first<{ value?: unknown }>(),
      ]);
      if (
        typeof existingPub?.value === 'string' &&
        existingPub.value.length > 0 &&
        typeof existingPriv?.value === 'string' &&
        existingPriv.value.length > 0
      ) {
        return { publicKey: existingPub.value, privateKey: existingPriv.value };
      }

      const generated = await generateVapidKeyPair();
      const insertPub = db
        .prepare('INSERT OR IGNORE INTO bootstrap_config (key, value, created_at) VALUES (?, ?, ?)')
        .bind(BOOTSTRAP_KEY_VAPID_PUBLIC, generated.publicKey, nowIso);
      const insertPriv = db
        .prepare('INSERT OR IGNORE INTO bootstrap_config (key, value, created_at) VALUES (?, ?, ?)')
        .bind(BOOTSTRAP_KEY_VAPID_PRIVATE, generated.privateKey, nowIso);

      if (typeof db.batch === 'function') {
        await db.batch([insertPub, insertPriv]);
      } else {
        await insertPub.run();
        await insertPriv.run();
      }

      const [winnerPub, winnerPriv] = await Promise.all([
        db
          .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
          .bind(BOOTSTRAP_KEY_VAPID_PUBLIC)
          .first<{ value?: unknown }>(),
        db
          .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
          .bind(BOOTSTRAP_KEY_VAPID_PRIVATE)
          .first<{ value?: unknown }>(),
      ]);
      if (
        typeof winnerPub?.value === 'string' &&
        winnerPub.value.length > 0 &&
        typeof winnerPriv?.value === 'string' &&
        winnerPriv.value.length > 0
      ) {
        return { publicKey: winnerPub.value, privateKey: winnerPriv.value };
      }
      return null;
    } catch {
      return null;
    }
  }

  const fallback = inMemoryFallbackDbs.get(db);
  if (fallback) {
    const existingPub = fallback.get(BOOTSTRAP_KEY_VAPID_PUBLIC);
    const existingPriv = fallback.get(BOOTSTRAP_KEY_VAPID_PRIVATE);
    if (existingPub && existingPriv) {
      return { publicKey: existingPub, privateKey: existingPriv };
    }
    const generated = await generateVapidKeyPair();
    if (!fallback.has(BOOTSTRAP_KEY_VAPID_PUBLIC) && !fallback.has(BOOTSTRAP_KEY_VAPID_PRIVATE)) {
      fallback.set(BOOTSTRAP_KEY_VAPID_PUBLIC, generated.publicKey);
      fallback.set(BOOTSTRAP_KEY_VAPID_PRIVATE, generated.privateKey);
    }
    const pub = fallback.get(BOOTSTRAP_KEY_VAPID_PUBLIC);
    const priv = fallback.get(BOOTSTRAP_KEY_VAPID_PRIVATE);
    return pub && priv ? { publicKey: pub, privateKey: priv } : null;
  }

  return null;
}

function generateRandomMasterKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64UrlEncode(bytes);
}

function isValidEmail(raw: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(raw);
}

function hasAnyAiKeyConfigured(env: Partial<EdgeEnv>): boolean {
  for (const field of AI_KEY_ENV_FIELDS) {
    const val = env[field];
    if (typeof val === 'string' && !isPlaceholderValue(val)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the effective `EdgeEnv` and safe `BootstrapMeta` for a request:
 * - Infers `WORKENVOY_BASE_URL` from `request.url` when absent or placeholder.
 * - Auto-bootstraps `WORKENVOY_MASTER_KEY` and ES256 VAPID keys into D1 `bootstrap_config`
 *   if not explicitly supplied as Workers secrets (never overriding explicit secrets).
 * - Resolves `OWNER_EMAIL` in `self_hosted` mode from env or `claimed_owner_email`.
 * - Never returns or logs raw secrets in `BootstrapMeta`.
 */
export async function resolveEffectiveEnv(env: EdgeEnv, request?: Request): Promise<EffectiveEnvResult> {
  const nowIso = new Date().toISOString();
  const mode: EdgeMode = env.WORKENVOY_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted';

  const explicitBaseUrl = parseSafeOrigin(env.WORKENVOY_BASE_URL, false);
  const resolvedBaseUrl = explicitBaseUrl ?? resolveBaseUrl(env, request);
  const baseUrlInferred = !explicitBaseUrl && Boolean(resolvedBaseUrl);

  const effectiveEnv: EdgeEnv = {
    ...env,
    WORKENVOY_MODE: mode,
    ...(resolvedBaseUrl ? { WORKENVOY_BASE_URL: resolvedBaseUrl } : {}),
  };

  // 1. Master key resolution (explicit secret wins; otherwise auto-bootstrap into D1)
  let masterKeySource: BootstrapMeta['masterKeySource'] = 'missing';
  if (!isPlaceholderValue(env.WORKENVOY_MASTER_KEY)) {
    effectiveEnv.WORKENVOY_MASTER_KEY = env.WORKENVOY_MASTER_KEY.trim();
    masterKeySource = 'secret';
  } else if (env.DB) {
    const bootstrappedKey = await getOrCreateBootstrapValue(
      env.DB,
      BOOTSTRAP_KEY_MASTER,
      generateRandomMasterKey,
      nowIso
    );
    if (bootstrappedKey) {
      effectiveEnv.WORKENVOY_MASTER_KEY = bootstrappedKey;
      masterKeySource = 'bootstrapped';
    }
  }

  // 2. Owner resolution (self_hosted mode checks env first, then D1 claimed_owner_email)
  let ownerSource: BootstrapMeta['ownerSource'] = 'unclaimed';
  if (!isPlaceholderValue(env.OWNER_EMAIL)) {
    effectiveEnv.OWNER_EMAIL = env.OWNER_EMAIL!.trim();
    ownerSource = 'env';
  } else if (mode === 'self_hosted' && env.DB) {
    const claimedOwner = await readBootstrapValue(env.DB, BOOTSTRAP_KEY_CLAIMED_OWNER);
    if (claimedOwner && !isPlaceholderValue(claimedOwner)) {
      effectiveEnv.OWNER_EMAIL = claimedOwner.trim();
      ownerSource = 'claimed';
    }
  }
  const ownerEmailConfigured = ownerSource !== 'unclaimed';

  // 3. VAPID resolution (explicit valid secret wins; otherwise auto-bootstrap ES256 pair into D1)
  let vapidSource: BootstrapMeta['vapidSource'] = 'missing';
  if (getVapidConfig(env)) {
    vapidSource = 'secret';
  } else if (env.DB) {
    const pair = await getOrCreateBootstrappedVapidPair(env.DB, nowIso);
    if (pair) {
      const ownerForSubject = effectiveEnv.OWNER_EMAIL?.trim() ?? '';
      const subject =
        ownerForSubject && !isPlaceholderValue(ownerForSubject) && isValidEmail(ownerForSubject)
          ? `mailto:${ownerForSubject}`
          : resolvedBaseUrl.startsWith('https://')
            ? resolvedBaseUrl
            : 'https://workenvoy.local';

      const candidateEnv: EdgeEnv = {
        ...effectiveEnv,
        VAPID_PUBLIC_KEY: pair.publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
        VAPID_SUBJECT: subject,
      };
      if (getVapidConfig(candidateEnv)) {
        effectiveEnv.VAPID_PUBLIC_KEY = pair.publicKey;
        effectiveEnv.VAPID_PRIVATE_KEY = pair.privateKey;
        effectiveEnv.VAPID_SUBJECT = subject;
        vapidSource = 'bootstrapped';
      }
    }
  }

  const googleOAuthConfigured =
    !isPlaceholderValue(env.GOOGLE_CLIENT_ID) && !isPlaceholderValue(env.GOOGLE_CLIENT_SECRET);
  const aiKeyConfigured = hasAnyAiKeyConfigured(env);
  const ready = Boolean(googleOAuthConfigured && masterKeySource !== 'missing');

  const meta: BootstrapMeta = {
    baseUrl: resolvedBaseUrl,
    baseUrlInferred,
    masterKeySource,
    vapidSource,
    googleOAuthConfigured,
    ownerEmailConfigured,
    ownerSource,
    aiKeyConfigured,
    mode,
    ready,
  };

  return { env: effectiveEnv, meta };
}

/**
 * In `self_hosted` mode when `env.OWNER_EMAIL` is absent or a placeholder,
 * atomically claims `claimed_owner_email` ONLY if `tenants` has 0 rows (or returns
 * the existing `claimed_owner_email`). Uses `INSERT OR IGNORE` + read-back so
 * concurrent first logins can never race.
 */
export async function claimFirstOwnerIfUnclaimed(
  db: D1Database,
  env: EdgeEnv,
  email: string
): Promise<OwnerClaimResult> {
  const mode: EdgeMode = env.WORKENVOY_MODE === 'beta_multi_tenant' ? 'beta_multi_tenant' : 'self_hosted';
  if (!isPlaceholderValue(env.OWNER_EMAIL)) {
    return { claimed: false, ownerEmail: env.OWNER_EMAIL!.trim().toLowerCase() };
  }
  if (mode !== 'self_hosted') {
    return { claimed: false, ownerEmail: '' };
  }

  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
    return { claimed: false, ownerEmail: '' };
  }

  const nowIso = new Date().toISOString();
  const sqlReady = await ensureBootstrapSchema(db);
  if (sqlReady) {
    const insertResult = await db
      .prepare(
        `INSERT OR IGNORE INTO bootstrap_config (key, value, created_at)
         SELECT ?, ?, ?
         WHERE (SELECT COUNT(*) FROM tenants) = 0`
      )
      .bind(BOOTSTRAP_KEY_CLAIMED_OWNER, normalizedEmail, nowIso)
      .run();

    const row = await db
      .prepare('SELECT value FROM bootstrap_config WHERE key = ?')
      .bind(BOOTSTRAP_KEY_CLAIMED_OWNER)
      .first<{ value?: unknown }>();

    const winner = typeof row?.value === 'string' ? row.value.trim().toLowerCase() : '';
    const changes = Number(insertResult.meta?.changes ?? 0);
    return {
      claimed: changes > 0 && winner === normalizedEmail,
      ownerEmail: winner,
    };
  }

  const fallback = inMemoryFallbackDbs.get(db);
  if (fallback) {
    const existing = fallback.get(BOOTSTRAP_KEY_CLAIMED_OWNER);
    if (existing) {
      return { claimed: false, ownerEmail: existing.trim().toLowerCase() };
    }
    const countRow = await db.prepare('SELECT COUNT(*) AS count FROM tenants').first<{ count?: number }>();
    const tenantCount = Number(countRow?.count ?? 0);
    if (tenantCount === 0) {
      fallback.set(BOOTSTRAP_KEY_CLAIMED_OWNER, normalizedEmail);
      return { claimed: true, ownerEmail: normalizedEmail };
    }
    return { claimed: false, ownerEmail: '' };
  }

  return { claimed: false, ownerEmail: '' };
}
