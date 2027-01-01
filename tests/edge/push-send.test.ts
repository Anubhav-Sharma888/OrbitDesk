import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { base64UrlDecode, base64UrlEncode, EdgeD1Store } from '../../src/edge/d1-store.js';
import { InMemoryD1Database } from '../../src/edge/in-memory-d1.js';
import { listPushSubscriptions, PUSH_SUBS_KIND, savePushSubscription } from '../../src/edge/push.js';
import {
  encryptWebPushPayload,
  generateVapidKeyPair,
  getVapidConfig,
  sendPushToTenant,
  signVapidJwt,
} from '../../src/edge/push-send.js';
import { buildOfflineSafeServiceWorker } from '../../src/edge/routes/compliance.js';
import { handleEdgeRequest } from '../../src/edge/worker.js';
import type { EdgeEnv } from '../../src/edge/types.js';
import { ANDROID_CLIENT_ID } from '../../src/edge/oauth21.js';
import { sha256Hex } from '../../src/edge/oauth/crypto.js';

const BASE_URL = 'https://workenvoy.example.workers.dev';
const MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url');
const fixedClock = { now: () => 1_760_000_000_000, iso: () => new Date(1_760_000_000_000).toISOString() };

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

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', toArrayBuffer(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, toArrayBuffer(data)));
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
  const prk = await hmacSha256(salt, ikm);
  const t1 = await hmacSha256(prk, concatBytes(info, new Uint8Array([0x01])));
  return t1.subarray(0, len);
}

/**
 * Independent RFC 8291 + RFC 8188 browser-side decryption verifier to prove byte-for-byte spec compliance.
 */
async function decryptRfc8291Aes128Gcm(
  encryptedBody: Uint8Array,
  uaKeyPair: CryptoKeyPair,
  uaPublicBytes: Uint8Array,
  authSecret: Uint8Array
): Promise<string> {
  const salt = encryptedBody.subarray(0, 16);
  const view = new DataView(encryptedBody.buffer, encryptedBody.byteOffset, encryptedBody.byteLength);
  const rs = view.getUint32(16, false);
  expect(rs).toBe(4096);
  const idLen = encryptedBody[20];
  expect(idLen).toBe(65);
  const asPublicBytes = encryptedBody.subarray(21, 21 + idLen);
  const ciphertext = encryptedBody.subarray(21 + idLen);

  const asPubKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(asPublicBytes),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, uaKeyPair.privateKey, 256)
  );
  const enc = new TextEncoder();
  const ikm = await hkdf(authSecret, shared, concatBytes(enc.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', toArrayBuffer(cek), { name: 'AES-GCM' }, false, ['decrypt']);
  const padded = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(nonce) }, aesKey, toArrayBuffer(ciphertext))
  );
  // Strip RFC 8188 trailing 0x00 padding and final 0x02 delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(0x02);
  return new TextDecoder().decode(padded.subarray(0, end));
}

async function createSimulatedBrowserSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/sub-1') {
  const uaPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', uaPair.publicKey));
  const authSecret = new Uint8Array(16);
  crypto.getRandomValues(authSecret);
  return {
    uaPair,
    uaPub,
    authSecret,
    subscription: {
      endpoint,
      keys: {
        p256dh: base64UrlEncode(uaPub),
        auth: base64UrlEncode(authSecret),
      },
    },
  };
}

describe('P6 Web Push VAPID delivery sender & Service Worker', () => {
  it('generates valid ES256 VAPID keypairs and verifies signed JWTs cryptographically', async () => {
    const pair = await generateVapidKeyPair();
    const cfg = getVapidConfig({
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
      VAPID_SUBJECT: 'mailto:owner@example.com',
    });
    expect(cfg).not.toBeNull();

    const jwt = await signVapidJwt('https://fcm.googleapis.com', cfg!, 1_760_000_000_000, 3600);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1])));
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(claims.aud).toBe('https://fcm.googleapis.com');
    expect(claims.sub).toBe('mailto:owner@example.com');
    expect(claims.exp).toBe(1_760_000_000 + 3600);

    // Cryptographically verify signature with raw public key
    const verifyKey = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(base64UrlDecode(pair.publicKey)),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      verifyKey,
      toArrayBuffer(base64UrlDecode(parts[2])),
      toArrayBuffer(new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
    );
    expect(ok).toBe(true);
  });

  it('encrypts Web Push payloads strictly per RFC 8291 aes128gcm (full browser decryption round-trip)', async () => {
    const sim = await createSimulatedBrowserSubscription();
    const original = JSON.stringify({
      title: 'WorkEnvoy Morning Brief',
      body: '2 deadlines due today · 1 draft awaiting approval',
      url: '/',
      tag: 'daily-digest',
    });
    const encrypted = await encryptWebPushPayload(
      original,
      sim.subscription.keys.p256dh,
      sim.subscription.keys.auth
    );
    const decrypted = await decryptRfc8291Aes128Gcm(
      encrypted.body,
      sim.uaPair,
      sim.uaPub,
      sim.authSecret
    );
    expect(decrypted).toBe(original);
  });

  it('delivers encrypted pushes across tenant devices and auto-prunes 410 Gone / 404 subscriptions', async () => {
    const pair = await generateVapidKeyPair();
    const db = new InMemoryD1Database();
    const store = await EdgeD1Store.loadKinds(db, 'tenant_push', [PUSH_SUBS_KIND], fixedClock);
    const activeSim = await createSimulatedBrowserSubscription('https://fcm.googleapis.com/fcm/send/active-device');
    const goneSim = await createSimulatedBrowserSubscription('https://updates.push.services.mozilla.com/wpush/v2/stale-device');
    savePushSubscription(store, fixedClock, activeSim.subscription);
    savePushSubscription(store, fixedClock, goneSim.subscription);

    const seenCalls: Array<{ url: string; auth: string; encoding: string; body: Uint8Array }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const bodyBytes = new Uint8Array(init?.body as ArrayBuffer);
      seenCalls.push({
        url,
        auth: headers.get('authorization') ?? '',
        encoding: headers.get('content-encoding') ?? '',
        body: bodyBytes,
      });
      if (url.includes('stale-device')) {
        return new Response('Gone', { status: 410 });
      }
      return new Response('', { status: 201 });
    };

    const summary = await sendPushToTenant(
      store,
      fixedClock,
      { VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, OWNER_EMAIL: 'owner@example.com' },
      { title: 'Routine: Morning Brief', body: 'All caught up.', url: '/', tag: 'routine-1' },
      { fetchImpl: mockFetch, now: fixedClock.now }
    );

    expect(summary).toEqual({
      configured: true,
      attempted: 2,
      delivered: 1,
      removedGone: 1,
      failed: 1,
    });
    expect(listPushSubscriptions(store).map(s => s.endpoint)).toEqual([activeSim.subscription.endpoint]);

    const activeCall = seenCalls.find(c => c.url.includes('active-device'))!;
    expect(activeCall.encoding).toBe('aes128gcm');
    expect(activeCall.auth).toMatch(/^vapid t=[^,]+, k=/);
    const decrypted = JSON.parse(
      await decryptRfc8291Aes128Gcm(activeCall.body, activeSim.uaPair, activeSim.uaPub, activeSim.authSecret)
    );
    expect(decrypted.title).toBe('Routine: Morning Brief');
    expect(decrypted.body).toBe('All caught up.');
  });

  it('exposes vapidPublicKey on GET /api/push/status and gates + delivers POST /api/push/test', async () => {
    const pair = await generateVapidKeyPair();
    const db = new InMemoryD1Database();
    const env: EdgeEnv = {
      DB: db,
      WORKENVOY_MODE: 'self_hosted',
      WORKENVOY_BASE_URL: BASE_URL,
      WORKENVOY_MASTER_KEY: MASTER_KEY,
      OWNER_EMAIL: 'owner@example.com',
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsec-secret-value',
      VAPID_PUBLIC_KEY: pair.publicKey,
      VAPID_PRIVATE_KEY: pair.privateKey,
      VAPID_SUBJECT: 'mailto:owner@example.com',
    };

    const nowMs = fixedClock.now();
    await db
      .prepare('INSERT INTO tenants (tenant_id, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind('t1', 'owner@example.com', 'Owner', fixedClock.iso(), fixedClock.iso())
      .run();

    const androidToken = 'od_android_push_token';
    const mcpToken = 'od_mcp_push_token';
    await db
      .prepare(
        'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(await sha256Hex(androidToken), 'access', 'fam1', ANDROID_CLIENT_ID, 't1', 'workenvoy:read workenvoy:write', nowMs + 3600_000, fixedClock.iso())
      .run();
    await db
      .prepare(
        'INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, tenant_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(await sha256Hex(mcpToken), 'access', 'fam2', 'dynamic-mcp-client', 't1', 'workenvoy:read workenvoy:write', nowMs + 3600_000, fixedClock.iso())
      .run();

    // Unauthenticated & dynamic MCP Bearer rejected
    const unauth = await handleEdgeRequest(new Request(`${BASE_URL}/api/push/test`, { method: 'POST' }), env, undefined, { now: fixedClock.now });
    expect(unauth.status).toBe(401);
    const mcpBlocked = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/push/test`, { method: 'POST', headers: { Authorization: `Bearer ${mcpToken}` } }),
      env,
      undefined,
      { now: fixedClock.now }
    );
    expect(mcpBlocked.status).toBe(403);

    // Status exposes public key (never private key!)
    const statusRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/push/status`, { headers: { Authorization: `Bearer ${androidToken}` } }),
      env,
      undefined,
      { now: fixedClock.now }
    );
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain(pair.privateKey);
    const statusJson = JSON.parse(statusText) as { ok: boolean; value: { vapidConfigured: boolean; vapidPublicKey?: string } };
    expect(statusJson.value.vapidConfigured).toBe(true);
    expect(statusJson.value.vapidPublicKey).toBe(pair.publicKey);

    // Subscribe + send test push
    const sim = await createSimulatedBrowserSubscription();
    const subRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/push/subscribe`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${androidToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(sim.subscription),
      }),
      env,
      undefined,
      { now: fixedClock.now }
    );
    expect(subRes.status).toBe(200);

    let deliveredCount = 0;
    const testRes = await handleEdgeRequest(
      new Request(`${BASE_URL}/api/push/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${androidToken}` },
      }),
      env,
      undefined,
      {
        now: fixedClock.now,
        fetchImpl: async () => {
          deliveredCount++;
          return new Response('', { status: 201 });
        },
      }
    );
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; value: { delivered: number; attempted: number } };
    expect(testJson.value.attempted).toBe(1);
    expect(testJson.value.delivered).toBe(1);
    expect(deliveredCount).toBe(1);
  });

  it('wires push and notificationclick handlers in the offline-safe Service Worker and generates valid CLI keys', async () => {
    const swCode = buildOfflineSafeServiceWorker('workenvoy-shell-v6');
    expect(swCode).toContain('addEventListener("push"');
    expect(swCode).toContain('addEventListener("notificationclick"');

    // Execute SW script in a minimal listener sandbox to verify push + notificationclick
    const listeners = new Map<string, (e: any) => void>();
    let shownTitle = '';
    let shownOptions: Record<string, unknown> = {};
    let openedUrl = '';
    const selfMock = {
      location: { origin: BASE_URL },
      addEventListener: (name: string, fn: (e: any) => void) => listeners.set(name, fn),
      registration: {
        showNotification: async (title: string, opts: Record<string, unknown>) => {
          shownTitle = title;
          shownOptions = opts;
        },
      },
      clients: {
        matchAll: async () => [],
        openWindow: async (url: string) => {
          openedUrl = url;
        },
      },
    };
    new Function('self', swCode)(selfMock);

    let pushPromise: Promise<unknown> | undefined;
    listeners.get('push')?.({
      data: {
        json: () => ({ title: 'Deadline Due', body: 'Submit lab report', url: '/#tasks', tag: 'due-1' }),
      },
      waitUntil: (p: Promise<unknown>) => {
        pushPromise = p;
      },
    });
    await pushPromise;
    expect(shownTitle).toBe('Deadline Due');
    expect(shownOptions.body).toBe('Submit lab report');
    expect((shownOptions.data as { url: string }).url).toBe('/#tasks');

    let clickPromise: Promise<unknown> | undefined;
    let closed = false;
    listeners.get('notificationclick')?.({
      notification: {
        data: { url: '//evil.example/phish' },
        close: () => {
          closed = true;
        },
      },
      waitUntil: (p: Promise<unknown>) => {
        clickPromise = p;
      },
    });
    await clickPromise;
    expect(closed).toBe(true);
    // Protocol-relative URL must be neutralized back to same-origin root!
    expect(openedUrl).toBe(`${BASE_URL}/`);

    // CLI keypair generator outputs valid JSON keys
    const rawCli = execFileSync(process.execPath, ['scripts/generate-vapid.mjs', '--json'], { encoding: 'utf8' });
    const parsedCli = JSON.parse(rawCli) as { publicKey: string; privateKey: string };
    expect(getVapidConfig({ VAPID_PUBLIC_KEY: parsedCli.publicKey, VAPID_PRIVATE_KEY: parsedCli.privateKey })).not.toBeNull();
  });
});
