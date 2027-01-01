// Settings view rendering (AI & Keys, Usage & Caps, Workspace, Session)
// plus Web Push subscription & Delete My Data controllers.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { UiState } from '../../shared/contracts.js';
import type { AppStore, SettingsAiDraft, SettingsTab } from '../app/app-state.js';
import { normalizeUiError } from '../app/ui-error.js';
import {
  MODEL_ID_PATTERN,
  type AiBillingTier,
  type AiProviderId,
  type SettingsWithAi,
  agentStatusSummary,
  availableModelsFor,
  buildPropertySpecsFor,
  getAiSettings,
  getAiStatus,
  getCatalogEntry,
  isAiLiveConfigured,
  resolveProviderCatalog,
} from '../components/ai-catalog.js';
import {
  type PerformFn,
  actionButton,
  add,
  area,
  badge,
  check,
  el,
  ensureTimezoneDatalist,
  field,
  formSubmitWithBusy,
  getDeviceTimeZone,
  panel,
  select,
  toggleCard,
} from '../components/dom-helpers.js';
import { googleMark, icon, orbitMark } from '../icons.js';
import { getNativeBridge } from '../rpc-client.js';
import {
  buildAiUsageCard as renderAiUsageCard,
  buildApiKeyVaultPanel as renderApiKeyVaultPanel,
} from './ai-usage-panel.js';
import { renderSetupChecklistCard } from './setup-checklist.js';
import { renderMemoryPanel } from './memory-panel.js';

export interface SettingsViewContext {
  store: AppStore;
  state: UiState;
  isEdgeMode: () => boolean;
  isBrowserOnline: () => boolean;
  isBusy: () => boolean;
  perform: PerformFn;
  accountName: (id: string) => string;
  providerLabel: (id?: string) => string;
  getConnectedServerHost: () => string;
  copyTextSafe: (text: string, onSuccess: () => void, fallbackMsg: string) => void;
  onSwitchServer: () => void;
  onSignOut: () => Promise<void> | void;
  onAfterDeleteAllData: () => void;
  onShowError: (message: string) => void;
  onShowToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
  onRerender: () => void;
}

export function isPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

function buildEdgeAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  try {
    const token = getNativeBridge()?.getSessionToken?.() || '';
    if (token) headers['authorization'] = `Bearer ${token}`;
  } catch {
    // ignore native bridge errors
  }
  return headers;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), '=');
  const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

async function fetchPushStatusFromEdge(store: AppStore): Promise<{
  vapidPublicKey: string;
  serverEnabled: boolean | null;
} | null> {
  const res = await fetch('/api/push/status', {
    method: 'GET',
    credentials: 'same-origin',
    headers: buildEdgeAuthHeaders(),
  });
  if (!res.ok) return null;
  type PushStatusFields = {
    hasPushSubscription?: boolean;
    pushSubscriptionCount?: number;
    vapidPublicKey?: string;
  };
  const data = (await res.json().catch(() => null)) as
    | (PushStatusFields & { ok?: boolean; value?: PushStatusFields })
    | null;
  if (!data) return null;
  const payload: PushStatusFields =
    data.value && typeof data.value === 'object' ? data.value : data;
  if (typeof payload.vapidPublicKey === 'string' && payload.vapidPublicKey.trim()) {
    store.setPushSyncMetadata(store.settings.pushStatusSyncedForMode, payload.vapidPublicKey.trim());
  }
  const serverEnabled =
    typeof payload.hasPushSubscription === 'boolean'
      ? payload.hasPushSubscription
      : typeof payload.pushSubscriptionCount === 'number'
        ? payload.pushSubscriptionCount > 0
        : null;
  return { vapidPublicKey: store.settings.cachedVapidPublicKey, serverEnabled };
}

export async function syncPushStatusFromEdge(
  store: AppStore,
  s: UiState,
  isEdgeMode: () => boolean,
  isBrowserOnline: () => boolean,
  onRerender: () => void
): Promise<void> {
  if (!isEdgeMode() || s.app.mode !== 'live' || !isBrowserOnline()) return;
  const syncKey = `${s.app.mode}:${s.app.owner}`;
  if (store.settings.pushStatusSyncedForMode === syncKey) return;
  store.setPushSyncMetadata(syncKey);
  try {
    const status = await fetchPushStatusFromEdge(store);
    if (!status) return;
    if (status.serverEnabled !== null && status.serverEnabled !== store.settings.pushEnabled) {
      store.persistPushEnabled(status.serverEnabled);
      if (store.navigation.view === 'Settings' && store.navigation.settingsTab === 'workspace') {
        onRerender();
      }
    }
  } catch {
    // stay quiet if endpoint unavailable or offline
  }
}

async function handleTogglePush(ctx: SettingsViewContext, enable: boolean): Promise<void> {
  const { store, state: s } = ctx;
  if (!s || s.app.mode === 'demo') {
    store.persistPushEnabled(false);
    ctx.onShowToast('Web Push notifications require a live WorkEnvoy server.');
    ctx.onRerender();
    return;
  }
  if (!ctx.isEdgeMode()) {
    store.persistPushEnabled(false);
    ctx.onShowToast('Web Push notifications are only available on the hosted web server.', 'error');
    ctx.onRerender();
    return;
  }

  store.setPushBusy(true);
  ctx.onRerender();
  try {
    if (!enable) {
      let endpoint = '';
      if ('serviceWorker' in navigator) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
          if (sub) {
            endpoint = sub.endpoint;
            await sub.unsubscribe().catch(() => false);
          }
        } catch {
          // ignore local unsubscribe failures
        }
      }
      const res = await fetch('/api/push/subscribe', {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify(endpoint ? { endpoint } : {}),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        ctx.onShowToast(
          data?.error?.message || `Could not turn off push alerts (HTTP ${res.status}).`,
          'error'
        );
      } else {
        store.persistPushEnabled(false);
        ctx.onShowToast('Push notifications turned off.');
      }
      return;
    }

    if (!isPushSupported()) {
      store.persistPushEnabled(false);
      ctx.onShowToast('Web Push is not supported in this browser.');
      return;
    }

    let perm: NotificationPermission = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') {
      store.persistPushEnabled(false);
      ctx.onShowToast('Browser notification permission was not granted.');
      return;
    }

    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      try {
        reg = await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
      } catch {
        // fall through to user-friendly error below
      }
    }
    if (!reg || !reg.pushManager) {
      store.persistPushEnabled(false);
      ctx.onShowToast(
        'Push notification support is not active yet. Reload over HTTPS once configured.',
        'error'
      );
      return;
    }

    if (!store.settings.cachedVapidPublicKey) {
      await fetchPushStatusFromEdge(store).catch(() => null);
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub && store.settings.cachedVapidPublicKey) {
      try {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(store.settings.cachedVapidPublicKey),
        });
      } catch (err) {
        store.persistPushEnabled(false);
        const uiErr = normalizeUiError(err);
        ctx.onShowToast(`Could not create push subscription: ${uiErr.message}`, 'error');
        return;
      }
    }

    if (!sub) {
      store.persistPushEnabled(false);
      ctx.onShowToast(
        'Browser notifications are allowed, but push alerts are not configured on this server yet.',
        'error'
      );
      return;
    }

    const json = sub.toJSON();
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        endpoint: json.endpoint,
        expirationTime: json.expirationTime ?? null,
        keys: json.keys,
        userAgent:
          typeof navigator.userAgent === 'string' ? navigator.userAgent.slice(0, 200) : undefined,
      }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; error?: { message?: string } }
      | null;
    if (!res.ok || (data && data.ok === false)) {
      store.persistPushEnabled(false);
      ctx.onShowToast(
        data?.error?.message || `Could not save push subscription (HTTP ${res.status}).`,
        'error'
      );
      return;
    }
    store.persistPushEnabled(true);
    ctx.onShowToast('Push notifications enabled on this device (free).', 'success');
  } catch (err) {
    store.persistPushEnabled(false);
    const uiErr = normalizeUiError(err);
    ctx.onShowToast(uiErr.message, 'error');
  } finally {
    store.setPushBusy(false);
    ctx.onRerender();
  }
}

async function handleSendTestPush(ctx: SettingsViewContext): Promise<void> {
  const { store, state: s } = ctx;
  if (!s || s.app.mode === 'demo') {
    ctx.onShowToast('Test push alerts are available on live WorkEnvoy deployments.');
    return;
  }
  store.setPushBusy(true);
  ctx.onRerender();
  try {
    const res = await fetch('/api/push/test', {
      method: 'POST',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({ 'content-type': 'application/json' }),
    });
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      value?: { delivered?: number; attempted?: number; removedGone?: number };
      error?: { message?: string };
    } | null;
    if (!res.ok || !data?.ok) {
      ctx.onShowToast(data?.error?.message || `Test push failed (HTTP ${res.status}).`, 'error');
      return;
    }
    const delivered = data.value?.delivered ?? 0;
    const attempted = data.value?.attempted ?? 0;
    if (delivered > 0) {
      ctx.onShowToast(`Test notification sent to ${delivered} device${delivered === 1 ? '' : 's'}.`, 'success');
    } else if (attempted === 0) {
      ctx.onShowToast('No subscribed push devices found. Toggle Push Notifications off and back on.');
    } else {
      ctx.onShowToast('Push service rejected the test notification. Try re-enabling Push Notifications.', 'error');
    }
  } catch (err) {
    ctx.onShowToast(normalizeUiError(err).message, 'error');
  } finally {
    store.setPushBusy(false);
    ctx.onRerender();
  }
}

async function handleDeleteAllData(ctx: SettingsViewContext): Promise<void> {
  const { store, state: s } = ctx;
  if (!s || s.app.mode === 'demo') {
    throw new Error(
      'Delete My Data is disabled in Demo mode. Connect a live WorkEnvoy server to manage stored data.'
    );
  }
  store.setDeleteBusy(true);
  try {
    const res = await fetch('/api/account', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: buildEdgeAuthHeaders({
        'content-type': 'application/json',
        'X-WorkEnvoy-Confirm': 'DELETE',
      }),
      body: JSON.stringify({ confirm: 'DELETE' }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; error?: { message?: string } }
      | null;
    if (!res.ok || (data && data.ok === false)) {
      throw new Error(data?.error?.message || `Could not delete account data (HTTP ${res.status}).`);
    }
    store.persistPushEnabled(false);
    store.setPushSyncMetadata('', '');
    ctx.onAfterDeleteAllData();
    ctx.onShowToast('All WorkEnvoy data has been permanently deleted from this server.');
  } finally {
    store.setDeleteBusy(false);
    if (store.workspace) ctx.onRerender();
  }
}

export function renderSettingsView(host: HTMLElement, ctx: SettingsViewContext): void {
  const { store, state: s } = ctx;
  const ai = getAiStatus(s);
  const aiCfg = getAiSettings(s);
  const nativeBridge = getNativeBridge();

  const btn = (
    text: string,
    action: () => unknown,
    cls = 'button',
    aria?: string,
    allowWhileBusy = false
  ) => actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);
  const submit = (
    form: HTMLFormElement,
    text: string,
    action: () => unknown,
    cls = 'button primary'
  ) => formSubmitWithBusy(form, text, action, ctx.isBusy, cls);

  if (store.navigation.focusAiUsage) {
    store.navigation.settingsTab = 'usage';
  } else if (store.navigation.focusAiSettings) {
    store.navigation.settingsTab = 'ai';
  }
  const settingsTab = store.navigation.settingsTab;

  // Horizontal Quiet Studio Sub-Tabs
  const tabBar = el('div', 'settings-subtabs');
  tabBar.dataset.testid = 'settings-tabs';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Settings sections');
  const tabDefs: { id: SettingsTab; label: string }[] = [
    { id: 'ai', label: 'AI & Keys' },
    { id: 'memory', label: 'Memory' },
    { id: 'usage', label: 'Usage & Caps' },
    { id: 'workspace', label: 'Workspace' },
    { id: 'session', label: 'Session' },
  ];
  tabDefs.forEach((t, idx) => {
    const isActive = settingsTab === t.id;
    const tBtn = btn(
      t.label,
      () => {
        store.setSettingsTab(t.id);
        ctx.onRerender();
      },
      `settings-subtab ${isActive ? 'active' : ''}`,
      t.label,
      true
    );
    tBtn.id = `settings-tab-${t.id}`;
    tBtn.dataset.focusKey = `settings-tab-${t.id}`;
    tBtn.setAttribute('role', 'tab');
    tBtn.setAttribute('aria-selected', String(isActive));
    tBtn.setAttribute('aria-controls', `settings-panel-${t.id}`);
    tBtn.tabIndex = isActive ? 0 : -1;
    tBtn.dataset.settingsTab = t.id;
    tBtn.addEventListener('keydown', e => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabDefs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabDefs.length) % tabDefs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabDefs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        const nextTab = tabDefs[nextIdx].id;
        store.setSettingsTab(nextTab);
        ctx.onRerender();
        queueMicrotask(() => {
          document.getElementById(`settings-tab-${nextTab}`)?.focus();
        });
      }
    });
    tabBar.append(tBtn);
  });
  host.append(tabBar);

  const tabPanel = el('div', 'settings-tabpanel');
  tabPanel.id = `settings-panel-${settingsTab}`;
  tabPanel.setAttribute('role', 'tabpanel');
  tabPanel.setAttribute('aria-labelledby', `settings-tab-${settingsTab}`);
  host.append(tabPanel);
  const panelHost = tabPanel;

  const aiUsageCtx = {
    state: s,
    isBusy: ctx.isBusy,
    perform: ctx.perform,
    providerLabel: ctx.providerLabel,
  };

  // Build AI draft state (persisted across sub-tab switches)
  const catalog = resolveProviderCatalog(ai);
  const defaultProvider: AiProviderId = aiCfg.aiProvider || ai?.provider || 'gemini';
  const defaultEntry = getCatalogEntry(defaultProvider, ai);
  const defaultPresets = availableModelsFor(defaultProvider, ai);
  const defaultModel = aiCfg.aiModel || ai?.model || defaultPresets[0] || defaultEntry.defaultModel;
  const defaultIsCustom = defaultPresets.length === 0 || !defaultPresets.includes(defaultModel);
  const draft: SettingsAiDraft = store.settings.aiDraft ?? {
    provider: defaultProvider,
    model: defaultIsCustom ? '__custom__' : defaultModel,
    customModel: defaultIsCustom ? defaultModel : '',
    tier: aiCfg.aiBillingTier || ai?.tier || 'free',
    enabled: s.settings.aiEnabled,
    consent: s.settings.aiConsent,
    autoExtract: Boolean(aiCfg.aiAutoExtract),
  };

  if (settingsTab === 'ai') {
    const vaultCard = renderApiKeyVaultPanel(aiUsageCtx);

    const consent = check(
      'I consent to sending selected content to my configured AI provider for processing',
      draft.consent
    );
    const aiToggle = toggleCard(
      'Enable AI Agent',
      isAiLiveConfigured(s)
        ? 'An API key is configured securely server-side. Any free or paid provider key works; zero silent fallback.'
        : 'Requires explicit consent and your own verified AI key in your encrypted vault or server settings.',
      draft.enabled
    );
    const providerSel = select(
      'AI provider',
      catalog.map(entry => ({ value: entry.id, text: entry.label })),
      draft.provider
    );
    providerSel.input.setAttribute('aria-label', 'AI provider');
    const currentPresets = availableModelsFor(draft.provider, ai);
    const modelSel = select(
      'AI model',
      [
        ...currentPresets.map(m => ({ value: m, text: m })),
        { value: '__custom__', text: 'Custom model…' },
      ],
      draft.model
    );
    modelSel.input.setAttribute('aria-label', 'AI model');
    const customModel = field(
      'Custom model ID',
      'text',
      draft.customModel,
      false,
      'e.g. meta-llama/llama-3.3-70b-instruct:free'
    );
    customModel.wrap.hidden = draft.model !== '__custom__';

    const propsList = el('div', 'script-props-list');
    const propsSubtitle = el('p', 'xs muted');
    const customUrlNotice = el('div', 'alert warn custom-url-note');

    const renderPropsForSelection = (providerId: AiProviderId, tier: AiBillingTier) => {
      const entry = getCatalogEntry(providerId, ai);
      propsSubtitle.textContent = `For self-hosted deployments, you can also configure ${entry.label} keys in Cloudflare Worker Secrets or Apps Script Properties alongside the encrypted vault above. Keys are never stored in browser storage, Sheets, or exports.`;
      const showCustomNote = entry.id === 'custom' || Boolean(entry.requiresBaseUrl);
      customUrlNotice.hidden = !showCustomNote;
      if (showCustomNote) {
        const configuredText = ai?.customBaseUrlConfigured
          ? ' (currently configured server-side)'
          : '';
        customUrlNotice.textContent = `Custom OpenAI-compatible endpoints require server-side AI_BASE_URL (HTTPS only, SSRF-guarded against private/loopback/metadata IPs)${configuredText}.`;
      }
      propsList.replaceChildren();
      buildPropertySpecsFor(entry, tier).forEach(spec => {
        const row = el('div', 'script-prop-row');
        const info = el('div', 'script-prop-info');
        add(info, el('code', 'script-prop-name', spec.display), el('span', 'xs subtle', spec.description));
        const copyBtn = btn(
          '',
          () => {
            const done = () => {
              copyBtn.textContent = 'Copied';
              setTimeout(() => {
                copyBtn.replaceChildren(icon('copy', 12), el('span', '', 'Copy'));
              }, 1600);
            };
            ctx.copyTextSafe(spec.name, done, `Copy ${spec.name} manually.`);
          },
          'prop-copy-btn',
          `Copy ${spec.name}`
        );
        add(copyBtn, icon('copy', 12), el('span', '', 'Copy'));
        add(row, info, copyBtn);
        propsList.append(row);
      });
    };

    const syncDraft = () => {
      store.setSettingsAiDraft({
        provider: providerSel.input.value as AiProviderId,
        model: modelSel.input.value,
        customModel: customModel.input.value,
        tier: tierSel.input.value as AiBillingTier,
        enabled: aiToggle.input.checked,
        consent: consent.input.checked,
        autoExtract: autoExtract.input.checked,
      });
    };

    const syncModelOptions = (provider: AiProviderId, preferred?: string) => {
      const models = availableModelsFor(provider, ai);
      modelSel.input.replaceChildren();
      models.forEach(m => {
        const opt = el('option', '', m);
        opt.value = m;
        modelSel.input.append(opt);
      });
      const customOpt = el('option', '', 'Custom model…');
      customOpt.value = '__custom__';
      modelSel.input.append(customOpt);
      if (models.length === 0) {
        modelSel.input.value = '__custom__';
        customModel.wrap.hidden = false;
        customModel.input.value = preferred ?? '';
      } else {
        const chosen = preferred && models.includes(preferred) ? preferred : models[0];
        modelSel.input.value = chosen;
        customModel.wrap.hidden = true;
        customModel.input.value = '';
      }
    };

    const tierSel = select(
      'Billing tier',
      [
        { value: 'free', text: 'Free tier (confirmed)' },
        { value: 'byok_payg', text: 'Personal BYOK pay-as-you-go' },
      ],
      draft.tier
    );
    tierSel.input.setAttribute('aria-label', 'Billing tier');

    const autoExtract = toggleCard(
      'Auto-extract tasks & deadlines on sync',
      'Optional & off by default. Reads Gmail and read-only Classroom only; calendar writes strictly require writable destinations.',
      draft.autoExtract
    );

    providerSel.input.addEventListener('change', () => {
      const pid = providerSel.input.value as AiProviderId;
      syncModelOptions(pid);
      renderPropsForSelection(pid, tierSel.input.value as AiBillingTier);
      syncDraft();
    });
    modelSel.input.addEventListener('change', () => {
      const useCustom = modelSel.input.value === '__custom__';
      customModel.wrap.hidden = !useCustom;
      if (useCustom) customModel.input.focus();
      syncDraft();
    });
    customModel.input.addEventListener('input', syncDraft);
    tierSel.input.addEventListener('change', () => {
      renderPropsForSelection(providerSel.input.value as AiProviderId, tierSel.input.value as AiBillingTier);
      syncDraft();
    });
    aiToggle.input.addEventListener('change', syncDraft);
    consent.input.addEventListener('change', syncDraft);
    autoExtract.input.addEventListener('change', syncDraft);

    const saveAiOnly = () => {
      if (aiToggle.input.checked && !consent.input.checked) {
        ctx.onShowError('Give explicit data-processing consent before enabling AI.');
        return;
      }
      const chosenModel =
        modelSel.input.value === '__custom__' ? customModel.input.value.trim() : modelSel.input.value;
      if (aiToggle.input.checked && !MODEL_ID_PATTERN.test(chosenModel)) {
        ctx.onShowError(
          'Enter a valid model ID (letters, numbers, hyphens, underscores, slashes, dots, or colons).'
        );
        return;
      }
      if (!aiToggle.input.checked && chosenModel && !MODEL_ID_PATTERN.test(chosenModel)) {
        ctx.onShowError('Enter a valid model ID or leave it blank while AI is disabled.');
        return;
      }
      const next: SettingsWithAi = {
        ...s.settings,
        aiEnabled: aiToggle.input.checked,
        aiConsent: consent.input.checked,
        aiProvider: providerSel.input.value as AiProviderId,
        ...(chosenModel ? { aiModel: chosenModel } : {}),
        aiBillingTier: tierSel.input.value as AiBillingTier,
        aiAutoExtract: autoExtract.input.checked,
      };
      store.setSettingsAiDraft(null);
      ctx.perform('settings.save', { settings: next }, undefined, 'Settings saved.');
    };

    const aiCard = el('section', 'panel ai-provider-card');
    aiCard.id = 'ai-provider-card';
    const aiHead = el('div', 'ai-card-head');
    const aiHeadLeft = el('div', 'ai-card-head-left');
    const aiTile = el('div', 'cat-tile agent-tile');
    aiTile.append(icon('key', 18));
    const aiHeadCopy = el('div');
    add(
      aiHeadCopy,
      el('p', 'eyebrow purple', 'Universal Multi-Provider BYOK'),
      el('h2', '', 'AI Agent Configuration')
    );
    add(aiHeadLeft, aiTile, aiHeadCopy);
    const statusInfo = agentStatusSummary(s);
    const aiBadge = badge(
      s.app.mode === 'demo' ? 'Demo simulation' : isAiLiveConfigured(s) ? 'Configured' : 'Setup required',
      statusInfo.tone
    );
    add(aiHead, aiHeadLeft, aiBadge);
    aiCard.append(aiHead);

    const configuredSet = new Set<AiProviderId>(ai?.configuredProviders ?? []);
    (ai?.providers ?? []).forEach(pv => {
      if (pv.configured) configuredSet.add(pv.id);
    });
    if (configuredSet.size === 0 && s.app.aiConfigured) {
      configuredSet.add(ai?.provider ?? draft.provider);
    }
    const configuredEntries = catalog.filter(entry => configuredSet.has(entry.id));
    const unconfiguredEntries = catalog.filter(entry => !configuredSet.has(entry.id));

    const providerChips = el('div', 'provider-status-row');
    providerChips.setAttribute('aria-label', 'Provider key status');
    if (configuredEntries.length > 0) {
      configuredEntries.forEach(entry => {
        const chip = badge(`${entry.shortLabel}: Configured`, 'teal');
        chip.classList.add('provider-status-chip');
        chip.dataset.provider = entry.id;
        providerChips.append(chip);
      });
    } else {
      providerChips.append(badge('No provider configured yet', 'amber'));
    }
    if (unconfiguredEntries.length > 0) {
      if (store.settings.showAllProviderPills) {
        unconfiguredEntries.forEach(entry => {
          const chip = badge(`${entry.shortLabel}: Not configured`, '');
          chip.classList.add('provider-status-chip');
          chip.dataset.provider = entry.id;
          providerChips.append(chip);
        });
      }
      const toggleSummaryBtn = btn(
        store.settings.showAllProviderPills
          ? 'Hide other providers'
          : `+ ${unconfiguredEntries.length} other provider${unconfiguredEntries.length === 1 ? '' : 's'}`,
        () => {
          store.setShowAllProviderPills(!store.settings.showAllProviderPills);
          ctx.onRerender();
        },
        'provider-pills-summary',
        undefined,
        true
      );
      toggleSummaryBtn.title = store.settings.showAllProviderPills
        ? 'Hide unconfigured providers'
        : `Show ${unconfiguredEntries.length} other supported providers`;
      toggleSummaryBtn.setAttribute('aria-expanded', String(store.settings.showAllProviderPills));
      providerChips.append(toggleSummaryBtn);
    }
    const roadmapPill = el('span', 'roadmap-pill', 'Managed Pay-As-You-Go (Coming soon)');
    roadmapPill.setAttribute('aria-disabled', 'true');
    providerChips.append(roadmapPill);
    aiCard.append(providerChips);

    const aiForm = el('form', 'form-stack');
    const aiGrid = el('div', 'ai-fields-grid');
    add(aiGrid, providerSel.wrap, modelSel.wrap);

    const billingNote = el(
      'p',
      'xs subtle ai-billing-note',
      'Any legit free or paid personal API key works — bring Gemini, OpenAI, Claude, Groq, OpenRouter, DeepSeek, Mistral, xAI, Together, Fireworks, or any HTTPS OpenAI-compatible endpoint. Zero silent paid fallback and zero checkout charges.'
    );

    const propsDetails = el('details', 'script-props-details');
    const propsSummary = el('summary', 'script-props-summary');
    add(
      propsSummary,
      el('span', '', 'Advanced: Self-hosted server environment keys'),
      icon('chevron', 13, 'script-props-chevron')
    );
    const propsBox = el('div', 'script-props-box');
    renderPropsForSelection(draft.provider, draft.tier);
    add(propsBox, propsSubtitle, customUrlNotice, propsList);
    add(propsDetails, propsSummary, propsBox);

    add(
      aiForm,
      aiToggle.wrap,
      consent.wrap,
      aiGrid,
      customModel.wrap,
      tierSel.wrap,
      billingNote,
      autoExtract.wrap,
      propsDetails,
      submit(aiForm, 'Save AI settings', saveAiOnly, 'button primary')
    );
    aiCard.append(aiForm);

    panelHost.append(vaultCard, aiCard);
    if (store.navigation.focusAiSettings) {
      store.clearSettingsFocusFlags();
      queueMicrotask(() => {
        aiCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    return;
  }

  if (settingsTab === 'memory') {
    renderMemoryPanel(panelHost, {
      store,
      state: s,
      isBusy: ctx.isBusy,
      perform: ctx.perform,
      onRerender: ctx.onRerender,
      accountName: ctx.accountName,
    });
    return;
  }

  if (settingsTab === 'usage') {
    const usageCard = renderAiUsageCard(aiUsageCtx);
    panelHost.append(usageCard);
    if (store.navigation.focusAiUsage) {
      store.clearSettingsFocusFlags();
      queueMicrotask(() => {
        usageCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
    return;
  }

  if (settingsTab === 'session') {
    const sessionCard = el('section', 'panel session-card');
    sessionCard.id = 'settings-session-card';
    const initial = s.app.owner[0]?.toUpperCase() || 'O';
    const sessionHead = el('div', 'session-head');
    const ownerRow = el('div', 'sidebar-owner-row');
    const ownerMeta = el('div', 'owner-meta');
    add(
      ownerMeta,
      el('p', 'eyebrow', 'Signed-in Session'),
      el('h2', 'session-owner', s.app.owner),
      el(
        'span',
        'xs subtle',
        s.app.mode === 'demo'
          ? 'Demo mode · sample data only'
          : 'Authenticated private workspace · 30-day rolling session'
      )
    );
    add(ownerRow, el('div', 'owner-avatar session-avatar', initial), ownerMeta);
    add(
      sessionHead,
      ownerRow,
      badge(s.app.mode === 'demo' ? 'Demo' : 'Active', s.app.mode === 'demo' ? 'amber' : 'teal')
    );

    const hostRow = el('div', 'session-host-row');
    add(
      hostRow,
      el('span', 'xs subtle', 'Connected server'),
      el('code', 'session-host-code', ctx.getConnectedServerHost())
    );

    const sessionActions = el('div', 'form-actions session-actions');
    if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
      const switchBtn = btn('', () => ctx.onSwitchServer(), 'button secondary', 'Switch server', true);
      add(switchBtn, icon('server', 14), el('span', '', 'Switch server'));
      sessionActions.append(switchBtn);
    }
    const signOutBtn = btn(
      '',
      () => {
        void ctx.onSignOut();
      },
      'button danger',
      'Sign out',
      true
    );
    add(signOutBtn, icon('logout', 14), el('span', '', 'Sign out'));
    sessionActions.append(signOutBtn);

    const privacyNote = el(
      'p',
      'xs subtle',
      'Signing out clears your session token and cookies on this device. Your encrypted keys, tasks, and scheduled tasks remain safely stored on your server.'
    );
    add(sessionCard, sessionHead, hostRow, sessionActions, privacyNote);
    panelHost.append(sessionCard);
    return;
  }

  // settingsTab === 'workspace'
  const grid = el('div', 'columns');
  const p = panel('Preferences & safety', 'These settings follow your saved workspace.');
  const f = el('form', 'form-stack');
  const tzListId = ensureTimezoneDatalist();
  const tzRow = el('div', 'tz-input-row');
  const zone = field('Display time zone', 'text', s.settings.timeZone, true);
  zone.input.setAttribute('list', tzListId);
  const deviceTzBtn = btn(
    'Use device timezone',
    () => {
      zone.input.value = getDeviceTimeZone();
    },
    'button secondary compact tz-device-btn',
    'Use device timezone',
    true
  );
  add(tzRow, zone.wrap, deviceTzBtn);

  const retention = field('Retention in days', 'number', String(s.settings.retentionDays), true);
  retention.input.min = '1';
  retention.input.max = '3650';
  const remindersCal = select(
    'Dedicated reminders calendar',
    [
      { value: '', text: 'None · reminders off' },
      ...s.calendars
        .filter(c => c.writable)
        .map(c => ({
          value: `${c.connectionId}|${c.id}`,
          text: `${c.summary} · ${ctx.accountName(c.connectionId)}`,
        })),
    ],
    s.settings.remindersCalendar
      ? `${s.settings.remindersCalendar.connectionId}|${s.settings.remindersCalendar.calendarId}`
      : ''
  );
  const automation = toggleCard(
    'Enable calendar & task automation',
    'Scheduled background sync, scheduled tasks, and managed reconciliation. Off by default.',
    s.settings.automationEnabled
  );
  const strictQuarantine = toggleCard(
    'Strict quarantine reader (Dual-LLM)',
    'Summarizes untrusted emails and Classroom text with a tool-free reader before the assistant plans actions. Off by default.',
    Boolean((s.settings as SettingsWithAi).strictQuarantineReader)
  );
  strictQuarantine.input.dataset.testid = 'strict-quarantine-toggle';

  const saveWorkspaceSettings = () => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone.input.value }).format();
    } catch {
      ctx.onShowError('Enter a valid IANA time zone, such as Asia/Kolkata.');
      return;
    }
    const aiDraft = store.settings.aiDraft;
    const chosenModel = aiDraft
      ? aiDraft.model === '__custom__'
        ? aiDraft.customModel.trim()
        : aiDraft.model
      : aiCfg.aiModel;
    if (aiDraft && aiDraft.enabled && !aiDraft.consent) {
      ctx.onShowError('Give explicit data-processing consent before enabling AI.');
      return;
    }
    if (aiDraft && aiDraft.enabled && !MODEL_ID_PATTERN.test(chosenModel || '')) {
      ctx.onShowError(
        'Enter a valid model ID (letters, numbers, hyphens, underscores, slashes, dots, or colons).'
      );
      return;
    }
    const [remConn, remCal] = remindersCal.input.value.split('|');
    const next: SettingsWithAi = {
      ...s.settings,
      timeZone: zone.input.value,
      retentionDays: Number(retention.input.value),
      automationEnabled: automation.input.checked,
      strictQuarantineReader: strictQuarantine.input.checked,
      ...(aiDraft
        ? {
            aiEnabled: aiDraft.enabled,
            aiConsent: aiDraft.consent,
            aiProvider: aiDraft.provider,
            ...(chosenModel ? { aiModel: chosenModel } : {}),
            aiBillingTier: aiDraft.tier,
            aiAutoExtract: aiDraft.autoExtract,
          }
        : {}),
      remindersCalendar: remConn && remCal ? { connectionId: remConn, calendarId: remCal } : null,
    };
    store.setSettingsAiDraft(null);
    ctx.perform('settings.save', { settings: next }, undefined, 'Settings saved.');
  };

  add(
    f,
    tzRow,
    retention.wrap,
    remindersCal.wrap,
    automation.wrap,
    strictQuarantine.wrap,
    submit(f, 'Save settings', saveWorkspaceSettings, 'button primary full')
  );
  p.append(f);

  const data = panel(
    'Your data',
    'Export app-owned records, or review an import before applying it. Account credentials are excluded.'
  );
  data.append(
    btn(
      'Export workspace',
      () =>
        ctx.perform(
          'export.create',
          {},
          value => {
            const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = el('a');
            a.href = url;
            a.download = `workenvoy-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          },
          'Export prepared without account credentials.'
        ),
      'button secondary'
    )
  );
  const importForm = el('form', 'form-stack source-form');
  const json = area('Import bundle (JSON)', '', 6);
  const preview = el('div', 'import-preview');
  const actions = el('div', 'form-actions');
  actions.append(
    submit(
      importForm,
      'Preview import',
      () => {
        let bundle: unknown;
        try {
          bundle = JSON.parse(json.input.value);
        } catch {
          ctx.onShowError('The import is not valid JSON.');
          return;
        }
        ctx.perform(
          'import.preview',
          { bundle },
          value => {
            const previewId = (value as { previewId?: string } | undefined)?.previewId || '';
            store.setImportPreviewId(previewId);
            queueMicrotask(() => {
              const result = document.querySelector<HTMLElement>('.import-preview');
              if (!result) return;
              const shown: HTMLElement[] = [el('pre', 'preview-json', JSON.stringify(value, null, 2))];
              if (store.settings.importPreviewId) {
                shown.push(
                  btn(
                    'Apply reviewed import',
                    () =>
                      ctx.perform(
                        'import.apply',
                        { previewId: store.settings.importPreviewId },
                        () => {
                          store.setImportPreviewId('');
                        },
                        'Reviewed import applied. Verify imported tasks and routing decisions.'
                      ),
                    'button primary'
                  )
                );
              }
              result.replaceChildren(...shown);
            });
          },
          '',
          false
        );
      },
      'button secondary'
    )
  );
  add(importForm, json.wrap, actions);
  add(
    data,
    importForm,
    preview,
    el('p', 'xs subtle', 'Imports never authorize sends. Imported tasks may need review before automation.')
  );

  add(grid, p, data);
  panelHost.append(grid);

  const isLiveServer = s.app.mode !== 'demo';
  const checklistCard = renderSetupChecklistCard({
    serverConnected: isLiveServer && ctx.isBrowserOnline() && store.notifications.problemCode !== 'OFFLINE',
    encryptedStorageReady:
      isLiveServer && Boolean(s.app.storageReady) && s.app.setupRequired.length === 0,
    accountsLinkedCount: s.accounts.filter(a => a.status === 'active').length,
    aiKeyConfigured: isAiLiveConfigured(s),
    scheduledCronActive: Boolean(s.settings.automationEnabled),
    pushSupported: isPushSupported(),
    pushEnabled: store.settings.pushEnabled,
    pushBusy: store.settings.pushBusy,
    deleteBusy: store.settings.deleteBusy,
    privacyPath: '/privacy',
    termsPath: '/terms',
    onTogglePush: enable => handleTogglePush(ctx, enable),
    onSendTestPush: () => handleSendTestPush(ctx),
    onDeleteAllData: () => handleDeleteAllData(ctx),
  });
  panelHost.append(checklistCard);

  const defaults = panel(
    'Account routing defaults',
    'A matching item override or rule takes priority. Each account default has one explicit destination.'
  );
  const defStack = el('div', 'defaults-stack');
  s.accounts.forEach(account => {
    const df = el('form', 'defaults-row');
    const existing = s.settings.accountDefaults[account.id];
    const destination = select(
      `${account.email} default destination`,
      [
        { value: '', text: 'No default · keep for review' },
        ...s.calendars
          .filter(c => c.writable)
          .map(c => ({ value: `${c.connectionId}|${c.id}`, text: c.summary })),
      ],
      existing?.destinations[0]
        ? `${existing.destinations[0].connectionId}|${existing.destinations[0].calendarId}`
        : ''
    );
    add(
      df,
      destination.wrap,
      submit(
        df,
        'Save default',
        () => {
          const [connectionId, calendarId] = destination.input.value.split('|');
          const next = {
            ...s.settings,
            accountDefaults: {
              ...s.settings.accountDefaults,
              [account.id]: {
                mode: 'review' as const,
                destinations: connectionId && calendarId ? [{ connectionId, calendarId }] : [],
              },
            },
          };
          ctx.perform('settings.save', { settings: next }, undefined, 'Account routing default saved.');
        },
        'button secondary'
      )
    );
    defStack.append(df);
  });
  defaults.append(defStack);
  panelHost.append(defaults);
}

export interface AuthScreenContext {
  store: AppStore;
  serverHost: string;
  themeToggleBtn: (cls: string) => HTMLButtonElement;
  onOpenAuthUrl: (url: string) => void;
  onSwitchServer: () => void;
  isBusy: () => boolean;
}

function buildHavenSigninArt(): HTMLDivElement {
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = el('div', 'haven-signin-art');
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 320 148');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('class', 'haven-signin-orbit-svg');
  const addCircle = (attrs: Record<string, string>) => {
    const node = document.createElementNS(ns, 'circle');
    Object.keys(attrs).forEach(k => node.setAttribute(k, attrs[k]));
    svg.appendChild(node);
  };
  addCircle({ cx: '160', cy: '74', r: '64', stroke: 'var(--primary-line)', 'stroke-width': '1.25', 'stroke-dasharray': '4 5' });
  addCircle({ cx: '160', cy: '74', r: '46', stroke: 'var(--primary-line)', 'stroke-width': '1.25' });
  addCircle({ cx: '104', cy: '44', r: '10', fill: 'var(--info-bg)', stroke: 'var(--info-line)', 'stroke-width': '1.25' });
  addCircle({ cx: '104', cy: '44', r: '4.5', fill: 'var(--info)' });
  addCircle({ cx: '218', cy: '56', r: '10', fill: 'var(--warn-bg)', stroke: 'var(--warn-line)', 'stroke-width': '1.25' });
  addCircle({ cx: '218', cy: '56', r: '4.5', fill: 'var(--warning)' });
  addCircle({ cx: '176', cy: '117', r: '10', fill: 'var(--success-bg)', stroke: 'var(--success-line)', 'stroke-width': '1.25' });
  addCircle({ cx: '176', cy: '117', r: '4.5', fill: 'var(--success)' });
  const centerBadge = el('div', 'haven-signin-center');
  centerBadge.append(orbitMark(24));
  add(wrap, svg, centerBadge);
  return wrap;
}

export function renderAuthScreen(root: HTMLElement, ctx: AuthScreenContext): void {
  const { store } = ctx;
  const nativeBridge = getNativeBridge();
  const loginUrl = `${location.origin}/oauth/login`;
  const btn = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
    actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);

  const screen = el('div', 'auth-screen');
  const card = el('section', 'panel auth-card');
  const cardHead = el('div', 'auth-card-head');
  const brandRow = el('div', 'auth-brand-row');
  const orb = el('div', 'brand-orb auth-orb');
  orb.append(orbitMark(24));
  add(brandRow, orb, el('span', 'auth-brand-wordmark', 'WorkEnvoy'));
  add(cardHead, brandRow, ctx.themeToggleBtn('topbar-icon-btn theme-toggle auth-theme-btn'));

  const serverRow = el('div', 'auth-server-row');
  const hostPill = el('span', 'auth-server-pill');
  hostPill.dataset.testid = 'auth-server-pill';
  add(hostPill, icon('server', 13), el('span', '', ctx.serverHost));
  serverRow.append(hostPill);
  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    serverRow.append(btn('Switch server', () => ctx.onSwitchServer(), 'text-button auth-switch-server', undefined, true));
  }

  const hintWrap = el('label', 'field auth-hint-field');
  const hintInput = el('input', 'auth-hint-input');
  hintInput.type = 'email';
  hintInput.autocomplete = 'email';
  hintInput.dataset.focusKey = 'auth-hint-input';
  hintInput.placeholder = 'name@example.com';
  hintInput.value = store.accounts.signInLoginHint;
  hintInput.addEventListener('input', () => store.setSignInLoginHint(hintInput.value));
  add(hintWrap, el('span', 'field-label', 'Specific Google account (optional)'), hintInput);

  const actions = el('div', 'auth-actions');
  const signInBtn = btn(
    '',
    () => {
      const trimmedHint = store.accounts.signInLoginHint.trim();
      const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedHint);
      ctx.onOpenAuthUrl(validEmail ? `${loginUrl}?login_hint=${encodeURIComponent(trimmedHint)}` : loginUrl);
    },
    'button google-signin-btn full auth-signin-btn',
    undefined,
    true
  );
  add(signInBtn, googleMark(18), el('span', '', 'Continue with Google'));
  actions.append(hintWrap, signInBtn);
  if (nativeBridge?.isNative?.()) {
    actions.append(
      el(
        'p',
        'xs muted auth-device-tip',
        "Already on your phone? Pick it from Chrome's account list instead of 'Use another account'."
      )
    );
  }

  const trustList = el('ul', 'auth-trust-list');
  [
    'Google Classroom stays strictly read-only.',
    'Email replies always wait for your explicit approval.',
    'API keys stay encrypted server-side — never in your browser.',
  ].forEach(line => {
    trustList.append(add(el('li', 'auth-trust-item'), icon('check', 13), el('span', '', line)));
  });

  add(
    card,
    cardHead,
    buildHavenSigninArt(),
    el('p', 'eyebrow', 'Private AI Workspace'),
    el('h1', '', 'Sign in with Google'),
    el(
      'p',
      'muted auth-subtitle',
      'Connect your Gmail, Calendar, Classroom, and Workspace apps with a private, bring-your-own-key AI agent.'
    ),
    serverRow
  );
  if (store.notifications.sessionExpired) {
    const expiredNotice = el('div', 'alert warn', 'Your session expired — please sign in again.');
    expiredNotice.setAttribute('role', 'status');
    card.append(expiredNotice);
  }
  const authOfflineSlot = el('div');
  authOfflineSlot.id = 'offline-banner-slot';
  authOfflineSlot.hidden = true;
  const legalRow = el('div', 'setup-legal-links auth-legal-links');
  const privacyLink = el('a', 'setup-legal-link', 'Privacy Policy');
  privacyLink.href = '/privacy';
  privacyLink.target = '_blank';
  privacyLink.rel = 'noopener noreferrer';
  const termsLink = el('a', 'setup-legal-link', 'Terms of Service');
  termsLink.href = '/terms';
  termsLink.target = '_blank';
  termsLink.rel = 'noopener noreferrer';
  add(legalRow, privacyLink, el('span', 'setup-legal-sep', '·'), termsLink);
  add(card, actions, trustList, legalRow);
  add(screen, card);
  root.replaceChildren(authOfflineSlot, screen);
}
