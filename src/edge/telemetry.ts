// OrbitDesk v4.4.0 — Lightweight structured telemetry & X-Request-Id correlation.
// Strictly zero-PII: NEVER logs email bodies, prompts, tokens, API keys, or secrets.

import { randomToken } from './d1-store.js';
import { scrubKey, type TenantAiKeyMap } from './agent/ai-provider.js';
import { syncHexHash } from './routes/static.js';
import type { EdgeEnv } from './types.js';

export const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const MAX_FIELD_LEN = 120;

export type TelemetryEventType =
  | 'rpc.completed'
  | 'ai.call'
  | 'provider.error'
  | 'rate_limit.hit'
  | 'approval.transition'
  | 'authz.denied';

export interface TelemetryEvent {
  ts: string;
  event: TelemetryEventType;
  requestId: string;
  tenantHash?: string;
  command?: string;
  tool?: string;
  provider?: string;
  model?: string;
  status?: string;
  errorCode?: string;
  durationMs?: number;
  d1LoadMs?: number;
  d1FlushMs?: number;
  retryAfterSeconds?: number;
  fromStatus?: string;
  toStatus?: string;
  actionId?: string;
  bucket?: string;
  httpStatus?: number;
  tokenCount?: number;
}

export type TelemetrySink = (event: TelemetryEvent) => void;

const ALLOWED_STRING_FIELDS = new Set<keyof TelemetryEvent>([
  'ts',
  'event',
  'requestId',
  'tenantHash',
  'command',
  'tool',
  'provider',
  'model',
  'status',
  'errorCode',
  'fromStatus',
  'toStatus',
  'actionId',
  'bucket',
]);

const ALLOWED_NUMBER_FIELDS = new Set<keyof TelemetryEvent>([
  'durationMs',
  'd1LoadMs',
  'd1FlushMs',
  'retryAfterSeconds',
  'httpStatus',
  'tokenCount',
]);

const SECRET_OR_PII_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{12,}\b/g,
  /\b(?:sk|pk|rk|gsk|xai|or|ant|ghp|gho|glpat|ya29)[-_][A-Za-z0-9._-]{8,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|master[_-]?key|password|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi,
];

let globalTelemetrySink: TelemetrySink | null = null;

/**
 * Registers an optional global sink for structured telemetry events (e.g. tests or log shippers).
 * Pass `null` to detach.
 */
export function registerTelemetrySink(sink: TelemetrySink | null): void {
  globalTelemetrySink = sink;
}

/**
 * Generates or safely propagates a correlation ID from incoming HTTP headers.
 */
export function resolveCorrelationId(request: Request): string {
  const raw = request.headers.get(REQUEST_ID_HEADER)?.trim() ?? '';
  if (raw && REQUEST_ID_RE.test(raw)) {
    return raw;
  }
  const cfRay = request.headers.get('cf-ray')?.trim() ?? '';
  if (cfRay && REQUEST_ID_RE.test(cfRay)) {
    return `ray_${cfRay}`;
  }
  return `req_${randomToken(16)}`;
}

/**
 * Attaches X-Request-Id to any Response without consuming its body (safe for SSE, 204, 304, 302).
 */
export function withRequestIdHeader(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(REQUEST_ID_HEADER, requestId);
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Non-reversible short hash for tenant correlation without logging emails or raw IDs.
 */
export function hashTenantForTelemetry(tenantId: string): string {
  const clean = tenantId.trim();
  if (!clean) return 'anon';
  return `t_${syncHexHash(`telemetry:${clean}`).slice(0, 12)}`;
}

/**
 * Scrubs any secret, token, API key, or email from a telemetry string value.
 */
export function scrubTelemetryString(
  raw: string,
  env?: EdgeEnv,
  tenantAiKeys?: TenantAiKeyMap
): string {
  let out = raw.replace(/[\r\n\t\0]+/g, ' ').trim();
  if (env) {
    out = scrubKey(out, env, tenantAiKeys);
  }
  for (const pattern of SECRET_OR_PII_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  if (out.length > MAX_FIELD_LEN) {
    out = `${out.slice(0, MAX_FIELD_LEN - 3)}...`;
  }
  return out;
}

/**
 * Produces a strictly allowlisted, scrubbed TelemetryEvent object.
 * Any non-allowlisted property (e.g. body, prompt, email, token, apiKey, args) is dropped.
 */
export function sanitizeTelemetryEvent(
  raw: Partial<TelemetryEvent> & Record<string, unknown>,
  opts?: { env?: EdgeEnv; tenantAiKeys?: TenantAiKeyMap }
): TelemetryEvent {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_STRING_FIELDS) {
    const val = raw[key];
    if (typeof val === 'string' && val.length > 0) {
      out[key] =
        key === 'ts' || key === 'event'
          ? val
          : scrubTelemetryString(val, opts?.env, opts?.tenantAiKeys);
    }
  }
  for (const key of ALLOWED_NUMBER_FIELDS) {
    const val = raw[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = Math.max(0, Math.round(val * 100) / 100);
    }
  }
  if (typeof out.ts !== 'string') out.ts = new Date().toISOString();
  if (typeof out.event !== 'string') out.event = 'rpc.completed';
  if (typeof out.requestId !== 'string') out.requestId = 'req_unknown';
  return out as unknown as TelemetryEvent;
}

export interface TelemetryRecorderOptions {
  requestId: string;
  tenantId?: string;
  env?: EdgeEnv;
  tenantAiKeys?: TenantAiKeyMap;
  now?: () => number;
  sink?: TelemetrySink;
  maxBuffered?: number;
}

export interface TelemetryRecorder {
  readonly requestId: string;
  setTenant(tenantId: string): void;
  setAiKeys(tenantAiKeys: TenantAiKeyMap): void;
  record(
    event: TelemetryEventType,
    fields?: Partial<Omit<TelemetryEvent, 'ts' | 'event' | 'requestId'>> & Record<string, unknown>
  ): TelemetryEvent;
  recordRpc(fields: {
    command: string;
    status: 'ok' | 'error' | 'denied';
    errorCode?: string;
    durationMs: number;
    d1LoadMs?: number;
    d1FlushMs?: number;
    httpStatus?: number;
  }): TelemetryEvent;
  recordAiCall(fields: {
    provider: string;
    model: string;
    status: 'ok' | 'error';
    durationMs: number;
    errorCode?: string;
    tokenCount?: number;
  }): TelemetryEvent;
  recordProviderError(fields: {
    provider: string;
    tool?: string;
    errorCode: string;
    httpStatus?: number;
  }): TelemetryEvent;
  recordRateLimitHit(fields: {
    bucket: string;
    retryAfterSeconds?: number;
    httpStatus?: number;
  }): TelemetryEvent;
  recordApprovalTransition(fields: {
    actionId: string;
    tool: string;
    fromStatus: string;
    toStatus: string;
    errorCode?: string;
  }): TelemetryEvent;
  recordAuthzDenied(fields: {
    command?: string;
    tool?: string;
    errorCode: string;
  }): TelemetryEvent;
  getEvents(): readonly TelemetryEvent[];
}

export function createTelemetryRecorder(options: TelemetryRecorderOptions): TelemetryRecorder {
  const nowFn = options.now ?? Date.now;
  const maxBuffered = options.maxBuffered ?? 100;
  let tenantHash = options.tenantId ? hashTenantForTelemetry(options.tenantId) : undefined;
  let tenantAiKeys = options.tenantAiKeys;
  const buffer: TelemetryEvent[] = [];

  const emit = (
    event: TelemetryEventType,
    fields: Record<string, unknown> = {}
  ): TelemetryEvent => {
    const sanitized = sanitizeTelemetryEvent(
      {
        ...fields,
        ts: new Date(nowFn()).toISOString(),
        event,
        requestId: options.requestId,
        ...(tenantHash ? { tenantHash } : {}),
      },
      { env: options.env, tenantAiKeys }
    );
    if (maxBuffered > 0) {
      if (buffer.length >= maxBuffered) buffer.shift();
      buffer.push(sanitized);
    }
    try {
      options.sink?.(sanitized);
    } catch {
      // Telemetry sink errors must never break request handling.
    }
    try {
      globalTelemetrySink?.(sanitized);
    } catch {
      // Global sink errors must never break request handling.
    }
    return sanitized;
  };

  return {
    requestId: options.requestId,
    setTenant(tenantId: string) {
      tenantHash = hashTenantForTelemetry(tenantId);
    },
    setAiKeys(keys: TenantAiKeyMap) {
      tenantAiKeys = keys;
    },
    record: emit,
    recordRpc(fields) {
      return emit('rpc.completed', fields);
    },
    recordAiCall(fields) {
      return emit('ai.call', fields);
    },
    recordProviderError(fields) {
      return emit('provider.error', { status: 'error', ...fields });
    },
    recordRateLimitHit(fields) {
      return emit('rate_limit.hit', { status: 'rate_limited', errorCode: 'RATE_LIMITED', ...fields });
    },
    recordApprovalTransition(fields) {
      return emit('approval.transition', { status: fields.toStatus, ...fields });
    },
    recordAuthzDenied(fields) {
      return emit('authz.denied', { status: 'denied', ...fields });
    },
    getEvents() {
      return [...buffer];
    },
  };
}
