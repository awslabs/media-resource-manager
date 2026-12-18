// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Admin card on the DCV page: the last DCV Session Manager broker API client
 * rotation in each Region, and a button that rotates every Region now
 * (/dcv/broker-credentials). A rotation registers a new client, checks it,
 * and then unregisters the old ones, so connected sessions stay connected.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Popconfirm, Space, Table, Tag, Typography } from 'antd';
import { KeyOutlined, SyncOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { apiCall } from '../utils/api';
import { getAuthToken } from '../utils/auth';

const { Text } = Typography;

export interface BrokerRotationRow {
  region: string;
  primary?: boolean;
  status: 'running' | 'rotated' | 'skipped' | 'failed' | 'none';
  trigger?: string;
  startedAt?: string;
  finishedAt?: string;
  clientId?: string;
  clientName?: string;
  message?: string;
}

const ENDPOINT = '/dcv/broker-credentials';
const STATUS_COLORS: Record<string, string> = {
  rotated: 'success', running: 'processing', skipped: 'warning', failed: 'error', none: 'default',
};
const TRIGGERS: Record<string, string> = {
  console: 'Console', deploy: 'Deploy', 'hub-update': 'Hub update', manual: 'Manual',
};

/** True when the row is a finished run that started at or after `since` (ISO time). */
export function finishedSince(row: BrokerRotationRow, since: string): boolean {
  const started = row.startedAt || row.finishedAt || '';
  return row.status !== 'running' && started >= since;
}

interface Props {
  pollIntervalMs?: number;
  /** How long to wait for every Region before showing what is there. */
  pollTimeoutMs?: number;
}

const BrokerCredentialsCard: React.FC<Props> = ({ pollIntervalMs = 5000, pollTimeoutMs = 6 * 60 * 1000 }) => {
  const [rows, setRows] = useState<BrokerRotationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [rotating, setRotating] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error' | 'info' | 'warning'; message: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const request = useCallback(async (method: 'GET' | 'POST') => {
    const token = getAuthToken();
    return apiCall(ENDPOINT, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
  }, []);

  const load = useCallback(async (): Promise<BrokerRotationRow[] | null> => {
    try {
      const response = await request('GET');
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setRows(data.regions || []);
      return data.regions || [];
    } catch (error) {
      setNotice({ type: 'error', message: `Could not read the broker credential status: ${(error as Error).message}` });
      return null;
    } finally {
      setLoading(false);
    }
  }, [request]);

  useEffect(() => {
    load();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [load]);

  const poll = useCallback((since: string, deadline: number) => {
    timer.current = setTimeout(async () => {
      const latest = await load();
      const done = !!latest && latest.length > 0 && latest.every((row) => finishedSince(row, since));
      if (done || Date.now() > deadline) {
        setRotating(false);
        if (!latest) return;
        const failed = latest.filter((row) => row.status === 'failed' && finishedSince(row, since));
        const skipped = latest.filter((row) => row.status === 'skipped' && finishedSince(row, since));
        if (!done) {
          setNotice({ type: 'warning', message: 'The rotation is still running in some Regions. Refresh later to see the result.' });
        } else if (failed.length) {
          setNotice({ type: 'error', message: `Rotation failed in ${failed.map((r) => r.region).join(', ')}. Old clients are kept unless the row says otherwise.` });
        } else if (skipped.length) {
          setNotice({ type: 'warning', message: `Rotation skipped in ${skipped.map((r) => r.region).join(', ')}. See the message for each Region.` });
        } else {
          setNotice({ type: 'success', message: 'Broker credentials rotated in every Region.' });
        }
        return;
      }
      poll(since, deadline);
    }, pollIntervalMs);
  }, [load, pollIntervalMs]);

  const rotate = async () => {
    setNotice(null);
    setRotating(true);
    try {
      const response = await request('POST');
      const data = await response.json();
      if (response.status === 409) {
        setNotice({ type: 'info', message: 'A rotation is already running.' });
        setRotating(false);
        await load();
        return;
      }
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      setNotice({ type: 'info', message: `Rotating broker credentials in ${(data.regions || []).join(', ') || 'every Region'}...` });
      poll(data.requestedAt, Date.now() + pollTimeoutMs);
    } catch (error) {
      setRotating(false);
      setNotice({ type: 'error', message: `Could not start the rotation: ${(error as Error).message}` });
    }
  };

  const columns: ColumnsType<BrokerRotationRow> = [
    {
      title: 'Region',
      dataIndex: 'region',
      key: 'region',
      render: (region: string, row) => (
        <Space>
          <span>{region}</span>
          {row.primary && <Tag>Primary</Tag>}
        </Space>
      ),
    },
    {
      title: 'Status',
      dataIndex: 'status',
      key: 'status',
      render: (status: string) => (
        <Tag color={STATUS_COLORS[status] || 'default'} icon={status === 'running' ? <SyncOutlined spin /> : undefined}>
          {status === 'none' ? 'Not run' : status}
        </Tag>
      ),
    },
    {
      title: 'Client',
      key: 'client',
      render: (_, row) => (row.clientId ? (
        <Space direction="vertical" size={0}>
          <Text>{row.clientName}</Text>
          <Text type="secondary" copyable style={{ fontSize: 12 }}>{row.clientId}</Text>
        </Space>
      ) : <Text type="secondary">-</Text>),
    },
    {
      title: 'Time',
      key: 'time',
      render: (_, row) => {
        const time = row.finishedAt || row.startedAt;
        return time ? new Date(time).toLocaleString() : '-';
      },
    },
    {
      title: 'Trigger',
      dataIndex: 'trigger',
      key: 'trigger',
      render: (trigger?: string) => (trigger ? TRIGGERS[trigger] || trigger : '-'),
    },
    {
      title: 'Message',
      dataIndex: 'message',
      key: 'message',
      render: (message?: string) => message || '-',
    },
  ];

  return (
    <Card
      title={
        <Space>
          <KeyOutlined />
          <span>Broker API credentials</span>
        </Space>
      }
      extra={
        <Popconfirm
          title="Rotate broker credentials?"
          description="Registers a new broker API client in every Region, checks it, then unregisters the old ones. Connected sessions stay connected."
          okText="Rotate"
          onConfirm={rotate}
        >
          <Button icon={<KeyOutlined />} loading={rotating} disabled={loading}>
            Rotate broker credentials
          </Button>
        </Popconfirm>
      }
    >
      <Text type="secondary" style={{ display: 'block', marginBottom: 16 }}>
        The API client MRM uses to call each Region&apos;s DCV Session Manager broker. It is rotated once
        on the upgrade that adds this card, on each regional hub update that changes the hub code, and
        when you rotate it here.
      </Text>
      {notice && (
        <Alert type={notice.type} message={notice.message} closable onClose={() => setNotice(null)} style={{ marginBottom: 16 }} />
      )}
      <Table
        rowKey="region"
        columns={columns}
        dataSource={rows}
        loading={loading}
        pagination={false}
        scroll={{ x: 900 }}
      />
    </Card>
  );
};

export default BrokerCredentialsCard;
