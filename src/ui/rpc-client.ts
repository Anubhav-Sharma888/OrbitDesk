// Workspace RPC transport. In deployment this runs inside Apps Script's HTML
// service, Cloudflare Workers Edge (/api/rpc), Android WebView (with native
// Keystore-backed Bearer token), or the local demo server. All paths send a
// typed Command and receive an RpcResponse; the server re-derives the actor
// from the authenticated session, so nothing here grants capability.
import type { AgentPendingAction, AgentToolTrace, AiUsage, Command, RpcResponse, UiState } from '../shared/contracts.js';

export type AgentStreamResult =
  | { ok: true; state?: UiState; value?: unknown }
  | { ok: false; error: { code: string; message: string }; state?: UiState };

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

export interface AgentStreamHandlers {
  onTrace?: (trace: AgentToolTrace | Record<string, unknown>) => void;
  onDelta?: (delta: string, raw?: Record<string, unknown>) => void;
  onRoundReset?: (info: { round: number }) => void;
  onPendingAction?: (action: AgentPendingAction | Record<string, unknown>) => void;
  onUsage?: (usage: AiUsage | Record<string, unknown>) => void;
  onDone?: (data: Record<string, unknown>) => void;
  onError?: (error: { code: string; message: string }) => void;
}

export interface StreamAgentOptions {
  signal?: AbortSignal;
}

export interface ParsedSseFrame {
  event: string;
  data: string;
}

export function getNativeBridge(): OrbitDeskNativeBridge | undefined {
  if (typeof window === 'undefined') return undefined;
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
  const hasWindow = typeof window !== 'undefined';
  const run = hasWindow
    ? (window as unknown as { google?: { script?: { run?: any } } }).google?.script?.run
    : undefined;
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
    if (timing && hasWindow) {
      (window as unknown as { __orbitdeskLastTiming?: string }).__orbitdeskLastTiming = timing;
    }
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

function parseSseBlock(block: string): ParsedSseFrame | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colonIdx = rawLine.indexOf(':');
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      event = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

function parseJsonSafe(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractDeltaText(parsed: unknown, rawData: string): string {
  if (typeof parsed === 'string') return parsed;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.delta === 'string') return obj.delta;
  }
  return parsed === null ? rawData : '';
}

function normalizeStreamError(parsed: unknown, rawData: string): { code: string; message: string } {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const nested =
      obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code = typeof nested.code === 'string' && nested.code ? nested.code : 'STREAM_ERROR';
    const message =
      typeof nested.message === 'string' && nested.message
        ? nested.message
        : 'Agent stream encountered an error.';
    return { code, message };
  }
  return { code: 'STREAM_ERROR', message: rawData || 'Agent stream encountered an error.' };
}

function dispatchFallbackResult(res: RpcResponse, handlers: AgentStreamHandlers): AgentStreamResult {
  if (!res.ok) {
    handlers.onError?.(res.error);
    return res;
  }
  const value =
    res.value && typeof res.value === 'object' && !Array.isArray(res.value)
      ? (res.value as Record<string, unknown>)
      : {};
  const assistant =
    value.assistant && typeof value.assistant === 'object' && !Array.isArray(value.assistant)
      ? (value.assistant as Record<string, unknown>)
      : undefined;
  const traces = Array.isArray(value.toolTraces)
    ? value.toolTraces
    : Array.isArray(assistant?.toolTraces)
      ? assistant.toolTraces
      : [];
  for (const t of traces) {
    if (t && typeof t === 'object') handlers.onTrace?.(t as Record<string, unknown>);
  }
  const actions = Array.isArray(value.pendingActions)
    ? value.pendingActions
    : Array.isArray(assistant?.pendingActions)
      ? assistant.pendingActions
      : [];
  for (const a of actions) {
    if (a && typeof a === 'object') handlers.onPendingAction?.(a as Record<string, unknown>);
  }
  const assistantMeta =
    assistant?.agentMeta && typeof assistant.agentMeta === 'object' && !Array.isArray(assistant.agentMeta)
      ? (assistant.agentMeta as Record<string, unknown>)
      : undefined;
  const usage =
    value.usage && typeof value.usage === 'object'
      ? (value.usage as Record<string, unknown>)
      : assistantMeta?.usage && typeof assistantMeta.usage === 'object'
        ? (assistantMeta.usage as Record<string, unknown>)
        : undefined;
  if (usage) handlers.onUsage?.(usage);
  const text =
    typeof value.text === 'string'
      ? value.text
      : typeof assistant?.text === 'string'
        ? assistant.text
        : '';
  if (text) handlers.onDelta?.(text, { text });
  handlers.onDone?.(value);
  return res;
}

/**
 * Stream an agent turn via `POST /api/agent/stream` (SSE `event:` / `data:` frames),
 * retrying once after `bridge.refreshSession()` on `401` and cleanly falling back to
 * `call('agent.run', payload)` when the server returns `404`/`405` or non-SSE JSON.
 */
export async function streamAgent(
  payload: Record<string, unknown> = {},
  handlers: AgentStreamHandlers = {},
  options: StreamAgentOptions = {}
): Promise<AgentStreamResult> {
  const hasWindow = typeof window !== 'undefined';
  const win = hasWindow
    ? (window as unknown as { __orbitdeskEdge?: boolean; google?: { script?: { run?: unknown } } })
    : undefined;
  const gasRun = win?.google?.script?.run;
  if (gasRun && !win?.__orbitdeskEdge) {
    const fallback = await call('agent.run', payload);
    return dispatchFallbackResult(fallback, handlers);
  }

  const command: Command = { type: 'agent.run', requestId: safeUuid(), payload };
  const sendFetch = async (token: string): Promise<Response> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (token) {
      headers['authorization'] = `Bearer ${token}`;
    }
    const response = await fetch('/api/agent/stream', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(command),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const timing = response.headers.get('server-timing');
    if (timing && hasWindow) {
      (window as unknown as { __orbitdeskLastTiming?: string }).__orbitdeskLastTiming = timing;
    }
    return response;
  };

  const bridge = getNativeBridge();
  const initialToken = bridge?.getSessionToken?.() || '';
  let response: Response;
  try {
    response = await sendFetch(initialToken);
    if (response.status === 401 && typeof bridge?.refreshSession === 'function') {
      let refreshedToken = '';
      try {
        refreshedToken = bridge.refreshSession() || '';
      } catch {
        refreshedToken = '';
      }
      if (refreshedToken) {
        response = await sendFetch(refreshedToken);
      }
    }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return { ok: false, error: { code: 'ABORTED', message: 'Stopped generating.' } };
    }
    throw err;
  }

  if (response.status === 404 || response.status === 405) {
    const fallback = await call('agent.run', payload);
    return dispatchFallbackResult(fallback, handlers);
  }

  if (response.status === 401) {
    const error = {
      code: 'UNAUTHENTICATED',
      message: 'Sign in with Google to open your OrbitDesk workspace.',
    };
    handlers.onError?.(error);
    return { ok: false, error };
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    const body = (await response.json().catch(() => null)) as RpcResponse | null;
    if (body && typeof body === 'object' && 'ok' in body && !body.ok && body.error?.code === 'UNAUTHENTICATED') {
      handlers.onError?.(body.error);
      return body;
    }
    if (response.status === 403 && body && typeof body === 'object' && 'ok' in body && !body.ok) {
      handlers.onError?.(body.error);
      return body;
    }
    // Non-SSE JSON (or unsupported stream response): fall back cleanly to RPC agent.run.
    const fallback = await call('agent.run', payload);
    return dispatchFallbackResult(fallback, handlers);
  }

  if (!response.body) {
    const fallback = await call('agent.run', payload);
    return dispatchFallbackResult(fallback, handlers);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let donePayload: Record<string, unknown> | null = null;
  let errorPayload: { code: string; message: string } | null = null;
  let accumulatedDelta = '';
  const collectedTraces: unknown[] = [];
  const collectedActions: unknown[] = [];
  let lastUsage: Record<string, unknown> | undefined;

  const processFrame = (frame: ParsedSseFrame): void => {
    const parsed = parseJsonSafe(frame.data);
    switch (frame.event) {
      case 'trace': {
        const trace =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { summary: frame.data };
        collectedTraces.push(trace);
        handlers.onTrace?.(trace);
        break;
      }
      case 'delta': {
        const text = extractDeltaText(parsed, frame.data);
        if (text) accumulatedDelta += text;
        const rawObj =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
        handlers.onDelta?.(text, rawObj);
        break;
      }
      case 'round_reset': {
        accumulatedDelta = '';
        const roundVal =
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof (parsed as Record<string, unknown>).round === 'number'
            ? ((parsed as Record<string, unknown>).round as number)
            : 1;
        handlers.onRoundReset?.({ round: roundVal });
        break;
      }
      case 'pending_action': {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const action = parsed as Record<string, unknown>;
          collectedActions.push(action);
          handlers.onPendingAction?.(action);
        }
        break;
      }
      case 'usage': {
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          lastUsage = parsed as Record<string, unknown>;
          handlers.onUsage?.(lastUsage);
        }
        break;
      }
      case 'done': {
        const obj =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { text: accumulatedDelta };
        donePayload = obj;
        handlers.onDone?.(obj);
        break;
      }
      case 'error': {
        const err = normalizeStreamError(parsed, frame.data);
        errorPayload = err;
        handlers.onError?.(err);
        break;
      }
      default:
        break;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        buffer += decoder.decode(value, { stream: true });
      }
      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        const sepMatch = buffer.slice(boundary).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(boundary + (sepMatch ? sepMatch[0].length : 2));
        const frame = parseSseBlock(block);
        if (frame) processFrame(frame);
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const trailing = parseSseBlock(buffer.trim());
      if (trailing) processFrame(trailing);
    }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
      return { ok: false, error: { code: 'ABORTED', message: 'Stopped generating.' } };
    }
    throw err;
  } finally {
    reader.releaseLock();
  }

  if (errorPayload) {
    return { ok: false, error: errorPayload };
  }
  if (donePayload !== null) {
    const doneObj = donePayload as Record<string, unknown>;
    const state =
      doneObj.state && typeof doneObj.state === 'object' && !Array.isArray(doneObj.state)
        ? (doneObj.state as UiState)
        : undefined;
    const value = doneObj.value !== undefined ? doneObj.value : doneObj;
    return state ? { ok: true, state, value } : { ok: true, value };
  }
  return {
    ok: true,
    value: {
      text: accumulatedDelta,
      toolTraces: collectedTraces,
      pendingActions: collectedActions,
      ...(lastUsage ? { usage: lastUsage } : {}),
    },
  };
}
