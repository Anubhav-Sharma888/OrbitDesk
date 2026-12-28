// Standardized frontend error model, normalization, and toast/alert/dialog-a11y helpers.
// Zero external dependencies; safe for both browser UI and Node unit tests.

import { actionButton, actionIconBtn, add, el } from '../components/dom-helpers.js';
import { icon, type IconName } from '../icons.js';
import { getNativeBridge } from '../rpc-client.js';

export type UiErrorCategory =
  | 'network'
  | 'authentication'
  | 'permission'
  | 'validation'
  | 'provider'
  | 'server';

export interface UiErrorAction {
  label: string;
  kind: 'retry' | 'sign_in' | 'reconnect' | 'settings' | 'dismiss' | 'custom';
  target?: string;
}

export interface UiError {
  code: string;
  message: string;
  category: UiErrorCategory;
  retryable: boolean;
  action?: UiErrorAction;
}

const VALID_CATEGORIES = new Set<UiErrorCategory>([
  'network',
  'authentication',
  'permission',
  'validation',
  'provider',
  'server',
]);

export function isUiError(value: unknown): value is UiError {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.code === 'string' &&
    typeof v.message === 'string' &&
    typeof v.category === 'string' &&
    VALID_CATEGORIES.has(v.category as UiErrorCategory) &&
    typeof v.retryable === 'boolean'
  );
}

function extractRawCodeAndMessage(
  err: unknown,
  fallbackCode = ''
): { code: string; message: string; name: string } {
  if (typeof err === 'string') {
    return { code: fallbackCode, message: err.trim(), name: '' };
  }
  if (err instanceof Error) {
    const withCode = err as Error & { code?: unknown };
    const code = typeof withCode.code === 'string' ? withCode.code : fallbackCode;
    return { code, message: err.message.trim(), name: err.name };
  }
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    const nested =
      obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code =
      typeof nested.code === 'string' && nested.code.trim()
        ? nested.code.trim()
        : fallbackCode;
    const message =
      typeof nested.message === 'string' && nested.message.trim()
        ? nested.message.trim()
        : '';
    return { code, message, name: typeof nested.name === 'string' ? nested.name : '' };
  }
  return { code: fallbackCode, message: '', name: '' };
}

export function normalizeUiError(err: unknown, fallbackCode = ''): UiError {
  if (isUiError(err)) {
    return { ...err, ...(err.action ? { action: { ...err.action } } : {}) };
  }

  const { code: rawCode, message: rawMsg, name } = extractRawCodeAndMessage(err, fallbackCode);
  const code = rawCode.toUpperCase();
  const msgLower = rawMsg.toLowerCase();

  // 1. Authentication errors
  if (
    code === 'UNAUTHENTICATED' ||
    code === 'AUTH_REQUIRED' ||
    code === 'SESSION_EXPIRED' ||
    code === 'TOKEN_EXPIRED' ||
    code === 'HTTP_401' ||
    /\b(sign in|session expired|unauthenticated|401)\b/i.test(rawMsg)
  ) {
    return {
      code: code || 'UNAUTHENTICATED',
      message: rawMsg || 'Your session expired. Sign in with Google to continue.',
      category: 'authentication',
      retryable: false,
      action: { label: 'Sign in again', kind: 'sign_in' },
    };
  }

  // 2. Permission / capability / scope errors
  if (
    code === 'FORBIDDEN' ||
    code === 'PERMISSION_DENIED' ||
    code === 'INSUFFICIENT_SCOPE' ||
    code === 'SCOPE_REQUIRED' ||
    code === 'READ_ONLY' ||
    code === 'CLASSROOM_READ_ONLY' ||
    code === 'ACCOUNT_RECONNECT' ||
    code === 'DEMO_MODE_RESTRICTED' ||
    code === 'HTTP_403' ||
    /\b(permission denied|read-only|not authorized|insufficient scope|reconnect.*account|forbidden|403)\b/i.test(
      rawMsg
    )
  ) {
    return {
      code: code || 'FORBIDDEN',
      message: rawMsg || 'This action requires additional account permissions.',
      category: 'permission',
      retryable: false,
      action: { label: 'Review accounts', kind: 'reconnect', target: 'Accounts' },
    };
  }

  // 3. Network / offline / abort errors
  if (
    name === 'AbortError' ||
    code === 'ABORTED' ||
    code === 'OFFLINE' ||
    code === 'NETWORK_ERROR' ||
    code === 'TIMEOUT' ||
    /\b(failed to fetch|networkerror|load failed|offline|timed out|could not be reached|econnrefused)\b/i.test(
      msgLower
    )
  ) {
    const isAborted = name === 'AbortError' || code === 'ABORTED';
    return {
      code: code || (isAborted ? 'ABORTED' : 'NETWORK_ERROR'),
      message:
        rawMsg ||
        (isAborted
          ? 'Request was cancelled.'
          : 'The workspace could not be reached. Check your connection and try again.'),
      category: 'network',
      retryable: !isAborted,
      ...(!isAborted ? { action: { label: 'Try again', kind: 'retry' } } : {}),
    };
  }

  // 4. Provider / AI quota / rate limit / key config errors
  if (
    code.startsWith('AI_') ||
    code.startsWith('PROVIDER_') ||
    code.startsWith('QUOTA_') ||
    code === 'RATE_LIMITED' ||
    code === 'RATE_LIMIT' ||
    code === 'WEEKLY_CAP_REACHED' ||
    code === 'CAP_REACHED' ||
    code === 'NO_API_KEY' ||
    code === 'KEY_MISSING' ||
    code === 'UPSTREAM_ERROR' ||
    code === 'HTTP_429' ||
    /\b(rate limit|429|503|quota|api key|weekly spend cap|provider|model.*unavailable)\b/i.test(rawMsg)
  ) {
    const needsConfig =
      code === 'NO_API_KEY' ||
      code === 'KEY_MISSING' ||
      code === 'AI_NOT_CONFIGURED' ||
      code === 'WEEKLY_CAP_REACHED' ||
      code === 'CAP_REACHED' ||
      /\b(api key|not configured|weekly spend cap|enable ai)\b/i.test(msgLower);
    return {
      code: code || 'PROVIDER_ERROR',
      message: rawMsg || 'The AI or mail provider returned an error.',
      category: 'provider',
      retryable: !needsConfig,
      action: needsConfig
        ? { label: 'Open AI settings', kind: 'settings', target: 'Settings' }
        : { label: 'Retry', kind: 'retry' },
    };
  }

  // 5. Validation / conflict / user-input errors
  if (
    code.startsWith('INVALID_') ||
    code.startsWith('VALIDATION_') ||
    code.startsWith('MISSING_') ||
    code === 'BAD_REQUEST' ||
    code === 'CONFLICT' ||
    code === 'VERSION_CONFLICT' ||
    code === 'NOT_FOUND' ||
    code === 'HTTP_400' ||
    code === 'HTTP_409' ||
    code === 'HTTP_422' ||
    /\b(invalid|required|conflict|version mismatch|not valid json|enter a valid|must contain|save your changes)\b/i.test(
      msgLower
    )
  ) {
    return {
      code: code || 'VALIDATION_ERROR',
      message: rawMsg || 'Please check your input and try again.',
      category: 'validation',
      retryable: false,
    };
  }

  // 6. Server / unexpected errors
  return {
    code: code || 'SERVER_ERROR',
    message: rawMsg || 'Something went wrong on the workspace server. Try again.',
    category: 'server',
    retryable: true,
    action: { label: 'Try again', kind: 'retry' },
  };
}

export function formatUiErrorRecovery(error: UiError): string {
  if (error.message) return error.message;
  switch (error.category) {
    case 'network':
      return 'Connection lost. Reconnect and try again.';
    case 'authentication':
      return 'Your session expired. Sign in again to continue.';
    case 'permission':
      return 'Additional account permission is required for this action.';
    case 'validation':
      return 'Check the entered fields and try again.';
    case 'provider':
      return 'Your configured provider returned an error. Check Settings or retry shortly.';
    case 'server':
    default:
      return 'Workspace server error. Please try again.';
  }
}

export function inferToastTone(message: string): 'success' | 'error' | 'info' {
  if (
    /\b(fail|failed|failure|error|blocked|expired|denied|reject|rejected|could not|unable|unavailable|invalid|missing|conflict|disabled in demo)\b/i.test(
      message
    )
  ) {
    return 'error';
  }
  if (
    /\b(saved|sent|enabled|connected|copied|done|approved|deleted|created|updated|completed|restored|dismissed|reset|cleared|renamed|removed)\b/i.test(
      message
    )
  ) {
    return 'success';
  }
  return 'info';
}

export function showToast(
  message: string,
  tone?: 'success' | 'error' | 'info',
  glyph?: IconName
): void {
  if (typeof document === 'undefined') return;
  let region = document.getElementById('toast-region');
  if (!region) {
    region = el('div', 'toast-region');
    region.id = 'toast-region';
    document.body.append(region);
  }
  while (region.children.length >= 3) region.firstElementChild?.remove();
  const resolvedTone = tone ?? inferToastTone(message);
  const resolvedGlyph: IconName =
    glyph ?? (resolvedTone === 'error' ? 'alert' : resolvedTone === 'success' ? 'check' : 'spark');
  const toast = el('div', `toast is-${resolvedTone}`);
  toast.setAttribute('role', resolvedTone === 'error' ? 'alert' : 'status');
  toast.setAttribute('aria-live', resolvedTone === 'error' ? 'assertive' : 'polite');
  const dismiss = actionIconBtn(
    'close',
    () => toast.remove(),
    () => false,
    'Dismiss notification',
    'toast-close',
    13,
    true
  );
  add(toast, icon(resolvedGlyph, 14), el('span', 'toast-text', message), dismiss);
  region.append(toast);
  window.setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, 6000);
}

export function renderAlertBanner(
  host: HTMLElement | null,
  state: { problem: string; notice: string; noticeAction: { label: string; run: () => void } | null },
  isBusy: () => boolean,
  onClearFeedback: () => void
): void {
  if (!host) return;
  host.replaceChildren();
  if (state.problem) {
    const alert = el('div', 'alert error', state.problem);
    alert.setAttribute('role', 'alert');
    host.append(alert);
  } else if (state.notice) {
    const status = el(
      'div',
      state.noticeAction ? 'alert success alert-with-action' : 'alert success'
    );
    status.setAttribute('role', 'status');
    if (state.noticeAction) {
      const act = state.noticeAction;
      add(
        status,
        el('span', '', state.notice),
        actionButton(
          act.label,
          () => {
            onClearFeedback();
            act.run();
          },
          isBusy,
          'button secondary compact'
        )
      );
    } else {
      status.textContent = state.notice;
    }
    host.append(status);
  }
}

export function buildOfflineBannerElement(
  isOffline: boolean,
  reconnectedBanner: boolean
): HTMLElement | null {
  if (!isOffline && !reconnectedBanner) return null;
  const bar = el('div', isOffline ? 'offline-banner' : 'offline-banner is-reconnected');
  bar.dataset.testid = 'offline-banner';
  bar.setAttribute('role', 'status');
  bar.setAttribute('aria-live', 'polite');
  const dot = el('span', 'offline-banner-dot');
  dot.setAttribute('aria-hidden', 'true');
  add(
    bar,
    dot,
    el(
      'span',
      '',
      isOffline ? 'Offline — showing cached view.' : 'Back online — connection restored.'
    )
  );
  return bar;
}

export function copyTextSafe(
  text: string,
  onSuccess: () => void,
  fallbackMsg: string,
  onError: (msg: string) => void
): void {
  const nativeBridge = getNativeBridge();
  if (nativeBridge?.copyText) {
    try {
      if (nativeBridge.copyText(text)) {
        onSuccess();
        return;
      }
    } catch {
      // fall through
    }
  }
  const legacyCopy = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) {
        onSuccess();
        return;
      }
    } catch {
      // fall through
    }
    onError(fallbackMsg);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(onSuccess, legacyCopy);
  } else {
    legacyCopy();
  }
}

export function trapFocusKeydown(e: KeyboardEvent, container: HTMLElement): void {
  if (e.key !== 'Tab') return;
  const focusables = Array.from(
    container.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
    )
  ).filter(node => node.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey) {
    if (!active || !container.contains(active) || active === first) {
      e.preventDefault();
      last.focus();
    }
  } else if (!active || !container.contains(active) || active === last) {
    e.preventDefault();
    first.focus();
  }
}

export function enhanceDialogAccessibility(
  dialog: HTMLDialogElement,
  fallbackTrigger: HTMLElement | null
): void {
  const opener =
    document.activeElement instanceof HTMLElement ? document.activeElement : fallbackTrigger;
  dialog.addEventListener('close', () => {
    if (opener && opener.isConnected) {
      queueMicrotask(() => opener.focus({ preventScroll: true }));
    }
  });
}
