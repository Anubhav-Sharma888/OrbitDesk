import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { UiState } from '../../src/shared/contracts.js';
import { PENDING_NEW_CHAT_KEY, createAppStore } from '../../src/ui/app/app-state.js';
import {
  formatUiErrorRecovery,
  isUiError,
  normalizeUiError,
  type UiError,
} from '../../src/ui/app/ui-error.js';
import {
  formatToolProgressStep,
  normalizeStreamTrace,
  toAgentStreamStep,
} from '../../src/ui/services/agent-stream.js';
import { collectPendingAttentionSummary } from '../../src/ui/views/approval-controller.js';

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function makeMinimalUiState(): UiState {
  const now = '2026-04-10T10:00:00.000Z';
  return {
    app: {
      mode: 'live',
      owner: 'student@example.edu',
      storageReady: true,
      aiConfigured: true,
      setupRequired: [],
    },
    settings: {
      timeZone: 'Asia/Kolkata',
      automationEnabled: false,
      aiEnabled: true,
      aiConsent: true,
      accountDefaults: {},
      retentionDays: 90,
    },
    accounts: [
      {
        id: 'acct-ok',
        email: 'student@example.edu',
        label: 'Primary',
        status: 'active',
        capabilities: ['mail.read', 'mail.send'],
        paused: false,
      },
      {
        id: 'acct-warn',
        email: 'lab@example.edu',
        label: 'Lab',
        status: 'reconnect',
        capabilities: ['mail.read'],
        paused: false,
        error: 'OAuth refresh token expired.',
      },
    ],
    calendars: [],
    tasks: [],
    conversations: [{ id: 'conv-1', title: 'Inbox check', version: 1, createdAt: now, updatedAt: now }],
    messages: [
      {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        text: 'Prepared your calendar update.',
        version: 1,
        createdAt: now,
        pendingActions: [
          {
            kind: 'confirm_agent_action',
            id: 'act-pending',
            tool: 'calendar_upsert_event_live',
            title: 'Save study block',
            summary: 'Add 1-hour review block tomorrow',
            args: { summary: 'Review' },
            status: 'pending',
          },
          {
            kind: 'confirm_agent_action',
            id: 'act-done',
            tool: 'schedule_task_create',
            title: 'Daily digest',
            summary: 'Already executed',
            args: {},
            status: 'executed',
          },
        ],
      },
    ],
    drafts: [
      {
        id: 'draft-normal',
        version: 1,
        connectionId: 'acct-ok',
        sourceId: 'src-1',
        threadId: 'th-1',
        messageId: 'm-1',
        references: '',
        subject: 'Normal draft',
        to: ['prof@example.edu'],
        body: 'Thanks!',
        userContent: 'Thanks!',
        status: 'draft',
        rephrased: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'draft-imported',
        version: 1,
        connectionId: 'acct-ok',
        sourceId: 'src-2',
        threadId: 'th-2',
        messageId: 'm-2',
        references: '',
        subject: 'Imported reply',
        to: ['ta@example.edu'],
        body: 'Imported body',
        userContent: 'Imported body',
        status: 'draft',
        rephrased: false,
        importedUnreviewed: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'draft-failed',
        version: 2,
        connectionId: 'acct-ok',
        sourceId: 'src-3',
        threadId: 'th-3',
        messageId: 'm-3',
        references: '',
        subject: 'Failed send',
        to: ['team@example.edu'],
        body: 'Retry me',
        userContent: 'Retry me',
        status: 'failed',
        rephrased: false,
        createdAt: now,
        updatedAt: now,
      },
    ],
    routes: [],
    activity: [],
    sources: [],
  };
}

describe('src/ui/app/app-state.ts — strict typed frontend state store', () => {
  it('isolates state across independent store instances and snapshot clones', () => {
    const storeA = createAppStore('Dashboard');
    const storeB = createAppStore('Chat');

    storeA.setView('Replies');
    storeA.selectChat('conv-a', { scrollToBottom: true });
    storeA.setComposerDraft('conv-a', 'Hello from A');
    storeA.setChatAccountOverride('conv-a', ['acct-1']);
    storeA.selectDraft('draft-1');
    storeA.setMobileDraftOpen(true);

    expect(storeA.navigation.view).toBe('Replies');
    expect(storeB.navigation.view).toBe('Chat');
    expect(storeB.chat.selectedChatId).toBe('');
    expect(storeB.chat.composerDrafts.size).toBe(0);
    expect(storeB.drafts.selectedDraftId).toBe('');

    const snap = storeA.getSnapshot();
    snap.chat.composerDrafts.set('conv-a', 'tampered');
    expect(storeA.chat.composerDrafts.get('conv-a')).toBe('Hello from A');
  });

  it('tracks navigation, agent streaming lifecycle, notifications, and subscriber events cleanly', () => {
    const store = createAppStore('Chat');
    const observedSlices: string[] = [];
    const unsubscribe = store.subscribe(slice => observedSlices.push(slice));

    store.setSettingsTab('usage', 'usage');
    expect(store.navigation.settingsTab).toBe('usage');
    expect(store.navigation.focusAiUsage).toBe(true);
    store.clearSettingsFocusFlags();
    expect(store.navigation.focusAiUsage).toBe(false);

    store.startAgentRun('Check my inbox', true);
    expect(store.agent.running).toBe(true);
    expect(store.agent.streamActive).toBe(true);
    expect(store.agent.currentStepLabel).toBe('Thinking…');

    store.pushAgentStreamTrace(
      { id: 't1', tool: 'gmail_list_messages', args: {}, summary: '3 threads', status: 'ok' },
      'Checking Gmail…'
    );
    expect(store.agent.streamTraces).toHaveLength(1);
    expect(store.agent.currentStepLabel).toBe('Checking Gmail…');

    store.appendAgentStreamText('Found 3 unread emails.');
    expect(store.agent.streamText).toBe('Found 3 unread emails.');
    expect(store.agent.currentStepLabel).toBe('Writing response…');

    store.resetAgentStreamRound();
    expect(store.agent.streamText).toBe('');
    expect(store.agent.streamTraces).toHaveLength(1);

    store.finishAgentRun();
    expect(store.agent.running).toBe(false);
    expect(store.agent.streamTraces).toHaveLength(0);

    const err = normalizeUiError({ code: 'RATE_LIMITED', message: 'Too many requests' });
    store.setError(err);
    expect(store.notifications.problem).toBe('Too many requests');
    expect(store.notifications.problemCode).toBe('RATE_LIMITED');
    expect(store.notifications.lastError?.category).toBe('provider');

    store.setNotice('Saved.');
    expect(store.notifications.problem).toBe('');
    expect(store.notifications.notice).toBe('Saved.');

    store.setComposerDraft(PENDING_NEW_CHAT_KEY, 'Draft text');
    store.resetForSignOut();
    expect(store.workspace).toBeUndefined();
    expect(store.chat.composerDrafts.size).toBe(0);
    expect(store.notifications.problemCode).toBe('UNAUTHENTICATED');

    unsubscribe();
    expect(observedSlices).toContain('navigation');
    expect(observedSlices).toContain('agent');
    expect(observedSlices).toContain('notifications');
  });
});

describe('src/ui/app/ui-error.ts — standardized UiError categorization', () => {
  it('categorizes authentication, permission, network, provider, validation, and server errors accurately', () => {
    const authErr = normalizeUiError({ code: 'UNAUTHENTICATED', message: 'Session expired' });
    expect(authErr.category).toBe('authentication');
    expect(authErr.retryable).toBe(false);
    expect(authErr.action?.kind).toBe('sign_in');

    const permErr = normalizeUiError({ code: 'CLASSROOM_READ_ONLY', message: 'Classroom is read-only' });
    expect(permErr.category).toBe('permission');
    expect(permErr.retryable).toBe(false);
    expect(permErr.action?.kind).toBe('reconnect');

    const netErr = normalizeUiError(new TypeError('Failed to fetch'));
    expect(netErr.category).toBe('network');
    expect(netErr.retryable).toBe(true);
    expect(netErr.action?.kind).toBe('retry');

    const abortErr = normalizeUiError({ code: 'ABORTED', message: 'Stopped generating.' });
    expect(abortErr.category).toBe('network');
    expect(abortErr.retryable).toBe(false);

    const rateLimitErr = normalizeUiError({ code: 'RATE_LIMITED', message: 'Provider returned 429' });
    expect(rateLimitErr.category).toBe('provider');
    expect(rateLimitErr.retryable).toBe(true);
    expect(rateLimitErr.action?.kind).toBe('retry');

    const missingKeyErr = normalizeUiError({ code: 'NO_API_KEY', message: 'Configure your own API key' });
    expect(missingKeyErr.category).toBe('provider');
    expect(missingKeyErr.retryable).toBe(false);
    expect(missingKeyErr.action?.kind).toBe('settings');

    const validationErr = normalizeUiError({ code: 'VERSION_CONFLICT', message: 'Draft version conflict' });
    expect(validationErr.category).toBe('validation');
    expect(validationErr.retryable).toBe(false);

    const serverErr = normalizeUiError({ code: 'INTERNAL_ERROR', message: 'Database unavailable' });
    expect(serverErr.category).toBe('server');
    expect(serverErr.retryable).toBe(true);
    expect(serverErr.action?.kind).toBe('retry');
  });

  it('recognizes already-normalized UiError objects and formats recovery text', () => {
    const existing: UiError = {
      code: 'CUSTOM_CODE',
      message: 'Custom problem',
      category: 'validation',
      retryable: false,
    };
    expect(isUiError(existing)).toBe(true);
    expect(normalizeUiError(existing)).toEqual(existing);
    expect(formatUiErrorRecovery(existing)).toBe('Custom problem');
    expect(
      formatUiErrorRecovery({ code: 'OFFLINE', message: '', category: 'network', retryable: true })
    ).toContain('Connection lost');
  });
});

describe('src/ui/services/agent-stream.ts — human-friendly progress step mapping', () => {
  it('maps raw backend tool names to calm human-friendly progress labels', () => {
    expect(formatToolProgressStep('gmail_list_messages')).toBe('Checking Gmail…');
    expect(formatToolProgressStep('gmail_list_live')).toBe('Checking Gmail…');
    expect(formatToolProgressStep('calendar_list_events')).toBe('Checking Calendar…');
    expect(formatToolProgressStep('calendar_upsert_event_live')).toBe('Preparing Calendar event…');
    expect(formatToolProgressStep('classroom_list_coursework')).toBe('Checking Classroom…');
    expect(formatToolProgressStep('gmail_create_draft')).toBe('Preparing draft…');
    expect(formatToolProgressStep('zoho_create_draft')).toBe('Preparing draft…');
    expect(formatToolProgressStep('zoho_list_messages')).toBe('Checking Zoho Mail…');
    expect(formatToolProgressStep('tasks_list_live')).toBe('Checking Tasks…');
    expect(formatToolProgressStep('drive_search_files')).toBe('Checking Workspace files…');
    expect(formatToolProgressStep('schedule_task_create')).toBe('Preparing scheduled routine…');
    expect(formatToolProgressStep('custom_lookup_live')).toBe('Checking Custom Lookup…');
  });

  it('normalizes raw trace payloads into typed ToolTraceLike + AgentStreamStep objects', () => {
    const trace = normalizeStreamTrace(
      { id: 'tr-1', tool: 'gmail_list_messages', args: { q: 'is:unread' }, summary: 'Checked 4 threads', status: 'ok' },
      0
    );
    expect(trace.tool).toBe('gmail_list_messages');
    expect(trace.status).toBe('ok');

    const step = toAgentStreamStep(trace);
    expect(step.label).toBe('Checking Gmail…');
    expect(step.summary).toBe('Checked 4 threads');
  });
});

describe('src/ui/views/approval-controller.ts — Pending Approvals & Needs Attention aggregation', () => {
  it('surfaces pending actions, imported/failed drafts, and reconnect accounts while filtering resolved actions', () => {
    const store = createAppStore('Replies');
    const state = makeMinimalUiState();

    const summary = collectPendingAttentionSummary(state, store);
    expect(summary.pendingActions.map(a => a.action.id)).toEqual(['act-pending']);
    expect(summary.attentionDrafts.map(d => d.id)).toEqual(['draft-imported', 'draft-failed']);
    expect(summary.reconnectAccounts.map(a => a.id)).toEqual(['acct-warn']);

    store.setConfirmedAgentAction('act-pending', { status: 'approved' });
    const afterApprove = collectPendingAttentionSummary(state, store);
    expect(afterApprove.pendingActions).toHaveLength(0);
  });
});

describe('Frontend decomposition & security hygiene invariants', () => {
  it('keeps src/ui/main.ts cleanly decomposed below 45 KB and 1,400 lines', () => {
    const mainPath = resolve(process.cwd(), 'src/ui/main.ts');
    const bytes = statSync(mainPath).size;
    const lines = readFileSync(mainPath, 'utf8').split(/\r?\n/).length;
    expect(bytes).toBeLessThan(45 * 1024);
    expect(lines).toBeLessThan(1400);
  });

  it('contains ZERO unsafe DOM injection or dynamic eval sinks anywhere in src/ui/**', () => {
    const uiDir = resolve(process.cwd(), 'src/ui');
    const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(|\bnew\s+Function\b/;
    const violations: string[] = [];
    for (const file of walkTsFiles(uiDir)) {
      const cleaned = stripComments(readFileSync(file, 'utf8'));
      if (forbidden.test(cleaned)) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });
});
