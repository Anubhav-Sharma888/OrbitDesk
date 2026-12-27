// Pure WebCrypto Web Push VAPID (RFC 8292) + Encrypted Payload (RFC 8291 / RFC 8188 aes128gcm) sender.
// Zero external dependencies; runs natively in Cloudflare Workers and Node 24+.
import { AppError, type Clock, type RecordStore } from '../shared/contracts.js';
import { base64UrlDecode, base64UrlEncode } from './d1-store.js';
import {
  listPushSubscriptions,
  removePushSubscription,
  validatePushSubscription,
  type StoredPushSubscription,
} from './push.js';
import type { EdgeEnv } from './types.js';

const encoder = new TextEncoder();
const DEFAULT_VAPID_TTL_SECONDS = 12 * 3600;
const DEFAULT_PUSH_TTL_SECONDS = 24 * 3600;
const MAX_PUSH_PAYLOAD_BYTES = 3072; // Stay well under RFC 8291 4096-byte record size limit
const PUSH_TIMEOUT_MS = 8_000;

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  ttlSeconds?: number;
}

export interface WebPushSendResult {
  endpoint: string;
  ok: boolean;
  status: number;
  gone: boolean;
  error?: string;
}

export interface TenantPushSummary {
  configured: boolean;
  attempted: number;
  delivered: number;
  removedGone: number;
  failed: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function isValidVapidSubject(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) return false;
  if (trimmed.startsWith('mailto:')) {
    return /^mailto:[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/i.test(trimmed);
  }
  try {
    const u = new URL(trimmed);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function isValidVapidPublicKey(raw: string): boolean {
  try {
    const bytes = base64UrlDecode(raw.trim());
    return bytes.byteLength === 65 && bytes[0] === 0x04;
  } catch {
    return false;
  }
}

export function isValidVapidPrivateKey(raw: string): boolean {
  try {
    const bytes = base64UrlDecode(raw.trim());
    return bytes.byteLength === 32;
  } catch {
    return false;
  }
}

function cleanEnvSecret(raw: unknown, optionalPrefix: string): string {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value.startsWith(`${optionalPrefix}=`)) {
    value = value.slice(optionalPrefix.length + 1).trim();
  }
  return value;
}

/**
 * Reads & validates VAPID configuration from EdgeEnv.
 * Returns null if VAPID keys are absent or malformed so callers degrade gracefully.
 */
export function getVapidConfig(env: Partial<EdgeEnv>): VapidConfig | null {
  const publicKey = cleanEnvSecret(env.VAPID_PUBLIC_KEY, 'VAPID_PUBLIC_KEY');
  const privateKey = cleanEnvSecret(env.VAPID_PRIVATE_KEY, 'VAPID_PRIVATE_KEY');
  if (!publicKey || !privateKey) return null;
  if (!isValidVapidPublicKey(publicKey) || !isValidVapidPrivateKey(privateKey)) return null;

  let subject = cleanEnvSecret(env.VAPID_SUBJECT, 'VAPID_SUBJECT');
  if (subject && !subject.includes(':') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(subject)) {
    subject = `mailto:${subject}`;
  }
  if (!subject) {
    const owner = typeof env.OWNER_EMAIL === 'string' ? env.OWNER_EMAIL.trim() : '';
    const base = typeof env.ORBITDESK_BASE_URL === 'string' ? env.ORBITDESK_BASE_URL.trim() : '';
    if (owner && isValidVapidSubject(`mailto:${owner}`)) {
      subject = `mailto:${owner}`;
    } else if (base && isValidVapidSubject(base)) {
      subject = base;
    } else {
      subject = 'https://orbitdesk.local';
    }
  }
  if (!isValidVapidSubject(subject)) return null;

  return { publicKey, privateKey, subject };
}

/**
 * Generates a fresh ES256 (P-256) VAPID keypair encoded in standard Web Push base64url format:
 * - publicKey: 65-byte uncompressed point (0x04 || x || y)
 * - privateKey: 32-byte private scalar d
 */
export async function generateVapidKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (pubRaw.byteLength !== 65 || pubRaw[0] !== 0x04 || typeof privJwk.d !== 'string') {
    throw new AppError('INTERNAL_ERROR', 'Failed to export P-256 VAPID keypair');
  }
  return {
    publicKey: base64UrlEncode(pubRaw),
    privateKey: privJwk.d,
  };
}

async function importVapidSigningKey(config: VapidConfig): Promise<CryptoKey> {
  const pubBytes = base64UrlDecode(config.publicKey);
  if (pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
    throw new AppError('INVALID_INPUT', 'VAPID public key must be a 65-byte uncompressed P-256 key');
  }
  const x = base64UrlEncode(pubBytes.subarray(1, 33));
  const y = base64UrlEncode(pubBytes.subarray(33, 65));
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d: config.privateKey, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT (IEEE P1363 raw 64-byte r||s signature).
 */
export async function signVapidJwt(
  audienceOrigin: string,
  config: VapidConfig,
  nowMs: number = Date.now(),
  ttlSeconds: number = DEFAULT_VAPID_TTL_SECONDS
): Promise<string> {
  const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(nowMs / 1000) + Math.max(60, Math.min(24 * 3600, Math.floor(ttlSeconds)));
  const claimsB64 = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        aud: audienceOrigin,
        exp,
        sub: config.subject,
      })
    )
  );
  const signingInput = `${headerB64}.${claimsB64}`;
  const key = await importVapidSigningKey(config);
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    toArrayBuffer(encoder.encode(signingInput))
  );
  const sigB64 = base64UrlEncode(new Uint8Array(sigBuf));
  return `${signingInput}.${sigB64}`;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, toArrayBuffer(data));
  return new Uint8Array(mac);
}

async function hkdfExtractAndExpand(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number
): Promise<Uint8Array> {
  const prk = await hmacSha256(salt, ikm);
  const t1 = await hmacSha256(prk, concatBytes(info, new Uint8Array([0x01])));
  return t1.subarray(0, length);
}

/**
 * Encrypts a UTF-8 Web Push payload strictly per RFC 8291 (Section 3.3/3.4) & RFC 8188 (`aes128gcm`).
 */
export async function encryptWebPushPayload(
  plaintext: string | Uint8Array,
  uaPublicKeyB64: string,
  authSecretB64: string,
  saltOverride?: Uint8Array
): Promise<{ body: Uint8Array; salt: Uint8Array; serverPublicKey: Uint8Array }> {
  const uaPublicBytes = base64UrlDecode(uaPublicKeyB64);
  const authSecretBytes = base64UrlDecode(authSecretB64);
  if (uaPublicBytes.byteLength !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new AppError('INVALID_INPUT', 'Subscriber p256dh key must be a 65-byte uncompressed P-256 point');
  }
  if (authSecretBytes.byteLength !== 16) {
    throw new AppError('INVALID_INPUT', 'Subscriber auth secret must be 16 bytes');
  }

  const plainBytes = typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext;
  if (plainBytes.byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    throw new AppError('INVALID_INPUT', `Push payload exceeds ${MAX_PUSH_PAYLOAD_BYTES} bytes`);
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(uaPublicBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const ephemeral = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  )) as CryptoKeyPair;

  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey },
      ephemeral.privateKey,
      256
    )
  );

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = concatBytes(encoder.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ikm = await hkdfExtractAndExpand(authSecretBytes, sharedSecret, keyInfo, 32);

  // RFC 8188 Section 2.2: CEK (16B) & NONCE (12B) derived from random 16-byte salt
  const salt =
    saltOverride && saltOverride.byteLength === 16
      ? saltOverride
      : crypto.getRandomValues(new Uint8Array(16));

  const cek = await hkdfExtractAndExpand(
    salt,
    ikm,
    encoder.encode('Content-Encoding: aes128gcm\0'),
    16
  );
  const nonce = await hkdfExtractAndExpand(
    salt,
    ikm,
    encoder.encode('Content-Encoding: nonce\0'),
    12
  );

  const aesKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(cek),
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );

  // Final record delimiter 0x02 (RFC 8188 Section 2)
  const paddedRecord = concatBytes(plainBytes, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(nonce) },
      aesKey,
      toArrayBuffer(paddedRecord)
    )
  );

  // Coding header: salt (16) || rs (4, uint32be=4096) || idlen (1=65) || keyid (65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.byteLength);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = asPublicBytes.byteLength;
  header.set(asPublicBytes, 21);

  return {
    body: concatBytes(header, ciphertext),
    salt,
    serverPublicKey: asPublicBytes,
  };
}

function sanitizeNotificationPayload(payload: WebPushNotificationPayload): string {
  const title = String(payload.title ?? 'OrbitDesk').trim().slice(0, 120) || 'OrbitDesk';
  const body = String(payload.body ?? '').trim().slice(0, 400);
  const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '/';
  const safeUrl = rawUrl.startsWith('/') && !rawUrl.startsWith('//') ? rawUrl.slice(0, 200) : '/';
  const tag =
    typeof payload.tag === 'string' && payload.tag.trim()
      ? payload.tag.trim().slice(0, 80)
      : 'orbitdesk-alert';
  return JSON.stringify({ title, body, url: safeUrl, tag });
}

export async function sendWebPushNotification(
  sub: Pick<StoredPushSubscription, 'endpoint' | 'keys'>,
  payload: WebPushNotificationPayload,
  vapid: VapidConfig,
  options: { fetchImpl?: typeof fetch; now?: () => number; timeoutMs?: number } = {}
): Promise<WebPushSendResult> {
  // Defense in depth: re-validate subscription endpoint against SSRF before outbound fetch.
  const validated = validatePushSubscription({ endpoint: sub.endpoint, keys: sub.keys });
  const origin = new URL(validated.endpoint).origin;
  const nowMs = (options.now ?? Date.now)();
  const jwt = await signVapidJwt(origin, vapid, nowMs);
  const serialized = sanitizeNotificationPayload(payload);
  const encrypted = await encryptWebPushPayload(serialized, validated.keys.p256dh, validated.keys.auth);

  const ttl =
    typeof payload.ttlSeconds === 'number' && Number.isFinite(payload.ttlSeconds) && payload.ttlSeconds >= 0
      ? Math.min(28 * 86400, Math.floor(payload.ttlSeconds))
      : DEFAULT_PUSH_TTL_SECONDS;
  const urgency = payload.urgency ?? 'normal';

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? PUSH_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

  try {
    const res = await fetchImpl(validated.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
      },
      body: toArrayBuffer(encrypted.body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const status = res.status;
    const gone = status === 404 || status === 410;
    const ok = status >= 200 && status < 300;
    return {
      endpoint: validated.endpoint,
      ok,
      status,
      gone,
      ...(ok ? {} : { error: `Push service returned HTTP ${status}` }),
    };
  } catch (err) {
    return {
      endpoint: validated.endpoint,
      ok: false,
      status: 0,
      gone: false,
      error: err instanceof Error ? err.message : 'Push delivery failed',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Sends a Web Push notification to all registered devices for a tenant.
 * Automatically prunes stale `404`/`410 Gone` subscriptions from `store`.
 * Never throws; degrades safely when VAPID isn't configured or a push service fails.
 */
export async function sendPushToTenant(
  store: RecordStore,
  _clock: Clock,
  env: Partial<EdgeEnv>,
  payload: WebPushNotificationPayload,
  options: { fetchImpl?: typeof fetch; now?: () => number; maxDevices?: number } = {}
): Promise<TenantPushSummary> {
  const vapid = getVapidConfig(env);
  if (!vapid) {
    return { configured: false, attempted: 0, delivered: 0, removedGone: 0, failed: 0 };
  }

  const allSubs = listPushSubscriptions(store);
  const subs =
    typeof options.maxDevices === 'number' && options.maxDevices > 0
      ? allSubs.slice(0, options.maxDevices)
      : allSubs;
  if (subs.length === 0) {
    return { configured: true, attempted: 0, delivered: 0, removedGone: 0, failed: 0 };
  }

  const results = await Promise.allSettled(
    subs.map(sub => sendWebPushNotification(sub, payload, vapid, options))
  );

  let delivered = 0;
  let removedGone = 0;
  let failed = 0;
  for (let i = 0; i < results.length; i++) {
    const settled = results[i];
    if (settled.status === 'fulfilled') {
      const r = settled.value;
      if (r.ok) {
        delivered++;
      } else {
        failed++;
        if (r.gone) {
          const rm = removePushSubscription(store, subs[i].endpoint);
          if (rm.removed) removedGone++;
        }
      }
    } else {
      failed++;
    }
  }

  return {
    configured: true,
    attempted: subs.length,
    delivered,
    removedGone,
    failed,
  };
}
