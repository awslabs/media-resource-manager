// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may call GET /storage (lambda/list-storage) and GET /storage/{id}
 * (lambda/get-storage). Administrators read every storage. Other users read
 * only a storage attached to one of their workstations, and only the fields
 * the workstation details page lists; any other ID gets 403.
 */
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Template } from 'aws-cdk-lib/assertions';
import { StorageStack } from '../lib/storage-stack';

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

for (const m of ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb']) {
  jest.doMock(m, () => mockSdk(), { virtual: true });
}

process.env.STORAGE_TABLE_NAME = 'storage';
process.env.WORKSTATION_TABLE_NAME = 'workstations';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const listStorage = require('../lambda/list-storage/index.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const getStorage = require('../lambda/get-storage/index.js');

const OWNER = 'jdoe@studio.example';
const FED_EMAIL = 'fed.user@studio.example';

const STORAGE: Record<string, any> = {
  'stor-ontap': {
    storageId: 'stor-ontap', name: 'Projects', type: 'fsx-ontap', status: 'available', region: 'us-east-1',
    stackName: 'MRM-Storage-stor-ontap', fileSystemId: 'fs-0example', svmId: 'svm-0example', volumeId: 'fsvol-0example',
    dnsName: 'svm.example.internal', junctionPath: '/projects', error: 'previous failure text',
  },
  'stor-win': {
    storageId: 'stor-win', name: 'Shared', type: 'fsx-windows', status: 'available', region: 'us-east-1',
    stackName: 'MRM-Storage-stor-win', fileSystemId: 'fs-0example2', dnsName: 'amznfsx.example.internal',
  },
  'stor-other': { storageId: 'stor-other', name: 'Finance', type: 'fsx-ontap', stackName: 'MRM-Storage-stor-other' },
  'stor-group': { storageId: 'stor-group', name: 'Group share', type: 'fsx-ontap' },
  'stor-fed': { storageId: 'stor-fed', name: 'Fed share', type: 'mountpoint-s3', bucketName: 'media-bucket', prefix: 'p/' },
};

let WORKSTATIONS: any[];
let pages: number;

beforeEach(() => {
  WORKSTATIONS = [
    { instanceId: 'ws-linux', assignedUserId: OWNER, platform: 'linux', storageConfig: { 'stor-ontap': { autoMount: true } } },
    { instanceId: 'ws-windows', assignedUserId: OWNER, platform: 'windows',
      storageConfig: { 'stor-win': { driveLetter: 'S', autoMount: true } } },
    { instanceId: 'ws-other', assignedUserId: 'other@studio.example', platform: 'linux',
      storageConfig: { 'stor-other': { autoMount: true } } },
    { instanceId: 'ws-group', assignedUserId: 'group-editors', platform: 'linux',
      storageConfig: { 'stor-group': { autoMount: true } } },
    // Assigned by the Identity Center sync to the bare email before the first sign-in.
    { instanceId: 'ws-fed', assignedUserId: FED_EMAIL, platform: 'linux', storageConfig: { 'stor-fed': {} } },
  ];
  pages = 0;
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: any) => {
    switch (cmd.command) {
      case 'GetCommand':
        if (cmd.input.TableName === 'storage') return { Item: STORAGE[cmd.input.Key.storageId] };
        return {};
      case 'ScanCommand':
        return { Items: Object.values(STORAGE) };
      case 'QueryCommand': {
        if (cmd.input.TableName === 'workstations') {
          pages += 1;
          expect(cmd.input.IndexName).toBe('user-assignment-index');
          const uid = cmd.input.ExpressionAttributeValues[':userId'];
          return { Items: WORKSTATIONS.filter(w => w.assignedUserId === uid) };
        }
        return { Items: Object.values(STORAGE) };
      }
      default:
        return {};
    }
  });
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

const ctx = (username: string, isAdmin = false, federated = false) => ({
  requestContext: {
    requestId: 'req-test',
    authorizer: {
      userId: username, username, isAdmin: isAdmin ? 'true' : 'false',
      federated: federated ? 'true' : 'false', tokenType: 'cognito',
    },
  },
});
const ADMIN = ctx('admin@studio.example', true);
const USER = ctx(OWNER);

const list = (caller: any, query: Record<string, string> | null = null) =>
  listStorage.handler({ httpMethod: 'GET', path: '/storage', queryStringParameters: query, ...caller });
const get = (id: string, caller: any) =>
  getStorage.handler({ httpMethod: 'GET', path: `/storage/${id}`, pathParameters: { storageId: id }, ...caller });

describe('GET /storage', () => {
  it('lists every storage for an admin', async () => {
    const res = await list(ADMIN);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).map((s: any) => s.storageId)).toContain('stor-other');
  });

  it('lists for an admin with a region filter', async () => {
    const res = await list(ADMIN, { region: 'us-east-1' });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['a user', USER],
    ['a federated Identity Center user', ctx(`IdentityCenter_${FED_EMAIL}`, false, true)],
    ['a caller with no authorizer context', {}],
  ])('answers 403 to %s and reads no table', async (_label, caller) => {
    const res = await list(caller, { region: 'us-east-1' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('GET /storage/{id}', () => {
  it.each(['stor-ontap', 'stor-other', 'stor-group'])('gives an admin the whole item for %s', async (id) => {
    const res = await get(id, ADMIN);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(STORAGE[id]);
    expect(mockSend.mock.calls.some(([c]) => c.command === 'QueryCommand')).toBe(false);
  });

  it('accepts a boolean isAdmin from the authorizer', async () => {
    const caller = { requestContext: { authorizer: { username: 'admin@studio.example', isAdmin: true } } };
    const res = await get('stor-other', caller);
    expect(res.statusCode).toBe(200);
  });

  it('gives an admin 404 for a missing storage', async () => {
    expect((await get('stor-missing', ADMIN)).statusCode).toBe(404);
  });

  it.each([
    ['ONTAP on a Linux workstation', 'stor-ontap'],
    ['FSx for Windows on a Windows workstation', 'stor-win'],
  ])('gives a user only the listed fields for %s attached to their workstation', async (_label, id) => {
    const res = await get(id, USER);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body).toEqual({ storageId: id, name: STORAGE[id].name, type: STORAGE[id].type });
    for (const field of ['stackName', 'error', 'svmId', 'volumeId', 'fileSystemId', 'dnsName', 'junctionPath']) {
      expect(body[field]).toBeUndefined();
    }
  });

  it('matches a federated Identity Center user to a workstation assigned to their bare email', async () => {
    const res = await get('stor-fed', ctx(`IdentityCenter_${FED_EMAIL}`, false, true));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ storageId: 'stor-fed', name: 'Fed share', type: 'mountpoint-s3' });
  });

  it("doesn't strip the prefix for a non-federated caller", async () => {
    const res = await get('stor-fed', ctx(`IdentityCenter_${FED_EMAIL}`, false, false));
    expect(res.statusCode).toBe(403);
  });

  it.each([
    ['attached only to another user\'s workstation', 'stor-other'],
    ['attached only to a group-assigned workstation', 'stor-group'],
    ['missing', 'stor-missing'],
    ['an inherited object key', 'constructor'],
    ['an inherited object key', '__proto__'],
  ])('answers 403 to a user for a storage %s', async (_label, id) => {
    const res = await get(id, USER);
    expect(res.statusCode).toBe(403);
    expect(res.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(mockSend.mock.calls.some(([c]) => c.command === 'GetCommand')).toBe(false);
  });

  it('answers 403 to a caller with no authorizer context', async () => {
    expect((await get('stor-ontap', {})).statusCode).toBe(403);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('reads every page of the caller\'s workstations', async () => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd.command === 'QueryCommand') {
        pages += 1;
        return cmd.input.ExclusiveStartKey
          ? { Items: [{ instanceId: 'ws-2', storageConfig: { 'stor-ontap': {} } }] }
          : { Items: [{ instanceId: 'ws-1', storageConfig: {} }], LastEvaluatedKey: { instanceId: 'ws-1' } };
      }
      if (cmd.command === 'GetCommand') return { Item: STORAGE[cmd.input.Key.storageId] };
      return {};
    });
    expect((await get('stor-ontap', USER)).statusCode).toBe(200);
    expect(pages).toBe(2);
  });

  it('gives a user 404 when an attached storage was deleted', async () => {
    WORKSTATIONS[0].storageConfig['stor-gone'] = {};
    expect((await get('stor-gone', USER)).statusCode).toBe(404);
  });
});

describe('StorageStack get-storage function', () => {
  const app = new cdk.App();
  const env = { account: '123456789012', region: 'us-east-1' };
  const base = new cdk.Stack(app, 'Base', { env });
  const key = new kms.Key(base, 'DataKey');
  const table = (id: string) => new dynamodb.Table(base, id, {
    partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
    encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
    encryptionKey: key,
  });
  const stack = new StorageStack(app, 'Storage', {
    env,
    storageTable: table('Storage'),
    workstationTable: table('Workstations'),
    regionalHubsTable: table('RegionalHubs'),
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
    dataEncryptionKey: key,
  });
  const template = Template.fromStack(stack);
  const [, fn] = Object.entries(template.findResources('AWS::Lambda::Function', {
    Properties: { FunctionName: 'mrm-get-storage' },
  }))[0] as [string, any];

  it('gets the workstation table name and read-only access to it', () => {
    expect(JSON.stringify(fn.Properties.Environment.Variables.WORKSTATION_TABLE_NAME)).toContain('Workstations');
    const roleId = fn.Properties.Role['Fn::GetAtt'][0];
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => p.Properties.Roles.some((r: { Ref: string }) => r.Ref === roleId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement as any[]);
    const actions = (s: any): string[] => ([] as string[]).concat(s.Action);
    const workstation = statements.filter(s => JSON.stringify(s.Resource).includes('Workstations') &&
      actions(s).includes('dynamodb:Query'));
    expect(workstation).toHaveLength(1);
    expect(actions(workstation[0]).some(a => /Put|Update|Delete|Write/.test(a))).toBe(false);
  });
});
