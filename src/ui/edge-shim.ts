// Edge RPC transport shim bundled and minified into the Cloudflare Worker / Node Edge HTML.
// Mirrors src/ui/rpc-client.ts including Android Keystore-backed Bearer token injection,
// single-retry refreshSession() on 401/UNAUTHENTICATED, explicit send confirmation header,
// and server-timing capture.
import type { Command, RpcResponse } from '../shared/contracts.js';
import type { WorkEnvoyNativeBridge } from './rpc-client.js';

interface WorkEnvoyEdgeWindow extends Window {
  __workenvoyEdge?: boolean;
  __workenvoyLastTiming?: string;
  WorkEnvoyNative?: WorkEnvoyNativeBridge;
  google?: {
    script?: {
      run?: unknown;
    };
  };
}

function getEdgeWindow(): WorkEnvoyEdgeWindow {
  return window as unknown as WorkEnvoyEdgeWindow;
}

function getNativeToken(bridge: WorkEnvoyNativeBridge | undefined): string {
  try {
    return typeof bridge?.getSessionToken === 'function' ? bridge.getSessionToken() || '' : '';
  } catch {
    return '';
  }
}

async function sendRpcFetch(
  cmd: Command,
  token: string,
  w: WorkEnvoyEdgeWindow
): Promise<{ response: Response; body: RpcResponse | null }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) {
    headers['authorization'] = `Bearer ${token}`;
  }
  if (cmd && cmd.type === 'draft.send' && cmd.payload && cmd.payload.instruction === 'send') {
    headers['x-workenvoy-confirm'] = 'send';
  }
  const response = await fetch('/api/rpc', {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(cmd),
  });
  const timing = response.headers.get('server-timing');
  if (timing) {
    w.__workenvoyLastTiming = timing;
  }
  const body = (await response.json().catch(() => null)) as RpcResponse | null;
  return { response, body };
}

function createRunner(
  ok: (res: RpcResponse) => void,
  fail: (err: unknown) => void,
  w: WorkEnvoyEdgeWindow
) {
  return {
    withSuccessHandler(fn: (res: RpcResponse) => void) {
      return createRunner(fn, fail, w);
    },
    withFailureHandler(fn: (err: unknown) => void) {
      return createRunner(ok, fn, w);
    },
    rpc(cmd: Command) {
      const bridge = w.WorkEnvoyNative;
      const initialToken = getNativeToken(bridge);
      sendRpcFetch(cmd, initialToken, w)
        .then(async ({ response, body }) => {
          const isUnauth =
            response.status === 401 ||
            Boolean(
              body &&
                typeof body === 'object' &&
                'ok' in body &&
                !body.ok &&
                body.error?.code === 'UNAUTHENTICATED'
            );

          if (isUnauth && typeof bridge?.refreshSession === 'function') {
            let refreshedToken = '';
            try {
              refreshedToken = bridge.refreshSession() || '';
            } catch {
              refreshedToken = '';
            }
            if (refreshedToken) {
              ({ response, body } = await sendRpcFetch(cmd, refreshedToken, w));
            }
          }

          if (body && typeof body === 'object' && 'ok' in body) {
            return body;
          }
          if (response.status === 401) {
            return {
              ok: false,
              error: {
                code: 'UNAUTHENTICATED',
                message: 'Sign in with Google to open your WorkEnvoy workspace.',
              },
            } as RpcResponse;
          }
          return {
            ok: false,
            error: {
              code: 'INVALID_RESPONSE',
              message: `Edge server returned HTTP ${response.status}`,
            },
          } as RpcResponse;
        })
        .then(ok, (err: unknown) => {
          fail(err || { message: 'Edge server unreachable.' });
        });
    },
  };
}

const w = getEdgeWindow();
if (!w.google?.script?.run) {
  w.__workenvoyEdge = true;
  w.google = {
    script: {
      run: createRunner(
        () => {},
        () => {},
        w
      ),
    },
  };
}
