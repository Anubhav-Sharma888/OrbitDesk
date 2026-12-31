import {
  AppError,
  type AiBillingTier,
  type AiKeyPoolEntryMeta,
  type AiProviderId,
  type AiProviderStatusItem,
  type AiStatus,
  type AiUsage,
  type Clock,
  type Ids,
  type Settings,
} from '../../shared/contracts.js';
import {
  AI_MODEL_PATTERN,
  PROVIDER_CATALOG,
  PROVIDER_IDS,
  isAiProviderId,
  isRetryableQuotaError,
  parseApiKeyPool,
  validateCustomBaseUrl,
  type AiMessage,
  type AiToolDefinition,
  type AiTurnResponse,
} from '../../ai/provider.js';
import { EdgeD1Store } from '../d1-store.js';
import { streamUniversalAiAsync } from '../ai-stream.js';
import { callUniversalAiAsync } from '../google-async.js';
import { scrubSecretList, type StoredTenantAiKeyRecord } from '../ai-keys.js';
import {
  assertWithinWeeklySpendCap,
  buildAiUsageSummary,
  formatCurrencyAmount,
  reconcileWeeklySpendCap,
  reserveWeeklySpendCap,
} from '../ai-usage.js';
import { addActivity, type EdgeWorkerOptions } from '../runtime.js';
import type { EdgeEnv } from '../types.js';
export function envGet(env: EdgeEnv, key: string): string | undefined {
  const val = (env as unknown as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export function safeCustomBaseUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    return validateCustomBaseUrl(raw);
  } catch {
    return undefined;
  }
}

export interface ResolvedEnvProvider {
  id: AiProviderId;
  apiKeys: string[];
  baseUrl?: string;
  modelProp?: string;
  tierProp?: string;
  freePlanConfirmed: boolean;
  paygConfirmed: boolean;
}

export function resolveEnvProviderKey(env: EdgeEnv, id: AiProviderId): ResolvedEnvProvider {
  const meta = PROVIDER_CATALOG[id];
  const prefix = id === 'custom' ? 'AI' : id.toUpperCase();
  const unifiedAllowed = id === 'custom' || envGet(env, 'AI_PROVIDER') === id;
  const single = id === 'custom' ? undefined : envGet(env, meta.keyProperty);
  const csv = id === 'custom' ? undefined : envGet(env, `${prefix}_API_KEYS`);
  const numbered = [envGet(env, `${prefix}_API_KEY_2`), envGet(env, `${prefix}_API_KEY_3`)];
  const uSingle = unifiedAllowed ? envGet(env, 'AI_API_KEY') : undefined;
  const uCsv = unifiedAllowed ? envGet(env, 'AI_API_KEYS') : undefined;
  const uNum = unifiedAllowed ? [envGet(env, 'AI_API_KEY_2'), envGet(env, 'AI_API_KEY_3')] : [];
  const apiKeys = parseApiKeyPool(single ?? uSingle, csv ?? uCsv, [...numbered, ...uNum]);
  const baseUrl = id === 'custom' ? safeCustomBaseUrl(envGet(env, 'AI_BASE_URL')) : undefined;
  const modelProp = envGet(env, `${prefix}_MODEL`) ?? (unifiedAllowed ? envGet(env, 'AI_MODEL') : undefined);
  const tierProp = envGet(env, `${prefix}_BILLING_TIER`) ?? (unifiedAllowed ? envGet(env, 'AI_BILLING_TIER') : undefined);
  const freePlanConfirmed =
    envGet(env, `${prefix}_FREE_PLAN_CONFIRMED`) === 'true' ||
    (unifiedAllowed && envGet(env, 'AI_FREE_PLAN_CONFIRMED') === 'true');
  const paygConfirmed =
    envGet(env, `${prefix}_PAYG_CONFIRMED`) === 'true' ||
    (unifiedAllowed && envGet(env, 'AI_PAYG_CONFIRMED') === 'true');
  return { id, apiKeys, baseUrl, modelProp, tierProp, freePlanConfirmed, paygConfirmed };
}

export type TenantAiKeyMap = Partial<Record<AiProviderId, StoredTenantAiKeyRecord>>;

export interface ResolvedEffectiveProvider extends ResolvedEnvProvider {
  fallbackModels?: string[];
  source: 'user_vault' | 'server_env' | 'none';
  updatedAt?: string;
}

export function isServerEnvAiAllowed(env: EdgeEnv, tenantEmail?: string): boolean {
  if (env.ORBITDESK_MODE !== 'beta_multi_tenant') return true;
  if (!tenantEmail) return true;
  const owner = envGet(env, 'OWNER_EMAIL');
  if (!owner) return false;
  return tenantEmail.trim().toLowerCase() === owner.toLowerCase();
}

export function resolveEffectiveProvider(
  env: EdgeEnv,
  id: AiProviderId,
  tenantAiKeys?: TenantAiKeyMap,
  tenantEmail?: string
): ResolvedEffectiveProvider {
  const vaultRecord = tenantAiKeys?.[id];
  if (vaultRecord && vaultRecord.apiKeys.length > 0) {
    return {
      id,
      apiKeys: vaultRecord.apiKeys,
      baseUrl: vaultRecord.baseUrl,
      modelProp: vaultRecord.model,
      fallbackModels: vaultRecord.fallbackModels,
      tierProp: vaultRecord.tier,
      freePlanConfirmed: vaultRecord.freePlanConfirmed,
      paygConfirmed: vaultRecord.paygConfirmed,
      source: 'user_vault',
      updatedAt: vaultRecord.updatedAt,
    };
  }
  if (!isServerEnvAiAllowed(env, tenantEmail)) {
    return {
      id,
      apiKeys: [],
      baseUrl: undefined,
      modelProp: undefined,
      tierProp: undefined,
      freePlanConfirmed: false,
      paygConfirmed: false,
      source: 'none',
    };
  }
  const envInfo = resolveEnvProviderKey(env, id);
  return {
    ...envInfo,
    source: envInfo.apiKeys.length > 0 ? 'server_env' : 'none',
  };
}

export function scrubKey(text: string, env: EdgeEnv, tenantAiKeys?: TenantAiKeyMap): string {
  const secretKeys = new Set<string>([
    env.GOOGLE_CLIENT_SECRET,
    env.ZOHO_CLIENT_SECRET,
    env.ORBITDESK_MASTER_KEY,
    env.VAPID_PRIVATE_KEY,
  ].filter((v): v is string => typeof v === 'string' && v.length >= 6));
  for (const id of PROVIDER_IDS) {
    for (const k of resolveEnvProviderKey(env, id).apiKeys) {
      if (k.length >= 6) secretKeys.add(k);
    }
    const vaultKeys = tenantAiKeys?.[id]?.apiKeys;
    if (vaultKeys) {
      for (const k of vaultKeys) {
        if (k.length >= 6) secretKeys.add(k);
      }
    }
  }
  return scrubSecretList(text, secretKeys);
}

export function buildAiKeyMeta(
  env: EdgeEnv,
  tenantAiKeys?: TenantAiKeyMap,
  tenantEmail?: string
): AiKeyPoolEntryMeta[] {
  return PROVIDER_IDS.map(id => {
    const meta = PROVIDER_CATALOG[id];
    const info = resolveEffectiveProvider(env, id, tenantAiKeys, tenantEmail);
    const tier: AiBillingTier =
      info.tierProp === 'byok_payg'
        ? 'byok_payg'
        : info.tierProp === 'free'
          ? 'free'
          : meta.supportsFreeTier
            ? 'free'
            : 'byok_payg';
    const tierConfirmed = tier === 'byok_payg' ? info.paygConfirmed : info.freePlanConfirmed;
    const configured = Boolean(info.apiKeys.length > 0 && (id !== 'custom' || info.baseUrl) && tierConfirmed);
    return {
      provider: id,
      configured,
      keyCount: info.apiKeys.length,
      tier,
      ...(info.modelProp ? { model: info.modelProp } : {}),
      ...(info.fallbackModels && info.fallbackModels.length > 0 ? { fallbackModels: info.fallbackModels } : {}),
      baseUrlConfigured: Boolean(info.baseUrl),
      source: info.source,
      freePlanConfirmed: info.freePlanConfirmed,
      paygConfirmed: info.paygConfirmed,
      ...(info.updatedAt ? { updatedAt: info.updatedAt } : {}),
    };
  });
}

export function buildAiStatus(
  env: EdgeEnv,
  settings: Settings,
  tenantAiKeys?: TenantAiKeyMap,
  tenantEmail?: string
): AiStatus {
  const configuredProviders: AiProviderId[] = [];
  const providers: AiProviderStatusItem[] = [];
  const customInfo = resolveEffectiveProvider(env, 'custom', tenantAiKeys, tenantEmail);
  for (const id of PROVIDER_IDS) {
    const meta = PROVIDER_CATALOG[id];
    const info = resolveEffectiveProvider(env, id, tenantAiKeys, tenantEmail);
    const tier: AiBillingTier =
      info.tierProp === 'byok_payg'
        ? 'byok_payg'
        : info.tierProp === 'free'
          ? 'free'
          : meta.supportsFreeTier
            ? 'free'
            : 'byok_payg';
    const tierConfirmed = tier === 'byok_payg' ? info.paygConfirmed : info.freePlanConfirmed;
    const ready = Boolean(info.apiKeys.length > 0 && (id !== 'custom' || info.baseUrl) && tierConfirmed);
    if (ready) configuredProviders.push(id);
    providers.push({
      id,
      label: meta.label,
      defaultModel: meta.defaultModel,
      models: [...meta.models],
      keyProperty: meta.keyProperty,
      configured: ready,
      supportsFreeTier: meta.supportsFreeTier,
      ...(id === 'custom' ? { requiresBaseUrl: true } : {}),
    });
  }
  const envProvider = envGet(env, 'AI_PROVIDER');
  const provider: AiProviderId = isAiProviderId(settings.aiProvider)
    ? settings.aiProvider
    : isAiProviderId(envProvider)
      ? envProvider
      : configuredProviders[0] ?? 'gemini';
  const meta = PROVIDER_CATALOG[provider];
  const activeInfo = resolveEffectiveProvider(env, provider, tenantAiKeys, tenantEmail);
  const model =
    (settings.aiModel && AI_MODEL_PATTERN.test(settings.aiModel) ? settings.aiModel : undefined) ||
    activeInfo.modelProp ||
    meta.defaultModel;
  const tier: AiBillingTier =
    settings.aiBillingTier === 'byok_payg' || settings.aiBillingTier === 'free'
      ? settings.aiBillingTier
      : activeInfo.tierProp === 'byok_payg'
        ? 'byok_payg'
        : activeInfo.tierProp === 'free'
          ? 'free'
          : meta.supportsFreeTier
            ? 'free'
            : 'byok_payg';
  const activeTierConfirmed = tier === 'byok_payg' ? activeInfo.paygConfirmed : activeInfo.freePlanConfirmed;
  const providerReady =
    activeInfo.apiKeys.length > 0 && (provider !== 'custom' || Boolean(activeInfo.baseUrl)) && activeTierConfirmed;
  const configured = settings.aiEnabled === true && settings.aiConsent === true && providerReady;
  return {
    provider,
    model,
    tier,
    configured,
    freePlanConfirmed: activeInfo.freePlanConfirmed,
    paygConfirmed: activeInfo.paygConfirmed,
    availableModels: [...meta.models],
    configuredProviders,
    managedPaygAvailable: false,
    providers,
    customBaseUrlConfigured: Boolean(customInfo.baseUrl),
  };
}

export const GEMINI_CAPACITY_FALLBACK_MODELS: readonly string[] = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
];

export function isCapacityOverloadError(err: unknown): boolean {
  return err instanceof AppError && err.code === 'AI_UNAVAILABLE' && /\bHTTP (?:502|503)\b/i.test(err.message);
}

export function classifyAiErrorStatus(err: unknown): '429' | '503' | 'error' {
  if (err instanceof AppError) {
    if (err.code === 'AI_RATE_LIMITED' || /\bHTTP 429\b/i.test(err.message)) return '429';
    if (err.code === 'AI_UNAVAILABLE' && /\bHTTP 503\b/i.test(err.message)) return '503';
  }
  return 'error';
}

export function sumAiUsage(a: AiUsage | undefined, b: AiUsage | undefined): AiUsage | undefined {
  if (!b) return a;
  const bPrompt = Math.max(0, Math.floor(Number.isFinite(b.promptTokens) ? b.promptTokens : 0));
  const bCompletion = Math.max(0, Math.floor(Number.isFinite(b.completionTokens) ? b.completionTokens : 0));
  const bTotal = Math.max(0, Math.floor(Number.isFinite(b.totalTokens) ? b.totalTokens : 0));
  const bThoughts =
    b.thoughtsTokens !== undefined && Number.isFinite(b.thoughtsTokens)
      ? Math.max(0, Math.floor(b.thoughtsTokens))
      : undefined;
  if (!a) {
    return {
      promptTokens: bPrompt,
      completionTokens: bCompletion,
      totalTokens: bTotal,
      ...(bThoughts !== undefined ? { thoughtsTokens: bThoughts } : {}),
    };
  }
  const hasThoughts = a.thoughtsTokens !== undefined || bThoughts !== undefined;
  return {
    promptTokens: a.promptTokens + bPrompt,
    completionTokens: a.completionTokens + bCompletion,
    totalTokens: a.totalTokens + bTotal,
    ...(hasThoughts ? { thoughtsTokens: (a.thoughtsTokens ?? 0) + (bThoughts ?? 0) } : {}),
  };
}

export async function callWorkerAiWithFailover(
  env: EdgeEnv,
  settings: Settings,
  aiStatus: AiStatus,
  messages: AiMessage[],
  tools: AiToolDefinition[],
  options: EdgeWorkerOptions,
  maxOutputTokens = 2048,
  tenantAiKeys?: TenantAiKeyMap,
  tenantEmail?: string,
  usageContext?: { store: EdgeD1Store; clock: Clock; ids: Ids; tenantId?: string },
  streamOptions?: { onTextDelta?: (chunk: string) => void; streamEnabled?: boolean }
): Promise<AiTurnResponse> {
  const tier = aiStatus.tier;
  const primaryInfo = resolveEffectiveProvider(env, aiStatus.provider, tenantAiKeys, tenantEmail);
  const primaryConfirmed = tier === 'byok_payg' ? primaryInfo.paygConfirmed : primaryInfo.freePlanConfirmed;
  if (primaryInfo.apiKeys.length === 0 || (aiStatus.provider === 'custom' && !primaryInfo.baseUrl)) {
    const keyProp = PROVIDER_CATALOG[aiStatus.provider].keyProperty;
    throw new AppError(
      'AI_NOT_CONFIGURED',
      `Save a key in Settings (Encrypted Vault) or configure ${keyProp}${aiStatus.provider === 'custom' ? ' and a valid HTTPS AI_BASE_URL' : ''} in Worker secrets to run the live edge AI.`
    );
  }
  if (!primaryConfirmed) {
    const prefix = aiStatus.provider === 'custom' ? 'AI' : aiStatus.provider.toUpperCase();
    throw new AppError(
      'AI_DISABLED',
      tier === 'byok_payg'
        ? `Confirm personal BYOK pay-as-you-go billing in Settings or set ${prefix}_PAYG_CONFIRMED=true in Worker secrets.`
        : `Confirm an eligible free plan in Settings or set ${prefix}_FREE_PLAN_CONFIRMED=true in Worker secrets.`
    );
  }
  if (usageContext) {
    assertWithinWeeklySpendCap(usageContext.store, usageContext.clock, {
      tier,
      timeZone: settings.timeZone,
      provider: aiStatus.provider,
    });
  }

  const fallbackIds = (envGet(env, 'AI_FALLBACK_PROVIDERS') ?? '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter((s): s is AiProviderId => isAiProviderId(s) && s !== aiStatus.provider);

  const candidates = [
    { id: aiStatus.provider, info: primaryInfo, model: aiStatus.model },
    ...fallbackIds
      .map(id => {
        const info = resolveEffectiveProvider(env, id, tenantAiKeys, tenantEmail);
        return { id, info, model: info.modelProp ?? PROVIDER_CATALOG[id].defaultModel };
      })
      // NEVER silently fall back from free to byok_payg without matching explicit confirmation!
      .filter(c => {
        const confirmed = tier === 'byok_payg' ? c.info.paygConfirmed : c.info.freePlanConfirmed;
        return c.info.apiKeys.length > 0 && (c.id !== 'custom' || Boolean(c.info.baseUrl)) && confirmed;
      }),
  ];

  const safeReconcile = async (opts: Parameters<typeof reconcileWeeklySpendCap>[2]) => {
    if (!usageContext) return null;
    try {
      return reconcileWeeklySpendCap(usageContext.store, usageContext.clock, opts);
    } catch (reconcileErr) {
      if (
        usageContext.tenantId &&
        reconcileErr instanceof AppError &&
        reconcileErr.code === 'VERSION_CONFLICT'
      ) {
        const freshStore = await EdgeD1Store.load(env.DB, usageContext.tenantId, usageContext.clock);
        const retried = reconcileWeeklySpendCap(freshStore, usageContext.clock, opts);
        if (freshStore.isDirty()) await freshStore.flush();
        return retried;
      }
      throw reconcileErr;
    }
  };

  let lastErr: unknown;
  let emittedAnyDelta = false;
  const shouldStream = Boolean(streamOptions?.onTextDelta) && streamOptions?.streamEnabled !== false;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const modelsToTry: string[] = [cand.model];
    for (const fm of cand.info.fallbackModels ?? []) {
      if (fm && !modelsToTry.includes(fm)) modelsToTry.push(fm);
    }
    if (cand.id === 'gemini') {
      for (const fm of GEMINI_CAPACITY_FALLBACK_MODELS) {
        if (!modelsToTry.includes(fm)) modelsToTry.push(fm);
      }
    }
    for (let m = 0; m < modelsToTry.length; m++) {
      const targetModel = modelsToTry[m];
      let reservation: { reservationId: string; weekKey: string; reservedUsd: number } | null = null;
      if (usageContext && tier === 'byok_payg') {
        const approxChars = messages.reduce(
          (sum, msg) => sum + ('content' in msg && typeof msg.content === 'string' ? msg.content.length : 0),
          0
        );
        const estimatedInputTokens = Math.max(512, Math.ceil(approxChars / 4));
        const res = reserveWeeklySpendCap(usageContext.store, usageContext.clock, {
          tier,
          provider: cand.id,
          model: targetModel,
          timeZone: settings.timeZone,
          estimatedInputTokens,
          estimatedOutputTokens: maxOutputTokens,
        });
        reservation = { reservationId: res.reservationId, weekKey: res.weekKey, reservedUsd: res.reservedUsd };
        if (res.reservedUsd > 0 && usageContext.store.isDirty()) {
          await usageContext.store.flush();
        }
      }
      try {
        const baseAiParams = {
          provider: cand.id,
          apiKey: cand.info.apiKeys[0],
          apiKeys: cand.info.apiKeys.slice(1),
          model: targetModel,
          ...(cand.info.baseUrl ? { baseUrl: cand.info.baseUrl } : {}),
          messages,
          tools,
          maxOutputTokens,
          fetchImpl: options.fetchImpl,
          now: options.now,
        };
        const turn = shouldStream
          ? await streamUniversalAiAsync({
              ...baseAiParams,
              streamEnabled: true,
              onTextDelta: (chunk: string) => {
                if (!chunk) return;
                emittedAnyDelta = true;
                const safeChunk = scrubKey(chunk, env, tenantAiKeys);
                if (safeChunk) streamOptions!.onTextDelta!(safeChunk);
              },
            })
          : await callUniversalAiAsync(baseAiParams);
        if (usageContext) {
          const recorded = await safeReconcile({
            ...(reservation ? { reservationId: reservation.reservationId, weekKey: reservation.weekKey } : {}),
            provider: turn.provider,
            model: turn.model,
            tier,
            usage: turn.usage,
            status: 'ok',
            timeZone: settings.timeZone,
          });
          if (recorded && recorded.crossedMilestonesUsd.length > 0) {
            const usageSummary = buildAiUsageSummary(usageContext.store, usageContext.clock, {
              provider: turn.provider,
              model: turn.model,
              tier,
              timeZone: settings.timeZone,
            });
            const isInr = usageSummary.currency === 'INR';
            const weeklyBase = formatCurrencyAmount(
              recorded.weeklySpendUsd,
              usageSummary.currency,
              usageSummary.inrPerUsd
            );
            const weeklyFmt = isInr
              ? `${weeklyBase} (≈$${recorded.weeklySpendUsd.toFixed(2)})`
              : weeklyBase;
            for (const milestoneUsd of recorded.crossedMilestonesUsd) {
              const milestoneBase = formatCurrencyAmount(
                milestoneUsd,
                usageSummary.currency,
                usageSummary.inrPerUsd
              );
              const milestoneFmt = isInr
                ? `${milestoneBase} (≈$${milestoneUsd})`
                : milestoneBase;
              addActivity(usageContext.store, usageContext.clock, usageContext.ids, {
                kind: 'ai.spend_milestone',
                status: 'warning',
                message: `Paid AI weekly spend reached ${milestoneFmt} milestone (estimated weekly total: ${weeklyFmt}).`,
              });
            }
          }
        }
        return turn;
      } catch (err) {
        if (usageContext) {
          const isPreFetchFailure = err instanceof AppError && err.code === 'AGENT_BUDGET_REACHED';
          await safeReconcile({
            ...(reservation ? { reservationId: reservation.reservationId, weekKey: reservation.weekKey } : {}),
            provider: cand.id,
            model: targetModel,
            tier,
            status: classifyAiErrorStatus(err),
            timeZone: settings.timeZone,
            ...(isPreFetchFailure ? { releaseOnly: true } : {}),
          });
        }
        lastErr = err;
        if (emittedAnyDelta) {
          throw err;
        }
        const canTryNextModel = m < modelsToTry.length - 1 && isCapacityOverloadError(err);
        if (canTryNextModel) continue;
        if (!isRetryableQuotaError(err) || i === candidates.length - 1) {
          throw err;
        }
        break;
      }
    }
  }
  throw lastErr ?? new AppError('AI_UNAVAILABLE', 'AI is unavailable; structured sync remains usable.');
}
