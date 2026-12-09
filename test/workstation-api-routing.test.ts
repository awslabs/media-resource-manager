// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Routing and access checks in lambda/workstation-api. The function answers
 * only the routes API Gateway sends it (keep-alive, settings, instance types,
 * domains). The request path is normalized, then matched exactly on method
 * and path; every other request is a 404. The AWS SDK clients are in-memory
 * fakes that record each command they are sent.
 */

export {}; // module scope, so names here don't clash with other test files

const calls: { kind: string; input: any }[] = [];
const ssmStore = new Map<string, string>();
const WORKSTATIONS: Record<string, any> = {
  'ws-alice': { instanceId: 'ws-alice', assignedUserId: 'alice' },
  'ws-bob': { instanceId: 'ws-bob', assignedUserId: 'bob' },
};

class ParameterNotFound extends Error {
  name = 'ParameterNotFound';
}

function send(command: { kind: string; input: any }) {
  calls.push(command);
  switch (command.kind) {
    case 'GetParameter':
      if (!ssmStore.has(command.input.Name)) return Promise.reject(new ParameterNotFound());
      return Promise.resolve({ Parameter: { Value: ssmStore.get(command.input.Name) } });
    case 'Get':
      return Promise.resolve({ Item: WORKSTATIONS[command.input.Key.instanceId] });
    case 'DescribeDirectories':
      return Promise.resolve({ DirectoryDescriptions: [] });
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
  ...fakeModule(['ScanCommand', 'PutCommand', 'UpdateCommand', 'DeleteCommand', 'QueryCommand', 'GetCommand']),
  DynamoDBDocumentClient: { from: () => ({ send }) },
}), { virtual: true });
jest.mock('@aws-sdk/client-ec2', () => fakeModule(['EC2Client', 'RunInstancesCommand', 'StartInstancesCommand', 'StopInstancesCommand', 'TerminateInstancesCommand', 'DescribeInstancesCommand', 'CreateTagsCommand']), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => fakeModule(['SSMClient', 'SendCommandCommand', 'GetCommandInvocationCommand', 'GetParameterCommand', 'PutParameterCommand']), { virtual: true });
jest.mock('@aws-sdk/client-sfn', () => fakeModule(['SFNClient', 'StartExecutionCommand']), { virtual: true });
jest.mock('@aws-sdk/client-directory-service', () => fakeModule(['DirectoryServiceClient', 'DescribeDirectoriesCommand', 'ResetUserPasswordCommand']), { virtual: true });
jest.mock('@aws-sdk/client-directory-service-data', () => fakeModule(['DirectoryServiceDataClient', 'ListGroupMembersCommand']), { virtual: true });
jest.mock('@aws-sdk/client-cognito-identity-provider', () => fakeModule(['CognitoIdentityProviderClient', 'ListUsersCommand']), { virtual: true });

process.env.WORKSTATION_TABLE_NAME = 'workstations';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/workstation-api/index.js');

const EC2_KINDS = ['RunInstances', 'StartInstances', 'StopInstances', 'TerminateInstances', 'DescribeInstances', 'CreateTags'];

function req(method: string, path: string, opts: { user?: string; admin?: boolean; body?: unknown } = {}) {
  return handler({
    httpMethod: method,
    path,
    body: opts.body === undefined ? null : JSON.stringify(opts.body),
    requestContext: { authorizer: { username: opts.user ?? 'alice', isAdmin: String(!!opts.admin) } },
  });
}

function kinds() {
  return calls.map(c => c.kind);
}

function expectNoWrites() {
  for (const kind of [...EC2_KINDS, 'Delete', 'Update', 'Put', 'PutParameter', 'StartExecution', 'SendCommand']) {
    expect(kinds()).not.toContain(kind);
  }
}

describe('workstation-api routing', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    calls.length = 0;
    ssmStore.clear();
    ssmStore.set('/MediaResourceManager/Settings/KeepAliveEnabled', 'true');
    delete process.env.PASCAL_CASE_NAME;
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  describe('keep-alive cancel', () => {
    it('normalized path on another user\'s workstation: 404, no EC2 call, nothing written', async () => {
      const res = await req('DELETE', '/workstations/ws-bob/keep-alive/');
      expect(res.statusCode).toBe(404);
      expectNoWrites();
    });

    it('same 404 and body for a missing workstation and another user\'s', async () => {
      const other = await req('DELETE', '/workstations/ws-bob/keep-alive');
      const missing = await req('DELETE', '/workstations/ws-missing/keep-alive');
      expect(other.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(other.body).toBe(missing.body);
      expectNoWrites();
    });

    it('the assigned user can cancel, on the plain and the normalized path', async () => {
      for (const path of ['/workstations/ws-alice/keep-alive', '/workstations/ws-alice/keep-alive/']) {
        calls.length = 0;
        const res = await req('DELETE', path);
        expect(res.statusCode).toBe(200);
        const update = calls.find(c => c.kind === 'Update');
        expect(update?.input.Key).toEqual({ instanceId: 'ws-alice' });
        expect(update?.input.UpdateExpression).toMatch(/^REMOVE keepAliveUntil/);
        for (const kind of [...EC2_KINDS, 'Delete']) expect(kinds()).not.toContain(kind);
      }
    });

    it('an admin can cancel on any workstation', async () => {
      const res = await req('DELETE', '/workstations/ws-bob/keep-alive', { user: 'admin', admin: true });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('keep-alive set', () => {
    it('the assigned user can set it', async () => {
      const res = await req('POST', '/workstations/keep-alive', { body: { instanceId: 'ws-alice', durationHours: 2 } });
      expect(res.statusCode).toBe(200);
      expect(kinds()).toContain('Update');
    });

    it('same 404 and body for a missing workstation and another user\'s', async () => {
      const other = await req('POST', '/workstations/keep-alive', { body: { instanceId: 'ws-bob', durationHours: 2 } });
      const missing = await req('POST', '/workstations/keep-alive', { body: { instanceId: 'ws-missing', durationHours: 2 } });
      expect(other.statusCode).toBe(404);
      expect(missing.statusCode).toBe(404);
      expect(other.body).toBe(missing.body);
      expectNoWrites();
    });
  });

  describe('no delete or other workstation route', () => {
    const paths = [
      '/workstations/ws-alice',
      '/workstations/ws-alice/',
      '/workstations/ws-bob/',
      '/workstations/ws-bob/keep-alive//',
      '/workstations/ws-bob/keep-alive/x',
      '/workstations/ws-bob/x/keep-alive',
      '/workstations/keep-alive',
      '/workstations',
    ];
    for (const admin of [false, true]) {
      for (const path of paths) {
        it(`DELETE ${path} as ${admin ? 'admin' : 'non-admin'}: 404, nothing called`, async () => {
          const res = await req('DELETE', path, { admin });
          expect(res.statusCode).toBe(404);
          expect(calls).toHaveLength(0);
        });
      }
    }
  });

  describe('unknown routes', () => {
    const cases: [string, string][] = [
      ['GET', '/workstations'],
      ['GET', '/workstations/ws-alice'],
      ['POST', '/workstations'],
      ['POST', '/workstations/start'],
      ['POST', '/workstations/stop'],
      ['PUT', '/workstations'],
      ['PUT', '/workstations/ws-alice'],
      ['GET', '/settings/other'],
      ['GET', '/nope'],
      ['PATCH', '/settings'],
      ['GET', '/'],
    ];
    for (const admin of [false, true]) {
      for (const [method, path] of cases) {
        it(`${method} ${path} as ${admin ? 'admin' : 'non-admin'}: 404`, async () => {
          const res = await req(method, path, { admin, body: { instanceId: 'ws-alice' } });
          expect(res.statusCode).toBe(404);
          expect(calls).toHaveLength(0);
        });
      }
    }
  });

  describe('admin gate', () => {
    it('non-admins can read settings, on the plain and the normalized path', async () => {
      expect((await req('GET', '/settings')).statusCode).toBe(200);
      expect((await req('GET', '/settings/')).statusCode).toBe(200);
      expect((await req('GET', '/settings/instance-types')).statusCode).toBe(200);
      expect((await req('GET', '/instance-types/catalog')).statusCode).toBe(200);
    });

    it('non-admins cannot list domains or save settings', async () => {
      expect((await req('GET', '/domains')).statusCode).toBe(403);
      expect((await req('GET', '/domains/')).statusCode).toBe(403);
      expect((await req('POST', '/settings', { body: { browserSessionsEnabled: false } })).statusCode).toBe(403);
      expect((await req('POST', '/settings/instance-types/', { body: {} })).statusCode).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it('admins can list domains', async () => {
      const res = await req('GET', '/domains', { admin: true });
      expect(res.statusCode).toBe(200);
      expect(kinds()).toEqual(['DescribeDirectories']);
    });
  });
});
