// Personal Memory & Recall Inspector panel for Settings -> Memory.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function.
// Reuses src/shared/memory.ts formatting helpers so MEMORY.md preview matches prompt injection.

import type { MemoryFact, MemoryProfile, UiState } from '../../shared/contracts.js';
import {
  exportAllMemoryMarkdown,
  formatMemoryProfileMarkdown,
  MAX_FACT_CHARS,
  MAX_PROFILE_CHARS,
} from '../../shared/memory.js';
import type { AppStore } from '../app/app-state.js';
import {
  type PerformFn,
  actionButton,
  add,
  area,
  badge,
  el,
  field,
  formSubmitWithBusy,
  toggleCard,
} from '../components/dom-helpers.js';
import { icon } from '../icons.js';

export interface MemoryPanelContext {
  store: AppStore;
  state: UiState;
  isBusy: () => boolean;
  perform: PerformFn;
  onRerender: () => void;
  accountName: (id: string) => string;
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = el('a', '') as HTMLAnchorElement;
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function factSourceLabel(source: MemoryFact['source']): string {
  if (source === 'draft_edit') return 'Draft edit';
  if (source === 'chat') return 'Chat';
  return 'Manual';
}

function factSourceTone(source: MemoryFact['source']): 'teal' | 'amber' | '' {
  if (source === 'draft_edit') return 'teal';
  if (source === 'chat') return 'amber';
  return '';
}

function formatShortDate(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(dt);
}

function emptyProfile(scope: string, label: string): MemoryProfile {
  return {
    scope,
    label,
    identity: '',
    writingVoice: '',
    keyPeople: [],
    activeProjects: [],
    preferences: [],
    notes: '',
    source: 'manual',
    updatedAt: '',
  };
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
}

function computeDraftProfile(
  scope: string,
  label: string,
  inputs: {
    identity: string;
    writingVoice: string;
    keyPeople: string;
    activeProjects: string;
    preferences: string;
    notes: string;
  }
): MemoryProfile {
  return {
    scope,
    label,
    identity: inputs.identity.trim(),
    writingVoice: inputs.writingVoice.trim(),
    keyPeople: splitLines(inputs.keyPeople),
    activeProjects: splitLines(inputs.activeProjects),
    preferences: splitLines(inputs.preferences),
    notes: inputs.notes.trim(),
    source: 'manual',
    updatedAt: new Date().toISOString(),
  };
}

function openClearAllMemoryDialog(onConfirm: () => void): void {
  const dialog = el('dialog', 'modal') as HTMLDialogElement;
  dialog.setAttribute('aria-labelledby', 'clear-memory-title');
  const title = el('h2', 'modal-title', 'Clear all personal memory?');
  title.id = 'clear-memory-title';
  const desc = el(
    'p',
    'muted sm',
    'This permanently removes every living profile (Global and per-account) and every recalled fact from your workspace. Connected accounts, emails, tasks, and drafts are unaffected.'
  );
  const actions = el('div', 'modal-actions');
  const cancelBtn = el('button', 'button secondary', 'Cancel') as HTMLButtonElement;
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => dialog.close());
  const confirmBtn = el('button', 'button danger', 'Clear all memory') as HTMLButtonElement;
  confirmBtn.type = 'button';
  confirmBtn.dataset.testid = 'memory-clear-all-confirm';
  confirmBtn.addEventListener('click', () => {
    dialog.close();
    onConfirm();
  });
  dialog.addEventListener('click', e => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => dialog.remove());
  add(actions, cancelBtn, confirmBtn);
  add(dialog, title, desc, actions);
  document.body.append(dialog);
  dialog.showModal();
}

export function renderMemoryPanel(host: HTMLElement, ctx: MemoryPanelContext): void {
  const { store, state: s } = ctx;
  const memory = s.memory ?? {
    enabled: s.settings.memoryEnabled !== false,
    profiles: [],
    facts: [],
  };

  const btn = (
    text: string,
    action: () => unknown,
    cls = 'button',
    aria?: string,
    allowWhileBusy = false
  ) => actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);

  // Resolve valid active scope (Global or any connected account)
  const validScopes: { id: string; label: string; email?: string }[] = [
    { id: 'global', label: 'Global' },
    ...s.accounts.map(a => ({ id: a.id, label: a.label || a.email, email: a.email })),
  ];
  let activeScope = store.settings.memoryScope || 'global';
  if (!validScopes.some(sc => sc.id === activeScope)) {
    activeScope = 'global';
    store.setMemoryScope('global');
  }
  const activeScopeMeta = validScopes.find(sc => sc.id === activeScope) ?? validScopes[0];
  const savedProfile =
    memory.profiles.find(p => p.scope === activeScope) ??
    emptyProfile(activeScope, activeScopeMeta.label);
  const scopedFacts = memory.facts.filter(f => f.scope === activeScope);

  // 1) Overview & Controls Card
  const headCard = el('section', 'panel memory-head-card');
  const headTop = el('div', 'ai-card-head');
  const headLeft = el('div', 'ai-card-head-left');
  const tile = el('div', 'agent-hero-tile', '');
  tile.append(icon('spark', 18));
  const titleWrap = el('div', '');
  add(
    titleWrap,
    el('p', 'eyebrow', 'Personal Memory & Recall'),
    el('h2', 'panel-title', 'Teach WorkEnvoy your voice')
  );
  add(headLeft, tile, titleWrap);
  const statusPill = badge(memory.enabled ? 'Active' : 'Paused', memory.enabled ? 'teal' : 'amber');
  statusPill.dataset.testid = 'memory-status-badge';
  add(headTop, headLeft, statusPill);

  const headDesc = el(
    'p',
    'muted sm',
    'Per-account living profiles and recalled facts personalize replies without re-explaining your style. Memory only learns from your own chat instructions and draft edits — never from untrusted inbound emails or Classroom items.'
  );

  const enabledToggle = toggleCard(
    'Enable personal memory & cross-chat recall',
    memory.enabled
      ? 'Relevant profile sections and up to 5 recalled facts are applied per chat based on selected accounts.'
      : 'Memory is paused. Saved profiles and facts are kept safely, and nothing new is learned or injected.',
    memory.enabled
  );
  enabledToggle.input.dataset.testid = 'memory-enabled-toggle';
  enabledToggle.input.addEventListener('change', () => {
    const next = enabledToggle.input.checked;
    void ctx.perform(
      'memory.toggle',
      { enabled: next },
      undefined,
      next ? 'Personal memory enabled.' : 'Personal memory paused.'
    );
  });

  const headActions = el('div', 'form-actions memory-head-actions');
  const exportMdBtn = btn(
    '',
    () => {
      const md = exportAllMemoryMarkdown(memory.profiles, memory.facts);
      downloadTextFile('MEMORY.md', md, 'text/markdown;charset=utf-8');
    },
    'button secondary compact',
    'Export MEMORY.md',
    true
  );
  exportMdBtn.dataset.testid = 'memory-export-md';
  add(exportMdBtn, icon('download', 14), el('span', '', 'Export MEMORY.md'));

  const exportJsonBtn = btn(
    '',
    () => {
      const json = JSON.stringify(memory, null, 2);
      downloadTextFile('workenvoy-memory.json', json, 'application/json;charset=utf-8');
    },
    'button secondary compact',
    'Export JSON',
    true
  );
  exportJsonBtn.dataset.testid = 'memory-export-json';
  add(exportJsonBtn, icon('download', 14), el('span', '', 'Export JSON'));

  const clearAllBtn = btn(
    '',
    () => {
      openClearAllMemoryDialog(() => {
        void ctx.perform('memory.clear_all', { confirm: true }, undefined, 'Cleared all personal memory.');
      });
    },
    'button ghost-danger compact',
    'Clear all memory',
    false
  );
  clearAllBtn.dataset.testid = 'memory-clear-all';
  add(clearAllBtn, icon('trash', 14), el('span', '', 'Clear all'));

  add(headActions, exportMdBtn, exportJsonBtn, clearAllBtn);
  add(headCard, headTop, headDesc, enabledToggle.wrap, headActions);
  host.append(headCard);

  // 2) Scope Selector Pill Bar (Global + each connected account)
  const scopeBar = el('div', 'memory-scope-bar');
  scopeBar.setAttribute('role', 'tablist');
  scopeBar.setAttribute('aria-label', 'Memory scope');
  scopeBar.dataset.testid = 'memory-scope-bar';
  validScopes.forEach((sc, idx) => {
    const isActive = sc.id === activeScope;
    const factCount = memory.facts.filter(f => f.scope === sc.id).length;
    const pill = btn(
      factCount > 0 ? `${sc.label} (${factCount})` : sc.label,
      () => {
        store.setMemoryScope(sc.id);
        ctx.onRerender();
      },
      `memory-scope-pill ${isActive ? 'active' : ''}`,
      sc.label,
      true
    );
    pill.id = `memory-scope-${idx}`;
    pill.dataset.scope = sc.id;
    pill.setAttribute('role', 'tab');
    pill.setAttribute('aria-selected', String(isActive));
    pill.tabIndex = isActive ? 0 : -1;
    pill.addEventListener('keydown', e => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % validScopes.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + validScopes.length) % validScopes.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = validScopes.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        store.setMemoryScope(validScopes[nextIdx].id);
        ctx.onRerender();
        queueMicrotask(() => {
          document.getElementById(`memory-scope-${nextIdx}`)?.focus();
        });
      }
    });
    scopeBar.append(pill);
  });
  host.append(scopeBar);

  // 3) Tier 1 — Living Profile Form
  const profileCard = el('section', 'panel memory-profile-card');
  const profileHead = el('div', 'panel-head');
  const profileTitleWrap = el('div', '');
  add(
    profileTitleWrap,
    el('h3', 'panel-title', activeScope === 'global' ? 'Global Living Profile' : `${activeScopeMeta.label} Profile`),
    el(
      'p',
      'xs muted',
      activeScope === 'global'
        ? 'Applied to every chat unless overridden by an account-specific voice.'
        : 'Applied only when this account is enabled in a chat.'
    )
  );
  const budgetPill = el('span', 'memory-budget', `0 / ${MAX_PROFILE_CHARS.toLocaleString()} chars`);
  budgetPill.dataset.testid = 'memory-profile-budget';
  add(profileHead, profileTitleWrap, budgetPill);

  let learnVoiceRow: HTMLElement | null = null;
  if (activeScope !== 'global') {
    const activeAccount = s.accounts.find(a => a.id === activeScope);
    const isZoho = activeAccount?.provider === 'zoho';
    const isMicrosoft = activeAccount?.provider === 'microsoft';
    const isNonGmail = isZoho || isMicrosoft;
    const hasMailRead = Boolean(activeAccount?.capabilities.includes('mail.read'));
    const canLearnVoice = Boolean(
      activeAccount &&
      activeAccount.status !== 'disconnected' &&
      !activeAccount.paused &&
      !isNonGmail &&
      hasMailRead
    );
    const learnVoiceBtn = btn(
      '',
      () => {
        void ctx.perform(
          'memory.voice.learn',
          { scope: activeScope },
          undefined,
          'Analyzed recent Sent emails and updated your writing voice.'
        );
      },
      'button secondary compact memory-learn-voice-btn',
      undefined,
      false
    );
    learnVoiceBtn.dataset.testid = 'memory-learn-voice';
    learnVoiceBtn.disabled = !canLearnVoice;
    if (!canLearnVoice) {
      learnVoiceBtn.title = isNonGmail
        ? '1-click Sent mail analysis currently supports Gmail accounts.'
        : !hasMailRead
          ? 'Grant mail.read permission to analyze Sent emails.'
          : 'Connect and resume this account to analyze Sent emails.';
    }
    add(learnVoiceBtn, icon('spark', 14), el('span', '', 'Learn from last 5 Sent emails'));
    learnVoiceRow = el('div', 'memory-learn-voice-row');
    add(
      learnVoiceRow,
      learnVoiceBtn,
      el(
        'span',
        'xs muted',
        isZoho
          ? 'Zoho voice profiles can be edited directly below.'
          : isMicrosoft
            ? 'Outlook voice profiles can be edited directly below.'
            : 'Reads only your own authored Sent text (strips quoted replies) in 1 lightweight call.'
      )
    );
  }

  const form = el('form', 'form-stack');
  const identityField = field(
    'Role / Identity',
    'text',
    savedProfile.identity,
    false,
    'e.g. ECE undergrad at BMU, building WorkEnvoy'
  );
  identityField.input.maxLength = 360;
  identityField.input.dataset.testid = 'memory-identity-input';

  const voiceField = area(
    'Writing voice & sign-off',
    savedProfile.writingVoice,
    2,
    'e.g. Polite and concise. Start with "Hi <Name>," and sign off with "Best regards,"'
  );
  voiceField.input.maxLength = 360;
  voiceField.input.dataset.testid = 'memory-voice-input';

  const twoCol = el('div', 'ai-fields-grid');
  const peopleField = area(
    'Key people (one per line)',
    savedProfile.keyPeople.join('\n'),
    3,
    'Prof. Rao (Circuits advisor)\nAlex (project lead)'
  );
  const projectsField = area(
    'Active projects (one per line)',
    savedProfile.activeProjects.join('\n'),
    3,
    'WorkEnvoy v4.7\nCircuits lab report'
  );
  add(twoCol, peopleField.wrap, projectsField.wrap);

  const prefsField = area(
    'Hard preferences (one per line)',
    savedProfile.preferences.join('\n'),
    3,
    'Lead with bottom-line summary\nKeep emails under 5 sentences'
  );

  const notesField = area(
    'Additional notes',
    savedProfile.notes,
    2,
    'Any extra context the assistant should always keep in mind.'
  );
  notesField.input.maxLength = 600;

  const previewDetails = el('details', 'memory-md-details');
  const previewSummary = el('summary', 'memory-md-summary', 'MEMORY.md Preview');
  previewSummary.dataset.testid = 'memory-md-preview-summary';
  const previewPre = el('pre', 'memory-md-preview');
  previewPre.dataset.testid = 'memory-md-preview';
  add(previewDetails, previewSummary, previewPre);

  const syncPreviewAndBudget = () => {
    const draft = computeDraftProfile(activeScope, activeScopeMeta.label, {
      identity: identityField.input.value,
      writingVoice: voiceField.input.value,
      keyPeople: peopleField.input.value,
      activeProjects: projectsField.input.value,
      preferences: prefsField.input.value,
      notes: notesField.input.value,
    });
    const md = formatMemoryProfileMarkdown(draft);
    previewPre.textContent = md;
    const len = md.length;
    budgetPill.textContent = `${len.toLocaleString()} / ${MAX_PROFILE_CHARS.toLocaleString()} chars`;
    budgetPill.classList.toggle('is-warn', len >= Math.floor(MAX_PROFILE_CHARS * 0.85) && len <= MAX_PROFILE_CHARS);
    budgetPill.classList.toggle('is-over', len > MAX_PROFILE_CHARS);
  };
  [
    identityField.input,
    voiceField.input,
    peopleField.input,
    projectsField.input,
    prefsField.input,
    notesField.input,
  ].forEach(inp => inp.addEventListener('input', syncPreviewAndBudget));
  syncPreviewAndBudget();

  const profileActions = el('div', 'form-actions');
  const saveBtn = formSubmitWithBusy(
    form,
    'Save Profile',
    () => {
        void ctx.perform(
          'memory.profile.save',
          {
            scope: activeScope,
            label: activeScopeMeta.label,
            identity: identityField.input.value,
            writingVoice: voiceField.input.value,
            keyPeople: splitLines(peopleField.input.value),
            activeProjects: splitLines(projectsField.input.value),
            preferences: splitLines(prefsField.input.value),
            notes: notesField.input.value,
          },
          undefined,
          `Saved ${activeScopeMeta.label} memory profile.`
        );
    },
    ctx.isBusy,
    'button primary'
  );
  saveBtn.dataset.testid = 'memory-profile-save';

  const resetScopeBtn = btn(
    'Reset Scope',
    () => {
      void ctx.perform(
        'memory.profile.clear',
        { scope: activeScope },
        undefined,
        `Reset ${activeScopeMeta.label} memory profile.`
      );
    },
    'button secondary',
    `Reset Scope (${activeScopeMeta.label})`,
    false
  );
  resetScopeBtn.dataset.testid = 'memory-profile-reset';

  add(profileActions, saveBtn, resetScopeBtn);
  add(form, identityField.wrap, voiceField.wrap, twoCol, prefsField.wrap, notesField.wrap, previewDetails, profileActions);
  if (learnVoiceRow) {
    add(profileCard, profileHead, learnVoiceRow, form);
  } else {
    add(profileCard, profileHead, form);
  }
  host.append(profileCard);

  // 4) Tier 2 — Recalled Facts Ledger
  const factsCard = el('section', 'panel memory-facts-card');
  const factsHead = el('div', 'panel-head');
  const factsTitleWrap = el('div', '');
  add(
    factsTitleWrap,
    el('h3', 'panel-title', `Recalled Facts · ${activeScopeMeta.label}`),
    el('p', 'xs muted', 'Timestamped 1-line facts retrieved dynamically when relevant to a conversation.')
  );
  add(factsHead, factsTitleWrap, badge(`${scopedFacts.length}`, scopedFacts.length ? 'teal' : ''));

  const addFactForm = el('form', 'memory-fact-add-form');
  const factInput = field('New fact', 'text', '', true, 'e.g. Never schedule meetings before 10 AM');
  factInput.input.maxLength = MAX_FACT_CHARS;
  factInput.input.dataset.testid = 'memory-fact-input';
  const tagsInput = field('Tags (comma-separated)', 'text', '', false, 'schedule, preference');
  tagsInput.input.dataset.testid = 'memory-fact-tags';
  const addFactBtn = formSubmitWithBusy(
    addFactForm,
    'Add fact',
    () => {
      const factText = factInput.input.value.trim();
      if (!factText) return;
      const tags = tagsInput.input.value
        .split(',')
        .map(t => t.trim())
        .filter(Boolean);
      void ctx.perform(
        'memory.fact.add',
        { scope: activeScope, fact: factText, tags },
        () => {
          factInput.input.value = '';
          tagsInput.input.value = '';
        },
        'Added memory fact.'
      );
    },
    ctx.isBusy,
    'button primary compact'
  );
  addFactBtn.dataset.testid = 'memory-fact-add-btn';
  add(addFactForm, factInput.wrap, tagsInput.wrap, addFactBtn);

  const factsList = el('div', 'memory-facts-list');
  factsList.dataset.testid = 'memory-facts-list';
  if (scopedFacts.length === 0) {
    factsList.append(
      el('p', 'xs muted memory-facts-empty', `No recalled facts saved for ${activeScopeMeta.label} yet.`)
    );
  } else {
    for (const fact of scopedFacts) {
      const row = el('div', 'memory-fact-row');
      row.dataset.factId = fact.id;
      const body = el('div', 'memory-fact-body');
      body.append(el('p', 'sm memory-fact-text', fact.fact));
      const meta = el('div', 'memory-fact-meta');
      meta.append(badge(factSourceLabel(fact.source), factSourceTone(fact.source)));
      for (const tag of fact.tags) {
        meta.append(el('span', 'memory-tag', `#${tag}`));
      }
      const dateText = formatShortDate(fact.updatedAt);
      if (dateText) meta.append(el('span', 'xs subtle', dateText));
      body.append(meta);

      const delBtn = btn(
        'Delete',
        () => {
          void ctx.perform('memory.fact.delete', { id: fact.id }, undefined, 'Deleted memory fact.');
        },
        'button ghost-danger compact memory-fact-del',
        `Delete fact: ${fact.fact.slice(0, 40)}`,
        false
      );
      delBtn.dataset.testid = 'memory-fact-delete';
      add(row, body, delBtn);
      factsList.append(row);
    }
  }

  add(factsCard, factsHead, addFactForm, factsList);
  host.append(factsCard);
}
