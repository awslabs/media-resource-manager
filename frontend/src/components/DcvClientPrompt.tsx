// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useRef } from 'react';
import { Button, Space, Typography, notification } from 'antd';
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

const { Paragraph, Text, Link } = Typography;

/** One hint at a time: opening it again replaces the one shown. */
export const NOT_CONNECTED_HINT_KEY = 'dcv-client-not-connected';

/** "Need the DCV client? Download", shown next to the native Connect actions. */
export function DcvClientDownloadLink() {
  return (
    <Text type="secondary" style={{ whiteSpace: 'nowrap' }}>
      Need the DCV client?{' '}
      <Link href={DCV_CLIENT_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
        <DownloadOutlined /> Download
      </Link>
    </Text>
  );
}

/**
 * Open the DCV client and check with the DCV server that it connected.
 * Shared by the Ant Design Workstations, Dashboard and Workstation details
 * pages.
 *
 * With a `check`, it polls the session's connection count (#69, #139). When
 * no client has connected after about 20 seconds, it shows one non-blocking
 * hint: download the client, connect in the browser, and for a QUIC link
 * Retry over TCP. A check that fails or can't run shows nothing.
 *
 * `promptModal` holds the hint; render it once in the page.
 */
export function useDcvClientPrompt(browserSessionsEnabled: boolean) {
  const [hints, promptModal] = notification.useNotification();
  // The connection check still running; a new connect or unmount stops it.
  const connectionCheck = useRef<AbortController | null>(null);

  useEffect(() => () => connectionCheck.current?.abort(), []);

  const stopCheck = () => {
    connectionCheck.current?.abort();
    connectionCheck.current = null;
  };

  const closeHint = () => {
    stopCheck();
    hints.destroy(NOT_CONNECTED_HINT_KEY);
  };

  const showHint = (check: NativeConnectionCheck, instanceId: string | undefined, controller: AbortController) => {
    const { tcpUrl } = check;
    const showBrowserOption = browserSessionsEnabled && !!instanceId;
    hints.open({
      key: NOT_CONNECTED_HINT_KEY,
      title: "The DCV client didn't connect",
      description: (
        <>
          <Paragraph style={{ marginBottom: 8 }}>
            No connection from the Amazon DCV client reached the workstation.
          </Paragraph>
          <ul style={{ paddingInlineStart: 20, marginBottom: 0 }}>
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
        </>
      ),
      actions: (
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
          {showBrowserOption && (
            <Button size="small" onClick={() => connectInBrowser(instanceId!)}>
              Connect in browser
            </Button>
          )}
          {tcpUrl && (
            <Button type="primary" size="small" onClick={() => retryOverTcp(check, tcpUrl, instanceId)}>
              Retry over TCP
            </Button>
          )}
        </Space>
      ),
      duration: false,
      placement: 'bottomRight',
      // Closing the hint ends its late check.
      onClose: () => controller.abort(),
    });
  };

  const watchConnection = async (check: NativeConnectionCheck, instanceId?: string) => {
    const controller = new AbortController();
    connectionCheck.current = controller;
    const count = () => DcvApiService.getSessionConnections(check.serverId, check.sessionId);
    const result = await waitForNativeConnection(count, { signal: controller.signal });
    if (result !== 'not-connected' || controller.signal.aborted) return;
    showHint(check, instanceId, controller);
    // Keep checking, so the hint goes away if the client connects late.
    const late = await waitForNativeConnection(count, {
      signal: controller.signal,
      timeoutMs: NATIVE_CONNECT_LATE_MS,
      fastWindowMs: 0,
    });
    if (late === 'connected' && !controller.signal.aborted) hints.destroy(NOT_CONNECTED_HINT_KEY);
  };

  /**
   * Open the link, then check the connection in the background. Without a
   * `check` (no session ID in the response) nothing is checked or shown.
   */
  const connectWithClient = (dcvUrl: string, instanceId?: string, check?: NativeConnectionCheck) => {
    closeHint();
    openDcvClientLink(dcvUrl);
    if (check) void watchConnection(check, instanceId);
  };

  // Runs inside the click handler, so the link opens with a fresh user
  // gesture. The TCP link is checked like any other, without a further retry.
  const retryOverTcp = (check: NativeConnectionCheck, tcpUrl: string, instanceId?: string) => {
    connectWithClient(tcpUrl, instanceId, { serverId: check.serverId, sessionId: check.sessionId });
  };

  const connectInBrowser = (instanceId: string) => {
    openBrowserViewer(instanceId);
    closeHint();
  };

  return { connectWithClient, promptModal };
}
