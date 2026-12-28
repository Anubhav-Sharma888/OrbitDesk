import { isValidZohoRegion } from '../../providers/zoho-mail.js';
import { revokeGoogleTokenAsync } from '../google-async.js';
import { revokeZohoTokenAsync } from '../zoho-async.js';
import {
  clearSessionCookieHeader,
  createEdgeSecretVault,
  isSameOriginPost,
} from '../oauth21.js';
import {
  isFirstPartyHumanAuth,
  nowClock,
  resolveSessionAuth,
  type EdgeWorkerOptions,
} from '../runtime.js';
import { deleteTenantData } from './compliance.js';
import { jsonResp } from './static.js';
import type { EdgeEnv } from '../types.js';

export const ACCOUNT_DELETE_REVOKE_TIMEOUT_MS = 4000;

async function revokeWithTimeout(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  run: (boundedFetch: typeof fetch) => Promise<unknown>
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Token revoke timed out'));
    }, timeoutMs);
  });
  const boundedFetch: typeof fetch = (input, init) => {
    const mergedInit: RequestInit = init
      ? { ...init, signal: init.signal ?? controller.signal }
      : { signal: controller.signal };
    return fetchImpl(input, mergedInit);
  };
  try {
    await Promise.race([run(boundedFetch), timeoutPromise]);
  } catch {
    // Best-effort upstream revocation; account deletion must always proceed.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleAccountDeleteRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const auth = await resolveSessionAuth(request, env, nowFn());
  if (!auth) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'UNAUTHENTICATED',
          message: 'Sign in with OrbitDesk to delete your account.',
        },
      },
      401
    );
  }
  if (!isFirstPartyHumanAuth(auth)) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'MCP_TOKEN_FORBIDDEN',
          message: 'Dynamic MCP/Bearer tokens cannot delete accounts. Open OrbitDesk directly to manage your account.',
        },
      },
      403
    );
  }
  if (auth.source === 'cookie' && !isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site account deletion requests are blocked.' } },
      403
    );
  }

  const headerConfirm = request.headers.get('x-orbitdesk-confirm')?.trim();
  let confirmed = headerConfirm === 'DELETE';
  if (!confirmed) {
    const rawText = await request.text();
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        confirmed = parsed?.confirm === 'DELETE';
      } catch {
        return jsonResp(
          { ok: false, error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON.' } },
          400
        );
      }
    }
  }
  if (!confirmed) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: 'Explicit confirmation (X-OrbitDesk-Confirm: DELETE or JSON { "confirm": "DELETE" }) is required.',
        },
      },
      400
    );
  }

  // Best-effort upstream OAuth token revocation before wiping encrypted grants.
  // Never log token values; account deletion must always proceed even if a provider fails.
  try {
    const clock = nowClock(nowFn);
    const activeVault = createEdgeSecretVault(env, auth.tenant.tenantId, clock);
    const grants = await activeVault.getJsonManyByPrefix<Record<string, unknown>>('grant:');
    const baseFetch = options.fetchImpl ?? fetch;
    const revokeTasks: Promise<void>[] = [];
    for (const grant of Object.values(grants)) {
      if (!grant || typeof grant !== 'object') continue;
      const refreshToken = typeof grant.refreshToken === 'string' ? grant.refreshToken.trim() : '';
      const accessToken = typeof grant.accessToken === 'string' ? grant.accessToken.trim() : '';
      const token = refreshToken || accessToken;
      if (!token) continue;
      if (grant.provider === 'zoho' && typeof grant.region === 'string' && isValidZohoRegion(grant.region)) {
        const region = grant.region;
        revokeTasks.push(
          revokeWithTimeout(baseFetch, ACCOUNT_DELETE_REVOKE_TIMEOUT_MS, boundedFetch =>
            revokeZohoTokenAsync({
              region,
              token,
              fetchImpl: boundedFetch,
              timeoutMs: ACCOUNT_DELETE_REVOKE_TIMEOUT_MS,
            })
          )
        );
      } else {
        revokeTasks.push(
          revokeWithTimeout(baseFetch, ACCOUNT_DELETE_REVOKE_TIMEOUT_MS, boundedFetch =>
            revokeGoogleTokenAsync(token, boundedFetch)
          )
        );
      }
    }
    if (revokeTasks.length > 0) {
      await Promise.allSettled(revokeTasks);
    }
  } catch {
    // Proceed unconditionally with tenant deletion even if vault setup/listing fails.
  }

  const deleted = await deleteTenantData(env.DB, auth.tenant.tenantId);
  return jsonResp({ ok: true, value: deleted }, 200, {
    'set-cookie': clearSessionCookieHeader(env),
  });
}
