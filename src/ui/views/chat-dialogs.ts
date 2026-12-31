// Chat thread helpers and rename/delete modal dialogs.
// Zero innerHTML/outerHTML/insertAdjacentHTML/eval/new Function.

import type { Conversation, UiState } from '../../shared/contracts.js';
import type { AppStore } from '../app/app-state.js';
import {
  actionButton,
  add,
  el,
  field,
  formSubmitWithBusy,
} from '../components/dom-helpers.js';
import { call } from '../rpc-client.js';

export function sortConversationsNewestFirst(list: Conversation[]): Conversation[] {
  return [...list].sort((a, b) =>
    (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '')
  );
}

export function getChatDisplayTitle(store: AppStore, conv: Conversation): string {
  return store.chat.localTitleOverrides[conv.id]?.trim() || conv.title || 'Untitled chat';
}

export function visibleConversations(store: AppStore, s: UiState): Conversation[] {
  store.loadLocalChatMeta(s.app.owner);
  return sortConversationsNewestFirst(s.conversations).filter(
    c => !store.chat.hiddenChatIds.has(c.id)
  );
}

export function deriveChatTitle(prompt: string): string {
  const firstLine = prompt.split('\n').map(l => l.trim()).find(Boolean) || '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'New chat';
  return collapsed.length > 48 ? `${collapsed.slice(0, 45).trimEnd()}…` : collapsed;
}

export function timeOfDayGreeting(hour = new Date().getHours()): string {
  if (hour >= 5 && hour < 12) return 'Good morning.';
  if (hour >= 12 && hour < 17) return 'Good afternoon.';
  if (hour >= 17) return 'Good evening.';
  return 'Working late.';
}

export interface ChatThreadDialogDeps {
  store: AppStore;
  isBusy: () => boolean;
  openModal: (title: string) => HTMLDialogElement;
  persistLiveStateSnapshot: (nextState: UiState | undefined) => void;
  showToast: (message: string, tone?: 'success' | 'error' | 'info') => void;
  render: () => void;
}

export function openRenameChatDialog(conv: Conversation, deps: ChatThreadDialogDeps): void {
  const { store } = deps;
  const d = deps.openModal('Rename chat');
  const form = el('form', 'form-stack');
  const titleField = field(
    'Chat title',
    'text',
    getChatDisplayTitle(store, conv),
    true,
    'e.g. Midterm study plan'
  );
  titleField.input.maxLength = 120;
  const actions = el('div', 'modal-actions');
  add(
    actions,
    actionButton('Cancel', () => d.close(), deps.isBusy, 'button secondary', undefined, true),
    formSubmitWithBusy(
      form,
      'Save title',
      () => {
        const nextTitle = titleField.input.value.trim();
        if (!nextTitle) {
          deps.showToast('Enter a chat title.', 'error');
          return;
        }
        store.renameLocalChat(conv.id, nextTitle);
        d.close();
        void call('conversation.rename', { id: conv.id, title: nextTitle })
          .then(res => {
            if (res.ok && res.state) {
              store.applyWorkspace(res.state);
              deps.persistLiveStateSnapshot(store.workspace);
            }
          })
          .catch(() => {});
        deps.showToast('Chat renamed.', 'success');
        deps.render();
      },
      deps.isBusy
    )
  );
  add(form, titleField.wrap, actions);
  d.append(form);
  titleField.input.focus();
  titleField.input.select();
}

export function openDeleteChatDialog(conv: Conversation, deps: ChatThreadDialogDeps): void {
  const { store } = deps;
  const d = deps.openModal('Delete this chat?');
  const acts = el('div', 'modal-actions');
  add(
    acts,
    actionButton('Cancel', () => d.close(), deps.isBusy, 'button secondary', undefined, true),
    actionButton(
      'Delete chat',
      () => {
        store.hideLocalChat(conv.id);
        d.close();
        void call('conversation.delete', { id: conv.id })
          .then(res => {
            if (res.ok && res.state) {
              store.applyWorkspace(res.state);
              deps.persistLiveStateSnapshot(store.workspace);
              deps.render();
            }
          })
          .catch(() => {});
        deps.showToast('Chat deleted.', 'success');
        deps.render();
      },
      deps.isBusy,
      'button danger',
      undefined,
      true
    )
  );
  add(
    d,
    el('p', '', getChatDisplayTitle(store, conv)),
    el('p', 'muted', 'This thread will be removed from your recent chats list.'),
    acts
  );
}
