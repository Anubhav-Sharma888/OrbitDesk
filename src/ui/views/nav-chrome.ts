// Haven navigation chrome: desktop left rail, mobile floating dock, and drawer.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function.

import type { AiCurrency, Conversation, UiState } from '../../shared/contracts.js';
import type { AppStore } from '../app/app-state.js';
import {
  clampedPct,
  formatCapAmount,
  formatPctLabel,
  formatSpendAmount,
  getAiSettings,
  getAiStatus,
  getAiUsage,
  getDemoPreviewUsage,
  shortModelLabel,
} from '../components/ai-catalog.js';
import {
  type UiView,
  actionButton,
  actionIconBtn,
  add,
  badge,
  el,
  formatCount,
} from '../components/dom-helpers.js';
import { createUsageRingSvg } from '../components/usage-ring.js';
import { icon, orbitMark, type IconName } from '../icons.js';
import { getNativeBridge } from '../rpc-client.js';
import { getChatDisplayTitle, visibleConversations } from './chat-dialogs.js';

export interface NavigationChromeContext {
  store: AppStore;
  state: UiState;
  reviewCount: number;
  draftCount: number;
  enabledRoutineCount: number;
  isBusy: () => boolean;
  themeToggleBtn: (cls: string) => HTMLButtonElement;
  onNavigate: (next: UiView) => void;
  onJumpToUsageSettings: () => void;
  onCreateQuickConversation: () => void;
  onCloseDrawer: (restoreFocus?: boolean) => void;
  onRenameChat: (conv: Conversation) => void;
  onDeleteChat: (conv: Conversation) => void;
  onSwitchServer: () => void;
  onSignOut: () => Promise<void> | void;
}

export function buildHavenLeftRail(ctx: NavigationChromeContext): HTMLElement {
  const { store, state: s, reviewCount, draftCount, enabledRoutineCount } = ctx;
  const nativeBridge = getNativeBridge();
  const view = store.navigation.view;
  const settingsTab = store.navigation.settingsTab;
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const btn = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
    actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);
  const icoBtn = (name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16) =>
    actionIconBtn(name, action, ctx.isBusy, aria, cls, size, true);

  const rail = el('aside', 'haven-rail');
  rail.setAttribute('aria-label', 'Workspace sidebar');

  const brandLockup = el('div', 'haven-rail-brand');
  const brandBadge = el('span', 'brand-orb');
  brandBadge.append(orbitMark(22));
  const brandCopy = el('div', 'haven-rail-brand-copy');
  add(brandCopy, el('span', 'brand-name', 'WorkEnvoy'), el('span', 'haven-rail-brand-sub', 'Personal Workspace'));
  add(brandLockup, brandBadge, brandCopy);

  const mkItem = (label: string, glyph: IconName, active: boolean, onClick: () => void, count = 0, tone = 'teal', subtle = false) => {
    const b = btn('', onClick, `haven-rail-item${subtle ? ' is-subtle' : ''}${active ? ' active' : ''}`, undefined, true);
    b.append(icon(glyph, subtle ? 15 : 16), el('span', 'haven-rail-item-label', label));
    if (count > 0) {
      const c = badge(String(count), tone);
      c.setAttribute('aria-hidden', 'true');
      b.append(c);
    }
    if (active) b.setAttribute('aria-current', 'page');
    return b;
  };

  const primarySection = el('div', 'haven-rail-section');
  const nav = el('nav', 'haven-rail-nav');
  nav.setAttribute('aria-label', 'Primary navigation');
  add(
    nav,
    mkItem('Today', 'dashboard', view === 'Dashboard', () => ctx.onNavigate('Dashboard')),
    mkItem('Ask AI', 'spark', view === 'Chat', () => ctx.onNavigate('Chat')),
    mkItem('Drafts', 'replies', view === 'Replies', () => ctx.onNavigate('Replies'), draftCount, 'coral'),
    mkItem('Schedule', 'clock', view === 'Routines', () => ctx.onNavigate('Routines'), enabledRoutineCount, 'teal'),
    mkItem('Accounts', 'accounts', view === 'Accounts', () => ctx.onNavigate('Accounts'))
  );
  primarySection.append(nav);

  const secondarySection = el('div', 'haven-rail-section');
  const secondaryNav = el('nav', 'haven-rail-nav');
  secondaryNav.setAttribute('aria-label', 'Workspace tools');
  add(
    secondaryNav,
    mkItem('Task Triage', 'tasks', view === 'Tasks', () => ctx.onNavigate('Tasks'), reviewCount, 'amber', true),
    mkItem('Routing Rules', 'routing', view === 'Routing', () => ctx.onNavigate('Routing'), 0, 'teal', true),
    mkItem('Activity Log', 'activity', view === 'Activity', () => ctx.onNavigate('Activity'), 0, 'teal', true),
    mkItem('Usage & Caps', 'shield', view === 'Settings' && settingsTab === 'usage', ctx.onJumpToUsageSettings, 0, 'teal', true)
  );
  add(secondarySection, el('p', 'eyebrow', 'More'), secondaryNav);

  const recentChats = visibleConversations(store, s).slice(0, 8);
  const chatsSection = el('div', 'haven-rail-section');
  const chatsList = el('div', 'haven-rail-chats');
  if (recentChats.length) {
    recentChats.forEach(c => {
      const displayTitle = getChatDisplayTitle(store, c);
      const isCurrent = view === 'Chat' && c.id === store.chat.selectedChatId;
      const row = el('div', `chat-thread-row ${isCurrent ? 'active' : ''}`.trim());
      const selectBtn = btn(
        displayTitle,
        () => {
          store.selectChat(c.id, { scrollToBottom: true });
          ctx.onNavigate('Chat');
        },
        `haven-rail-chat-item ${isCurrent ? 'active' : ''}`,
        undefined,
        true
      );
      const rowActions = el('div', 'chat-row-actions');
      add(
        rowActions,
        icoBtn('edit', () => ctx.onRenameChat(c), `Rename ${displayTitle}`, 'chat-row-action-btn', 13),
        icoBtn('trash', () => ctx.onDeleteChat(c), `Delete ${displayTitle}`, 'chat-row-action-btn is-danger', 13)
      );
      add(row, selectBtn, rowActions);
      chatsList.append(row);
    });
  } else {
    chatsList.append(el('p', 'xs subtle', 'No chats yet.'));
  }
  add(chatsSection, el('p', 'eyebrow', 'Recent chats'), chatsList);

  const acctsSection = el('div', 'haven-rail-section');
  const acctsBox = el('div', 'haven-rail-accounts');
  if (s.accounts.length) {
    s.accounts.slice(0, 4).forEach((a, idx) => {
      const row = el('div', 'haven-rail-account-row');
      const dot = el('span', 'acct-dot');
      dot.dataset.acctIdx = String(idx % 6);
      if (a.paused || a.status !== 'active') dot.style.opacity = '0.45';
      dot.setAttribute('aria-hidden', 'true');
      const hasWrite = a.capabilities.some(c => c.endsWith('.write') || c === 'mail.send');
      const stateTag = a.status === 'reconnect' || a.status === 'blocked' ? 'Fix' : a.paused ? 'Paused' : !hasWrite ? 'RO' : '';
      add(row, dot, el('span', 'haven-rail-account-email', a.label || a.email));
      if (stateTag) row.append(el('span', 'xs subtle', stateTag));
      acctsBox.append(row);
    });
  } else {
    acctsBox.append(add(el('div', 'haven-rail-account-row'), el('span', 'xs subtle', 'No accounts connected yet')));
  }
  add(acctsSection, el('p', 'eyebrow', 'Connected Accounts'), acctsBox);

  const aiUsage = getAiUsage(s) || (s.app.mode === 'demo' ? getDemoPreviewUsage() : undefined);
  let ringPct = 0;
  let isWarn = false;
  let anchorTitle = 'Usage & Caps';
  let anchorVal = 'Preview';
  let anchorSub = s.app.mode === 'demo' ? 'Demo sample' : 'Open usage caps';
  if (aiUsage) {
    const dailyPct = clampedPct(aiUsage.dailyRequestPct);
    const weeklyPct = aiUsage.weeklyCapEnabled ? clampedPct(aiUsage.weeklySpendPct ?? 0) : 0;
    const isPayg = aiUsage.activeTier === 'byok_payg';
    ringPct = isPayg ? (aiUsage.weeklyCapEnabled ? weeklyPct : Math.min(100, dailyPct)) : dailyPct;
    isWarn = ringPct >= 85 || Boolean(aiUsage.weeklyCapReached);
    const cur: AiCurrency = aiUsage.currency === 'USD' ? 'USD' : 'INR';
    const fx = Number.isFinite(aiUsage.inrPerUsd) && aiUsage.inrPerUsd > 0 ? aiUsage.inrPerUsd : 85;
    if (isPayg) {
      const spent = formatSpendAmount(aiUsage.weeklySpendUsd ?? 0, cur, fx);
      anchorTitle = 'Weekly spend';
      anchorVal =
        aiUsage.weeklyCapEnabled && aiUsage.weeklyCapAmount != null
          ? `${spent} / ${formatCapAmount(aiUsage.weeklyCapAmount, cur)} wk`
          : `${spent} wk`;
      anchorSub = aiUsage.weeklyCapReached ? 'Cap reached · Tap to review' : 'API budget';
    } else {
      anchorTitle = s.app.mode === 'demo' && !getAiUsage(s) ? 'Daily usage (Demo)' : 'Daily usage';
      anchorVal = `${formatCount(aiUsage.requestsToday)} / ${formatCount(aiUsage.dailyRequestLimit)} req`;
      anchorSub = s.app.mode === 'demo' && !getAiUsage(s) ? 'Sample preview telemetry' : 'Free tier request count';
    }
  }
  const spendAnchor = btn('', ctx.onJumpToUsageSettings, isWarn ? 'haven-spend-anchor is-warn' : 'haven-spend-anchor', undefined, true);
  spendAnchor.title = `AI usage: ${anchorVal}. Open Usage and Caps.`;
  const ringWrap = el('span', 'haven-spend-ring');
  add(ringWrap, createUsageRingSvg(ringPct, 44, 3.4, isWarn), el('span', 'haven-spend-ring-val', formatPctLabel(ringPct)));
  const spendCopy = el('span', 'haven-spend-copy');
  add(spendCopy, el('span', 'haven-spend-title', anchorTitle), el('span', 'haven-spend-val', anchorVal), el('span', 'haven-spend-sub', anchorSub));
  add(spendAnchor, ringWrap, spendCopy);

  const footer = el('div', 'haven-rail-footer');
  const ownerRow = el('div', 'haven-rail-owner');
  const ownerEmail = el('span', 'haven-rail-owner-email', s.app.owner);
  ownerEmail.title = s.app.owner;
  add(ownerRow, el('div', 'owner-avatar', initial), ownerEmail);

  const footActions = el('div', 'haven-rail-footer-actions');
  footActions.append(
    ctx.themeToggleBtn('haven-rail-icon-btn theme-toggle'),
    icoBtn('settings', () => ctx.onNavigate('Settings'), 'Settings', 'haven-rail-icon-btn', 16)
  );
  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    footActions.append(icoBtn('server', () => ctx.onSwitchServer(), 'Switch server', 'haven-rail-icon-btn', 16));
  }
  footActions.append(icoBtn('logout', () => void ctx.onSignOut(), 'Sign out', 'haven-rail-icon-btn is-danger', 16));
  add(footer, ownerRow, footActions);

  const railScroll = el('div', 'haven-rail-scroll');
  add(
    railScroll,
    primarySection,
    el('div', 'haven-rail-divider'),
    secondarySection,
    el('div', 'haven-rail-divider'),
    chatsSection,
    el('div', 'haven-rail-divider'),
    acctsSection,
    spendAnchor
  );
  add(rail, brandLockup, railScroll, footer);
  return rail;
}

export function buildHavenMobileNav(
  activeView: UiView,
  draftCount: number,
  isBusy: () => boolean,
  onNavigate: (next: UiView) => void
): HTMLElement {
  const nav = el('nav', 'haven-mobile-nav');
  nav.setAttribute('aria-label', 'Quick navigation');
  const tabs: { target: UiView; label: string; glyph: IconName; badgeCount?: number }[] = [
    { target: 'Dashboard', label: 'Today', glyph: 'dashboard' },
    { target: 'Chat', label: 'Ask AI', glyph: 'spark' },
    { target: 'Replies', label: 'Drafts', glyph: 'replies', badgeCount: draftCount },
    { target: 'Routines', label: 'Schedule', glyph: 'clock' },
    { target: 'Accounts', label: 'Accounts', glyph: 'accounts' },
  ];
  tabs.forEach(tab => {
    const active = activeView === tab.target;
    const count = tab.badgeCount || 0;
    const b = actionButton(
      '',
      () => onNavigate(tab.target),
      isBusy,
      `haven-mobile-nav-item ${active ? 'active' : ''}`,
      undefined,
      true
    );
    if (count > 0) b.title = `${tab.label} (${count} pending)`;
    const iconWrap = el('span', 'haven-mobile-nav-icon-wrap');
    iconWrap.append(icon(tab.glyph, 17));
    if (count > 0) {
      const countBadge = el('span', 'haven-mobile-nav-badge', count > 9 ? '9+' : String(count));
      countBadge.setAttribute('aria-hidden', 'true');
      iconWrap.append(countBadge);
    }
    b.append(iconWrap, el('span', 'haven-mobile-nav-label', tab.label));
    if (active) b.setAttribute('aria-current', 'page');
    nav.append(b);
  });
  return nav;
}

export function buildDrawerElement(ctx: NavigationChromeContext): HTMLElement {
  const { store, state: s, reviewCount } = ctx;
  const nativeBridge = getNativeBridge();
  const initial = s.app.owner[0]?.toUpperCase() || 'O';
  const isChatView = store.navigation.view === 'Chat';
  const btn = (text: string, action: () => unknown, cls = 'button', aria?: string, allowWhileBusy = false) =>
    actionButton(text, action, ctx.isBusy, cls, aria, allowWhileBusy);
  const icoBtn = (name: IconName, action: () => unknown, aria: string, cls = 'icon-button', size = 16) =>
    actionIconBtn(name, action, ctx.isBusy, aria, cls, size, true);

  const backdrop = el('div', 'drawer-backdrop');
  backdrop.addEventListener('click', e => {
    if (e.target === backdrop) ctx.onCloseDrawer(true);
  });
  const drawer = el('aside', 'chat-drawer');
  drawer.id = 'chat-drawer';
  drawer.dataset.testid = 'chat-drawer';
  drawer.setAttribute('role', 'dialog');
  drawer.setAttribute('aria-modal', 'true');
  drawer.setAttribute('aria-label', 'Workspace menu');

  const dHead = el('div', 'drawer-head');
  const dBrand = el('div', 'drawer-brand');
  const dOrb = el('div', 'brand-orb drawer-orb');
  dOrb.append(orbitMark(18));
  add(dBrand, dOrb, el('span', 'brand-name', 'WorkEnvoy'));
  add(dHead, dBrand, icoBtn('close', () => ctx.onCloseDrawer(true), 'Close menu', 'icon-button', 16));

  const newChatDrawerBtn = btn(
    '+ New chat',
    () => {
      ctx.onCloseDrawer(false);
      ctx.onCreateQuickConversation();
    },
    'button primary full drawer-new-btn'
  );

  const searchWrap = el('div', 'drawer-search-wrap');
  const searchGlyph = el('span', 'drawer-search-icon');
  searchGlyph.setAttribute('aria-hidden', 'true');
  searchGlyph.append(icon('search', 14));
  const searchInput = el('input', 'drawer-search-input');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchInput.placeholder = 'Search recent chats…';
  searchInput.value = store.navigation.drawerSearchQuery;
  searchInput.dataset.testid = 'drawer-search-input';
  searchInput.setAttribute('aria-label', 'Search recent chats');
  const searchClear = icoBtn(
    'close',
    () => {
      store.setDrawerSearchQuery('');
      searchInput.value = '';
      searchClear.hidden = true;
      populateDrawerChats('');
      searchInput.focus();
    },
    'Clear chat search',
    'drawer-search-clear',
    12
  );
  searchClear.hidden = !store.navigation.drawerSearchQuery;
  add(searchWrap, searchGlyph, searchInput, searchClear);

  const drawerBody = el('div', 'drawer-body');
  const convSection = el('div', 'drawer-section');
  convSection.append(el('p', 'eyebrow drawer-eyebrow', 'Recent chats'));
  const convList = el('div', 'drawer-conv-list');
  const allVisibleChats = visibleConversations(store, s);

  const populateDrawerChats = (query: string) => {
    convList.replaceChildren();
    const q = query.trim().toLowerCase();
    const filtered = q
      ? allVisibleChats.filter(c => getChatDisplayTitle(store, c).toLowerCase().includes(q))
      : allVisibleChats;
    filtered.forEach(c => {
      const displayTitle = getChatDisplayTitle(store, c);
      const isCurrent = isChatView && c.id === store.chat.selectedChatId;
      const row = el('div', 'drawer-conv-row');
      const itemBtn = btn(
        displayTitle,
        () => {
          store.selectChat(c.id, { scrollToBottom: true });
          ctx.onNavigate('Chat');
        },
        `drawer-conv-item ${isCurrent ? 'active' : ''}`,
        undefined,
        true
      );
      const actions = el('div', 'chat-row-actions');
      add(
        actions,
        icoBtn('edit', () => ctx.onRenameChat(c), `Rename ${displayTitle}`, 'chat-row-action-btn', 13),
        icoBtn('trash', () => ctx.onDeleteChat(c), `Delete ${displayTitle}`, 'chat-row-action-btn is-danger', 13)
      );
      add(row, itemBtn, actions);
      convList.append(row);
    });
    if (!filtered.length) convList.append(el('p', 'xs subtle', q ? 'No matching chats.' : 'No chats yet.'));
  };

  populateDrawerChats(store.navigation.drawerSearchQuery);
  searchInput.addEventListener('input', () => {
    store.setDrawerSearchQuery(searchInput.value);
    searchClear.hidden = !searchInput.value;
    populateDrawerChats(searchInput.value);
  });
  convSection.append(convList);

  const secondaryNav = el('nav', 'drawer-nav');
  secondaryNav.setAttribute('aria-label', 'Secondary views');
  secondaryNav.append(el('p', 'eyebrow drawer-eyebrow', 'More views'));
  const mkDrawerNavBtn = (label: string, glyph: IconName, active: boolean, onClick: () => void, count = 0, tone = 'amber') => {
    const b = btn('', onClick, `nav-item ${active ? 'active' : ''}`, undefined, true);
    b.append(icon(glyph, 17), el('span', 'nav-label', label));
    if (count > 0) {
      const c = badge(String(count), tone);
      c.setAttribute('aria-hidden', 'true');
      b.append(c);
    }
    if (active) b.setAttribute('aria-current', 'page');
    return b;
  };
  add(
    secondaryNav,
    mkDrawerNavBtn('Task Triage', 'tasks', store.navigation.view === 'Tasks', () => ctx.onNavigate('Tasks'), reviewCount, 'amber'),
    mkDrawerNavBtn('Routing Rules', 'routing', store.navigation.view === 'Routing', () => ctx.onNavigate('Routing')),
    mkDrawerNavBtn('Activity Log', 'activity', store.navigation.view === 'Activity', () => ctx.onNavigate('Activity')),
    mkDrawerNavBtn(
      'Usage & Caps',
      'shield',
      store.navigation.view === 'Settings' && store.navigation.settingsTab === 'usage',
      () => {
        ctx.onCloseDrawer(false);
        ctx.onJumpToUsageSettings();
      }
    )
  );
  if (nativeBridge?.isNative?.() && nativeBridge.openServerDialog) {
    secondaryNav.append(
      mkDrawerNavBtn('Switch server', 'server', false, () => {
        ctx.onCloseDrawer(false);
        ctx.onSwitchServer();
      })
    );
  }
  add(drawerBody, convSection, secondaryNav);

  const drawerFoot = el('div', 'drawer-foot');
  const footOwner = el('div', 'drawer-foot-owner');
  const footEmail = el('span', 'drawer-foot-email', s.app.owner);
  footEmail.title = s.app.owner;
  add(footOwner, el('div', 'owner-avatar', initial), footEmail);
  const footActions = el('div', 'drawer-foot-actions');
  add(
    footActions,
    ctx.themeToggleBtn('drawer-foot-btn theme-toggle'),
    icoBtn('settings', () => ctx.onNavigate('Settings'), 'Settings', 'drawer-foot-btn', 16),
    icoBtn('logout', () => void ctx.onSignOut(), 'Sign out', 'drawer-foot-btn drawer-signout-btn', 16)
  );
  add(drawerFoot, footOwner, footActions);

  add(drawer, dHead, newChatDrawerBtn, searchWrap, drawerBody, drawerFoot);
  backdrop.append(drawer);
  return backdrop;
}

