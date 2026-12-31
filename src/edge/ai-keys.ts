import {
 AppError,
 type AiBillingTier,
 type AiProviderId
} from '../shared/contracts.js';
import {
 AI_MODEL_PATTERN,
 isAiProviderId,
 isPlainObject,
 parseApiKeyPool,
 validateCustomBaseUrl
} from '../ai/provider.js';
import type { EdgeSecretVault } from './d1-store.js';

export const MAX_KEYS_PER_PROVIDER = 5;
export const MAX_FALLBACK_MODELS_PER_PROVIDER = 4;
const MIN_KEY_LEN = 6;
const MAX_KEY_LEN = 512;
const TENANT_AI_KEY_PREFIX = 'ai_keys:';

export interface StoredTenantAiKeyRecord {
 apiKeys: string[];
 baseUrl?: string;
 model?: string;
 fallbackModels?: string[];
 tier: AiBillingTier;
 freePlanConfirmed: boolean;
 paygConfirmed: boolean;
 updatedAt: string;
}

export interface ValidatedTenantAiKeyInput {
 provider: AiProviderId;
 apiKeys: string[];
 append?: boolean;
 baseUrl?: string;
 model?: string;
 fallbackModels?: string[];
 tier: AiBillingTier;
 freePlanConfirmed: boolean;
 paygConfirmed: boolean;
}

export interface SavedTenantAiKeyMeta {
 provider: AiProviderId;
 keyCount: number;
 fallbackModels?: string[];
 tier: AiBillingTier;
 updatedAt: string;
}

export function tenantAiKeySecretName(provider: AiProviderId): string {
 return `${TENANT_AI_KEY_PREFIX}${provider}`;
}

function collectRawKeyParts(raw: unknown): string[] {
 if (typeof raw === 'string') {
  return raw.split(/[\r\n,]+/);
 }
 if (Array.isArray(raw)) {
  const parts: string[] = [];
  for (const item of raw) {
   if (typeof item !== 'string') {
    throw new AppError('INVALID_INPUT', 'API keys must be provided as text');
   }
   parts.push(...item.split(/[\r\n,]+/));
  }
  return parts;
 }
 throw new AppError('INVALID_INPUT', 'Supply at least one API key');
}

export function parseAndValidateTenantAiKeyInput(input: unknown): ValidatedTenantAiKeyInput {
 if (!isPlainObject(input)) {
  throw new AppError('INVALID_INPUT', 'Supply a valid API key configuration payload');
 }

 const rawProvider = input.provider;
 if (!isAiProviderId(rawProvider)) {
  throw new AppError('INVALID_INPUT', 'Select a supported AI provider');
 }
 const provider: AiProviderId = rawProvider;

 const rawParts = collectRawKeyParts(input.apiKeys);
 const apiKeys = parseApiKeyPool(undefined, undefined, rawParts);
 if (apiKeys.length === 0) {
  throw new AppError('INVALID_INPUT', 'Supply at least one valid API key');
 }
 if (apiKeys.length > MAX_KEYS_PER_PROVIDER) {
  throw new AppError('INVALID_INPUT', `Provide at most ${MAX_KEYS_PER_PROVIDER} API keys per provider`);
 }
 for (const key of apiKeys) {
  if (key.length < MIN_KEY_LEN || key.length > MAX_KEY_LEN || /[\r\n\0]/.test(key)) {
   throw new AppError(
    'INVALID_INPUT',
    `Each API key must be between ${MIN_KEY_LEN} and ${MAX_KEY_LEN} characters`
   );
  }
 }

 let baseUrl: string | undefined;
 if (provider === 'custom') {
  if (typeof input.baseUrl !== 'string' || !input.baseUrl.trim()) {
   throw new AppError('INVALID_INPUT', 'Custom provider requires a valid HTTPS base URL');
  }
  baseUrl = validateCustomBaseUrl(input.baseUrl);
 }

 let model: string | undefined;
 if (input.model !== undefined && input.model !== null) {
  if (typeof input.model !== 'string') {
   throw new AppError('INVALID_INPUT', 'Model name must be a string');
  }
  const trimmedModel = input.model.trim();
  if (trimmedModel.length > 0) {
   if (!AI_MODEL_PATTERN.test(trimmedModel)) {
    throw new AppError('INVALID_INPUT', 'Model name contains invalid characters or is too long');
   }
   model = trimmedModel;
  }
 }

 let fallbackModels: string[] | undefined;
 if (input.fallbackModels !== undefined && input.fallbackModels !== null) {
  const rawList =
   typeof input.fallbackModels === 'string'
    ? input.fallbackModels.split(/[\r\n,]+/)
    : Array.isArray(input.fallbackModels)
      ? input.fallbackModels
      : null;
  if (!rawList) {
   throw new AppError('INVALID_INPUT', 'Fallback models must be a list of model names');
  }
  const deduped: string[] = [];
  for (const item of rawList) {
   if (typeof item !== 'string') {
    throw new AppError('INVALID_INPUT', 'Fallback model names must be strings');
   }
   const trimmed = item.trim();
   if (!trimmed) continue;
   if (!AI_MODEL_PATTERN.test(trimmed)) {
    throw new AppError('INVALID_INPUT', `Invalid fallback model name: "${trimmed.slice(0, 40)}"`);
   }
   if (trimmed !== model && !deduped.includes(trimmed)) {
    deduped.push(trimmed);
   }
  }
  if (deduped.length > MAX_FALLBACK_MODELS_PER_PROVIDER) {
   throw new AppError(
    'INVALID_INPUT',
    `Provide at most ${MAX_FALLBACK_MODELS_PER_PROVIDER} fallback models per provider`
   );
  }
  if (deduped.length > 0) fallbackModels = deduped;
 }

 const append = input.append === true;

 let tier: AiBillingTier;
 if (input.tier === undefined || input.tier === 'free') {
  tier = 'free';
 } else if (input.tier === 'byok_payg') {
  tier = 'byok_payg';
 } else {
  throw new AppError('INVALID_INPUT', 'Billing tier must be "free" or "byok_payg"');
 }

 const freePlanConfirmed = input.freePlanConfirmed === true;
 const paygConfirmed = input.paygConfirmed === true;
 if (tier === 'free' && !freePlanConfirmed) {
  throw new AppError('INVALID_INPUT', 'Confirm that this key is on an eligible free plan');
 }
 if (tier === 'byok_payg' && !paygConfirmed) {
  throw new AppError('INVALID_INPUT', 'Confirm personal pay-as-you-go billing for this key');
 }

 return {
  provider,
  apiKeys,
  ...(append ? { append: true } : {}),
  ...(baseUrl ? { baseUrl } : {}),
  ...(model ? { model } : {}),
  ...(fallbackModels ? { fallbackModels } : {}),
  tier,
  freePlanConfirmed,
  paygConfirmed
 };
}

function normalizeStoredRecord(raw: unknown): StoredTenantAiKeyRecord | null {
 if (!isPlainObject(raw) || !Array.isArray(raw.apiKeys)) return null;
 const validParts: string[] = [];
 for (const item of raw.apiKeys) {
  if (typeof item !== 'string') continue;
  const trimmed = item.trim();
  if (trimmed.length < MIN_KEY_LEN || trimmed.length > MAX_KEY_LEN || /[\r\n\0]/.test(trimmed)) {
   continue;
  }
  validParts.push(trimmed);
 }
 const apiKeys = parseApiKeyPool(undefined, undefined, validParts).slice(0, MAX_KEYS_PER_PROVIDER);
 if (apiKeys.length === 0) return null;

 const tier: AiBillingTier = raw.tier === 'byok_payg' ? 'byok_payg' : 'free';
 let baseUrl: string | undefined;
 if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) {
  try {
   baseUrl = validateCustomBaseUrl(raw.baseUrl);
  } catch {
   baseUrl = undefined;
  }
 }
 const model =
  typeof raw.model === 'string' && AI_MODEL_PATTERN.test(raw.model.trim())
   ? raw.model.trim()
   : undefined;
 const fallbackModels: string[] = [];
 if (Array.isArray(raw.fallbackModels)) {
  for (const item of raw.fallbackModels) {
   if (typeof item !== 'string') continue;
   const trimmed = item.trim();
   if (trimmed && AI_MODEL_PATTERN.test(trimmed) && trimmed !== model && !fallbackModels.includes(trimmed)) {
    fallbackModels.push(trimmed);
   }
   if (fallbackModels.length >= MAX_FALLBACK_MODELS_PER_PROVIDER) break;
  }
 }
 const freePlanConfirmed = raw.freePlanConfirmed === true;
 const paygConfirmed = raw.paygConfirmed === true;
 const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';

 return {
  apiKeys,
  ...(baseUrl ? { baseUrl } : {}),
  ...(model ? { model } : {}),
  ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
  tier,
  freePlanConfirmed,
  paygConfirmed,
  updatedAt
 };
}

export async function loadTenantAiKeyMap(
 vault: EdgeSecretVault
): Promise<Partial<Record<AiProviderId, StoredTenantAiKeyRecord>>> {
 const out: Partial<Record<AiProviderId, StoredTenantAiKeyRecord>> = {};
 if (typeof (vault as Partial<EdgeSecretVault>).getJsonManyByPrefix === 'function') {
  const entries = await vault.getJsonManyByPrefix<unknown>(TENANT_AI_KEY_PREFIX);
  for (const [secretName, raw] of Object.entries(entries)) {
   if (!secretName.startsWith(TENANT_AI_KEY_PREFIX)) continue;
   const provider = secretName.slice(TENANT_AI_KEY_PREFIX.length);
   if (!isAiProviderId(provider)) continue;
   const normalized = normalizeStoredRecord(raw);
   if (normalized) out[provider] = normalized;
  }
  return out;
 }

 // Fallback for mock vaults in unit tests that do not implement getJsonManyByPrefix.
 const allKeys = await vault.listKeys('');
 const aiKeyNames = allKeys.filter(name => name.startsWith(TENANT_AI_KEY_PREFIX));
 if (aiKeyNames.length === 0) return out;

 for (const secretName of aiKeyNames) {
  const provider = secretName.slice(TENANT_AI_KEY_PREFIX.length);
  if (!isAiProviderId(provider)) continue;
  try {
   const raw = await vault.getJson<unknown>(secretName);
   const normalized = normalizeStoredRecord(raw);
   if (normalized) out[provider] = normalized;
  } catch {
   // Skip unreadable/corrupt individual entries so other providers remain usable.
  }
 }
 return out;
}

export async function saveTenantAiKey(
 vault: EdgeSecretVault,
 input: unknown,
 nowIso: string
): Promise<SavedTenantAiKeyMeta> {
 const validated = parseAndValidateTenantAiKeyInput(input);
 const secretName = tenantAiKeySecretName(validated.provider);
 let mergedKeys = validated.apiKeys;
 let mergedBaseUrl = validated.baseUrl;
 let mergedModel = validated.model;
 let mergedFallbacks = validated.fallbackModels;

 if (validated.append) {
  let existing: StoredTenantAiKeyRecord | null = null;
  try {
   const rawExisting = await vault.getJson<unknown>(secretName);
   existing = normalizeStoredRecord(rawExisting);
  } catch {
   existing = null;
  }
  if (existing) {
   mergedKeys = parseApiKeyPool(undefined, undefined, [...existing.apiKeys, ...validated.apiKeys]);
   if (mergedKeys.length > MAX_KEYS_PER_PROVIDER) {
    throw new AppError(
     'INVALID_INPUT',
     `Combining with existing keys exceeds the maximum of ${MAX_KEYS_PER_PROVIDER} API keys per provider`
    );
   }
   mergedBaseUrl = validated.baseUrl ?? existing.baseUrl;
   mergedModel = validated.model ?? existing.model;
   mergedFallbacks = validated.fallbackModels ?? existing.fallbackModels;
  }
 }

 const record: StoredTenantAiKeyRecord = {
  apiKeys: mergedKeys,
  ...(mergedBaseUrl ? { baseUrl: mergedBaseUrl } : {}),
  ...(mergedModel ? { model: mergedModel } : {}),
  ...(mergedFallbacks && mergedFallbacks.length > 0 ? { fallbackModels: mergedFallbacks } : {}),
  tier: validated.tier,
  freePlanConfirmed: validated.freePlanConfirmed,
  paygConfirmed: validated.paygConfirmed,
  updatedAt: nowIso
 };
 await vault.setJson(secretName, record);
 return {
  provider: validated.provider,
  keyCount: mergedKeys.length,
  ...(record.fallbackModels ? { fallbackModels: record.fallbackModels } : {}),
  tier: validated.tier,
  updatedAt: nowIso
 };
}

export async function removeTenantAiKey(
 vault: EdgeSecretVault,
 provider: AiProviderId
): Promise<void> {
 if (!isAiProviderId(provider)) {
  throw new AppError('INVALID_INPUT', 'Select a supported AI provider');
 }
 await vault.remove(tenantAiKeySecretName(provider));
}

export function scrubSecretList(text: string, extraSecrets: Iterable<string>): string {
 if (!text) return text;
 const unique = new Set<string>();
 for (const secret of extraSecrets) {
  if (typeof secret === 'string' && secret.length >= MIN_KEY_LEN) {
   unique.add(secret);
   const urlEncoded = encodeURIComponent(secret);
   if (urlEncoded.length >= MIN_KEY_LEN) unique.add(urlEncoded);
   const jsonEscaped = JSON.stringify(secret).slice(1, -1);
   if (jsonEscaped.length >= MIN_KEY_LEN) unique.add(jsonEscaped);
  }
 }
 if (unique.size === 0) return text;
 const ordered = [...unique].sort((a, b) => b.length - a.length);
 let out = text;
 for (const secret of ordered) {
  out = out.split(secret).join('[redacted]');
 }
 return out;
}
