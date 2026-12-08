// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useRef, useState } from 'react';
import { Alert, Button, Space } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import {
  DCV_CLIENT_DOWNLOAD_URL,
  NATIVE_CONNECT_LATE_MS,
  openBrowserViewer,
  openDcvClientLink,
  waitForNativeConnection,
  type NativeConnectionCheck,
} from '../utils/dcvClient';
import { DcvApiService } from '../utils/dcvApi';

/** The workstation a native connect was for. */
interface ConnectTarget {
  instanceId?: string;
  /** Shown in the banner title; the instance ID when the page has no name. */
  workstationName?: string;
}

interface NotConnected extends ConnectTarget {
  check: NativeConnectionCheck;
}

/**
 * Open the DCV client and check with the DCV server that it connected.
 * Shared by the Ant Design Workstations, Dashboard and Workstation details
 * pages.
 *
 * With a `check`, it polls the session's connection count (#69, #139). When
 * no client has connected after about 20 seconds, it shows one banner: download
 * the client, connect in the browser, and for a QUIC link Retry over TCP, with
 * troubleshooting tips behind More help. A check that fails or can't run shows
 * nothing.
 *
 * `banner` holds it; render it once at the top of the page content, under the
 * breadcrumb.
 */
export function useDcvClientPrompt(browserSessionsEnabled: boolean) {
  const [notConnected, setNotConnected] = useState<NotConnected | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  // The connection check still running; a new connect, Close or unmount stops it.
  const connectionCheck = useRef<AbortController | null>(null);

  useEffect(() => () => connectionCheck.current?.abort(), []);

  const closeBanner = () => {
    connectionCheck.current?.abort();
    connectionCheck.current = null;
    setNotConnected(null);
  };

  const watchConnection = async (check: NativeConnectionCheck, target: ConnectTarget) => {
    const controller = new AbortController();
    connectionCheck.current = controller;
    const count = () => DcvApiService.getSessionConnections(check.serverId, check.sessionId);
    const result = await waitForNativeConnection(count, { signal: controller.signal });
    if (result !== 'not-connected' || controller.signal.aborted) return;
    setShowHelp(false);
    setNotConnected({ check, ...target });
    // Keep checking, so the banner goes away if the client connects late.
    const late = await waitForNativeConnection(count, {
      signal: controller.signal,
      timeoutMs: NATIVE_CONNECT_LATE_MS,
      fastWindowMs: 0,
    });
    if (late === 'connected' && !controller.signal.aborted) {
      setNotConnected((current) => (current?.check === check ? null : current));
    }
  };

  /**
   * Open the link, then check the connection in the background. Without a
   * `check` (no session ID in the response) nothing is checked or shown.
   */
  const connectWithClient = (
    dcvUrl: string,
    instanceId?: string,
    check?: NativeConnectionCheck,
    workstationName?: string,
  ) => {
    closeBanner();
    openDcvClientLink(dcvUrl);
    if (check) void watchConnection(check, { instanceId, workstationName });
  };

  // Runs inside the click handler, so the link opens with a fresh user
  // gesture. The TCP link is checked like any other, without a further retry.
  const retryOverTcp = () => {
    if (!notConnected?.check.tcpUrl) return;
    const { check, instanceId, workstationName } = notConnected;
    connectWithClient(check.tcpUrl!, instanceId, { serverId: check.serverId, sessionId: check.sessionId }, workstationName);
  };

  const connectInBrowser = () => {
    if (notConnected?.instanceId) openBrowserViewer(notConnected.instanceId);
    closeBanner();
  };

  let banner: React.ReactNode = null;
  if (notConnected) {
    const { check, instanceId, workstationName } = notConnected;
    const tcpUrl = check.tcpUrl;
    const name = workstationName || instanceId || 'the workstation';
    banner = (
      <Alert
        // A new banner (another connect) starts with its own closed state.
        key={check.sessionId + (tcpUrl ? ':quic' : ':tcp')}
        type="warning"
        showIcon
        // closeIcon: true makes it closable; an object with only onClose doesn't.
        closable={{ closeIcon: true, onClose: closeBanner, 'aria-label': 'Close' }}
        style={{ marginBottom: 16 }}
        title={`The DCV client didn't connect to ${name}`}
        action={(
          <Space wrap>
            <Button
              size="small"
              icon={<DownloadOutlined />}
              href={DCV_CLIENT_DOWNLOAD_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              Download the DCV client
            </Button>
            {browserSessionsEnabled && instanceId && (
              <Button size="small" onClick={connectInBrowser}>
                Connect in browser
              </Button>
            )}
            {tcpUrl && (
              <Button type="primary" size="small" onClick={retryOverTcp}>
                Retry over TCP
              </Button>
            )}
          </Space>
        )}
        description={(
          <>
            <Button
              type="link"
              size="small"
              style={{ padding: 0 }}
              aria-expanded={showHelp}
              onClick={() => setShowHelp((shown) => !shown)}
            >
              More help
            </Button>
            {showHelp && (
              <ul style={{ paddingInlineStart: 20, margin: '8px 0 0' }}>
                <li>If the client isn't installed, download it, then connect again.</li>
                {tcpUrl && (
                  <li>
                    If the client opened, UDP may be blocked. Retry over TCP opens the same session over
                    TCP port 8443 instead of QUIC (UDP port 8444). To use TCP every time, ask an
                    administrator to set the native client protocol to TCP for this workstation or for
                    your user.
                  </li>
                )}
                <li>If the client is asking you to trust a certificate or sign in, finish that and close this message.</li>
              </ul>
            )}
          </>
        )}
      />
    );
  }

  return { connectWithClient, banner };
}
