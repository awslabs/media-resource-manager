// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Workstations page keeps polling while DCV is still starting (#188): an
 * instance can be running before DCV is ready. The page must auto-refresh
 * while dcvStatus is 'starting', and stop once it is 'ready'.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let workstations: any[];
const calls: string[] = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

vi.mock('../utils/api', () => ({
  apiCall: vi.fn(async (endpoint: string) => {
    calls.push(endpoint);
    if (endpoint === 'workstations') return json(workstations);
    return json({});
  }),
}));
vi.mock('../utils/auth', () => ({ getAuthToken: () => 'token', handleAuthError: () => false }));
vi.mock('../components/AppLayoutAntd', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../hooks/useInstanceTypeCatalog', () => ({
  useInstanceTypeCatalog: () => ({ catalog: {}, loading: false }),
}));
vi.mock('../components/DcvClientPrompt', () => ({
  useDcvClientPrompt: () => ({ connectWithClient: vi.fn(), banner: null }),
}));

// eslint-disable-next-line import/first
import WorkstationManagementAntd from './WorkstationManagementAntd';

let container: HTMLDivElement;
let root: Root;
let errorSpy: ReturnType<typeof vi.spyOn>;
let hiddenDescriptor: PropertyDescriptor | undefined;

const makeWorkstation = (overrides: Record<string, unknown> = {}) => ({
  instanceId: 'i-1234567890abcdef0',
  workstationName: 'Test Workstation',
  instanceType: 'g4dn.xlarge',
  platform: 'windows',
  status: 'running',
  instanceStatus: 'running',
  dcvStatus: 'starting',
  createdAt: '2026-01-01T00:00:00Z',
  ...overrides,
});

beforeEach(() => {
  workstations = [];
  calls.length = 0;
  hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  vi.useFakeTimers();
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
  errorSpy.mockRestore();
  if (hiddenDescriptor) {
    Object.defineProperty(document, 'hidden', hiddenDescriptor);
  } else {
    delete (document as any).hidden;
  }
  vi.useRealTimers();
});

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const workstationRequests = () => calls.filter((endpoint) => endpoint === 'workstations').length;

async function renderPage() {
  await act(async () => {
    root.render(
      <MemoryRouter>
        <WorkstationManagementAntd user={{}} isAdmin={false} onSignOut={() => undefined} />
      </MemoryRouter>,
    );
  });
  await flush();
}

describe('WorkstationManagementAntd auto-refresh', () => {
  it('keeps auto-refreshing while a running workstation has dcvStatus starting', async () => {
    workstations = [makeWorkstation({ instanceStatus: 'running', dcvStatus: 'starting' })];
    await renderPage();
    expect(workstationRequests()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(2);
  });

  it('does not auto-refresh a running workstation whose dcvStatus is ready', async () => {
    workstations = [makeWorkstation({ instanceStatus: 'running', dcvStatus: 'ready' })];
    await renderPage();
    expect(workstationRequests()).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(1);
  });

  it('keeps the start poll running while the instance is running but DCV is still starting', async () => {
    workstations = [makeWorkstation({ status: 'stopped', instanceStatus: 'stopped', dcvStatus: 'stopped' })];
    await renderPage();
    expect(workstationRequests()).toBe(1);

    const startButton = Array.from(container.querySelectorAll('tbody button'))
      .find((button) => button.textContent?.trim() === 'Start') as HTMLButtonElement | undefined;
    expect(startButton).toBeTruthy();
    await act(async () => { startButton!.click(); });
    await flush();

    // Hide the page so the background auto-refresh does nothing; only the
    // start poll still requests workstations.
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    workstations = [makeWorkstation({ instanceStatus: 'running', dcvStatus: 'starting' })];

    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(3);

    workstations = [makeWorkstation({ instanceStatus: 'running', dcvStatus: 'ready' })];
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(workstationRequests()).toBe(4);
  });
});
