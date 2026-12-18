// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * ec2-state-handler: when a workstation whose SMB mount secret was rewritten
 * while it was stopped (smbScriptPending) reaches running, it asks the SMB
 * mount manager to send the current logon script. The AWS SDK is mocked.
 */
export {};

type Call = { kind: string; input: any };
const mockInvokes: any[] = [];
const mockState: { item: any } = { item: null };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  GetCommand: mockCommand('Get'),
  UpdateCommand: mockCommand('Update'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => (cmd.kind === 'Get' ? { Item: mockState.item } : {}),
    }),
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-lambda', () => ({
  InvokeCommand: mockCommand('Invoke'),
  LambdaClient: class {
    async send(cmd: Call) {
      mockInvokes.push({ FunctionName: cmd.input.FunctionName, InvocationType: cmd.input.InvocationType, Payload: JSON.parse(cmd.input.Payload) });
      return {};
    }
  },
}), { virtual: true });

process.env.WORKSTATION_TABLE_NAME = 'mrm-workstations';
process.env.DCV_SESSION_MANAGER_FUNCTION_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:mrm-dcv-session-manager';
process.env.SMB_MOUNT_MANAGER_FUNCTION = 'mrm-fsx-mount-manager';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/ec2-state-handler/index.js');

const stateEvent = (state: string) => ({
  'detail-type': 'EC2 Instance State-change Notification',
  detail: { 'instance-id': 'i-0123456789abcdef0', state },
});

beforeEach(() => {
  mockInvokes.length = 0;
  mockState.item = null;
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('running with a pending logon script asks the SMB mount manager to send it', async () => {
  mockState.item = { smbScriptPending: true };
  await handler(stateEvent('running'));
  expect(mockInvokes).toEqual([{
    FunctionName: 'mrm-fsx-mount-manager',
    InvocationType: 'Event',
    Payload: { action: 'refreshPending', instanceId: 'i-0123456789abcdef0' },
  }]);
});

test('running with nothing pending invokes nothing', async () => {
  mockState.item = {};
  await handler(stateEvent('running'));
  expect(mockInvokes).toHaveLength(0);
});

test('other states never send the logon script', async () => {
  mockState.item = { smbScriptPending: true };
  for (const state of ['pending', 'stopping', 'stopped']) await handler(stateEvent(state));
  expect(mockInvokes).toHaveLength(0);
});
