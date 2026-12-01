// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Launch the Amazon DCV native client from a `dcv://` link and guess whether
 * it opened.
 *
 * Browsers don't tell a page whether an app handles a URL scheme. When the
 * client opens, the page becomes hidden (`visibilitychange`), or the browser
 * window loses focus (`blur`) and is still unfocused at the timeout. Otherwise
 * we report `not-detected`. That is a guess: a user who takes longer than the
 * timeout to answer the browser's "Open Amazon DCV?" prompt also gets
 * `not-detected`, so callers should word their UI as a question.
 */

/** Official Amazon DCV client download page. */
export const DCV_CLIENT_DOWNLOAD_URL = 'https://www.amazondcv.com/';

export const DCV_LAUNCH_TIMEOUT_MS = 3500;

export type DcvLaunchResult = 'launched' | 'not-detected';

/**
 * - `top`: set `window.location.href`. Chromium (Chrome, Edge) hands an
 *   external scheme to the OS without leaving the page, and it does so even
 *   after the POST /dcv round-trip has used up the click's user activation.
 *   Chromium can block an external-protocol launch from an iframe without
 *   fresh user activation, so `top` is the safe choice there.
 * - `iframe`: navigate a hidden iframe. Firefox replaces the whole page with
 *   "The address wasn't understood" when a top-level navigation hits an
 *   unregistered scheme; inside an iframe that error stays hidden.
 */
export type DcvLaunchMethod = 'top' | 'iframe';

export function defaultLaunchMethod(userAgent: string = navigator.userAgent): DcvLaunchMethod {
  return /firefox\//i.test(userAgent) ? 'iframe' : 'top';
}

/** Turn the `connectionUrl` / `quicConnectionUrl` from POST /dcv into a `dcv://` link. */
export function toDcvClientUrl(connectionUrl: string): string {
  return connectionUrl.replace(/^https:\/\//, 'dcv://');
}

/*
 * Shared connect-URL helper. Every Connect button in the console goes
 * through `nativeClientUrl` (native client) or `openBrowserViewer` (browser).
 */

/**
 * How the native client reaches the Connection Gateway: `quic` (UDP, the
 * `quicConnectionUrl` port) or `websocket` (TCP, the `connectionUrl` port), for
 * networks that block UDP. Admins choose it in Settings
 * (`nativeClientTransport` in GET /settings).
 */
export type NativeClientTransport = 'quic' | 'websocket';

export const DEFAULT_NATIVE_CLIENT_TRANSPORT: NativeClientTransport = 'quic';

/** Read the transport from a GET /settings response; anything unknown means QUIC. */
export function parseNativeClientTransport(value: unknown): NativeClientTransport {
  return value === 'websocket' ? 'websocket' : DEFAULT_NATIVE_CLIENT_TRANSPORT;
}

/** The URLs that POST /dcv `create-session` returns for the native client. */
export interface NativeClientUrls {
  connectionUrl?: string;
  quicConnectionUrl?: string;
}

/**
 * The `dcv://` link that opens this session in the native client. The Amazon
 * DCV clients read two optional query parameters from it:
 * - `webPort`: the gateway's TCP (WebSocket/HTTPS) port. Without it the client
 *   assumes the URL's port, which for QUIC links is UDP-only on the gateway.
 *   Clients use it for HTTPS resources, and some retry a failed QUIC connection
 *   over WebSocket on it.
 * - `transport=websocket`: connect over TCP and skip QUIC entirely (#47). This
 *   is the reliable choice when UDP is blocked.
 */
export function nativeClientUrl(
  session: NativeClientUrls,
  transport: NativeClientTransport = DEFAULT_NATIVE_CLIENT_TRANSPORT,
): string {
  const { connectionUrl, quicConnectionUrl } = session;
  if (transport === 'websocket' || !quicConnectionUrl) {
    if (!connectionUrl) throw new Error('The session response has no connection URL');
    const url = toDcvClientUrl(connectionUrl);
    return transport === 'websocket' ? withQueryParam(url, 'transport', 'websocket') : url;
  }
  const webPort = connectionUrl ? new URL(connectionUrl).port : '';
  const url = toDcvClientUrl(quicConnectionUrl);
  return webPort ? withQueryParam(url, 'webPort', webPort) : url;
}

/** Add `name=value` to a URL's query, leaving the rest (the token) exactly as it is. */
function withQueryParam(url: string, name: string, value: string): string {
  const hashAt = url.indexOf('#');
  const base = hashAt === -1 ? url : url.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : url.slice(hashAt);
  const separator = base.includes('?') ? (base.endsWith('?') ? '' : '&') : '?';
  return `${base}${separator}${encodeURIComponent(name)}=${encodeURIComponent(value)}${fragment}`;
}

/** Console path of the in-browser viewer for a workstation. */
export function browserViewerPath(instanceId: string): string {
  return `/connect/${encodeURIComponent(instanceId)}`;
}

/**
 * Open the in-browser viewer in a new tab. Call it straight from the click
 * handler, before any `await`, so popup blockers allow it. The viewer page
 * starts the DCV session itself.
 *
 * No `noopener`: the page is this console's own origin, and keeping the opener
 * makes the browser copy this tab's sessionStorage, where the console keeps
 * its sign-in, into the new tab (HTML "copy session storage" on window.open).
 * A tab opened another way shows the sign-in page first.
 */
export function openBrowserViewer(instanceId: string): void {
  window.open(browserViewerPath(instanceId), '_blank');
}

export interface LaunchDcvClientOptions {
  timeoutMs?: number;
  method?: DcvLaunchMethod;
  /** Aborting stops detection at once: listeners, timer and iframe are removed and the result is `not-detected`. */
  signal?: AbortSignal;
}

/**
 * Set this localStorage key to '1' to log what launch detection sees: each
 * blur, focus, visibilitychange and pagehide with the time since the launch,
 * and the result with its reason. For debugging false "didn't open"
 * prompts. The log never includes the link (it carries the session token).
 */
export const DEBUG_LAUNCH_STORAGE_KEY = 'mrm.debugLaunch';

function launchDebugEnabled(): boolean {
  try {
    return window.localStorage?.getItem(DEBUG_LAUNCH_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function launchDcvClient(
  url: string,
  { timeoutMs = DCV_LAUNCH_TIMEOUT_MS, method = defaultLaunchMethod(), signal }: LaunchDcvClientOptions = {},
): Promise<DcvLaunchResult> {
  if (signal?.aborted) return Promise.resolve('not-detected');
  const debug = launchDebugEnabled();
  const startedAt = performance.now();
  const log = (event: string, detail: Record<string, unknown> = {}) => {
    if (!debug) return;
    console.log(`[${DEBUG_LAUNCH_STORAGE_KEY}] +${Math.round(performance.now() - startedAt)} ms ${event}`, {
      hasFocus: document.hasFocus(),
      visibilityState: document.visibilityState,
      ...detail,
    });
  };
  return new Promise((resolve) => {
    let iframe: HTMLIFrameElement | null = null;
    let settled = false;

    const finish = (result: DcvLaunchResult, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      signal?.removeEventListener('abort', onAbort);
      if (debug) {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('pagehide', onPageHide);
      }
      iframe?.remove();
      iframe = null;
      log(`result: ${result}`, { reason, blurred });
      resolve(result);
    };
    // A blur alone isn't proof: a browser or OS prompt, or a click into
    // DevTools, blurs the window briefly and hands focus back. So a blur is
    // only counted if the window still doesn't have focus at the deadline.
    let blurred = false;
    const onBlur = () => {
      blurred = true;
      log('blur');
    };
    const onVisibilityChange = () => {
      log('visibilitychange');
      if (document.visibilityState === 'hidden') finish('launched', 'page hidden');
    };
    // Logged only; they don't change the result.
    const onFocus = () => log('focus');
    const onPageHide = () => log('pagehide');

    const onAbort = () => finish('not-detected', 'aborted');

    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (debug) {
      window.addEventListener('focus', onFocus);
      window.addEventListener('pagehide', onPageHide);
    }
    signal?.addEventListener('abort', onAbort);
    const timeoutId = setTimeout(() => {
      if (!blurred) finish('not-detected', 'no blur before the deadline');
      else if (document.hasFocus()) finish('not-detected', 'blurred, but focus was back at the deadline');
      else finish('launched', 'blurred and still without focus at the deadline');
    }, timeoutMs);

    log('launch', { method, timeoutMs });
    try {
      if (method === 'iframe') {
        iframe = document.createElement('iframe');
        iframe.style.display = 'none';
        document.body.appendChild(iframe);
        iframe.src = url;
      } else {
        window.location.href = url;
      }
    } catch (error) {
      console.error('Could not open the DCV client link:', error);
      finish('not-detected', 'opening the link threw');
    }
  });
}
