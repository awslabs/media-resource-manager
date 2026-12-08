// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the DCV client link helpers and the native client
 * connection check (#69, #139).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  DCV_LINK_IFRAME_MS,
  defaultLaunchMethod,
  openDcvClientLink,
  toDcvClientUrl,
  nativeClientUrl,
  parseNativeClientTransport,
  parseNativeClientTransportOverride,
  nativeConnectionCheck,
  waitForNativeConnection,
  NATIVE_CONNECT_CHECK_MS,
  NATIVE_CONNECT_FAST_POLL_MS,
  NATIVE_CONNECT_FAST_WINDOW_MS,
  NATIVE_CONNECT_POLL_MS,
  browserViewerPath,
  openBrowserViewer,
} from './dcvClient';

const LINK = 'dcv://workstation.example.com:8444/?authToken=test#session';

describe('openDcvClientLink', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('opens the link in a hidden iframe and removes it after a few seconds', () => {
    openDcvClientLink(LINK, { method: 'iframe' });
    const iframe = document.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.style.display).toBe('none');
    expect(iframe!.getAttribute('src')).toBe(LINK);

    vi.advanceTimersByTime(DCV_LINK_IFRAME_MS - 1);
    expect(document.querySelector('iframe')).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.querySelector('iframe')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses a top-level navigation with no iframe, and listens for no focus events', () => {
    // jsdom prints "Not implemented: navigation" for the dcv:// link.
    const addWindow = vi.spyOn(window, 'addEventListener');
    const addDocument = vi.spyOn(document, 'addEventListener');
    openDcvClientLink(LINK, { method: 'top' });
    expect(document.querySelector('iframe')).toBeNull();
    expect(addWindow).not.toHaveBeenCalledWith('blur', expect.anything());
    expect(addDocument).not.toHaveBeenCalledWith('visibilitychange', expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('defaultLaunchMethod', () => {
  it('uses an iframe in Firefox and a top-level navigation in Chromium browsers', () => {
    expect(defaultLaunchMethod('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0')).toBe('iframe');
    expect(defaultLaunchMethod('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe('top');
    expect(defaultLaunchMethod('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('top');
  });
});

describe('toDcvClientUrl', () => {
  it('swaps only the leading https:// for dcv://', () => {
    expect(toDcvClientUrl('https://ws.example.com:8444/?q=https://x#s')).toBe('dcv://ws.example.com:8444/?q=https://x#s');
  });
});

describe('nativeClientUrl', () => {
  const session = {
    connectionUrl: 'https://gw.example.com:8443/?authToken=t#s',
    quicConnectionUrl: 'https://gw.example.com:8444/?authToken=t#s',
  };

  it('uses the QUIC URL by default, with webPort so Auto can fall back to TCP (#47)', () => {
    expect(nativeClientUrl(session)).toBe('dcv://gw.example.com:8444/?authToken=t&webPort=8443#s');
    expect(nativeClientUrl(session, 'quic')).toBe('dcv://gw.example.com:8444/?authToken=t&webPort=8443#s');
  });

  it('uses the TCP URL with transport=websocket for websocket, even when a QUIC URL exists (#47)', () => {
    expect(nativeClientUrl(session, 'websocket')).toBe('dcv://gw.example.com:8443/?authToken=t&transport=websocket#s');
  });

  it('leaves the token exactly as the session manager wrote it', () => {
    const raw = 'abc-_.~XYZ019/+=';
    expect(nativeClientUrl({
      connectionUrl: `https://gw.example.com:8443/?authToken=${raw}#s`,
      quicConnectionUrl: `https://gw.example.com:8444/?authToken=${raw}#s`,
    })).toBe(`dcv://gw.example.com:8444/?authToken=${raw}&webPort=8443#s`);
  });

  it('adds a query when the URL has none', () => {
    expect(nativeClientUrl({ connectionUrl: 'https://gw.example.com:8443/#s' }, 'websocket'))
      .toBe('dcv://gw.example.com:8443/?transport=websocket#s');
  });

  it('falls back to connectionUrl when there is no QUIC URL', () => {
    expect(nativeClientUrl({ connectionUrl: session.connectionUrl }, 'quic')).toBe('dcv://gw.example.com:8443/?authToken=t#s');
  });

  it('throws when the response has no usable URL', () => {
    expect(() => nativeClientUrl({})).toThrow(/no connection URL/);
    expect(() => nativeClientUrl({ quicConnectionUrl: session.quicConnectionUrl }, 'websocket')).toThrow(/no connection URL/);
  });

  describe('with the protocol POST /dcv resolved (#138)', () => {
    const tcp = 'dcv://gw.example.com:8443/?authToken=t&transport=websocket#s';
    const quic = 'dcv://gw.example.com:8444/?authToken=t&webPort=8443#s';

    it('connects over TCP when an override resolved to websocket, though Settings say QUIC', () => {
      expect(nativeClientUrl({ ...session, nativeClientTransport: 'websocket' }, 'quic')).toBe(tcp);
    });

    it('connects over QUIC when an override resolved to quic, though Settings say TCP', () => {
      expect(nativeClientUrl({ ...session, nativeClientTransport: 'quic' }, 'websocket')).toBe(quic);
    });

    it('uses the Settings value when the response has no resolved protocol', () => {
      expect(nativeClientUrl(session, 'websocket')).toBe(tcp);
      expect(nativeClientUrl(session, 'quic')).toBe(quic);
    });

    it('treats an unknown resolved value as QUIC, like GET /settings', () => {
      expect(nativeClientUrl({ ...session, nativeClientTransport: 'tcp' }, 'websocket')).toBe(quic);
    });
  });
});

describe('nativeConnectionCheck (#139)', () => {
  const session = {
    sessionId: 's',
    connectionUrl: 'https://gw.example.com:8443/?authToken=t#s',
    quicConnectionUrl: 'https://gw.example.com:8444/?authToken=t#s',
  };

  it('checks a QUIC link and retries the same session over TCP', () => {
    expect(nativeConnectionCheck(session, 'i-1', 'quic')).toEqual({
      serverId: 'i-1',
      sessionId: 's',
      tcpUrl: 'dcv://gw.example.com:8443/?authToken=t&transport=websocket#s',
    });
    expect(nativeConnectionCheck({ ...session, nativeClientTransport: 'quic' }, 'i-1', 'websocket')?.sessionId).toBe('s');
  });

  it('checks a TCP link too (#69), with nothing to retry', () => {
    const tcpOnly = { serverId: 'i-1', sessionId: 's' };
    expect(nativeConnectionCheck(session, 'i-1', 'websocket')).toEqual(tcpOnly);
    expect(nativeConnectionCheck({ ...session, nativeClientTransport: 'websocket' }, 'i-1', 'quic')).toEqual(tcpOnly);
    // No QUIC URL: nativeClientUrl opens the TCP URL, so there is no retry.
    expect(nativeConnectionCheck({ ...session, quicConnectionUrl: undefined }, 'i-1')).toEqual(tcpOnly);
  });

  it('checks nothing without a session ID or server ID', () => {
    expect(nativeConnectionCheck({ ...session, sessionId: undefined }, 'i-1')).toBeUndefined();
    expect(nativeConnectionCheck({ ...session, sessionId: '' }, 'i-1')).toBeUndefined();
    expect(nativeConnectionCheck(session, undefined)).toBeUndefined();
  });
});

describe('waitForNativeConnection (#69, #139)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function run(counts: Array<number | Error>, timeoutMs = NATIVE_CONNECT_CHECK_MS, signal?: AbortSignal) {
    const times: number[] = [];
    const start = Date.now();
    const get = vi.fn(async () => {
      times.push(Date.now() - start);
      const next = counts.length > 1 ? counts.shift()! : counts[0];
      if (next instanceof Error) throw next;
      return next;
    });
    const done = waitForNativeConnection(get, { timeoutMs, signal });
    await vi.advanceTimersByTimeAsync(timeoutMs + 1000);
    return { result: await done, calls: get.mock.calls.length, times };
  }

  it('polls every 2 s for the first 10 s, then every 4 s, up to the 20 s deadline', async () => {
    expect(NATIVE_CONNECT_FAST_POLL_MS).toBe(2000);
    expect(NATIVE_CONNECT_FAST_WINDOW_MS).toBe(10000);
    expect(NATIVE_CONNECT_POLL_MS).toBe(4000);
    expect(NATIVE_CONNECT_CHECK_MS).toBe(20000);
    const { times } = await run([0]);
    expect(times).toEqual([2000, 4000, 6000, 8000, 10000, 14000, 18000, 20000]);
  });

  it('is connected as soon as a poll sees a connection', async () => {
    expect(await run([0, 1])).toMatchObject({ result: 'connected', calls: 2 });
  });

  it('is not-connected when every poll answers 0 until the deadline', async () => {
    expect(await run([0])).toMatchObject({ result: 'not-connected', calls: 8 });
  });

  it('is not-connected when early polls fail and the last answers 0', async () => {
    expect((await run([new Error('500'), 0])).result).toBe('not-connected');
  });

  it('is unknown when the last poll fails, though earlier ones answered 0', async () => {
    expect((await run([0, 0, 0, new Error('502')])).result).toBe('unknown');
  });

  it('is unknown when no poll gets an answer', async () => {
    expect((await run([new Error('400 Unknown action')])).result).toBe('unknown');
  });

  it('polls at the slow interval only when the fast window is 0 (the late check)', async () => {
    const get = vi.fn(async () => 0);
    const done = waitForNativeConnection(get, { timeoutMs: 12000, fastWindowMs: 0 });
    await vi.advanceTimersByTimeAsync(13000);
    expect(await done).toBe('not-connected');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('is unknown and stops polling when aborted', async () => {
    const controller = new AbortController();
    const get = vi.fn(async () => 0);
    const done = waitForNativeConnection(get, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(2000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(20000);
    expect(await done).toBe('unknown');
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('parseNativeClientTransportOverride', () => {
  it('keeps quic and websocket and maps anything else to no override', () => {
    expect(parseNativeClientTransportOverride('websocket')).toBe('websocket');
    expect(parseNativeClientTransportOverride('quic')).toBe('quic');
    expect(parseNativeClientTransportOverride(null)).toBeNull();
    expect(parseNativeClientTransportOverride(undefined)).toBeNull();
    expect(parseNativeClientTransportOverride('tcp')).toBeNull();
  });
});

describe('parseNativeClientTransport', () => {
  it('accepts websocket and maps anything else to quic', () => {
    expect(parseNativeClientTransport('websocket')).toBe('websocket');
    expect(parseNativeClientTransport('quic')).toBe('quic');
    expect(parseNativeClientTransport(undefined)).toBe('quic');
    expect(parseNativeClientTransport('tcp')).toBe('quic');
  });
});

describe('browser viewer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('builds an encoded /connect path', () => {
    expect(browserViewerPath('i-0123456789abcdef0')).toBe('/connect/i-0123456789abcdef0');
    expect(browserViewerPath('a/b?c')).toBe('/connect/a%2Fb%3Fc');
  });

  it('opens the viewer in a new tab without noopener, so the sign-in in sessionStorage is copied', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    openBrowserViewer('i-0123456789abcdef0');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('/connect/i-0123456789abcdef0', '_blank');
  });
});
