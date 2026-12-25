import { AppError, type Clock, type RecordStore } from '../shared/contracts.js';

export const PUSH_SUBS_KIND = 'push_subs';
export const MAX_PUSH_SUBSCRIPTIONS_PER_TENANT = 10;
const MAX_ENDPOINT_LEN = 2048;
const MAX_USER_AGENT_LEN = 200;
const MAX_LABEL_LEN = 80;

const P256DH_KEY_RE = /^[A-Za-z0-9\-_+/]{60,128}={0,2}$/;
const AUTH_KEY_RE = /^[A-Za-z0-9\-_+/]{16,64}={0,2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface ValidatedPushSubscription {
  endpoint: string;
  keys: PushSubscriptionKeys;
  expirationTime: number | null;
  userAgent?: string;
  label?: string;
}

export interface StoredPushSubscription extends ValidatedPushSubscription {
  id: string;
  createdAt: string;
  updatedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlockedIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some(o => o > 255)) return true;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224 && a <= 239) return true;
  if (a >= 240 && a <= 255) return true;
  return false;
}

function assertSafePushEndpoint(rawEndpoint: unknown): string {
  if (typeof rawEndpoint !== 'string') {
    throw new AppError('INVALID_INPUT', 'Push subscription endpoint must be a string');
  }
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.length > MAX_ENDPOINT_LEN || /[\s\r\n\0]/.test(trimmed)) {
    throw new AppError('INVALID_INPUT', 'Push subscription endpoint is invalid');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint must be a valid HTTPS URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint must not include credentials');
  }
  if (parsed.hash) {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint must not include a URL fragment');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint must use standard HTTPS port 443');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.includes(':') || host.startsWith('[') || host.endsWith(']')) {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint host is not permitted');
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'localdomain' ||
    host.endsWith('.localdomain') ||
    host === 'home.arpa' ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === '0.0.0.0'
  ) {
    throw new AppError('BLOCKED_URL', 'Push subscription endpoint cannot target local or internal hosts');
  }

  // Block obfuscated integer/hex/octal IPv4 literals and private/loopback/reserved ranges.
  if (/^(?:0x[0-9a-f]+|\d+)$/.test(host) || /^0\d*\./.test(host) || isBlockedIpv4(host)) {
    throw new AppError(
      'BLOCKED_URL',
      'Push subscription endpoint cannot target private, loopback, or metadata IP addresses'
    );
  }

  if (
    !/^[a-z0-9.-]+$/.test(host) ||
    !host.includes('.') ||
    host.startsWith('.') ||
    host.endsWith('.')
  ) {
    throw new AppError(
      'BLOCKED_URL',
      'Push subscription endpoint must use a public fully-qualified domain name'
    );
  }

  return trimmed;
}

function sanitizeOptionalText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(CONTROL_CHARS_RE, '').trim();
  if (!clean) return undefined;
  return clean.length > maxLen ? clean.slice(0, maxLen).trimEnd() : clean;
}

function syncSubscriptionHash(endpoint: string): string {
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f];
  return seeds
    .map((seed, idx) => {
      let h = seed >>> 0;
      for (let i = 0; i < endpoint.length; i++) {
        h ^= endpoint.charCodeAt(i);
        h = Math.imul(h, 0x01000193 + idx * 2) >>> 0;
      }
      return h.toString(16).padStart(8, '0');
    })
    .join('');
}

export function pushSubscriptionId(endpoint: string): string {
  return `ps_${syncSubscriptionHash(endpoint)}`;
}

/**
 * Strictly validates a Web Push subscription payload, blocking SSRF vectors
 * (non-HTTPS, credentials, custom ports, loopback/private/link-local/metadata IPs, IPv6 literals).
 */
export function validatePushSubscription(input: unknown): ValidatedPushSubscription {
  if (!isPlainObject(input)) {
    throw new AppError('INVALID_INPUT', 'Push subscription payload must be an object');
  }

  const endpoint = assertSafePushEndpoint(input.endpoint);

  if (!isPlainObject(input.keys)) {
    throw new AppError('INVALID_INPUT', 'Push subscription must include keys.p256dh and keys.auth');
  }

  const p256dh = typeof input.keys.p256dh === 'string' ? input.keys.p256dh.trim() : '';
  const auth = typeof input.keys.auth === 'string' ? input.keys.auth.trim() : '';

  if (!P256DH_KEY_RE.test(p256dh)) {
    throw new AppError('INVALID_INPUT', 'Push subscription keys.p256dh is missing or malformed');
  }
  if (!AUTH_KEY_RE.test(auth)) {
    throw new AppError('INVALID_INPUT', 'Push subscription keys.auth is missing or malformed');
  }

  let expirationTime: number | null = null;
  if (input.expirationTime !== undefined && input.expirationTime !== null) {
    if (
      typeof input.expirationTime !== 'number' ||
      !Number.isFinite(input.expirationTime) ||
      input.expirationTime < 0
    ) {
      throw new AppError('INVALID_INPUT', 'Push subscription expirationTime must be null or a non-negative number');
    }
    expirationTime = input.expirationTime;
  }

  const userAgent = sanitizeOptionalText(input.userAgent, MAX_USER_AGENT_LEN);
  const label = sanitizeOptionalText(input.label, MAX_LABEL_LEN);

  return {
    endpoint,
    keys: { p256dh, auth },
    expirationTime,
    ...(userAgent ? { userAgent } : {}),
    ...(label ? { label } : {}),
  };
}

export function listPushSubscriptions(store: RecordStore): StoredPushSubscription[] {
  return store
    .list<StoredPushSubscription>(PUSH_SUBS_KIND)
    .map(row => ({
      ...row.data,
      id: row.id,
      updatedAt: row.updatedAt,
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

export function savePushSubscription(
  store: RecordStore,
  clock: Clock,
  input: unknown
): StoredPushSubscription {
  const validated = validatePushSubscription(input);
  const existingRows = store.list<StoredPushSubscription>(PUSH_SUBS_KIND);
  const existing = existingRows.find(row => row.data.endpoint === validated.endpoint);
  const nowIso = clock.iso();

  if (existing) {
    const updated: StoredPushSubscription = {
      ...validated,
      id: existing.id,
      createdAt: existing.data.createdAt || existing.updatedAt || nowIso,
      updatedAt: nowIso,
    };
    const saved = store.put(PUSH_SUBS_KIND, existing.id, updated, existing.version);
    return { ...saved.data, id: saved.id, updatedAt: saved.updatedAt };
  }

  if (existingRows.length >= MAX_PUSH_SUBSCRIPTIONS_PER_TENANT) {
    throw new AppError(
      'RECORD_LIMIT',
      `Maximum of ${MAX_PUSH_SUBSCRIPTIONS_PER_TENANT} push devices reached; remove an older device first`
    );
  }

  const id = pushSubscriptionId(validated.endpoint);
  const created: StoredPushSubscription = {
    ...validated,
    id,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const saved = store.put(PUSH_SUBS_KIND, id, created, null);
  return { ...saved.data, id: saved.id, updatedAt: saved.updatedAt };
}

export function removePushSubscription(
  store: RecordStore,
  endpoint: string
): { removed: boolean; id?: string } {
  const cleanEndpoint = typeof endpoint === 'string' ? endpoint.trim() : '';
  if (!cleanEndpoint) return { removed: false };

  const candidateId = pushSubscriptionId(cleanEndpoint);
  const direct = store.get<StoredPushSubscription>(PUSH_SUBS_KIND, candidateId);
  if (direct && direct.data.endpoint === cleanEndpoint) {
    store.remove(PUSH_SUBS_KIND, direct.id, direct.version);
    return { removed: true, id: direct.id };
  }

  const fallback = store
    .list<StoredPushSubscription>(PUSH_SUBS_KIND)
    .find(row => row.data.endpoint === cleanEndpoint);
  if (!fallback) return { removed: false };
  store.remove(PUSH_SUBS_KIND, fallback.id, fallback.version);
  return { removed: true, id: fallback.id };
}
