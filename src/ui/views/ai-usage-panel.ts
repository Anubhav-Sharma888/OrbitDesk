// Pure DOM builders for the Encrypted API Key Vault dialog/panel and AI Usage & Spending Caps card.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { AiCurrency, AiKeyPoolEntryMeta, UiState } from '../../shared/contracts.js';
import {
  AI_USAGE_HONEST_NOTE,
  MODEL_ID_PATTERN,
  type AiBillingTier,
  type AiProviderId,
  clampedPct,
  formatCapAmount,
  formatMilestoneText,
  formatPctLabel,
  formatSpendAmount,
  formatTokensCompact,
  getAiKeyMetaList,
  getAiStatus,
  getAiUsage,
  getCatalogEntry,
  getDemoPreviewUsage,
  resolveProviderCatalog,
  splitApiKeysInput,
  tierLabel,
} from '../components/ai-catalog.js';
import {
  type PerformFn,
  actionButton,
  add,
  badge,
  createModalErrorSlot,
  el,
  field,
  formatCount,
  formSubmitWithBusy,
  openModal,
  select,
  toggleCard,
} from '../components/dom-helpers.js';
import { buildUsageBar, createUsageRingSvg } from '../components/usage-ring.js';
import { icon } from '../icons.js';

export interface AiUsageViewContext {
  state: UiState;
  isBusy: () => boolean;
  perform: PerformFn;
  providerLabel: (id?: string) => string;
}

export function openApiKeyVaultDialog(
  ctx: AiUsageViewContext,
  presetProvider?: AiProviderId
): void {
  const s = ctx.state;
  const ai = getAiStatus(s);
  const catalog = resolveProviderCatalog(ai);
  const metaList = getAiKeyMetaList(s);
  const initialId: AiProviderId = presetProvider || ai?.provider || 'gemini';
  const existingMeta = metaList.find(m => m.provider === initialId);

  const d = openModal('Save encrypted API key', ctx.isBusy);
  const form = el('form', 'form-stack');

  const providerSel = select(
    'Provider',
    catalog.map(c => ({ value: c.id, text: c.label })),
    initialId
  );
  providerSel.input.setAttribute('aria-label', 'Vault provider');

  const keysField = el('label', 'field');
  const keysInput = el('input');
  keysInput.type = 'password';
  keysInput.name = 'apiKeys';
  keysInput.autocomplete = 'new-password';
  keysInput.required = true;
  keysInput.placeholder = 'Paste key (comma-separate multiple for failover)';
  keysInput.addEventListener('paste', e => {
    const text = e.clipboardData?.getData('text');
    if (text && /[\r\n]/.test(text)) {
      e.preventDefault();
      const normalized = text
        .split(/[\r\n]+/)
        .map(line => line.trim())
        .filter(Boolean)
        .join(', ');
      const start = keysInput.selectionStart ?? keysInput.value.length;
      const end = keysInput.selectionEnd ?? keysInput.value.length;
      keysInput.value = `${keysInput.value.slice(0, start)}${normalized}${keysInput.value.slice(end)}`;
    }
  });
  add(keysField, el('span', 'field-label', 'API key(s)'), keysInput);

  const keysHint = el(
    'p',
    'xs subtle',
    'Paste 1–5 keys separated by commas or newlines for automatic 429/503 quota failover. Keys are encrypted per account with AES-GCM, cleared on submit, and never displayed again.'
  );

  const baseUrlField = field(
    'Custom HTTPS Base URL',
    'url',
    '',
    false,
    'https://api.example.com/v1'
  );
  baseUrlField.input.name = 'baseUrl';
  const baseUrlNote = el(
    'p',
    'xs subtle',
    'Required for Custom OpenAI-compatible endpoints. HTTPS only; private/loopback/metadata IPs are blocked.'
  );

  const modelField = field(
    'Primary model override (optional)',
    'text',
    existingMeta?.source === 'user_vault' ? existingMeta.model || '' : '',
    false,
    'Leave blank for provider default (e.g. gemini-3.8-flash)'
  );
  modelField.input.name = 'model';

  const fallbackModelsField = field(
    'Fallback models (optional, comma-separated)',
    'text',
    existingMeta?.source === 'user_vault' && existingMeta.fallbackModels?.length
      ? existingMeta.fallbackModels.join(', ')
      : '',
    false,
    'e.g. gemini-3.5-flash-lite, gemini-2.5-flash, gemini-2.5-flash-lite'
  );
  fallbackModelsField.input.name = 'fallbackModels';

  const appendWrap = el('label', 'check');
  const appendInput = el('input');
  appendInput.type = 'checkbox';
  appendInput.checked = false;
  const appendText = el('span', '', '');
  add(appendWrap, appendInput, appendText);

  const tierSel = select(
    'Billing tier',
    [
      { value: 'free', text: 'Free plan' },
      { value: 'byok_payg', text: 'Personal pay-as-you-go' },
    ],
    existingMeta?.source === 'user_vault' ? existingMeta.tier : 'free'
  );
  tierSel.input.setAttribute('aria-label', 'Vault billing tier');

  const confirmWrap = el('label', 'check');
  const confirmInput = el('input');
  confirmInput.type = 'checkbox';
  confirmInput.checked = false;
  const confirmText = el('span', '', '');
  add(confirmWrap, confirmInput, confirmText);

  const syncVaultFormVisibility = () => {
    const currentMeta = metaList.find(m => m.provider === providerSel.input.value);
    const isCustom = providerSel.input.value === 'custom';
    baseUrlField.wrap.hidden = !isCustom;
    baseUrlField.input.required = isCustom;
    baseUrlNote.hidden = !isCustom;
    const hasExistingVaultKeys = currentMeta?.source === 'user_vault' && currentMeta.keyCount > 0 && currentMeta.keyCount < 5;
    appendWrap.hidden = !hasExistingVaultKeys;
    if (hasExistingVaultKeys && currentMeta) {
      appendText.textContent = `Append to existing ${currentMeta.keyCount} saved key${currentMeta.keyCount === 1 ? '' : 's'} (pool up to 5 keys across accounts for auto-failover).`;
    } else {
      appendInput.checked = false;
    }
    const isPayg = tierSel.input.value === 'byok_payg';
    confirmText.textContent = isPayg
      ? 'I confirm this key uses personal pay-as-you-go billing on my provider account.'
      : 'I confirm this key is on a free plan (zero silent paid fallback).';
  };
  providerSel.input.addEventListener('change', () => {
    const nextMeta = metaList.find(m => m.provider === providerSel.input.value);
    modelField.input.value = nextMeta?.source === 'user_vault' ? nextMeta.model || '' : '';
    fallbackModelsField.input.value =
      nextMeta?.source === 'user_vault' && nextMeta.fallbackModels?.length ? nextMeta.fallbackModels.join(', ') : '';
    if (nextMeta?.source === 'user_vault') tierSel.input.value = nextMeta.tier;
    appendInput.checked = false;
    confirmInput.checked = false;
    syncVaultFormVisibility();
  });
  tierSel.input.addEventListener('change', () => {
    confirmInput.checked = false;
    syncVaultFormVisibility();
  });
  syncVaultFormVisibility();

  const note = el(
    'p',
    'xs vault-dialog-note',
    'Your keys stay inside the server-side encrypted vault scoped strictly to your signed-in account. You can pool up to 5 keys per provider (e.g. free keys from different accounts) for automatic 429/503 failover.'
  );

  const inlineError = createModalErrorSlot();
  [keysInput, baseUrlField.input, modelField.input, fallbackModelsField.input, appendInput, confirmInput, providerSel.input, tierSel.input].forEach(ctrl => {
    ctrl.addEventListener('input', () => inlineError.clear());
    ctrl.addEventListener('change', () => inlineError.clear());
  });

  const actions = el('div', 'modal-actions');
  add(
    actions,
    actionButton(
      'Cancel',
      () => {
        keysInput.value = '';
        d.close();
      },
      ctx.isBusy,
      'button secondary'
    ),
    formSubmitWithBusy(
      form,
      'Save key securely',
      () => {
        inlineError.clear();
        const providerId = providerSel.input.value as AiProviderId;
        const parsedKeys = splitApiKeysInput(keysInput.value);

        if (!parsedKeys.length) {
          inlineError.show('Enter at least one valid API key.');
          return;
        }
        if (parsedKeys.length > 5) {
          inlineError.show('Enter at most 5 API keys per provider.');
          return;
        }
        if (parsedKeys.some(k => k.length < 6 || k.length > 512)) {
          inlineError.show('Each API key must be between 6 and 512 characters.');
          return;
        }
        const cleanBaseUrl = baseUrlField.input.value.trim();
        if (providerId === 'custom' && !cleanBaseUrl.startsWith('https://')) {
          inlineError.show('Custom endpoints require an https:// Base URL.');
          return;
        }
        const cleanModel = modelField.input.value.trim();
        if (cleanModel && !MODEL_ID_PATTERN.test(cleanModel)) {
          inlineError.show('Enter a valid model ID or leave it blank.');
          return;
        }
        const cleanFallbacks = fallbackModelsField.input.value
          .split(/[\r\n,]+/)
          .map(s => s.trim())
          .filter(Boolean);
        if (cleanFallbacks.length > 4) {
          inlineError.show('Enter at most 4 fallback models.');
          return;
        }
        if (cleanFallbacks.some(m => !MODEL_ID_PATTERN.test(m))) {
          inlineError.show('One or more fallback model IDs are invalid.');
          return;
        }
        const chosenTier = tierSel.input.value as AiBillingTier;
        if (!confirmInput.checked) {
          inlineError.show(
            chosenTier === 'byok_payg'
              ? 'Confirm personal pay-as-you-go billing before saving.'
              : 'Confirm free-plan usage before saving.'
          );
          return;
        }
        // Clear secret input strictly right before sending the validated RPC.
        keysInput.value = '';
        const label = getCatalogEntry(providerId, ai).label;
        const isAppending = appendInput.checked && !appendWrap.hidden;
        ctx.perform(
          'ai.key.save',
          {
            provider: providerId,
            apiKeys: parsedKeys,
            ...(isAppending ? { append: true } : {}),
            ...(providerId === 'custom' ? { baseUrl: cleanBaseUrl } : {}),
            ...(cleanModel ? { model: cleanModel } : {}),
            ...(cleanFallbacks.length > 0 ? { fallbackModels: cleanFallbacks } : {}),
            tier: chosenTier,
            freePlanConfirmed: chosenTier === 'free',
            paygConfirmed: chosenTier === 'byok_payg',
          },
          () => d.close(),
          isAppending
            ? `Added ${parsedKeys.length} key${parsedKeys.length === 1 ? '' : 's'} to ${label} pool.`
            : `Saved ${parsedKeys.length} encrypted key${parsedKeys.length === 1 ? '' : 's'} for ${label}.`,
          true,
          errMsg => inlineError.show(errMsg)
        );
      },
      ctx.isBusy
    )
  );

  d.addEventListener('close', () => {
    keysInput.value = '';
  });

  add(
    form,
    providerSel.wrap,
    keysField,
    keysHint,
    appendWrap,
    baseUrlField.wrap,
    baseUrlNote,
    modelField.wrap,
    fallbackModelsField.wrap,
    tierSel.wrap,
    confirmWrap,
    note,
    inlineError.box,
    actions
  );
  d.append(form);
  keysInput.focus();
}

export function buildApiKeyVaultPanel(ctx: AiUsageViewContext): HTMLElement {
  const s = ctx.state;
  const ai = getAiStatus(s);
  const metaList = getAiKeyMetaList(s);
  const isDemo = s.app.mode === 'demo';
  const vaultEntries = metaList.filter(m => m.source === 'user_vault');
  const serverEntries = metaList.filter(m => m.source === 'server_env');
  const unsetEntries = metaList.filter(m => m.source === 'none');

  const card = el('section', 'panel vault-card');
  card.id = 'api-key-vault-card';

  const head = el('div', 'vault-card-head');
  const headLeft = el('div', 'vault-card-head-left');
  const tile = el('div', 'cat-tile agent-tile');
  tile.append(icon('shield', 18));
  const headCopy = el('div');
  add(
    headCopy,
    el('p', 'eyebrow', 'Encrypted Per-User Vault'),
    el('h2', '', 'Your API Keys (Encrypted Vault)')
  );
  add(headLeft, tile, headCopy);

  const headActions = el('div', 'vault-card-actions');
  const statusBadge = isDemo
    ? badge('DEMO', 'amber')
    : badge(
        vaultEntries.length ? `${vaultEntries.length} saved in vault` : 'No vault keys',
        vaultEntries.length ? 'teal' : ''
      );
  const addKeyBtn = actionButton(
    'Add API key',
    () => openApiKeyVaultDialog(ctx),
    ctx.isBusy,
    'button primary compact'
  );
  addKeyBtn.disabled = isDemo;
  add(headActions, statusBadge, addKeyBtn);
  add(head, headLeft, headActions);
  card.append(head);

  if (isDemo) {
    const demoNote = el(
      'div',
      'alert warn',
      'Demo mode: encrypted per-user API key storage is available in live deployments only. No keys are accepted or stored here.'
    );
    demoNote.style.marginBottom = '0';
    card.append(demoNote);
  } else {
    const vaultIntro = el('div', 'vault-intro-wrap');
    vaultIntro.append(
      el(
        'p',
        'small muted vault-intro',
        'Paste your own provider keys encrypted privately per account before saving. Keys never appear again in the UI, exports, activity logs, or Google Sheets.'
      )
    );
    const vaultDetails = el('details', 'self-host-details');
    vaultDetails.append(
      el('summary', 'self-host-summary', 'Self-hosting details'),
      el('p', 'self-host-copy', 'Keys are encrypted per account with AES-256-GCM before storage in your database.')
    );
    vaultIntro.append(vaultDetails);
    card.append(vaultIntro);
  }

  const groupsWrap = el('div', 'vault-groups');

  const renderGroup = (title: string, entries: AiKeyPoolEntryMeta[]) => {
    if (!entries.length) return;
    const group = el('div', 'vault-group');
    group.append(el('p', 'vault-group-label', title));
    const list = el('div', 'vault-list');

    entries.forEach(entry => {
      const cat = getCatalogEntry(entry.provider, ai);
      const row = el('div', `vault-row ${entry.source === 'user_vault' ? 'in-vault' : ''}`.trim());
      row.dataset.vaultProvider = entry.provider;

      const main = el('div', 'vault-row-main');
      const titleRow = el('div', 'vault-row-title');
      add(titleRow, el('span', 'vault-provider-name', cat.label));
      if (entry.source === 'user_vault') {
        add(titleRow, badge(entry.tier === 'byok_payg' ? 'BYOK pay-as-you-go' : 'Free plan', 'teal'));
        if (entry.provider === 'custom' && entry.baseUrlConfigured) {
          titleRow.append(badge('Custom URL set', 'blue'));
        }
      } else if (entry.source === 'server_env') {
        titleRow.append(badge('Server default', 'blue'));
      }

      const metaText =
        entry.source === 'user_vault'
          ? `Saved in your vault · ${entry.keyCount} ${entry.keyCount === 1 ? 'key' : 'keys'}${entry.model ? ` · ${entry.model}` : ''}`
          : entry.source === 'server_env'
            ? entry.model
              ? `Configured on server · ${entry.model}`
              : 'Configured on server'
            : 'Not configured';
      add(main, titleRow, el('span', 'vault-row-meta', metaText));

      const acts = el('div', 'vault-row-actions');
      const editVerb =
        entry.source === 'user_vault' ? 'Update' : entry.source === 'server_env' ? 'Override' : 'Add key';
      const editBtn = actionButton(
        editVerb,
        () => openApiKeyVaultDialog(ctx, entry.provider),
        ctx.isBusy,
        'button secondary compact',
        `${editVerb} for ${cat.label}`
      );
      editBtn.disabled = isDemo;
      acts.append(editBtn);

      if (entry.source === 'user_vault') {
        const removeBtn = actionButton(
          'Remove',
          () => {
            const d = openModal(`Remove ${cat.label} key?`, ctx.isBusy);
            const modalActs = el('div', 'modal-actions');
            add(
              modalActs,
              actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
              actionButton(
                'Remove key',
                () => {
                  d.close();
                  ctx.perform(
                    'ai.key.remove',
                    { provider: entry.provider },
                    undefined,
                    `Removed saved ${cat.label} key(s) from your vault.`
                  );
                },
                ctx.isBusy,
                'button danger'
              )
            );
            add(
              d,
              el(
                'p',
                'muted',
                `OrbitDesk will delete your encrypted ${cat.label} key(s) from your vault. If a server default exists, it will fall back to that.`
              ),
              modalActs
            );
          },
          ctx.isBusy,
          'button danger compact',
          `Remove ${cat.label} API key`
        );
        removeBtn.disabled = isDemo;
        acts.append(removeBtn);
      }

      add(row, main, acts);
      list.append(row);
    });

    group.append(list);
    groupsWrap.append(group);
  };

  renderGroup('Saved in your vault', vaultEntries);
  renderGroup('Server default', serverEntries);
  if (unsetEntries.length) {
    const moreDetails = el('details', 'vault-add-details');
    const moreSummary = el('summary', 'vault-add-summary');
    add(
      moreSummary,
      icon('plus', 14),
      el('span', '', `Add provider key (${unsetEntries.length} more)`),
      icon('chevron', 13, 'vault-add-chevron')
    );
    const list = el('div', 'vault-list');
    unsetEntries.forEach(entry => {
      const cat = getCatalogEntry(entry.provider, ai);
      const row = el('div', 'vault-row');
      row.dataset.vaultProvider = entry.provider;
      const main = el('div', 'vault-row-main');
      add(main, el('span', 'vault-provider-name', cat.label), el('span', 'vault-row-meta', 'Not configured'));
      const addBtn = actionButton(
        'Add key',
        () => openApiKeyVaultDialog(ctx, entry.provider),
        ctx.isBusy,
        'button secondary compact',
        `Add key for ${cat.label}`
      );
      addBtn.disabled = isDemo;
      add(row, main, addBtn);
      list.append(row);
    });
    add(moreDetails, moreSummary, list);
    groupsWrap.append(moreDetails);
  }
  card.append(groupsWrap);

  return card;
}

export function buildAiUsageCard(ctx: AiUsageViewContext): HTMLElement {
  const s = ctx.state;
  const realUsage = getAiUsage(s);
  const isDemoPreview = s.app.mode === 'demo' && !realUsage;
  const usage = realUsage || (isDemoPreview ? getDemoPreviewUsage() : undefined);
  const card = el('section', 'panel ai-usage-card');
  card.id = 'ai-usage-card';

  if (!usage) {
    const head = el('div', 'ai-usage-head');
    const headLeft = el('div', 'ai-usage-head-left');
    const ringWrap = el('div', 'ai-usage-ring-wrap');
    add(ringWrap, createUsageRingSvg(0, 56, 4.5, false), el('span', 'ai-usage-ring-val', '—'));
    const headCopy = el('div', 'ai-usage-head-copy');
    add(
      headCopy,
      el('p', 'eyebrow', 'AI Usage & Spending Caps'),
      el('h2', '', 'Usage & Spending Caps'),
      el('p', 'xs muted', 'No usage telemetry recorded yet. Run the agent to populate token and spend counts.')
    );
    add(headLeft, ringWrap, headCopy);
    add(head, headLeft, badge('Pending', ''));
    add(card, head, el('p', 'xs subtle ai-usage-note', AI_USAGE_HONEST_NOTE));
    return card;
  }

  const dailyPct = clampedPct(usage.dailyRequestPct);
  const monthlyPct = clampedPct(usage.monthlyTokenPct);
  const ctxPct = clampedPct(usage.contextPct);
  const cur: AiCurrency = usage.currency === 'USD' ? 'USD' : 'INR';
  const fx = Number.isFinite(usage.inrPerUsd) && usage.inrPerUsd > 0 ? usage.inrPerUsd : 85;
  const weeklySpendUsd = Number.isFinite(usage.weeklySpendUsd) ? Math.max(0, usage.weeklySpendUsd) : 0;
  const weeklyCapEnabled = Boolean(usage.weeklyCapEnabled);
  const weeklyCapAmount = usage.weeklyCapAmount ?? usage.budget.weeklySpendCapAmount ?? null;
  const weeklyRemainingUsd = usage.weeklyRemainingUsd ?? null;
  const weeklyPct = weeklyCapEnabled ? clampedPct(usage.weeklySpendPct ?? 0) : 0;
  const weeklyCapReached = Boolean(usage.weeklyCapReached);
  const nextMilestoneUsd =
    Number.isFinite(usage.nextMilestoneUsd) && usage.nextMilestoneUsd > 0 ? usage.nextMilestoneUsd : 1;
  const heroPct = Math.max(dailyPct, monthlyPct, ctxPct, weeklyPct);
  const heroWarn = heroPct >= 85 || weeklyCapReached;
  const dailyRemaining = Math.max(0, usage.dailyRequestLimit - usage.requestsToday);
  const monthlyRemaining = Math.max(0, usage.monthlyTokenLimit - usage.tokensMonth);

  const head = el('div', 'ai-usage-head');
  const headLeft = el('div', 'ai-usage-head-left');
  const ringWrap = el('div', heroWarn ? 'ai-usage-ring-wrap is-warn' : 'ai-usage-ring-wrap');
  ringWrap.dataset.warn = heroWarn ? 'true' : 'false';
  add(ringWrap, createUsageRingSvg(heroPct, 56, 4.5, heroWarn), el('span', 'ai-usage-ring-val', formatPctLabel(heroPct)));

  const headCopy = el('div', 'ai-usage-head-copy');
  add(
    headCopy,
    el('p', 'eyebrow', 'AI Usage & Spending Caps'),
    el('h2', '', 'Usage & Soft Budgets'),
    el(
      'p',
      'xs muted ai-usage-active-meta',
      `${ctx.providerLabel(usage.activeProvider)} · ${usage.activeModel} · ${tierLabel(usage.activeTier)} · ${usage.dateKey}`
    )
  );
  add(headLeft, ringWrap, headCopy);

  const headBadges = el('div', 'ai-usage-head-badges');
  if (isDemoPreview) {
    headBadges.append(badge('DEMO', 'amber'));
  }
  add(
    headBadges,
    badge(
      isDemoPreview
        ? 'Sample preview'
        : weeklyCapReached
          ? 'Weekly cap reached'
          : heroWarn
            ? 'Near soft limit'
            : 'Within budget',
      isDemoPreview ? '' : heroWarn ? 'coral' : 'teal'
    ),
    badge(`Month ${usage.monthKey}`, '')
  );
  add(head, headLeft, headBadges);

  // Weekly Paid API Spending Cap section
  const weeklyBox = el('div', `weekly-spend-section ${weeklyCapReached ? 'is-capped' : ''}`.trim());
  weeklyBox.id = 'weekly-spend-section';
  const weeklyHead = el('div', 'weekly-spend-head');
  const weeklyGaugePct = weeklyCapEnabled
    ? weeklyPct
    : clampedPct((weeklySpendUsd / Math.max(1, nextMilestoneUsd)) * 100);
  const weeklyWarn = weeklyCapReached || (weeklyCapEnabled && weeklyPct >= 85);
  const weeklyRingWrap = el('div', weeklyWarn ? 'weekly-ring-wrap is-warn' : 'weekly-ring-wrap');
  add(
    weeklyRingWrap,
    createUsageRingSvg(weeklyGaugePct, 52, 4.2, weeklyWarn),
    el('span', 'weekly-ring-val', weeklyCapEnabled ? formatPctLabel(weeklyPct) : formatSpendAmount(weeklySpendUsd, cur, fx))
  );

  const weeklyCopy = el('div', 'weekly-spend-copy');
  const weeklyTitleRow = el('div', 'weekly-spend-title-row');
  add(
    weeklyTitleRow,
    el('p', 'eyebrow', `Weekly Paid API Spend · ${usage.weekKey || 'This week'}`),
    badge(
      weeklyCapReached
        ? 'Hard stop active'
        : weeklyCapEnabled
          ? 'Hard cap enabled'
          : 'Track spend only',
      weeklyCapReached ? 'coral' : weeklyCapEnabled ? 'teal' : ''
    )
  );
  const spentText = formatSpendAmount(weeklySpendUsd, cur, fx);
  const capText = weeklyCapEnabled && weeklyCapAmount !== null ? formatCapAmount(weeklyCapAmount, cur) : 'No cap';
  const remainingText =
    weeklyCapEnabled && weeklyRemainingUsd !== null
      ? formatSpendAmount(weeklyRemainingUsd, cur, fx)
      : 'Uncapped';

  const weeklyStats = el('div', 'weekly-spend-stats');
  const mkWStat = (lbl: string, val: string, warnTone = false) => {
    const cell = el('div', 'weekly-stat');
    add(
      cell,
      el('span', 'usage-stat-label', lbl),
      el('span', warnTone ? 'weekly-stat-val is-warn' : 'weekly-stat-val', val)
    );
    return cell;
  };
  add(
    weeklyStats,
    mkWStat('Spent this week', spentText, weeklyWarn),
    mkWStat(weeklyCapEnabled ? 'Weekly cap' : 'Mode', capText),
    mkWStat(
      weeklyCapEnabled ? 'Remaining' : 'Next milestone',
      weeklyCapEnabled ? remainingText : formatMilestoneText(nextMilestoneUsd, cur, fx),
      weeklyCapReached
    )
  );
  add(weeklyCopy, weeklyTitleRow, weeklyStats);
  add(weeklyHead, weeklyRingWrap, weeklyCopy);

  const weeklyBarLabel = weeklyCapEnabled ? 'Weekly paid spending cap' : 'Progress to next milestone alert';
  const weeklyBarValue =
    weeklyCapEnabled && weeklyCapAmount !== null
      ? `${spentText} / ${capText} · ${remainingText} remaining`
      : `${spentText} spent · Next alert at ${formatMilestoneText(nextMilestoneUsd, cur, fx)}`;
  const weeklyBar = buildUsageBar(weeklyBarLabel, weeklyBarValue, weeklyGaugePct, 'weekly-spend');

  const weeklyMeta = el('div', 'weekly-spend-meta');
  const milestoneInfo = el(
    'p',
    'xs muted weekly-milestone-line',
    `Next milestone alert: ${formatMilestoneText(nextMilestoneUsd, cur, fx)} · Ladder: $1 → $2 → $5 → $10 → $20 → $50 → $100 → +$100`
  );
  const resetRow = el('div', 'weekly-reset-row');
  const resetLabel = el('span', 'xs subtle', usage.weekResetLabel || 'Auto-resets Monday 00:00');
  const resetWeekBtn = actionButton(
    'Mark week cleared · Reset to $0',
    () => ctx.perform('ai.usage.week.reset', {}, undefined, 'Weekly paid spend counter reset to $0.'),
    ctx.isBusy,
    'button secondary compact',
    'Mark week cleared and reset weekly spend to zero'
  );
  resetWeekBtn.dataset.testid = 'reset-weekly-spend-btn';
  resetWeekBtn.disabled = s.app.mode === 'demo';
  add(resetRow, resetLabel, resetWeekBtn);
  add(weeklyMeta, milestoneInfo, resetRow);
  add(weeklyBox, weeklyHead, weeklyBar, weeklyMeta);

  const meters = el('div', 'ai-usage-meters');
  add(
    meters,
    buildUsageBar(
      'Daily requests',
      `${formatCount(usage.requestsToday)} / ${formatCount(usage.dailyRequestLimit)} · ${formatCount(dailyRemaining)} remaining`,
      dailyPct,
      'daily-requests'
    ),
    buildUsageBar(
      'Monthly tokens',
      `${formatCount(usage.tokensMonth)} / ${formatCount(usage.monthlyTokenLimit)} · ${formatCount(monthlyRemaining)} remaining`,
      monthlyPct,
      'monthly-tokens'
    ),
    buildUsageBar(
      'Last turn context',
      `${formatCount(usage.lastPromptTokens)} + ${formatCount(usage.lastCompletionTokens)} / ${formatCount(usage.contextWindowLimit)} tok (${formatPctLabel(ctxPct)})`,
      ctxPct,
      'context'
    )
  );

  // Per-provider/model breakdown
  const breakdown = el('div', 'ai-usage-breakdown');
  breakdown.append(el('p', 'eyebrow', 'Breakdown by provider & model'));
  const rows = Array.isArray(usage.providers) ? usage.providers : [];
  if (!rows.length) {
    breakdown.append(el('p', 'xs muted', `No provider requests recorded yet for ${usage.monthKey}.`));
  } else {
    const list = el('div', 'usage-breakdown-list');
    rows.forEach(r => {
      const hasRateErrors = r.errors429Today > 0 || r.errors503Today > 0;
      const item = el('div', 'usage-breakdown-row');
      const top = el('div', 'usage-breakdown-top');
      const titleGroup = el('div', 'usage-breakdown-title');
      add(
        titleGroup,
        el('span', 'usage-provider-name', `${ctx.providerLabel(r.provider)} · ${r.model}`),
        badge(tierLabel(r.tier), '')
      );
      if (hasRateErrors) {
        titleGroup.append(badge(`429: ${formatCount(r.errors429Today)} · 503: ${formatCount(r.errors503Today)}`, 'coral'));
      }
      add(top, titleGroup);

      const stats = el('div', 'usage-provider-stats');
      const mkStat = (labelText: string, valText: string) => {
        const cell = el('div', 'usage-stat');
        add(cell, el('span', 'usage-stat-label', labelText), el('span', 'usage-stat-value', valText));
        return cell;
      };
      add(
        stats,
        mkStat('Today', `${formatCount(r.requestsToday)} req · ${formatTokensCompact(r.tokensToday)} tok`),
        mkStat('Month', `${formatCount(r.requestsMonth)} req · ${formatTokensCompact(r.tokensMonth)} tok`),
        mkStat(
          'Tokens (month)',
          `${formatCount(r.promptTokensMonth)} in · ${formatCount(r.completionTokensMonth)} out · ${formatCount(r.thoughtsTokensMonth)} thought`
        ),
        mkStat('Errors today', `429: ${formatCount(r.errors429Today)} · 503: ${formatCount(r.errors503Today)}`)
      );
      add(item, top, stats);
      list.append(item);
    });
    breakdown.append(list);
  }

  // Editable Weekly Spending Cap & Soft Budget form wired to RPC ai.usage.budget.save
  const budgetSection = el('div', 'ai-usage-budget');
  budgetSection.append(el('p', 'eyebrow', 'Weekly Spending Cap & Soft Budget Limits'));
  const budgetForm = el('form', 'form-stack');
  budgetForm.noValidate = true;

  const currencySel = select(
    'Spending currency',
    [
      { value: 'INR', text: 'INR (₹ · min ₹100)' },
      { value: 'USD', text: 'USD ($ · min $1)' },
    ],
    cur
  );
  currencySel.input.name = 'currency';
  currencySel.input.setAttribute('aria-label', 'Spending currency');

  const fxInput = field('FX rate (₹ per $1 USD)', 'number', String(fx), false, '85');
  fxInput.input.min = '10';
  fxInput.input.max = '500';
  fxInput.input.step = '0.5';
  fxInput.input.name = 'inrPerUsd';

  const capEnabledToggle = toggleCard(
    'Enable weekly spending cap (hard stop at 100%)',
    'When off, OrbitDesk tracks paid spend and milestone alerts only (no cap). Free-tier runs are never blocked.',
    weeklyCapEnabled
  );
  capEnabledToggle.input.name = 'weeklySpendCapEnabled';

  const capAmountInput = field(
    'Weekly spending cap',
    'number',
    weeklyCapAmount !== null && weeklyCapAmount !== undefined ? String(weeklyCapAmount) : '',
    false,
    cur === 'INR' ? 'e.g. 200 (min ₹100)' : 'e.g. 5 (min $1)'
  );
  capAmountInput.input.name = 'weeklySpendCapAmount';
  capAmountInput.input.step = 'any';

  const syncSpendInputs = () => {
    const chosenCur = currencySel.input.value as AiCurrency;
    capAmountInput.input.placeholder = chosenCur === 'INR' ? 'e.g. 200 (min ₹100)' : 'e.g. 5 (min $1)';
    capAmountInput.input.min = chosenCur === 'INR' ? '100' : '1';
    fxInput.wrap.hidden = chosenCur !== 'INR';
    capAmountInput.wrap.hidden = !capEnabledToggle.input.checked;
  };
  currencySel.input.addEventListener('change', syncSpendInputs);
  capEnabledToggle.input.addEventListener('change', syncSpendInputs);
  syncSpendInputs();

  const spendGrid = el('div', 'ai-usage-spend-grid');
  add(spendGrid, currencySel.wrap, fxInput.wrap, capAmountInput.wrap);

  const budgetGrid = el('div', 'ai-usage-budget-grid');

  const dailyInput = field('Daily request limit', 'number', String(usage.budget.dailyRequestLimit), true);
  dailyInput.input.min = '1';
  dailyInput.input.max = '100000';
  dailyInput.input.step = '1';
  dailyInput.input.name = 'dailyRequestLimit';

  const monthlyInput = field('Monthly token limit', 'number', String(usage.budget.monthlyTokenLimit), true);
  monthlyInput.input.min = '1000';
  monthlyInput.input.max = '1000000000';
  monthlyInput.input.step = '1000';
  monthlyInput.input.name = 'monthlyTokenLimit';

  const contextInput = field(
    'Context window override (optional)',
    'number',
    usage.budget.contextWindowOverride ? String(usage.budget.contextWindowOverride) : '',
    false,
    `Auto (${formatCount(usage.contextWindowLimit)})`
  );
  contextInput.input.min = '1000';
  contextInput.input.max = '10000000';
  contextInput.input.step = '1000';
  contextInput.input.name = 'contextWindowOverride';

  add(budgetGrid, dailyInput.wrap, monthlyInput.wrap, contextInput.wrap);

  const budgetError = createModalErrorSlot();
  const budgetStatus = el('p', 'xs usage-budget-status');
  budgetStatus.setAttribute('role', 'status');
  budgetStatus.hidden = true;

  [
    currencySel.input,
    fxInput.input,
    capEnabledToggle.input,
    capAmountInput.input,
    dailyInput.input,
    monthlyInput.input,
    contextInput.input,
  ].forEach(ctrl => {
    ctrl.addEventListener('input', () => {
      budgetError.clear();
      budgetStatus.hidden = true;
    });
    ctrl.addEventListener('change', () => {
      budgetError.clear();
      budgetStatus.hidden = true;
    });
  });

  const parseIntInRange = (raw: string, min: number, max: number): number | null => {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
  };

  const budgetActions = el('div', 'form-actions');
  const saveBudgetBtn = formSubmitWithBusy(
    budgetForm,
    'Save budget',
    () => {
      budgetError.clear();
      budgetStatus.hidden = true;

      const dailyVal = parseIntInRange(dailyInput.input.value, 1, 100_000);
      if (dailyVal === null) {
        budgetError.show('Enter a whole number of 1 or more (up to 100,000) for Daily request limit.');
        return;
      }
      const monthlyVal = parseIntInRange(monthlyInput.input.value, 1_000, 1_000_000_000);
      if (monthlyVal === null) {
        budgetError.show('Monthly token limit must be a whole number between 1,000 and 1,000,000,000.');
        return;
      }
      const overrideRaw = contextInput.input.value.trim();
      let overrideVal: number | null = null;
      if (overrideRaw !== '') {
        const parsedOverride = parseIntInRange(overrideRaw, 1_000, 10_000_000);
        if (parsedOverride === null) {
          budgetError.show('Context window override must be between 1,000 and 10,000,000 or left blank.');
          return;
        }
        overrideVal = parsedOverride;
      }

      const chosenCurrency = (currencySel.input.value === 'USD' ? 'USD' : 'INR') as AiCurrency;
      const fxParsed = Number(fxInput.input.value.trim() || String(fx));
      if (!Number.isFinite(fxParsed) || fxParsed < 10 || fxParsed > 500) {
        budgetError.show('FX rate must be between 10 and 500 ₹ per $1 USD.');
        return;
      }

      const capEnabled = capEnabledToggle.input.checked;
      let capVal: number | undefined;
      if (capEnabled) {
        const rawCap = capAmountInput.input.value.trim();
        const parsedCap = Number(rawCap);
        if (!rawCap || !Number.isFinite(parsedCap) || parsedCap <= 0) {
          budgetError.show(
            chosenCurrency === 'INR'
              ? 'Enter a positive weekly spending cap (minimum ₹100).'
              : 'Enter a positive weekly spending cap (minimum $1).'
          );
          return;
        }
        if (chosenCurrency === 'INR' && parsedCap < 100) {
          budgetError.show('Minimum weekly spending cap is ₹100 for INR.');
          return;
        }
        if (chosenCurrency === 'USD' && parsedCap < 1) {
          budgetError.show('Minimum weekly spending cap is $1 for USD.');
          return;
        }
        if (parsedCap > 10_000_000) {
          budgetError.show('Weekly spending cap cannot exceed 10,000,000.');
          return;
        }
        capVal = parsedCap;
      }

      const budgetPayload: Record<string, unknown> = {
        dailyRequestLimit: dailyVal,
        monthlyTokenLimit: monthlyVal,
        contextWindowOverride: overrideVal,
        currency: chosenCurrency,
        inrPerUsd: fxParsed,
        weeklySpendCapEnabled: capEnabled,
        ...(capEnabled && capVal !== undefined ? { weeklySpendCapAmount: capVal } : {}),
      };

      ctx.perform(
        'ai.usage.budget.save',
        budgetPayload,
        () => {
          budgetStatus.textContent = 'Budget limits saved.';
          budgetStatus.hidden = false;
        },
        'Soft AI usage budget saved.',
        true,
        errMsg => budgetError.show(errMsg)
      );
    },
    ctx.isBusy,
    'button primary'
  );
  saveBudgetBtn.disabled = s.app.mode === 'demo';
  budgetActions.append(saveBudgetBtn);

  add(budgetForm, capEnabledToggle.wrap, spendGrid, budgetGrid, budgetError.box, budgetStatus, budgetActions);
  budgetSection.append(budgetForm);

  const noteText = usage.note && usage.note.trim() ? usage.note.trim() : AI_USAGE_HONEST_NOTE;
  const noteEl = el('p', 'xs subtle ai-usage-note', noteText);

  add(card, head, weeklyBox, meters, breakdown, budgetSection, noteEl);
  return card;
}
