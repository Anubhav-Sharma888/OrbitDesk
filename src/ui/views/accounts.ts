// Pure DOM builders for the Accounts view, Zoho connect card, OAuth authorization dialog,
// Workspace app permission picker, and Google account connection dialogs.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function, zero circular imports back to main.ts.

import type { Capability, UiState } from '../../shared/contracts.js';
import { type AccountWithProvider, ZOHO_DATACENTERS } from '../components/ai-catalog.js';
import {
  type PerformFn,
  actionButton,
  add,
  badge,
  el,
  empty,
  field,
  formSubmitWithBusy,
  openModal,
  panel,
  select,
} from '../components/dom-helpers.js';
import { icon, type IconName } from '../icons.js';
import { getNativeBridge } from '../rpc-client.js';

export interface AccountsViewContext {
  state: UiState;
  selectedZohoRegion: string;
  onSelectZohoRegion: (region: string) => void;
  isBusy: () => boolean;
  perform: PerformFn;
  accountName: (id: string) => string;
  dateLabel: (iso: string) => string;
  showError: (message: string) => void;
  copyTextSafe: (text: string, onSuccess: () => void, fallbackMsg: string) => void;
}

export type WorkspaceCapability =
  | Capability
  | 'tasks.read'
  | 'tasks.write'
  | 'drive.read'
  | 'docs.read'
  | 'docs.write'
  | 'sheets.read'
  | 'sheets.write'
  | 'contacts.read'
  | 'slides.read';

export type AppSelection = {
  gmail: 'off' | 'read' | 'read_send';
  calendar: 'off' | 'list' | 'read' | 'read_write';
  classroom: 'off' | 'read';
  tasks: 'off' | 'read' | 'read_write';
  drive: 'off' | 'read';
  docs: 'off' | 'read' | 'read_write';
  sheets: 'off' | 'read' | 'read_write';
  contacts: 'off' | 'read';
  slides: 'off' | 'read';
};

export const APP_PRESETS: Record<'personal' | 'work' | 'edu' | 'full', AppSelection> = {
  personal: {
    gmail: 'read_send',
    calendar: 'read_write',
    classroom: 'off',
    tasks: 'read_write',
    drive: 'off',
    docs: 'off',
    sheets: 'off',
    contacts: 'read',
    slides: 'off',
  },
  work: {
    gmail: 'read',
    calendar: 'read',
    classroom: 'off',
    tasks: 'off',
    drive: 'read',
    docs: 'read',
    sheets: 'read',
    contacts: 'read',
    slides: 'read',
  },
  edu: {
    gmail: 'read',
    calendar: 'read',
    classroom: 'read',
    tasks: 'off',
    drive: 'read',
    docs: 'read',
    sheets: 'off',
    contacts: 'off',
    slides: 'read',
  },
  full: {
    gmail: 'read_send',
    calendar: 'read_write',
    classroom: 'read',
    tasks: 'read_write',
    drive: 'read',
    docs: 'read_write',
    sheets: 'read_write',
    contacts: 'read',
    slides: 'read',
  },
};

export const MICROSOFT_TENANT_OPTIONS = [
  { value: 'common', label: 'Any account (Personal + University / Work M365)' },
  { value: 'consumers', label: 'Personal Outlook / Hotmail / Live' },
  { value: 'organizations', label: 'University / Work Microsoft 365' },
] as const;

export function isMicrosoftAccount(account: UiState['accounts'][number]): boolean {
  const a = account as AccountWithProvider;
  if (typeof a.provider === 'string' && a.provider.toLowerCase() === 'microsoft') return true;
  const idLower = a.id.toLowerCase();
  if (idLower.startsWith('m_') || idLower.startsWith('ms:') || idLower.startsWith('ms-')) return true;
  return false;
}

export function isZohoAccount(account: UiState['accounts'][number]): boolean {
  const a = account as AccountWithProvider;
  if (typeof a.provider === 'string' && a.provider.toLowerCase() === 'zoho') return true;
  const idLower = a.id.toLowerCase();
  if (idLower.startsWith('zoho:') || idLower.startsWith('zoho-')) return true;
  if (typeof a.label === 'string' && /\bzoho\b/i.test(a.label)) return true;
  const email = a.email.toLowerCase();
  if (/@zoho(?:mail)?\.(?:in|com|eu|com\.au|jp|sa)$/.test(email) || /@zohocloud\.ca$/.test(email)) return true;
  return false;
}

export function getZohoAccountRegion(account: UiState['accounts'][number]): string {
  const a = account as AccountWithProvider;
  const raw = typeof a.zohoRegion === 'string' ? a.zohoRegion : typeof a.region === 'string' ? a.region : '';
  const match = ZOHO_DATACENTERS.find(dc => dc.value === raw || dc.value.split('.')[1] === raw);
  return match ? match.value : 'zoho.in';
}

export function capsToApps(caps: readonly string[]): AppSelection {
  const set = new Set(caps);
  return {
    gmail: set.has('mail.read') && set.has('mail.send') ? 'read_send' : set.has('mail.read') ? 'read' : 'off',
    calendar: set.has('calendar.write')
      ? 'read_write'
      : set.has('calendar.read')
        ? 'read'
        : set.has('calendar.list')
          ? 'list'
          : 'off',
    classroom: set.has('classroom.read') ? 'read' : 'off',
    tasks: set.has('tasks.write') ? 'read_write' : set.has('tasks.read') ? 'read' : 'off',
    drive: set.has('drive.read') ? 'read' : 'off',
    docs: set.has('docs.write') ? 'read_write' : set.has('docs.read') ? 'read' : 'off',
    sheets: set.has('sheets.write') ? 'read_write' : set.has('sheets.read') ? 'read' : 'off',
    contacts: set.has('contacts.read') ? 'read' : 'off',
    slides: set.has('slides.read') ? 'read' : 'off',
  };
}

export function appsToCaps(sel: AppSelection): WorkspaceCapability[] {
  const out: WorkspaceCapability[] = [];
  if (sel.gmail === 'read') out.push('mail.read');
  if (sel.gmail === 'read_send') out.push('mail.read', 'mail.send');
  if (sel.calendar === 'list') out.push('calendar.list');
  if (sel.calendar === 'read') out.push('calendar.list', 'calendar.read');
  if (sel.calendar === 'read_write') out.push('calendar.list', 'calendar.read', 'calendar.write');
  if (sel.classroom === 'read') out.push('classroom.read');
  if (sel.tasks === 'read') out.push('tasks.read');
  if (sel.tasks === 'read_write') out.push('tasks.read', 'tasks.write');
  if (sel.drive === 'read') out.push('drive.read');
  if (sel.docs === 'read') out.push('docs.read');
  if (sel.docs === 'read_write') out.push('docs.read', 'docs.write');
  if (sel.sheets === 'read') out.push('sheets.read');
  if (sel.sheets === 'read_write') out.push('sheets.read', 'sheets.write');
  if (sel.contacts === 'read') out.push('contacts.read');
  if (sel.slides === 'read') out.push('slides.read');
  return out;
}

export function renderAccountsView(host: HTMLElement, ctx: AccountsViewContext): void {
  const s = ctx.state;
  const toolbar = el('div', 'section-toolbar');
  add(
    toolbar,
    el(
      'p',
      'muted',
      'Authorize only the access you need. Sync health reflects the last fully completed import; an unfinished page never looks fresh.'
    ),
    actionButton('Connect Google account', () => openConnectDialog(ctx), ctx.isBusy, 'button primary mobile-only-cta')
  );
  host.append(toolbar);

  const grid = el('div', 'account-grid');
  s.accounts.forEach((a, idx) => {
    const warn = a.status === 'reconnect' || a.status === 'blocked';
    const isZoho = isZohoAccount(a);
    const isMicrosoft = isMicrosoftAccount(a);
    const isExternalMail = isZoho || isMicrosoft;
    const zohoRegion = isZoho ? getZohoAccountRegion(a) : '';
    const p = panel();
    p.classList.add('account-card', warn ? 'warn-card' : 'active-card');
    if (isZoho) p.classList.add('zoho-account-card');
    if (isMicrosoft) p.classList.add('microsoft-account-card');
    const head = el('div', 'account-card-head');
    const orb = el(
      'div',
      `acc-orb ${warn ? 'warn' : isZoho ? 'zoho' : isMicrosoft ? 'microsoft' : idx % 2 === 1 ? 'violet' : ''}`,
      isZoho ? 'Z' : isMicrosoft ? 'M' : a.email[0]?.toUpperCase() || 'G'
    );
    const meta = el('div', 'account-card-meta');
    const escapedEmail = a.email.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanedLabel = (a.label || '')
      .replace(new RegExp(`\\(\\s*${escapedEmail}\\s*\\)`, 'i'), '')
      .trim();
    const distinctLabel = isZoho
      ? `Zoho Mail${zohoRegion ? ` · ${zohoRegion}` : ''}`
      : isMicrosoft
        ? 'Outlook · Microsoft 365'
        : cleanedLabel && cleanedLabel.toLowerCase() !== a.email.trim().toLowerCase()
          ? cleanedLabel
          : 'Google account';
    add(meta, el('p', `eyebrow ${warn ? 'amber' : isZoho ? 'purple' : isMicrosoft ? 'blue' : ''}`, distinctLabel), el('h3', 'account-email', a.email));
    const st = a.paused
      ? 'Paused'
      : a.status === 'active'
        ? 'Connected'
        : a.status === 'reconnect'
          ? 'Needs reconnect'
          : a.status === 'blocked'
            ? 'Blocked'
            : 'Disconnected';
    const stKind = a.status === 'active' && !a.paused ? 'teal' : a.status === 'disconnected' ? '' : 'amber';
    add(head, orb, meta, badge(st, stKind));
    const syncText =
      s.app.mode === 'demo'
        ? 'Sample account · no live connection'
        : `${a.lastSync ? `Last sync ${ctx.dateLabel(a.lastSync)}` : 'Not synced yet'}${a.backgroundReady ? ' · Background ready' : ''}`;
    add(p, head, el('p', 'xs subtle', syncText));
    if (a.error) p.append(el('p', 'connection-error', a.error));
    if (a.freshnessWarning && a.freshnessWarning !== a.error) p.append(el('p', 'connection-error', a.freshnessWarning));

    const capabilities = el('div', 'row-tags');
    const capSet = new Set<string>(a.capabilities);
    const hasMailRead = capSet.has('mail.read');
    const hasMailSend = capSet.has('mail.send');
    const hasCalList = capSet.has('calendar.list');
    const hasCalRead = capSet.has('calendar.read');
    const hasCalWrite = capSet.has('calendar.write');
    const hasClassRead = capSet.has('classroom.read');
    const hasTasksRead = capSet.has('tasks.read');
    const hasTasksWrite = capSet.has('tasks.write');
    const hasDriveRead = capSet.has('drive.read');
    const hasDocsRead = capSet.has('docs.read');
    const hasDocsWrite = capSet.has('docs.write');
    const hasSheetsRead = capSet.has('sheets.read');
    const hasSheetsWrite = capSet.has('sheets.write');
    const hasContactsRead = capSet.has('contacts.read');
    const hasSlidesRead = capSet.has('slides.read');
    if (isZoho) {
      capabilities.append(badge('ZOHO · Draft-only', 'iris'));
      capabilities.append(badge('Zoho Mail: Read & Draft only', 'blue'));
    } else if (isMicrosoft) {
      capabilities.append(badge('OUTLOOK · Microsoft 365', 'blue'));
      if (hasMailRead || hasMailSend) {
        capabilities.append(
          badge(`Outlook Mail: ${hasMailSend ? 'Read, Draft & Reply*' : 'Read & Draft only'}`, 'blue')
        );
      }
      if (hasCalList || hasCalRead || hasCalWrite) {
        capabilities.append(
          badge(`Calendar: ${hasCalWrite ? 'Read & Write' : 'Read-only'}`, 'teal')
        );
      }
    } else {
      if (hasMailRead || hasMailSend) {
        capabilities.append(
          badge(`Gmail: ${hasMailRead && hasMailSend ? 'Read & Reply' : hasMailSend ? 'Send only' : 'Read-only'}`, 'blue')
        );
      }
      if (hasCalList || hasCalRead || hasCalWrite) {
        capabilities.append(
          badge(`Calendar: ${hasCalWrite ? 'Read & Write' : hasCalRead ? 'Read-only' : 'List only'}`, 'teal')
        );
      }
      if (hasClassRead) capabilities.append(badge('Classroom: Read-only', 'purple'));
      if (hasTasksRead || hasTasksWrite) {
        capabilities.append(badge(`Tasks: ${hasTasksWrite ? 'Read & Write' : 'Read-only'}`, 'teal'));
      }
      if (hasDriveRead) capabilities.append(badge('Drive: Read-only', 'blue'));
      if (hasDocsRead || hasDocsWrite) {
        capabilities.append(badge(`Docs: ${hasDocsWrite ? 'Read & Write' : 'Read-only'}`, 'blue'));
      }
      if (hasSheetsRead || hasSheetsWrite) {
        capabilities.append(badge(`Sheets: ${hasSheetsWrite ? 'Read & Write' : 'Read-only'}`, 'teal'));
      }
      if (hasContactsRead) capabilities.append(badge('Contacts: Read-only', 'purple'));
      if (hasSlidesRead) capabilities.append(badge('Slides: Read-only', 'amber'));
      if (!a.capabilities.length) capabilities.append(badge('No app access', 'amber'));
    }
    p.append(capabilities);

    if (a.status === 'disconnected') {
      const msg = el('p', 'xs subtle', 'Disconnected. Connect again to use this account.');
      msg.style.marginTop = 'auto';
      msg.style.paddingTop = '8px';
      p.append(msg);
      grid.append(p);
      return;
    }

    const foot = el('div', 'account-card-foot');
    const actions = el('div', 'account-card-actions');
    if (warn) {
      if (isZoho) {
        const zohoReconnect = el('a', 'button primary', 'Reconnect Zoho');
        zohoReconnect.href = `/oauth/zoho/link?region=${encodeURIComponent(zohoRegion)}`;
        actions.append(zohoReconnect);
      } else if (isMicrosoft) {
        const msReconnect = el('a', 'button primary', 'Reconnect Outlook');
        msReconnect.href = `/oauth/microsoft/link?hint=${encodeURIComponent(a.email)}`;
        actions.append(msReconnect);
      } else {
        actions.append(
          actionButton(
            'Reconnect',
            () =>
              ctx.perform(
                'account.connect',
                { email: a.email, capabilities: a.capabilities, workflow: 'manual' },
                value => showAuthorizationResult(ctx, value, a.email)
              ),
            ctx.isBusy,
            'button primary'
          )
        );
      }
    }
    if (!isExternalMail) {
      actions.append(
        actionButton(
          'Apps & access',
          () => openConnectDialog(ctx, { email: a.email, capabilities: a.capabilities, workflow: 'manual' }),
          ctx.isBusy,
          'button secondary'
        )
      );
    }
    add(
      actions,
      actionButton(
        a.paused ? 'Resume' : 'Pause',
        () => ctx.perform('account.pause', { id: a.id, paused: !a.paused }),
        ctx.isBusy,
        'button secondary'
      ),
      actionButton(
        'Disconnect',
        () => {
          const d = openModal('Disconnect this account?', ctx.isBusy);
          const acts = el('div', 'modal-actions');
          add(
            acts,
            actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
            actionButton(
              'Disconnect account',
              () => {
                d.close();
                ctx.perform('account.disconnect', { id: a.id });
              },
              ctx.isBusy,
              'button danger'
            )
          );
          add(
            d,
            el('p', '', a.email),
            el('p', 'muted', 'Importing and routing for this connection will stop. Your saved workspace records remain available.'),
            acts
          );
        },
        ctx.isBusy,
        'account-disconnect-btn',
        `Disconnect ${a.email}`
      )
    );
    if (isZoho) {
      add(foot, actions, el('span', 'xs subtle', 'Draft-only connector — emails are never sent automatically.'));
    } else if (isMicrosoft) {
      add(foot, actions, el('span', 'xs subtle', 'Microsoft Graph OAuth 2.0 — *sending always requires explicit human confirmation.'));
    } else {
      const bgBtnLabel = a.backgroundReady ? 'Update background access' : 'Authorize background access';
      add(
        foot,
        actions,
        actionButton(bgBtnLabel, () => openBackgroundDialog(ctx, a.email, a.backgroundCapabilities), ctx.isBusy, 'text-button')
      );
    }
    p.append(foot);
    grid.append(p);
  });

  if (!s.accounts.length) {
    const emptyPanel = panel();
    emptyPanel.style.gridColumn = '1 / -1';
    emptyPanel.append(
      empty('Bring your accounts together', 'Connect a Google account after deployment to start importing bounded changes.', 'accounts')
    );
    grid.append(emptyPanel);
  }
  host.append(grid);

  // Calm Zoho Mail Connect Card (Read + Draft Only, Multi-DC region picker)
  const zohoCard = panel();
  zohoCard.classList.add('zoho-connect-card');
  zohoCard.dataset.testid = 'zoho-connect-card';
  const zohoHead = el('div', 'zoho-card-head');
  const zohoTitleWrap = el('div', 'zoho-card-title-wrap');
  const zohoOrb = el('div', 'acc-orb zoho', 'Z');
  const zohoMeta = el('div', 'account-card-meta');
  add(zohoMeta, el('p', 'eyebrow purple', 'Optional mail connector'), el('h2', '', 'Connect Zoho Mail (Read + Draft Only)'));
  add(zohoTitleWrap, zohoOrb, zohoMeta);
  add(zohoHead, zohoTitleWrap, badge('ZOHO · Draft-only', 'iris'));
  const zohoCopy = el(
    'p',
    'muted small',
    'Reads messages and creates drafts only — WorkEnvoy never sends emails autonomously through Zoho. Choose your Zoho datacenter region to open the safe confirmation screen.'
  );
  const zohoSelfHost = el('details', 'self-host-details');
  zohoSelfHost.append(
    el('summary', 'self-host-summary', 'Self-hosting details'),
    el('p', 'self-host-copy', 'Requires ZOHO_CLIENT_ID and ZOHO_CLIENT_SECRET configured on your server.')
  );
  const zohoControls = el('div', 'zoho-connect-controls');
  const regionSelect = select(
    'Zoho datacenter region',
    ZOHO_DATACENTERS.map(dc => ({ value: dc.value, text: dc.label })),
    ctx.selectedZohoRegion
  );
  regionSelect.input.dataset.testid = 'zoho-region-select';
  regionSelect.input.setAttribute('aria-label', 'Zoho datacenter region');
  const zohoLink = el('a', 'button primary zoho-connect-link', 'Connect Zoho Mail');
  zohoLink.dataset.testid = 'zoho-connect-link';
  zohoLink.href = `/oauth/zoho/link?region=${encodeURIComponent(ctx.selectedZohoRegion)}`;
  regionSelect.input.addEventListener('change', () => {
    const nextRegion = regionSelect.input.value || 'zoho.in';
    ctx.onSelectZohoRegion(nextRegion);
    zohoLink.href = `/oauth/zoho/link?region=${encodeURIComponent(nextRegion)}`;
  });
  add(zohoControls, regionSelect.wrap, zohoLink);
  add(zohoCard, zohoHead, zohoCopy, zohoSelfHost, zohoControls);
  host.append(zohoCard);

  // Calm Microsoft / Outlook & M365 Connect Card (Personal + Institutional Entra ID)
  const msCard = panel();
  msCard.classList.add('zoho-connect-card', 'microsoft-connect-card');
  msCard.dataset.testid = 'microsoft-connect-card';
  const msHead = el('div', 'zoho-card-head');
  const msTitleWrap = el('div', 'zoho-card-title-wrap');
  const msOrb = el('div', 'acc-orb microsoft', 'M');
  const msMeta = el('div', 'account-card-meta');
  add(msMeta, el('p', 'eyebrow blue', 'Optional mail & calendar connector'), el('h2', '', 'Connect Outlook / Microsoft 365'));
  add(msTitleWrap, msOrb, msMeta);
  add(msHead, msTitleWrap, badge('OUTLOOK · Graph OAuth', 'blue'));
  const msCopy = el(
    'p',
    'muted small',
    'Connect personal @outlook.com / @hotmail.com mailboxes directly, or link university / work Microsoft 365 accounts via Microsoft Graph. Drafts never send automatically.'
  );
  const msSelfHost = el('details', 'self-host-details');
  msSelfHost.append(
    el('summary', 'self-host-summary', 'Self-hosting & Institute Setup'),
    el(
      'p',
      'self-host-copy',
      'Requires MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET with redirect URI /oauth/microsoft/callback. Institutional M365 tenants (e.g. university @op.iitg.ac.in accounts) may require Entra ID IT admin consent on first login.'
    )
  );
  const msControls = el('div', 'zoho-connect-controls');
  let selectedMsTenant = 'common';
  const tenantSelect = select(
    'Microsoft account type',
    MICROSOFT_TENANT_OPTIONS.map(opt => ({ value: opt.value, text: opt.label })),
    selectedMsTenant
  );
  tenantSelect.input.dataset.testid = 'microsoft-tenant-select';
  tenantSelect.input.setAttribute('aria-label', 'Microsoft account type');
  const msLink = el('a', 'button primary zoho-connect-link microsoft-connect-link', 'Connect Outlook / M365');
  msLink.dataset.testid = 'microsoft-connect-link';
  msLink.href = `/oauth/microsoft/link?tenant=${encodeURIComponent(selectedMsTenant)}`;
  tenantSelect.input.addEventListener('change', () => {
    selectedMsTenant = tenantSelect.input.value || 'common';
    msLink.href = `/oauth/microsoft/link?tenant=${encodeURIComponent(selectedMsTenant)}`;
  });
  add(msControls, tenantSelect.wrap, msLink);
  add(msCard, msHead, msCopy, msSelfHost, msControls);
  host.append(msCard);

  const calendar = panel('Calendar destinations', 'Only explicitly authorized writable calendars can receive events.');
  const calList = el('div', 'calendar-list');
  s.calendars.forEach((c, idx) => {
    const row = el('div', 'calendar-row');
    const info = el('div', 'calendar-info');
    const tile = el('div', `cat-tile sm ${c.writable ? (idx % 2 === 0 ? 'interview' : 'assignment') : 'exam'}`);
    tile.append(icon('calendar', 15));
    const text = el('div', 'calendar-text');
    add(text, el('p', 'calendar-name', c.summary), el('p', 'calendar-owner', ctx.accountName(c.connectionId)));
    add(info, tile, text);
    add(row, info, badge(c.writable ? 'Writable' : 'Read only', c.writable ? 'teal' : 'amber'));
    calList.append(row);
  });
  calendar.append(calList);
  host.append(calendar);
}

export function showAuthorizationResult(
  ctx: AccountsViewContext,
  value: unknown,
  hintedEmail?: string
): void {
  const rec = value as { authorizationUrl?: string; authUrl?: string; url?: string } | undefined;
  const rawUrl = rec?.authorizationUrl || rec?.authUrl || rec?.url;
  if (!rawUrl) return;
  try {
    const parsed = new URL(rawUrl, location.origin);
    const noUserinfo = !parsed.username && !parsed.password;
    const sameEdgeAuth = parsed.origin === location.origin && parsed.pathname.startsWith('/oauth/') && noUserinfo;
    const googleAuth = parsed.protocol === 'https:' && parsed.hostname === 'accounts.google.com' && noUserinfo;
    if (googleAuth || sameEdgeAuth) {
      const owner = ctx.state.app.owner.toLowerCase() ?? '';
      const target = (hintedEmail ?? '').trim().toLowerCase();
      const isSecondary = Boolean(target && owner && target !== owner);
      const d = openModal('Authorize Google access', ctx.isBusy);
      add(
        d,
        el('p', 'muted', 'Review every requested permission on Google’s consent screen, then return here and refresh account status.')
      );
      if (isSecondary && googleAuth) {
        const tip = el('div', 'alert warn');
        add(
          tip,
          el(
            'p',
            'small',
            `Secondary/edu/work account (${target}): copy this link and open it in a single-account Incognito/private window signed into only ${target} to avoid Google’s multi-login redirect bug. Tick every granular permission checkbox.`
          )
        );
        d.append(tip);
      }
      const acts = el('div', 'modal-actions');
      const copyBtn = actionButton(
        'Copy link',
        () =>
          ctx.copyTextSafe(
            parsed.href,
            () => {
              copyBtn.textContent = 'Copied!';
            },
            'Could not access clipboard; copy the authorization link manually.'
          ),
        ctx.isBusy,
        'button secondary'
      );
      const nativeBridge = getNativeBridge();
      const continueControl = nativeBridge?.openAuth
        ? actionButton(
            'Open Google Sign-In ↗',
            () => {
              d.close();
              nativeBridge.openAuth?.(parsed.href);
            },
            ctx.isBusy,
            'button primary'
          )
        : (() => {
            const a = el('a', 'button primary', 'Continue to Google ↗');
            a.href = parsed.href;
            if (googleAuth) {
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
            }
            return a;
          })();
      add(acts, actionButton('Close', () => d.close(), ctx.isBusy, 'button secondary'), copyBtn, continueControl);
      d.append(acts);
    }
  } catch {
    ctx.showError('The server did not return a valid Google authorization link.');
  }
}

export function buildAppPermissionPicker(initialCaps: readonly string[], isBusy: () => boolean) {
  const current = capsToApps(initialCaps);
  const wrap = el('div', 'perm-picker');

  const presets = el('div', 'perm-presets');
  const applyPreset = (sel: AppSelection) => {
    gmailSel.input.value = sel.gmail;
    calSel.input.value = sel.calendar;
    classSel.input.value = sel.classroom;
    tasksSel.input.value = sel.tasks;
    driveSel.input.value = sel.drive;
    docsSel.input.value = sel.docs;
    sheetsSel.input.value = sel.sheets;
    contactsSel.input.value = sel.contacts;
    slidesSel.input.value = sel.slides;
    updateSummary();
  };
  add(
    presets,
    el('span', 'xs subtle', 'Quick preset:'),
    actionButton('Personal', () => applyPreset(APP_PRESETS.personal), isBusy, 'tab'),
    actionButton('Work (read-only)', () => applyPreset(APP_PRESETS.work), isBusy, 'tab'),
    actionButton('Student / Edu', () => applyPreset(APP_PRESETS.edu), isBusy, 'tab'),
    actionButton('Full Workspace', () => applyPreset(APP_PRESETS.full), isBusy, 'tab')
  );

  const makeCard = (glyph: IconName, tone: string, title: string, desc: string, ctrl: HTMLElement) => {
    const row = el('div', 'perm-row');
    const head = el('div', 'perm-row-head');
    const tile = el('div', `cat-tile sm ${tone}`);
    tile.append(icon(glyph, 15));
    const meta = el('div', 'perm-row-meta');
    add(meta, el('strong', 'perm-row-title', title), el('span', 'xs subtle', desc));
    add(head, tile, meta);
    add(row, head, ctrl);
    return row;
  };

  const gmailSel = select(
    'Gmail access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_send', text: 'Read & Send*' },
    ],
    current.gmail
  );
  gmailSel.input.setAttribute('aria-label', 'Gmail access');

  const calSel = select(
    'Google Calendar access',
    [
      { value: 'off', text: 'Off' },
      { value: 'list', text: 'List' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.calendar
  );
  calSel.input.setAttribute('aria-label', 'Google Calendar access');

  const classSel = select(
    'Google Classroom access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.classroom
  );
  classSel.input.setAttribute('aria-label', 'Google Classroom access');

  const tasksSel = select(
    'Google Tasks access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.tasks
  );
  tasksSel.input.setAttribute('aria-label', 'Google Tasks access');

  const driveSel = select(
    'Google Drive access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.drive
  );
  driveSel.input.setAttribute('aria-label', 'Google Drive access');

  const docsSel = select(
    'Google Docs access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.docs
  );
  docsSel.input.setAttribute('aria-label', 'Google Docs access');

  const sheetsSel = select(
    'Google Sheets access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read' },
      { value: 'read_write', text: 'Read & Write' },
    ],
    current.sheets
  );
  sheetsSel.input.setAttribute('aria-label', 'Google Sheets access');

  const contactsSel = select(
    'Google Contacts access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.contacts
  );
  contactsSel.input.setAttribute('aria-label', 'Google Contacts access');

  const slidesSel = select(
    'Google Slides access',
    [
      { value: 'off', text: 'Off' },
      { value: 'read', text: 'Read only' },
    ],
    current.slides
  );
  slidesSel.input.setAttribute('aria-label', 'Google Slides access');

  const rows = el('div', 'perm-rows');
  add(
    rows,
    makeCard('replies', 'book_return', 'Gmail', 'Import emails · *send requires approval', gmailSel.wrap),
    makeCard('calendar', 'interview', 'Google Calendar', 'Writable destinations only for writes', calSel.wrap),
    makeCard('cap', 'assignment', 'Google Classroom', 'Strictly read-only coursework', classSel.wrap),
    makeCard('tasks', 'interview', 'Google Tasks', 'List, create & complete tasks', tasksSel.wrap),
    makeCard('folder', 'book_return', 'Google Drive', 'Search & read file metadata', driveSel.wrap),
    makeCard('doc', 'book_return', 'Google Docs', 'Read text or create new docs', docsSel.wrap),
    makeCard('table', 'interview', 'Google Sheets', 'Read ranges or append rows safely', sheetsSel.wrap),
    makeCard('contacts', 'assignment', 'Google Contacts', 'Read-only People lookup', contactsSel.wrap),
    makeCard('slides', 'exam', 'Google Slides', 'Read-only slide & speaker notes', slidesSel.wrap)
  );

  const writeWarn = el('div', 'alert warn perm-write-warn');
  const scopeLine = el('p', 'xs subtle perm-scope-line');
  const read = (): WorkspaceCapability[] =>
    appsToCaps({
      gmail: gmailSel.input.value as AppSelection['gmail'],
      calendar: calSel.input.value as AppSelection['calendar'],
      classroom: classSel.input.value as AppSelection['classroom'],
      tasks: tasksSel.input.value as AppSelection['tasks'],
      drive: driveSel.input.value as AppSelection['drive'],
      docs: docsSel.input.value as AppSelection['docs'],
      sheets: sheetsSel.input.value as AppSelection['sheets'],
      contacts: contactsSel.input.value as AppSelection['contacts'],
      slides: slidesSel.input.value as AppSelection['slides'],
    });
  const updateSummary = () => {
    const caps = read();
    scopeLine.textContent = caps.length
      ? `Google permissions requested (${caps.length}): ${caps.join(', ')}`
      : 'Select at least one app access level above.';
    const writableApps: string[] = [];
    if (caps.includes('calendar.write')) writableApps.push('Calendar');
    if (caps.includes('tasks.write')) writableApps.push('Tasks');
    if (caps.includes('docs.write')) writableApps.push('Docs');
    if (caps.includes('sheets.write')) writableApps.push('Sheets');
    if (writableApps.length) {
      writeWarn.hidden = false;
      writeWarn.textContent = `Write access enabled for ${writableApps.join(', ')}. Internal WorkEnvoy storage Sheets remain protected. *Gmail sending always requires explicit human approval in Replies.`;
    } else {
      writeWarn.hidden = true;
      writeWarn.textContent = '';
    }
  };
  [
    gmailSel.input,
    calSel.input,
    classSel.input,
    tasksSel.input,
    driveSel.input,
    docsSel.input,
    sheetsSel.input,
    contactsSel.input,
    slidesSel.input,
  ].forEach(sel => sel.addEventListener('change', updateSummary));
  updateSummary();

  const note = el(
    'p',
    'xs subtle',
    'Drive, Contacts, Slides, and Classroom remain strictly read-only. You can adjust or revoke permissions at any time.'
  );
  add(wrap, presets, rows, writeWarn, scopeLine, note);
  return { wrap, read };
}

export function openConnectDialog(
  ctx: AccountsViewContext,
  preset?: { email?: string; capabilities?: readonly string[]; workflow?: 'manual' | 'agent' }
): void {
  const isEdit = Boolean(preset?.email);
  const d = openModal(isEdit ? 'Manage apps & permissions' : 'Connect a Google account', ctx.isBusy);
  d.classList.add('modal-wide');
  const f = el('form', 'form-stack');
  const email = field(
    'Google account email',
    'email',
    preset?.email ?? '',
    false,
    'you@gmail.com, work, or student@bmu.edu.in'
  );
  if (isEdit) email.input.readOnly = true;
  add(
    f,
    email.wrap,
    el(
      'p',
      'small muted',
      'Pick exactly which Google apps this account shares and how much access each app gets. Credentials remain in restricted server storage.'
    )
  );
  const picker = buildAppPermissionPicker(preset?.capabilities ?? [], ctx.isBusy);
  f.append(picker.wrap);
  const acts = el('div', 'modal-actions');
  add(
    acts,
    actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
    formSubmitWithBusy(
      f,
      isEdit ? 'Update permissions on Google' : 'Begin Google authorization',
      () => {
        const capabilities = picker.read();
        if (!capabilities.length) {
          ctx.showError('Select at least one app permission.');
          return;
        }
        const targetEmail = email.input.value.trim() || undefined;
        d.close();
        ctx.perform(
          'account.connect',
          { capabilities, email: targetEmail, workflow: preset?.workflow ?? 'manual' },
          value => showAuthorizationResult(ctx, value, targetEmail)
        );
      },
      ctx.isBusy
    )
  );
  f.append(acts);
  d.append(f);
}

export function openBackgroundDialog(
  ctx: AccountsViewContext,
  email: string,
  existingCapabilities?: readonly string[]
): void {
  const d = openModal('Authorize background access', ctx.isBusy);
  d.classList.add('modal-wide');
  const f = el('form', 'form-stack');
  f.append(
    el(
      'p',
      'small muted',
      `Background (scheduled) access for ${email} is granted separately from direct access and strictly rejects extra scopes. Select only what scheduled imports need.`
    )
  );
  const picker = buildAppPermissionPicker(existingCapabilities ?? [], ctx.isBusy);
  f.append(picker.wrap);
  const acts = el('div', 'modal-actions');
  add(
    acts,
    actionButton('Cancel', () => d.close(), ctx.isBusy, 'button secondary'),
    formSubmitWithBusy(
      f,
      'Begin background authorization',
      () => {
        const capabilities = picker.read();
        if (!capabilities.length) {
          ctx.showError('Select at least one app permission.');
          return;
        }
        d.close();
        ctx.perform(
          'account.connect',
          { email, capabilities, workflow: 'agent' },
          value => showAuthorizationResult(ctx, value, email)
        );
      },
      ctx.isBusy
    )
  );
  f.append(acts);
  d.append(f);
}
