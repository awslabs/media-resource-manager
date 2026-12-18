// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The admin "Rotate broker credentials" card on the DCV page: it shows the
 * last rotation in each Region, starts a rotation after a confirmation, and
 * polls until every Region has a result from this run. The page shows it to
 * admins only. The API and the layout are mocked; the card is real.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

type Row = Record<string, unknown>;
const calls: { endpoint: string; method: string }[] = [];
let getResponses: Row[][] = [];
let postResponse: { status: number; body: Row } = { status: 202, body: {} };
const json = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: '', json: async () => body }) as Response;

vi.mock('../utils/api', () => ({
  apiCall: vi.fn(async (endpoint: string, options: RequestInit = {}) => {
    const method = options.method || 'GET';
    calls.push({ endpoint, method });
    if (endpoint === '/dcv/broker-credentials') {
      if (method === 'POST') return json(postResponse.status, postResponse.body);
      const regions = getResponses.length > 1 ? getResponses.shift()! : getResponses[0] || [];
      return json(200, { regions });
    }
    return json(200, {});
  }),
}));
vi.mock('../utils/auth', () => ({ getAuthToken: () => 'token' }));
vi.mock('./AppLayoutAntd', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// eslint-disable-next-line import/first
import BrokerCredentialsCard, { finishedSince } from './BrokerCredentialsCard';
// eslint-disable-next-line import/first
import DcvSessionsAntd from '../pages/DcvSessionsAntd';

const OLD = { region: 'us-east-1', primary: true, status: 'rotated', trigger: 'deploy', startedAt: '2026-12-17T10:00:00Z',
  finishedAt: '2026-12-17T10:00:40Z', clientId: '0a0a0a0a-0000-4000-8000-000000000000', clientName: 'client-old', message: 'New client works.' };
const HUB_OLD = { region: 'us-west-2', status: 'none' };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls.length = 0;
  getResponses = [];
  postResponse = { status: 202, body: {} };
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) as unknown as MediaQueryList);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(ms = 20) {
  await act(async () => {
    await wait(ms);
  });
}

function button(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found as HTMLButtonElement;
}

async function confirmRotate() {
  await act(async () => {
    button('Rotate broker credentials').click();
  });
  await settle();
  await act(async () => {
    button('Rotate').click();
  });
}

describe('BrokerCredentialsCard', () => {
  it('lists the last rotation per Region', async () => {
    getResponses = [[OLD, HUB_OLD]];
    await act(async () => {
      root.render(<BrokerCredentialsCard pollIntervalMs={10} />);
    });
    await settle();
    expect(container.textContent).toContain('us-east-1');
    expect(container.textContent).toContain('Primary');
    expect(container.textContent).toContain('client-old');
    expect(container.textContent).toContain('0a0a0a0a-0000-4000-8000-000000000000');
    expect(container.textContent).toContain('Not run');
    expect(calls).toEqual([{ endpoint: '/dcv/broker-credentials', method: 'GET' }]);
  });

  it('asks first, starts the rotation, and polls until every Region has a new result', async () => {
    const requestedAt = '2026-12-17T21:00:00Z';
    const running = { ...OLD, status: 'running', startedAt: '2026-12-17T21:00:01Z', finishedAt: undefined, trigger: 'console' };
    const primaryDone = { ...OLD, status: 'rotated', trigger: 'console', startedAt: '2026-12-17T21:00:01Z',
      finishedAt: '2026-12-17T21:00:40Z', clientId: '11111111-0000-4000-8000-000000000000', clientName: 'client-new' };
    const hubDone = { region: 'us-west-2', status: 'skipped', trigger: 'console', finishedAt: '2026-12-17T21:00:02Z',
      message: 'This hub has no rotation function yet. Update the hub on the Regions page.' };
    getResponses = [[OLD, HUB_OLD], [running, HUB_OLD], [primaryDone, hubDone]];
    postResponse = { status: 202, body: { requestedAt, regions: ['us-east-1', 'us-west-2'] } };
    await act(async () => {
      root.render(<BrokerCredentialsCard pollIntervalMs={10} />);
    });
    await settle();
    // Nothing happens until the admin confirms.
    await act(async () => {
      button('Rotate broker credentials').click();
    });
    await settle();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    await act(async () => {
      button('Rotate').click();
    });
    await settle(120);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([{ endpoint: '/dcv/broker-credentials', method: 'POST' }]);
    expect(calls.filter((c) => c.method === 'GET').length).toBeGreaterThanOrEqual(3);
    expect(container.textContent).toContain('client-new');
    expect(container.textContent).toContain('Rotation skipped in us-west-2');
    expect(container.textContent).toContain('Update the hub on the Regions page');
  });

  it('says so when a rotation is already running', async () => {
    getResponses = [[OLD]];
    postResponse = { status: 409, body: { error: 'A rotation is already running.' } };
    await act(async () => {
      root.render(<BrokerCredentialsCard pollIntervalMs={10} />);
    });
    await settle();
    await confirmRotate();
    await settle();
    expect(container.textContent).toContain('A rotation is already running.');
  });

  it('counts a Region as done only for a finished run that started with this request', () => {
    const since = '2026-12-17T21:00:00Z';
    expect(finishedSince({ region: 'a', status: 'rotated', startedAt: '2026-12-17T21:00:05Z' }, since)).toBe(true);
    expect(finishedSince({ region: 'a', status: 'running', startedAt: '2026-12-17T21:00:05Z' }, since)).toBe(false);
    expect(finishedSince({ region: 'a', status: 'rotated', startedAt: '2026-12-17T10:00:00Z' }, since)).toBe(false);
    expect(finishedSince({ region: 'a', status: 'skipped', finishedAt: '2026-12-17T21:00:02Z' }, since)).toBe(true);
  });
});

describe('DCV page', () => {
  async function renderPage(isAdmin: boolean) {
    await act(async () => {
      root.render(<DcvSessionsAntd user={{}} isAdmin={isAdmin} onSignOut={() => undefined} />);
    });
    await settle();
  }

  it('shows the broker credentials card to admins', async () => {
    getResponses = [[OLD]];
    await renderPage(true);
    expect(container.textContent).toContain('Broker API credentials');
    expect(calls.some((c) => c.endpoint === '/dcv/broker-credentials')).toBe(true);
  });

  it('does not show it to other users', async () => {
    await renderPage(false);
    expect(container.textContent).not.toContain('Broker API credentials');
    expect(calls.some((c) => c.endpoint === '/dcv/broker-credentials')).toBe(false);
  });
});
