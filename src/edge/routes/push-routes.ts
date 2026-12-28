import { AppError } from '../../shared/contracts.js';
import { EdgeD1Store } from '../d1-store.js';
import { isSameOriginPost } from '../oauth21.js';
import { checkRateLimit } from '../oauth/crypto.js';
import {
  PUSH_SUBS_KIND,
  listPushSubscriptions,
  removePushSubscription,
  savePushSubscription,
} from '../push.js';
import { getVapidConfig, sendPushToTenant } from '../push-send.js';
import { scrubKey } from '../agent/ai-provider.js';
import {
  isFirstPartyHumanAuth,
  nowClock,
  readJsonLimited,
  resolveSessionAuth,
  type EdgeWorkerOptions,
} from '../runtime.js';
import { jsonResp } from './static.js';
import type { EdgeEnv } from '../types.js';

export async function handlePushStatusRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const clock = nowClock(nowFn);
  const auth = await resolveSessionAuth(request, env, nowFn());
  if (!auth) {
    return jsonResp(
      { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in with OrbitDesk to check push status.' } },
      401
    );
  }
  if (!isFirstPartyHumanAuth(auth)) {
    return jsonResp(
      { ok: false, error: { code: 'MCP_TOKEN_FORBIDDEN', message: 'Dynamic MCP/Bearer tokens cannot inspect push subscriptions.' } },
      403
    );
  }
  const store = await EdgeD1Store.loadKinds(env.DB, auth.tenant.tenantId, [PUSH_SUBS_KIND], clock);
  const subs = listPushSubscriptions(store);
  const vapid = getVapidConfig(env);
  return jsonResp({
    ok: true,
    value: {
      vapidConfigured: Boolean(vapid),
      ...(vapid ? { vapidPublicKey: vapid.publicKey } : {}),
      hasPushSubscription: subs.length > 0,
      pushSubscriptionCount: subs.length,
      subscriptions: subs.map(s => ({
        id: s.id,
        ...(s.label ? { label: s.label } : {}),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
    },
  });
}

export async function handlePushTestRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const clock = nowClock(nowFn);
  const auth = await resolveSessionAuth(request, env, nowMs);
  if (!auth) {
    return jsonResp(
      { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in with OrbitDesk to send a test push.' } },
      401
    );
  }
  if (!isFirstPartyHumanAuth(auth)) {
    return jsonResp(
      { ok: false, error: { code: 'MCP_TOKEN_FORBIDDEN', message: 'Dynamic MCP/Bearer tokens cannot trigger push notifications.' } },
      403
    );
  }
  if (auth.source === 'cookie' && !isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site push test requests are blocked.' } },
      403
    );
  }
  const rl = await checkRateLimit(env, `push:test:${auth.tenant.tenantId}`, 10, 3600_000, nowMs);
  if (!rl.allowed) {
    return jsonResp(
      { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many test push notifications. Try again later.' } },
      429,
      { 'Retry-After': String(rl.retryAfterSeconds) }
    );
  }

  const vapid = getVapidConfig(env);
  if (!vapid) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'SETUP_REQUIRED',
          message: 'Web Push VAPID keys are not configured on this server yet. Run `node scripts/generate-vapid.mjs` and upload VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY.',
        },
      },
      400
    );
  }

  const store = await EdgeD1Store.loadKinds(env.DB, auth.tenant.tenantId, [PUSH_SUBS_KIND], clock);
  const summary = await sendPushToTenant(
    store,
    clock,
    env,
    {
      title: 'OrbitDesk Push Active',
      body: 'Browser push alerts are configured and working on this device.',
      url: '/',
      tag: 'orbitdesk-push-test',
      urgency: 'normal',
    },
    { fetchImpl: options.fetchImpl, now: nowFn }
  );
  if (store.isDirty()) await store.flush();
  const remaining = listPushSubscriptions(store);
  return jsonResp({
    ok: true,
    value: {
      ...summary,
      hasPushSubscription: remaining.length > 0,
      pushSubscriptionCount: remaining.length,
    },
  });
}

export async function handlePushSubscribeRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const clock = nowClock(nowFn);
  const auth = await resolveSessionAuth(request, env, nowFn());
  if (!auth) {
    return jsonResp(
      { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in with OrbitDesk to enable push notifications.' } },
      401
    );
  }
  if (!isFirstPartyHumanAuth(auth)) {
    return jsonResp(
      { ok: false, error: { code: 'MCP_TOKEN_FORBIDDEN', message: 'Dynamic MCP/Bearer tokens cannot register push subscriptions.' } },
      403
    );
  }
  if (auth.source === 'cookie' && !isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site push subscription requests are blocked.' } },
      403
    );
  }
  const subRl = await checkRateLimit(env, `push_sub:${auth.tenant.tenantId}`, 30, 3600_000, nowFn());
  if (!subRl.allowed) {
    return jsonResp(
      { ok: false, error: { code: 'RATE_LIMITED', message: 'Too many push subscription requests. Try again later.' } },
      429,
      { 'Retry-After': String(subRl.retryAfterSeconds) }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonLimited(request, 16_384);
  } catch (err) {
    return jsonResp(
      { ok: false, error: { code: 'INVALID_INPUT', message: err instanceof Error ? err.message : 'Invalid body' } },
      400
    );
  }

  const store = await EdgeD1Store.loadKinds(env.DB, auth.tenant.tenantId, [PUSH_SUBS_KIND], clock);
  try {
    const saved = savePushSubscription(store, clock, body);
    if (store.isDirty()) await store.flush();
    const subs = listPushSubscriptions(store);
    return jsonResp({
      ok: true,
      value: {
        id: saved.id,
        ...(saved.label ? { label: saved.label } : {}),
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
        hasPushSubscription: subs.length > 0,
        pushSubscriptionCount: subs.length,
      },
    });
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'INVALID_INPUT';
    const status = code === 'RECORD_LIMIT' ? 429 : 400;
    return jsonResp(
      { ok: false, error: { code, message: scrubKey(err instanceof Error ? err.message : 'Push subscription rejected', env) } },
      status
    );
  }
}

export async function handlePushUnsubscribeRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const clock = nowClock(nowFn);
  const auth = await resolveSessionAuth(request, env, nowFn());
  if (!auth) {
    return jsonResp(
      { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in with OrbitDesk to remove push subscriptions.' } },
      401
    );
  }
  if (!isFirstPartyHumanAuth(auth)) {
    return jsonResp(
      { ok: false, error: { code: 'MCP_TOKEN_FORBIDDEN', message: 'Dynamic MCP/Bearer tokens cannot remove push subscriptions.' } },
      403
    );
  }
  if (auth.source === 'cookie' && !isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site push removal requests are blocked.' } },
      403
    );
  }

  let endpoint = new URL(request.url).searchParams.get('endpoint')?.trim() ?? '';
  if (!endpoint) {
    const rawText = await request.text();
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if (typeof parsed?.endpoint === 'string') endpoint = parsed.endpoint.trim();
      } catch {
        return jsonResp(
          { ok: false, error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON.' } },
          400
        );
      }
    }
  }
  if (!endpoint) {
    return jsonResp(
      { ok: false, error: { code: 'INVALID_INPUT', message: 'Push subscription endpoint is required.' } },
      400
    );
  }

  const store = await EdgeD1Store.loadKinds(env.DB, auth.tenant.tenantId, [PUSH_SUBS_KIND], clock);
  const removed = removePushSubscription(store, endpoint);
  if (store.isDirty()) await store.flush();
  const subs = listPushSubscriptions(store);
  return jsonResp({
    ok: true,
    value: {
      ...removed,
      hasPushSubscription: subs.length > 0,
      pushSubscriptionCount: subs.length,
    },
  });
}
