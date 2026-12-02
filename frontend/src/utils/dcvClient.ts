// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Open the Amazon DCV native client from a `dcv://` link, and check with the
 * DCV server whether it connected.
 *
 * Browsers don't tell a page whether an app handles a URL scheme, and focus
 * events can't stand in for that: macOS can open the client behind the
 * browser, so the page never blurs although the client connected (#69). The
 * console asks the server for the session's connection count instead
 * (`waitForNativeConnection`).
 */

/** Official Amazon DCV client download page. */
export const DCV_CLIENT_DOWNLOAD_URL = 'https://www.amazondcv.com/';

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
  /**
   * The protocol resolved for this caller and workstation (#138): a set
   * workstation or user override over the Settings value, and TCP when the
   * two overrides differ.
   * When present it wins over the `fallbackTransport` argument of `nativeClientUrl`.
   */
  nativeClientTransport?: unknown;
}

/** A workstation or user override: a protocol, or `null` for no override at that level. */
export type NativeClientTransportOverride = NativeClientTransport | null;

/** Read an override from an API response; anything unknown means no override. */
export function parseNativeClientTransportOverride(value: unknown): NativeClientTransportOverride {
  return value === 'quic' || value === 'websocket' ? value : null;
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
 *
 * `fallbackTransport` is the Settings value from GET /settings. The session's own
 * `nativeClientTransport`, resolved by POST /dcv, wins when present.
 */
export function nativeClientUrl(
  session: NativeClientUrls,
  fallbackTransport: NativeClientTransport = DEFAULT_NATIVE_CLIENT_TRANSPORT,
): string {
  const { connectionUrl, quicConnectionUrl } = session;
  const transport = session.nativeClientTransport === undefined
    ? fallbackTransport
    : parseNativeClientTransport(session.nativeClientTransport);
  if (transport === 'websocket' || !quicConnectionUrl) {
    if (!connectionUrl) throw new Error('The session response has no connection URL');
    const url = toDcvClientUrl(connectionUrl);
    return transport === 'websocket' ? withQueryParam(url, 'transport', 'websocket') : url;
  }
  const webPort = connectionUrl ? new URL(connectionUrl).port : '';
  const url = toDcvClientUrl(quicConnectionUrl);
  return webPort ? withQueryParam(url, 'webPort', webPort) : url;
}

/*
 * Did the native client connect? (#69, #139)
 *
 * After any native client link opens (QUIC or TCP), the console asks POST /dcv
 * get-session-connections for the session's connection count. When no client
 * has connected after about 20 seconds, it shows one hint: download the
 * client, connect in the browser, and for a QUIC link Retry over TCP with the
 * same session.
 */

/** Wait this long for a native client connection before showing the hint. */
export const NATIVE_CONNECT_CHECK_MS = 20000;
/** Keep checking this long after that, so the hint closes if the client connects late. */
export const NATIVE_CONNECT_LATE_MS = 40000;
/** Poll this often during the first `NATIVE_CONNECT_FAST_WINDOW_MS`, when most clients connect. */
export const NATIVE_CONNECT_FAST_POLL_MS = 2000;
export const NATIVE_CONNECT_FAST_WINDOW_MS = 10000;
/** Poll this often after that. */
export const NATIVE_CONNECT_POLL_MS = 4000;

/** What the console needs to check a native client launch. */
export interface NativeConnectionCheck {
  serverId: string;
  sessionId: string;
  /** The same session as a TCP (`transport=websocket`) link. Only for a QUIC link, which can be retried over TCP. */
  tcpUrl?: string;
}

/**
 * The check for a create-session response, or undefined when the response
 * lacks a session ID or the server ID is missing (then nothing is checked).
 */
export function nativeConnectionCheck(
  session: NativeClientUrls & { sessionId?: unknown },
  serverId: string | undefined,
  fallbackTransport: NativeClientTransport = DEFAULT_NATIVE_CLIENT_TRANSPORT,
): NativeConnectionCheck | undefined {
  if (!serverId || typeof session.sessionId !== 'string' || !session.sessionId) return undefined;
  const check: NativeConnectionCheck = { serverId, sessionId: session.sessionId };
  const transport = session.nativeClientTransport === undefined
    ? fallbackTransport
    : parseNativeClientTransport(session.nativeClientTransport);
  // nativeClientUrl opens the TCP URL when there is no QUIC URL, so only a
  // link that really is QUIC gets Retry over TCP.
  if (transport === 'quic' && session.quicConnectionUrl && session.connectionUrl) {
    check.tcpUrl = nativeClientUrl({ ...session, nativeClientTransport: 'websocket' });
  }
  return check;
}

export type NativeConnectionResult = 'connected' | 'not-connected' | 'unknown';

export interface WaitForNativeConnectionOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** Poll every `fastIntervalMs` while less than `fastWindowMs` has passed. */
  fastIntervalMs?: number;
  fastWindowMs?: number;
  signal?: AbortSignal;
}

/**
 * Poll the connection count until a client connects or `timeoutMs` passes.
 * `not-connected` only when the last poll answered 0. `unknown` when that
 * poll failed (for example a regional hub that hasn't been updated to the
 * version with get-session-connections) or the wait was aborted, so the
 * console only reports a failure it actually saw.
 */
export async function waitForNativeConnection(
  getConnectionCount: () => Promise<number>,
  {
    timeoutMs = NATIVE_CONNECT_CHECK_MS,
    intervalMs = NATIVE_CONNECT_POLL_MS,
    fastIntervalMs = NATIVE_CONNECT_FAST_POLL_MS,
    fastWindowMs = NATIVE_CONNECT_FAST_WINDOW_MS,
    signal,
  }: WaitForNativeConnectionOptions = {},
): Promise<NativeConnectionResult> {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastAnswer: 'none' | 'zero' | 'failed' = 'none';
  while (!signal?.aborted) {
    const interval = Date.now() - start < fastWindowMs ? fastIntervalMs : intervalMs;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(interval, Math.max(0, deadline - Date.now())));
      signal?.addEventListener('abort', done);
    });
    if (signal?.aborted) break;
    try {
      const count = await getConnectionCount();
      if (count > 0) return 'connected';
      lastAnswer = 'zero';
    } catch {
      // A failed poll proves nothing either way.
      lastAnswer = 'failed';
    }
    if (Date.now() >= deadline) break;
  }
  return lastAnswer === 'zero' && !signal?.aborted ? 'not-connected' : 'unknown';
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

/**
 * How long the hidden iframe stays in the page. Firefox may still be asking
 * "Open Amazon DCV?" for it, so it isn't removed at once.
 */
export const DCV_LINK_IFRAME_MS = 3500;

/**
 * Open a `dcv://` link. The browser gives no result for a custom scheme, so
 * this returns nothing; check the connection with `waitForNativeConnection`.
 */
export function openDcvClientLink(
  url: string,
  { method = defaultLaunchMethod() }: { method?: DcvLaunchMethod } = {},
): void {
  try {
    if (method === 'iframe') {
      const iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      document.body.appendChild(iframe);
      iframe.src = url;
      setTimeout(() => iframe.remove(), DCV_LINK_IFRAME_MS);
    } else {
      window.location.href = url;
    }
  } catch (error) {
    // The connection check still runs and shows the hint when nothing connects.
    console.error('Could not open the DCV client link:', error);
  }
}
