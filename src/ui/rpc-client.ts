// Workspace RPC transport. In deployment this runs inside Apps Script's HTML
// service, Cloudflare Workers Edge (/api/rpc), Android WebView (with native
// Keystore-backed Bearer token), or the local demo server. All paths send a
// typed Command and receive an RpcResponse; the server re-derives the actor
// from the authenticated session, so nothing here grants capability.
import type { Command, RpcResponse } from '../shared/contracts.js';

export interface OrbitDeskNativeBridge {
  isNative?(): boolean;
  getServerUrl?(): string;
  getSessionToken?(): string;
  refreshSession?(): string;
  openAuth?(url: string): void;
  openServerDialog?(): void;
  clearSession?(): void;
  signOut?(): void;
  setThemeMode?(mode: string): void;
  copyText?(text: string): boolean;
}

export function getNativeBridge(): OrbitDeskNativeBridge | undefined {
  return (window as unknown as { OrbitDeskNative?: OrbitDeskNativeBridge }).OrbitDeskNative;
}

export function safeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `od-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 12)}`;
}

export async function call(type: string, payload: Record<string, unknown> = {}): Promise<RpcResponse> {
  const command: Command = { type, requestId: safeUuid(), payload };
  const run = (window as unknown as { google?: { script?: { run?: any } } }).google?.script?.run;
  if (run) {
    return new Promise((resolve, reject) =>
      run
        .withSuccessHandler(resolve)
        .withFailureHandler((e: unknown) =>
          reject(new Error((e as { message?: string } | undefined)?.message || 'The server could not be reached.'))
        )
        .rpc(command)
    );
  }

  const sendFetch = async (token: string): Promise<{ response: Response; body: RpcResponse | null }> => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) {
      headers['authorization'] = `Bearer ${token}`;
    }
    if (type === 'draft.send' && payload.instruction === 'send') {
      headers['x-orbitdesk-confirm'] = 'send';
    }
    const response = await fetch('/api/rpc', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(command),
    });
    const timing = response.headers.get('server-timing');
    if (timing) (window as unknown as { __orbitdeskLastTiming?: string }).__orbitdeskLastTiming = timing;
    const body = (await response.json().catch(() => null)) as RpcResponse | null;
    return { response, body };
  };

  const bridge = getNativeBridge();
  const initialToken = bridge?.getSessionToken?.() || '';
  let { response, body } = await sendFetch(initialToken);

  const isUnauth =
    response.status === 401 ||
    Boolean(body && typeof body === 'object' && 'ok' in body && !body.ok && body.error?.code === 'UNAUTHENTICATED');

  if (isUnauth && typeof bridge?.refreshSession === 'function') {
    let refreshedToken = '';
    try {
      refreshedToken = bridge.refreshSession() || '';
    } catch {
      refreshedToken = '';
    }
    if (refreshedToken) {
      ({ response, body } = await sendFetch(refreshedToken));
    }
  }

  // Parse JSON body cleanly even on 401/403/400 so the UI can render structured login / error screens.
  if (body && typeof body === 'object' && 'ok' in body) {
    return body;
  }
  if (response.status === 401) {
    return { ok: false, error: { code: 'UNAUTHENTICATED', message: 'Sign in with Google to open your OrbitDesk workspace.' } };
  }
  if (!response.ok) {
    throw new Error(`Workspace request failed (${response.status}). Try again.`);
  }
  throw new Error('The workspace returned an unexpected response.');
}
