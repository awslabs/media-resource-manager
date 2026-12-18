// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Who counts as a workstation's assignee (lambda/shared/authz.js), and the
 * keep-alive routes in lambda/workstation-api that use it. The whole id is
 * compared, ignoring case. The only alias: a federated Identity Center
 * sign-in (IdentityCenter_<email>) also matches the bare <email> that the
 * Identity Center sync assigns.
 */

export {}; // module scope, so names here don't clash with other test files

const calls: { kind: string; input: any }[] = [];
const WORKSTATIONS: Record<string, any> = {
  'ws-ad': { instanceId: 'ws-ad', assignedUserId: 'jdoe' },
  'ws-native': { instanceId: 'ws-native', assignedUserId: 'jdoe@studio.example' },
  'ws-ic-synced': { instanceId: 'ws-ic-synced', assignedUserId: 'jdoe@corp.example' },
  'ws-ic': { instanceId: 'ws-ic', assignedUserId: 'IdentityCenter_jdoe@corp.example' },
  'ws-okta': { instanceId: 'ws-okta', assignedUserId: 'Okta_jdoe@corp.example' },
};

function send(command: { kind: string; input: any }) {
  calls.push(command);
  switch (command.kind) {
    case 'GetParameter':
      if (command.input.Name.endsWith('/KeepAliveEnabled')) return Promise.resolve({ Parameter: { Value: 'true' } });
      return Promise.reject(Object.assign(new Error('not found'), { name: 'ParameterNotFound' }));
    case 'Get':
      return Promise.resolve({ Item: WORKSTATIONS[command.input.Key.instanceId] });
    default:
      return Promise.resolve({});
  }
}

function fakeModule(names: string[]) {
  const mod: Record<string, unknown> = {};
  for (const name of names) {
    if (name.endsWith('Client')) {
      mod[name] = class { send = send; };
    } else {
      const kind = name.replace(/Command$/, '');
      mod[name] = class { kind = kind; constructor(public input: any) {} };
    }
  }
  return mod;
}

jest.mock('@aws-sdk/client-dynamodb', () => fakeModule(['DynamoDBClient']), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  ...fakeModule(['ScanCommand', 'UpdateCommand', 'GetCommand']),
  DynamoDBDocumentClient: { from: () => ({ send }) },
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => fakeModule(['SSMClient', 'GetParameterCommand', 'PutParameterCommand']), { virtual: true });
jest.mock('@aws-sdk/client-directory-service', () => fakeModule(['DirectoryServiceClient', 'DescribeDirectoriesCommand']), { virtual: true });

process.env.WORKSTATION_TABLE_NAME = 'workstations';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/workstation-api/index.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assigneeIds, isAssignee } = require('../lambda/shared/authz');

const ctx = (username: string, federated = false) =>
  ({ requestContext: { authorizer: { username, isAdmin: 'false', federated: federated ? 'true' : 'false' } } });

const set = (instanceId: string, username: string, federated = false) => handler({
  httpMethod: 'POST', path: '/workstations/keep-alive',
  body: JSON.stringify({ instanceId, durationHours: 2 }), ...ctx(username, federated),
});
const cancel = (instanceId: string, username: string, federated = false) => handler({
  httpMethod: 'DELETE', path: `/workstations/${instanceId}/keep-alive`, body: null, ...ctx(username, federated),
});

beforeEach(() => {
  calls.length = 0;
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('assigneeIds and isAssignee', () => {
  it('matches the whole id, ignoring case', () => {
    expect(isAssignee(ctx('jdoe@studio.example'), 'jdoe@studio.example')).toBe(true);
    expect(isAssignee(ctx('JDoe@Studio.example'), 'jdoe@studio.EXAMPLE')).toBe(true);
    expect(isAssignee(ctx('jdoe'), 'JDOE')).toBe(true);
  });

  it.each([
    ['another domain', 'jdoe@other.example', 'jdoe@studio.example'],
    ['an AD name by its local part', 'jdoe@other.example', 'jdoe'],
    ['an Identity Center id by its local part', 'jdoe@other.example', 'IdentityCenter_jdoe@corp.example'],
    ['a prefixed id by its suffix', 'a_jdoe@corp.example', 'jdoe@corp.example'],
    ['an IdP-prefixed caller and another IdP assignment', 'Okta_jdoe@corp.example', 'IdentityCenter_jdoe@corp.example'],
    ['a native caller that looks like Identity Center', 'IdentityCenter_jdoe@corp.example', 'jdoe@corp.example'],
  ])('does not match %s', (_name, caller, assigned) => {
    expect(isAssignee(ctx(caller), assigned)).toBe(false);
  });

  it('a federated Identity Center caller also matches the bare email', () => {
    expect(assigneeIds(ctx('IdentityCenter_jdoe@corp.example', true))).toEqual(['IdentityCenter_jdoe@corp.example', 'jdoe@corp.example']);
    expect(isAssignee(ctx('IdentityCenter_jdoe@corp.example', true), 'jdoe@corp.example')).toBe(true);
    expect(isAssignee(ctx('IdentityCenter_jdoe@corp.example', true), 'IdentityCenter_jdoe@corp.example')).toBe(true);
  });

  it('only Identity Center gets the alias, and only for federated tokens', () => {
    expect(assigneeIds(ctx('IdentityCenter_jdoe@corp.example'))).toEqual(['IdentityCenter_jdoe@corp.example']);
    expect(assigneeIds(ctx('Okta_jdoe@corp.example', true))).toEqual(['Okta_jdoe@corp.example']);
    expect(assigneeIds(ctx('john_smith@corp.example'))).toEqual(['john_smith@corp.example']);
    expect(assigneeIds(ctx('IdentityCenter_', true))).toEqual(['IdentityCenter_']);
  });

  it('no caller or no assignment never matches', () => {
    expect(assigneeIds({})).toEqual([]);
    expect(isAssignee({}, 'jdoe')).toBe(false);
    expect(isAssignee(ctx('jdoe'), '')).toBe(false);
    expect(isAssignee(ctx('jdoe'), undefined)).toBe(false);
  });
});

describe('workstation-api keep-alive owner check', () => {
  const ok = (res: any) => expect(res.statusCode).toBe(200);
  const notFound = (res: any) => {
    expect(res.statusCode).toBe(404);
    expect(calls.map(c => c.kind)).not.toContain('Update');
  };

  it.each(['ws-ad', 'ws-native', 'ws-ic-synced', 'ws-ic', 'ws-okta'])(
    'another id with the same local part can not set or cancel it on %s', async (id) => {
      notFound(await set(id, 'jdoe@other.example'));
      notFound(await cancel(id, 'jdoe@other.example'));
    });

  it('the assignee can set and cancel it', async () => {
    ok(await set('ws-native', 'jdoe@studio.example'));
    ok(await cancel('ws-native', 'JDOE@studio.example'));
    ok(await set('ws-ad', 'jdoe'));
    ok(await set('ws-okta', 'Okta_jdoe@corp.example', true));
  });

  it('a federated Identity Center user keeps access to an Identity Center sync assignment', async () => {
    ok(await set('ws-ic-synced', 'IdentityCenter_jdoe@corp.example', true));
    ok(await cancel('ws-ic', 'IdentityCenter_jdoe@corp.example', true));
  });

  it('the Identity Center alias needs a federated token', async () => {
    notFound(await set('ws-ic-synced', 'IdentityCenter_jdoe@corp.example'));
  });

  it('another IdP prefix is not stripped', async () => {
    notFound(await set('ws-ic-synced', 'Okta_jdoe@corp.example', true));
    notFound(await cancel('ws-ic', 'Okta_jdoe@corp.example', true));
  });
});
