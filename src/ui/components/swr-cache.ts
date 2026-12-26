// Safe client-side Stale-While-Revalidate (SWR) UiState snapshot cache.
// Never caches demo mode, defensively strips secret/token/cookie/apiKey fields,
// enforces strict payload size and TTL limits, and never throws on storage failures.

import type { Activity, ChatMessage, SourceItem, UiState } from '../../shared/contracts.js';

export const UI_CACHE_MAX_AGE_MS = 10 * 60 * 1000;
export const UI_CACHE_MAX_BYTES = 262_144;
export const UI_CACHE_SCHEMA_VERSION = 1;
export const UI_CACHE_KEY_PREFIX = 'orbitdesk_swr_v1:';
export const UI_CACHE_MAX_MESSAGES_PER_CONVERSATION = 20;
export const UI_CACHE_MAX_ACTIVITY_ENTRIES = 40;

const FUTURE_SKEW_TOLERANCE_MS = 60_000;

export interface UiStateSnapshot {
  state: UiState;
  savedAtMs: number;
  staleAgeMs: number;
}

interface UiStateCacheEnvelope {
  v: number;
  savedAtMs: number;
  state: UiState;
}

const SENSITIVE_KEY_EXACT = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'oauthtoken',
  'sessiontoken',
  'csrftoken',
  'xsrftoken',
  'sessionid',
  'cookie',
  'cookies',
  'setcookie',
  'sessioncookie',
  'secret',
  'secrets',
  'clientsecret',
  'apikey',
  'apikeys',
  'xgoogapikey',
  'xapikey',
  'masterkey',
  'privatekey',
  'signingkey',
  'encryptionkey',
  'vapidprivatekey',
  'authorization',
  'proxyauthorization',
  'password',
  'passwd',
  'passphrase',
  'credential',
  'credentials',
]);

const SENSITIVE_SUBSTRING_RE =
  /(?:secret|cookie|password|passwd|passphrase|credential|apikey|privatekey|masterkey|authorization)/;

const SENSITIVE_TOKEN_COMPOUND_RE =
  /(?:access|refresh|auth|bearer|session|csrf|xsrf|oauth|id|api|jwt|pat|device|push)tokens?/;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSensitiveKey(key: string): boolean {
  const compact = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (!compact) return false;
  if (SENSITIVE_KEY_EXACT.has(compact)) return true;
  if (SENSITIVE_SUBSTRING_RE.test(compact)) return true;
  if (SENSITIVE_TOKEN_COMPOUND_RE.test(compact)) return true;
  if (compact.endsWith('token') && !compact.includes('monthlytoken')) return true;
  return false;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type !== 'object') return undefined;

  const obj = value as object;
  if (seen.has(obj)) return undefined;
  seen.add(obj);

  if (Array.isArray(obj)) {
    const out: unknown[] = [];
    for (let i = 0; i < obj.length; i++) {
      const cleaned = sanitizeValue(obj[i], seen);
      if (cleaned !== undefined) out.push(cleaned);
    }
    seen.delete(obj);
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (UNSAFE_OBJECT_KEYS.has(k) || isSensitiveKey(k)) continue;
    const cleaned = sanitizeValue(v, seen);
    if (cleaned !== undefined) {
      out[k] = cleaned;
    }
  }
  seen.delete(obj);
  return out;
}

function utf8ByteLength(input: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input).byteLength;
  }
  return input.length * 2;
}

function getStorageSafe(): Storage | null {
  try {
    if (typeof localStorage === 'undefined' || localStorage === null) return null;
    if (
      typeof localStorage.getItem !== 'function' ||
      typeof localStorage.setItem !== 'function' ||
      typeof localStorage.removeItem !== 'function'
    ) {
      return null;
    }
    return localStorage;
  } catch {
    return null;
  }
}

function tryRemoveItem(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Never throw on storage errors.
  }
}

function toStorageKey(scopeKey: string): string | null {
  if (typeof scopeKey !== 'string') return null;
  const trimmed = scopeKey.trim();
  if (!trimmed) return null;
  return trimmed.startsWith(UI_CACHE_KEY_PREFIX)
    ? trimmed
    : `${UI_CACHE_KEY_PREFIX}${trimmed}`;
}

/**
 * Builds the canonical SWR cache key `orbitdesk_swr_v1:<origin>:<actorEmail-or-anon>`.
 */
export function buildUiCacheScopeKey(origin?: string, actorEmail?: string | null): string {
  const rawOrigin =
    typeof origin === 'string' && origin.trim()
      ? origin.trim()
      : typeof location !== 'undefined' && typeof location.origin === 'string' && location.origin !== 'null'
        ? location.origin
        : 'local';
  const normalizedOrigin = rawOrigin.replace(/\/+$/, '') || 'local';
  const rawActor = typeof actorEmail === 'string' ? actorEmail.trim().toLowerCase() : '';
  const normalizedActor = !rawActor || rawActor === 'demo' || rawActor === 'anonymous' ? 'anon' : rawActor;
  return `${UI_CACHE_KEY_PREFIX}${normalizedOrigin}:${normalizedActor}`;
}

function capMessagesPerConversation(
  messages: ChatMessage[],
  maxPerConversation: number,
  stripToolTraces = false
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0 || maxPerConversation <= 0) return [];
  const counts = new Map<string, number>();
  const keptReversed: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const convId = typeof msg.conversationId === 'string' ? msg.conversationId : '';
    const seen = counts.get(convId) ?? 0;
    if (seen < maxPerConversation) {
      counts.set(convId, seen + 1);
      if (stripToolTraces && msg.toolTraces) {
        const { toolTraces: _omitted, ...rest } = msg;
        keptReversed.push(rest);
      } else {
        keptReversed.push(msg);
      }
    }
  }
  keptReversed.reverse();
  return keptReversed;
}

function capActivityEntries(activity: Activity[], maxEntries: number): Activity[] {
  if (!Array.isArray(activity) || activity.length === 0 || maxEntries <= 0) return [];
  if (activity.length <= maxEntries) return activity;
  const firstAt = typeof activity[0]?.at === 'string' ? activity[0].at : '';
  const lastAt = typeof activity[activity.length - 1]?.at === 'string' ? activity[activity.length - 1].at : '';
  // Preserve newest entries regardless of whether caller passed newest-first or oldest-first order.
  if (firstAt && lastAt && firstAt >= lastAt) {
    return activity.slice(0, maxEntries);
  }
  return activity.slice(-maxEntries);
}

function capSources(sources: SourceItem[], maxItems: number, maxTextChars: number): SourceItem[] {
  if (!Array.isArray(sources) || sources.length === 0 || maxItems <= 0) return [];
  const slice = sources.slice(0, maxItems);
  return slice.map(item =>
    item && typeof item.text === 'string' && item.text.length > maxTextChars
      ? { ...item, text: item.text.slice(0, maxTextChars) }
      : item
  );
}

function isValidLiveUiState(candidate: unknown): candidate is UiState {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const s = candidate as Partial<UiState>;
  if (!s.app || typeof s.app !== 'object' || s.app.mode !== 'live') return false;
  if (!s.settings || typeof s.settings !== 'object' || Array.isArray(s.settings)) return false;
  if (
    !Array.isArray(s.accounts) ||
    !Array.isArray(s.calendars) ||
    !Array.isArray(s.tasks) ||
    !Array.isArray(s.conversations) ||
    !Array.isArray(s.messages) ||
    !Array.isArray(s.drafts) ||
    !Array.isArray(s.routes) ||
    !Array.isArray(s.activity) ||
    !Array.isArray(s.sources)
  ) {
    return false;
  }
  return true;
}

function serializeBoundedEnvelope(sanitized: UiState, savedAtMs: number): string | null {
  const tiers: Array<{
    maxMessagesPerConv: number;
    maxActivity: number;
    maxSources?: number;
    maxSourceTextChars?: number;
    stripToolTraces?: boolean;
  }> = [
    {
      maxMessagesPerConv: UI_CACHE_MAX_MESSAGES_PER_CONVERSATION,
      maxActivity: UI_CACHE_MAX_ACTIVITY_ENTRIES,
    },
    {
      maxMessagesPerConv: 10,
      maxActivity: 20,
      maxSources: 50,
      maxSourceTextChars: 400,
    },
    {
      maxMessagesPerConv: 5,
      maxActivity: 10,
      maxSources: 0,
      maxSourceTextChars: 0,
      stripToolTraces: true,
    },
  ];

  for (const tier of tiers) {
    const boundedState: UiState = {
      ...sanitized,
      messages: capMessagesPerConversation(
        sanitized.messages,
        tier.maxMessagesPerConv,
        tier.stripToolTraces === true
      ),
      activity: capActivityEntries(sanitized.activity, tier.maxActivity),
      ...(tier.maxSources !== undefined
        ? {
            sources: capSources(
              sanitized.sources,
              tier.maxSources,
              tier.maxSourceTextChars ?? 0
            ),
          }
        : {}),
    };
    const envelope: UiStateCacheEnvelope = {
      v: UI_CACHE_SCHEMA_VERSION,
      savedAtMs,
      state: boundedState,
    };
    const serialized = JSON.stringify(envelope);
    if (utf8ByteLength(serialized) <= UI_CACHE_MAX_BYTES) {
      return serialized;
    }
  }

  return null;
}

/**
 * Persists a sanitized, bounded UiState snapshot for fast stale-while-revalidate startup.
 * Returns true if saved, false if skipped (demo mode, oversized, invalid, or storage unavailable).
 */
export function saveUiStateSnapshot(scopeKey: string, state: UiState, nowMs = Date.now()): boolean {
  try {
    const storageKey = toStorageKey(scopeKey);
    if (!storageKey) return false;
    if (!state || !state.app || state.app.mode === 'demo' || state.app.mode !== 'live') {
      return false;
    }
    const timestamp = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const storage = getStorageSafe();
    if (!storage) return false;

    const sanitized = sanitizeValue(state, new WeakSet<object>()) as UiState;
    if (!isValidLiveUiState(sanitized)) return false;

    const serialized = serializeBoundedEnvelope(sanitized, timestamp);
    if (serialized === null) {
      return false;
    }

    storage.setItem(storageKey, serialized);
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads a cached UiState snapshot if present, valid, non-demo, and within UI_CACHE_MAX_AGE_MS.
 * Removes expired or corrupt entries automatically and never throws.
 */
export function loadUiStateSnapshot(scopeKey: string, nowMs = Date.now()): UiStateSnapshot | null {
  try {
    const storageKey = toStorageKey(scopeKey);
    if (!storageKey) return null;
    const timestamp = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    const storage = getStorageSafe();
    if (!storage) return null;

    const raw = storage.getItem(storageKey);
    if (typeof raw !== 'string' || !raw) return null;

    if (utf8ByteLength(raw) > UI_CACHE_MAX_BYTES * 2) {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    const env = parsed as Partial<UiStateCacheEnvelope>;
    if (
      env.v !== UI_CACHE_SCHEMA_VERSION ||
      typeof env.savedAtMs !== 'number' ||
      !Number.isFinite(env.savedAtMs) ||
      !isValidLiveUiState(env.state)
    ) {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    const rawAgeMs = timestamp - env.savedAtMs;
    if (rawAgeMs < -FUTURE_SKEW_TOLERANCE_MS || rawAgeMs > UI_CACHE_MAX_AGE_MS) {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    const sanitized = sanitizeValue(env.state, new WeakSet<object>()) as UiState;
    if (!isValidLiveUiState(sanitized)) {
      tryRemoveItem(storage, storageKey);
      return null;
    }

    return {
      state: sanitized,
      savedAtMs: env.savedAtMs,
      staleAgeMs: Math.max(0, rawAgeMs),
    };
  } catch {
    return null;
  }
}

/**
 * Clears either a specific scopeKey snapshot or ALL `orbitdesk_swr_v1:*` keys when called with no argument.
 * Safe to invoke on Sign Out, Delete My Data, or Server Switch; never throws.
 */
export function clearUiStateSnapshot(scopeKey?: string): void {
  try {
    const storage = getStorageSafe();
    if (!storage) return;

    if (scopeKey !== undefined) {
      const storageKey = toStorageKey(scopeKey);
      if (storageKey) {
        tryRemoveItem(storage, storageKey);
      }
      return;
    }

    const keysToDelete: string[] = [];
    const len = typeof storage.length === 'number' ? storage.length : 0;
    for (let i = 0; i < len; i++) {
      try {
        const key = storage.key(i);
        if (typeof key === 'string' && key.startsWith(UI_CACHE_KEY_PREFIX)) {
          keysToDelete.push(key);
        }
      } catch {
        // Skip unreadable key indices safely.
      }
    }
    for (const key of keysToDelete) {
      tryRemoveItem(storage, key);
    }
  } catch {
    // Never throw on storage errors.
  }
}
