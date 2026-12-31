import {
  AppError,
  type Activity,
  type Clock,
  type Codec,
  type HttpPort,
  type Ids,
  type Settings,
} from '../shared/contracts.js';
import { AI_MODEL_PATTERN, isAiProviderId } from '../ai/provider.js';
import {
  EdgeD1Store,
  base64UrlDecode,
  base64UrlEncode,
  randomToken,
} from './d1-store.js';
import {
  ANDROID_CLIENT_ID,
  authenticateBearerToken,
  authenticateSessionCookie,
  type OAuthHandlerOptions,
} from './oauth21.js';
import { syncHexHash } from './routes/static.js';
import type { EdgeEnv, TenantContext } from './types.js';

export const MAX_RPC_BODY_BYTES = 1_048_576; // 1 MiB

export interface EdgeWorkerOptions extends OAuthHandlerOptions {
  uiHtml?: string;
}

export interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface ScheduledEventLike {
  cron?: string;
  scheduledTime?: number;
}

export function nowClock(nowFn: () => number): Clock {
  return {
    now: nowFn,
    iso: () => new Date(nowFn()).toISOString(),
  };
}

export function edgeIds(): Ids {
  return {
    next: () => randomToken(16),
    hash: syncHexHash,
  };
}

export const edgeCodec: Codec = {
  encodeBase64Url: (value: string) => base64UrlEncode(new TextEncoder().encode(value)),
  decodeBase64Url: (value: string) => new TextDecoder().decode(base64UrlDecode(value)),
  encodeBase64: (value: string) => {
    const bytes = new TextEncoder().encode(value);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  },
};

export const disabledSyncHttp: HttpPort = {
  fetch: () => {
    throw new AppError('EDGE_ASYNC_REQUIRED', 'Synchronous HTTP is unavailable on edge Workers; use async edge handlers.');
  },
};

export function formatServerTiming(d1LoadMs: number, appMs: number, d1FlushMs: number): string {
  const f = (n: number) => Math.max(0, n).toFixed(2);
  return `d1-load;dur=${f(d1LoadMs)}, app;dur=${f(appMs)}, d1-flush;dur=${f(d1FlushMs)}`;
}

export function readSettingsFromStore(store: EdgeD1Store): Settings {
  const raw = store.get<Partial<Settings>>('settings', 'owner')?.data ?? {};
  return {
    timeZone: typeof raw.timeZone === 'string' && raw.timeZone ? raw.timeZone : 'Asia/Kolkata',
    automationEnabled: raw.automationEnabled === true,
    aiEnabled: raw.aiEnabled === true,
    aiConsent: raw.aiConsent === true,
    accountDefaults: raw.accountDefaults && typeof raw.accountDefaults === 'object' ? raw.accountDefaults : {},
    retentionDays: typeof raw.retentionDays === 'number' && Number.isFinite(raw.retentionDays) ? raw.retentionDays : 90,
    ...(raw.remindersCalendar ? { remindersCalendar: raw.remindersCalendar } : {}),
    ...(isAiProviderId(raw.aiProvider) ? { aiProvider: raw.aiProvider } : {}),
    ...(typeof raw.aiModel === 'string' && AI_MODEL_PATTERN.test(raw.aiModel) ? { aiModel: raw.aiModel } : {}),
    ...(raw.aiBillingTier === 'free' || raw.aiBillingTier === 'byok_payg' ? { aiBillingTier: raw.aiBillingTier } : {}),
    ...(typeof raw.aiAutoExtract === 'boolean' ? { aiAutoExtract: raw.aiAutoExtract } : {}),
    ...(typeof raw.strictQuarantineReader === 'boolean'
      ? { strictQuarantineReader: raw.strictQuarantineReader }
      : {}),
    ...(typeof raw.memoryEnabled === 'boolean' ? { memoryEnabled: raw.memoryEnabled } : {}),
  };
}

export function addActivity(store: EdgeD1Store, clock: Clock, ids: Ids, entry: Omit<Activity, 'id' | 'at'>): void {
  store.put('activity', ids.next(), { ...entry, at: clock.iso() }, null);
}

export async function resolveSessionAuth(
  request: Request,
  env: EdgeEnv,
  nowMs: number
): Promise<{ tenant: TenantContext; source: 'cookie' | 'bearer' } | null> {
  const cookieTenant = await authenticateSessionCookie(request, env, nowMs);
  if (cookieTenant) return { tenant: cookieTenant, source: 'cookie' };

  const authHeader = request.headers.get('authorization') || '';
  if (/^bearer\s+/i.test(authHeader)) {
    const token = authHeader.replace(/^bearer\s+/i, '').trim();
    if (token) {
      const bearerTenant = await authenticateBearerToken(token, env, nowMs);
      if (bearerTenant) return { tenant: bearerTenant, source: 'bearer' };
    }
  }
  return null;
}

export function isFirstPartyHumanAuth(auth: { source: 'cookie' | 'bearer'; tenant: TenantContext }): boolean {
  return auth.source === 'cookie' || auth.tenant.clientId === ANDROID_CLIENT_ID;
}

export async function readJsonLimited(request: Request, maxBytes = MAX_RPC_BODY_BYTES): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > maxBytes) {
    throw new AppError('INVALID_INPUT', 'Request body exceeds allowed size limit.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text || '{}');
  } catch {
    throw new AppError('INVALID_INPUT', 'Request body is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('INVALID_INPUT', 'Request body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}
