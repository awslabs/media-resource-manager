// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * S3 mount manager: the storage's grant on the workstation role is added
 * before the mount command and removed after the unmount command, through
 * lambda/workstation-s3-access. The AWS SDK clients are mocked.
 */

export {};

const INSTANCE_ID = 'i-1234567890abcdef0';
const STORAGE_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

Object.assign(process.env, {
  STORAGE_TABLE_NAME: 'mrm-storage',
  WORKSTATION_TABLE_NAME: 'mrm-workstations',
  WORKSTATION_S3_ACCESS_FUNCTION: 'mrm-workstation-s3-access',
  GRANT_PROPAGATION_MS: '0',
});

type Call = { kind: string; input: any };
const calls: Call[] = [];
const state: { workstation: any; accessError: string | null; full: boolean } = { workstation: null, accessError: null, full: false };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  GetCommand: mockCommand('Get'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => {
        if (cmd.input.TableName === 'mrm-workstations') return { Item: state.workstation };
        return {
          Item: {
            storageId: STORAGE_ID,
            type: 'mountpoint-s3',
            name: 'media',
            bucketName: 'studio-media-bucket',
            prefix: '',
            mountPath: '/mnt/s3',
            accessMode: 'read-write',
          },
        };
      },
    }),
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-ssm', () => ({
  SendCommandCommand: mockCommand('SendCommand'),
  GetCommandInvocationCommand: mockCommand('GetCommandInvocation'),
  SSMClient: class {
    async send(cmd: Call) {
      calls.push(cmd);
      if (cmd.kind === 'SendCommand') return { Command: { CommandId: 'cmd-1' } };
      return { Status: 'Success', StandardOutputContent: '' };
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-ec2', () => ({
  DescribeInstancesCommand: mockCommand('DescribeInstances'),
  EC2Client: class {
    async send() {
      return { Reservations: [{ Instances: [{ State: { Name: 'running' } }] }] };
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-lambda', () => ({
  InvokeCommand: mockCommand('Invoke'),
  LambdaClient: class {
    async send(cmd: Call) {
      calls.push(cmd);
      if (state.accessError) {
        return { FunctionError: 'Unhandled', Payload: Buffer.from(JSON.stringify({ errorMessage: state.accessError })) };
      }
      if (state.full) {
        return { Payload: Buffer.from(JSON.stringify({ changed: false, full: [STORAGE_ID], message: 'Mountpoint for S3 access is full: test' })) };
      }
      return { Payload: Buffer.from(JSON.stringify({ changed: true, full: [] })) };
    }
  },
}), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/s3-mount-manager/index.js');

const attached = (autoMount: boolean) => ({
  instanceId: INSTANCE_ID,
  platform: 'linux',
  storageConfig: { [STORAGE_ID]: { type: 'mountpoint-s3', autoMount } },
});
const body = (response: any) => JSON.parse(response.body);

beforeEach(() => {
  calls.length = 0;
  state.accessError = null;
  state.full = false;
});

test('mount fails with the capacity error when the storage could not be granted', async () => {
  state.workstation = attached(true);
  state.full = true;

  const response = await handler({ action: 'mount', instanceId: INSTANCE_ID, storageId: STORAGE_ID });

  expect(response.statusCode).toBe(500);
  expect(body(response).error).toBe('Mountpoint for S3 access is full: test');
  expect(calls.map((c) => c.kind)).not.toContain('SendCommand');
});

test('mount syncs the storage grant before sending the mount command', async () => {
  state.workstation = attached(true);

  const response = await handler({ action: 'mount', instanceId: INSTANCE_ID, storageId: STORAGE_ID });

  expect(response.statusCode).toBe(200);
  expect(body(response).success).toBe(true);
  const kinds = calls.map((c) => c.kind);
  expect(kinds.indexOf('Invoke')).toBeLessThan(kinds.indexOf('SendCommand'));
  const invoke = calls.find((c) => c.kind === 'Invoke')!.input;
  expect(invoke.FunctionName).toBe('mrm-workstation-s3-access');
  expect(invoke.InvocationType).toBeUndefined();
  expect(JSON.parse(invoke.Payload)).toEqual({ action: 'sync' });
});

test('mount is refused when the storage is not attached with auto mount on', async () => {
  state.workstation = attached(false);

  const response = await handler({ action: 'mount', instanceId: INSTANCE_ID, storageId: STORAGE_ID });

  expect(response.statusCode).toBe(500);
  expect(body(response).error).toMatch(/not attached/);
  expect(calls.map((c) => c.kind)).not.toContain('SendCommand');
});

test('mount does not run when the grant update fails', async () => {
  state.workstation = attached(true);
  state.accessError = 'quota reached';

  const response = await handler({ action: 'mount', instanceId: INSTANCE_ID, storageId: STORAGE_ID });

  expect(response.statusCode).toBe(500);
  expect(body(response).error).toMatch(/quota reached/);
  expect(calls.map((c) => c.kind)).not.toContain('SendCommand');
});

test('unmount syncs the storage grant after the unmount command', async () => {
  state.workstation = attached(false);

  const response = await handler({ action: 'unmount', instanceId: INSTANCE_ID, storageId: STORAGE_ID });

  expect(response.statusCode).toBe(200);
  const kinds = calls.map((c) => c.kind);
  expect(kinds.indexOf('SendCommand')).toBeLessThan(kinds.indexOf('Invoke'));
  expect(JSON.parse(calls.find((c) => c.kind === 'Invoke')!.input.Payload)).toEqual({ action: 'sync' });
});
