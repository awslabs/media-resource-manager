// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * GET /workstations for a non-admin (lambda/workstation-manager) looks up
 * workstations and groups by the caller's own id. Only a federated Identity
 * Center sign-in also uses the bare email after the IdentityCenter_ prefix;
 * no other part of an id is cut off.
 */

export {}; // module scope, so names here don't clash with other test files

const mockSend = jest.fn();

// Any *Client is a client whose send() is mockSend; any *Command keeps its input and name.
function mockSdk(): any {
  return new Proxy({}, {
    get: (_t, name: string) => {
      if (name === '__esModule') return false;
      if (name === 'DynamoDBDocumentClient') return { from: () => ({ send: mockSend }) };
      if (name.endsWith('Client')) return jest.fn().mockImplementation(() => ({ send: mockSend }));
      return class { input: any; command = name; constructor(input: any) { this.input = input; } };
    },
  });
}

for (const m of ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/client-ec2', '@aws-sdk/client-sfn',
  '@aws-sdk/client-ssm', '@aws-sdk/client-directory-service', '@aws-sdk/client-directory-service-data',
  '@aws-sdk/client-lambda', '@aws-sdk/client-cognito-identity-provider']) {
  jest.doMock(m, () => mockSdk(), { virtual: true });
}

process.env.WORKSTATION_TABLE_NAME = 'workstations';
process.env.GROUPS_TABLE_NAME = 'groups';
process.env.USER_TABLE_NAME = 'users';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const workstationManager = require('../lambda/workstation-manager/index.js');

const GROUPS = [
  { groupId: 'group-smith', groupName: 'Smith', members: ['smith@corp.example'] },
  { groupId: 'group-ic', groupName: 'Synced', members: ['jdoe@corp.example'] },
];

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: any) => {
    if (cmd.command === 'ScanCommand') return { Items: cmd.input.TableName === 'groups' ? GROUPS : [] };
    if (cmd.command === 'QueryCommand') return { Items: [] };
    if (cmd.command === 'GetParameterCommand') return { Parameter: { Value: 'd-test' } };
    return {};
  });
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

async function lookups(username: string, federated: boolean, tokenType = 'cognito') {
  const res = await workstationManager.handler({
    resource: '/workstations', path: '/workstations', httpMethod: 'GET', headers: {}, body: null,
    requestContext: { authorizer: { username, isAdmin: 'false', federated: String(federated), tokenType } },
  });
  expect(res.statusCode).toBe(200);
  const queries = mockSend.mock.calls.map(([c]) => c).filter(c => c.command === 'QueryCommand')
    .map(c => c.input.ExpressionAttributeValues[':userId'] ?? c.input.ExpressionAttributeValues[':groupId']);
  return queries.sort();
}

describe('workstation-manager list lookups', () => {
  it('an underscore in a native email is not an IdP prefix', async () => {
    expect(await lookups('john_smith@corp.example', false)).toEqual(['john_smith@corp.example']);
  });

  it('a native id that looks like Identity Center gets no alias', async () => {
    expect(await lookups('IdentityCenter_jdoe@corp.example', false)).toEqual(['IdentityCenter_jdoe@corp.example']);
  });

  it('a federated Identity Center user also gets the bare email and its groups', async () => {
    expect(await lookups('IdentityCenter_jdoe@corp.example', true))
      .toEqual(['IdentityCenter_jdoe@corp.example', 'group-ic', 'jdoe@corp.example']);
  });

  it('another IdP prefix is kept', async () => {
    expect(await lookups('Okta_smith@corp.example', true)).toEqual(['Okta_smith@corp.example']);
  });
});
