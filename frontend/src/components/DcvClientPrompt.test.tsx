// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The native client connection check (#69, #139). After any dcv:// link
 * opens, the hook polls the session's connection count. A connection shows
 * nothing; none by about 20 seconds shows one hint; a check that fails shows
 * nothing. The link opener and the API are mocked; the hint is the real
 * Ant Design notification.
 *
 * No test here sends a blur or visibilitychange: a client that macOS opens
 * behind the browser gives the page neither (#69, launch matrix row 1).
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const openLink = vi.fn();
const getSessionConnections = vi.fn();

vi.mock('../utils/dcvClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/dcvClient')>()),
  openDcvClientLink: (...args: unknown[]) => openLink(...args),
}));
vi.mock('../utils/dcvApi', () => ({
  DcvApiService: { getSessionConnections: (...args: unknown[]) => getSessionConnections(...args) },
}));

import { DcvClientDownloadLink, useDcvClientPrompt } from './DcvClientPrompt';
import {
  DCV_CLIENT_DOWNLOAD_URL,
  NATIVE_CONNECT_CHECK_MS,
  NATIVE_CONNECT_FAST_WINDOW_MS,
  NATIVE_CONNECT_LATE_MS,
  type NativeConnectionCheck,
} from '../utils/dcvClient';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const INSTANCE = 'ws-1234567890abcdef0';
const QUIC_URL = 'dcv://gw.example.com:8444/?authToken=t&webPort=8443#sess-1';
const TCP_URL = 'dcv://gw.example.com:8443/?authToken=t&transport=websocket#sess-1';
const QUIC_CHECK: NativeConnectionCheck = { serverId: INSTANCE, sessionId: 'sess-1', tcpUrl: TCP_URL };
const TCP_CHECK: NativeConnectionCheck = { serverId: INSTANCE, sessionId: 'sess-1' };

let connect: (dcvUrl: string, instanceId?: string, check?: NativeConnectionCheck) => unknown;
let browserSessionsEnabled = true;

function Harness() {
  const prompt = useDcvClientPrompt(browserSessionsEnabled);
  connect = prompt.connectWithClient;
  return prompt.promptModal;
}

/** Every warning on screen: a hint, or any dialog (the old "didn't open" prompt). */
function warnings(): string[] {
  const notices = Array.from(document.querySelectorAll('.ant-notification-notice'))
    .filter((el) => !/-leave/.test(el.closest('.ant-notification-notice-wrapper')?.className ?? ''))
    .map((el) => el.querySelector('.ant-notification-notice-title, .ant-notification-notice-message')?.textContent ?? '?');
  const dialogs = Array.from(document.querySelectorAll('.ant-modal-wrap'))
    .filter((el) => (el as HTMLElement).style.display !== 'none')
    .map((el) => el.querySelector('.ant-modal-title')?.textContent ?? '?');
  return [...notices, ...dialogs];
}

function hintButtons(): string[] {
  return Array.from(document.querySelectorAll('.ant-notification-notice-actions .ant-btn'))
    .map((b) => b.textContent?.trim() ?? '');
}

function button(label: string): HTMLElement {
  const found = Array.from(document.querySelectorAll<HTMLElement>('.ant-notification-notice-actions .ant-btn'))
    .find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no button "${label}"`);
  return found;
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('native client connection check', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    browserSessionsEnabled = true;
    vi.useFakeTimers();
    openLink.mockReset();
    getSessionConnections.mockReset().mockResolvedValue(0);
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: false, media: query, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      }),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<Harness />));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  async function connectWith(url: string, check: NativeConnectionCheck | undefined) {
    await act(async () => {
      await connect(url, INSTANCE, check);
    });
  }

  it('opens the link and shows nothing when the first poll sees a connection', async () => {
    getSessionConnections.mockResolvedValue(1);
    await connectWith(QUIC_URL, QUIC_CHECK);
    expect(openLink).toHaveBeenCalledWith(QUIC_URL);
    await advance(NATIVE_CONNECT_CHECK_MS + NATIVE_CONNECT_LATE_MS);
    expect(warnings()).toEqual([]);
    expect(getSessionConnections).toHaveBeenCalledTimes(1);
    expect(getSessionConnections).toHaveBeenCalledWith(INSTANCE, 'sess-1');
  });

  it('shows nothing when the client connects late, after the fast polls', async () => {
    let connected = false;
    getSessionConnections.mockImplementation(async () => (connected ? 1 : 0));
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_FAST_WINDOW_MS + 1000);
    connected = true;
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(warnings()).toEqual([]);
  });

  it('polls every 2 seconds for 10 seconds, then every 4 seconds', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(10000);
    expect(getSessionConnections).toHaveBeenCalledTimes(5);
    await advance(4000);
    expect(getSessionConnections).toHaveBeenCalledTimes(6);
  });

  it('shows one hint at about 20 seconds when no client connects', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS - 1000);
    expect(warnings()).toEqual([]);
    await advance(1000);
    expect(warnings()).toEqual(["The DCV client didn't connect"]);
  });

  it('never shows two hints, even after a second connect', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    await connectWith(QUIC_URL, QUIC_CHECK);
    expect(warnings()).toEqual([]);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(warnings()).toEqual(["The DCV client didn't connect"]);
  });

  it('shows nothing when the check fails, for example a hub without get-session-connections', async () => {
    getSessionConnections.mockRejectedValue(new Error('DCV API call failed: 400'));
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS + 1000);
    expect(warnings()).toEqual([]);
  });

  it('shows nothing when the last poll fails, though earlier ones answered 0', async () => {
    getSessionConnections.mockResolvedValue(0);
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS - 3000);
    getSessionConnections.mockRejectedValue(new Error('502'));
    await advance(4000);
    expect(warnings()).toEqual([]);
  });

  it('shows nothing and checks nothing without a check (no session ID)', async () => {
    await connectWith(TCP_URL, undefined);
    await advance(NATIVE_CONNECT_CHECK_MS + 1000);
    expect(getSessionConnections).not.toHaveBeenCalled();
    expect(warnings()).toEqual([]);
  });

  it('checks a TCP session too, and its hint has no Retry over TCP', async () => {
    await connectWith(TCP_URL, TCP_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(warnings()).toEqual(["The DCV client didn't connect"]);
    expect(hintButtons()).toEqual(['Download the DCV client', 'Connect in browser']);
    expect(document.querySelector('.ant-notification-notice')?.textContent).not.toMatch(/UDP/);
  });

  it('offers Retry over TCP for a QUIC session, with download and browser options', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(hintButtons()).toEqual(['Download the DCV client', 'Connect in browser', 'Retry over TCP']);
    const download = button('Download the DCV client');
    expect(download.getAttribute('href')).toBe(DCV_CLIENT_DOWNLOAD_URL);
    expect(download.getAttribute('target')).toBe('_blank');
    expect(download.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('hides Connect in browser when browser sessions are off', async () => {
    browserSessionsEnabled = false;
    act(() => root.render(<Harness />));
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(hintButtons()).toEqual(['Download the DCV client', 'Retry over TCP']);
  });

  it('Retry over TCP opens the same session as a TCP link, closes the hint and checks again without a retry', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    await act(async () => {
      button('Retry over TCP').click();
    });
    expect(openLink).toHaveBeenLastCalledWith(TCP_URL);
    await advance(1000);
    expect(warnings()).toEqual([]);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(warnings()).toEqual(["The DCV client didn't connect"]);
    expect(hintButtons()).toEqual(['Download the DCV client', 'Connect in browser']);
  });

  it('Connect in browser opens the viewer and closes the hint', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    await act(async () => {
      button('Connect in browser').click();
    });
    expect(open).toHaveBeenCalledWith(`/connect/${INSTANCE}`, '_blank');
    await advance(1000);
    expect(warnings()).toEqual([]);
    getSessionConnections.mockClear();
    await advance(NATIVE_CONNECT_LATE_MS);
    expect(getSessionConnections).not.toHaveBeenCalled();
  });

  it('closes the hint when the client connects late (within the 40 second late check)', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(warnings()).toHaveLength(1);
    getSessionConnections.mockResolvedValue(1);
    await advance(5000);
    await advance(1000);
    expect(warnings()).toEqual([]);
  });

  it('stops polling when the page unmounts (navigation)', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(4000);
    const calls = getSessionConnections.mock.calls.length;
    act(() => root.unmount());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NATIVE_CONNECT_CHECK_MS + NATIVE_CONNECT_LATE_MS);
    });
    expect(getSessionConnections.mock.calls.length).toBe(calls);
    root = createRoot(container);
  });

  it('a new connect stops the previous check', async () => {
    await connectWith(QUIC_URL, QUIC_CHECK);
    await advance(4000);
    const other: NativeConnectionCheck = { serverId: 'ws-other', sessionId: 'sess-2' };
    await connectWith(TCP_URL, other);
    getSessionConnections.mockClear();
    await advance(NATIVE_CONNECT_CHECK_MS);
    expect(getSessionConnections.mock.calls.every(([serverId]) => serverId === 'ws-other')).toBe(true);
    expect(warnings()).toEqual(["The DCV client didn't connect"]);
  });
});

describe('DcvClientDownloadLink', () => {
  it('links to the DCV client download page in a new tab', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<DcvClientDownloadLink />));
    expect(container.textContent?.replace(/\s+/g, ' ').trim()).toBe('Need the DCV client? Download');
    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe(DCV_CLIENT_DOWNLOAD_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    act(() => root.unmount());
    container.remove();
  });
});
