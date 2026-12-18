// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * FSx for ONTAP access rules (lambda/configure-ontap-cifs): the NFS export
 * rule of each volume allows only the Linux and macOS workstations the
 * storage is attached to, root maps to the anonymous user, and the SMB share
 * is granted to the storage's SMB user instead of Everyone. The ONTAP REST
 * API (https), the ONTAP CLI (ssh2) and the AWS SDK clients are mocked.
 */
export {};

type Call = { kind: string; input: any };
const mockRest: { method: string; path: string; body: any }[] = [];
const mockCli: string[] = [];
const mockInvokes: any[] = [];
const mockState: { storages: any[]; workstations: any[]; secret: any; cliFailure: RegExp | null } = {
  storages: [], workstations: [], secret: {}, cliFailure: null,
};

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  GetSecretValueCommand: mockCommand('GetSecretValue'),
  UpdateSecretCommand: mockCommand('UpdateSecret'),
  SecretsManagerClient: class {
    async send(cmd: Call) {
      if (cmd.kind === 'GetSecretValue') return { SecretString: JSON.stringify(mockState.secret) };
      return {};
    }
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-fsx', () => ({
  DescribeStorageVirtualMachinesCommand: mockCommand('DescribeSvm'),
  FSxClient: class {
    async send(cmd: Call) {
      const id = cmd.input.StorageVirtualMachineIds[0];
      return { StorageVirtualMachines: [{ Name: `svm_${id}`, Endpoints: { Management: { DNSName: `${id}.mgmt.example` } } }] };
    }
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-lambda', () => ({
  InvokeCommand: mockCommand('Invoke'),
  LambdaClient: class {
    async send(cmd: Call) {
      mockInvokes.push(JSON.parse(cmd.input.Payload));
      return { Payload: Buffer.from(JSON.stringify({ status: 'applied', clients: JSON.parse(cmd.input.Payload).clientIps })) };
    }
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  GetCommand: mockCommand('Get'),
  ScanCommand: mockCommand('Scan'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => {
        if (cmd.kind === 'Scan' && cmd.input.TableName === 'mrm-storage') return { Items: mockState.storages };
        if (cmd.kind === 'Scan' && cmd.input.TableName === 'mrm-workstations') return { Items: mockState.workstations };
        if (cmd.kind === 'Get') return { Item: { status: 'available', accountId: '123456789012' } };
        return {};
      },
    }),
  },
}), { virtual: true });

jest.mock('ssh2', () => ({
  Client: class {
    handlers: Record<string, (...a: any[]) => void> = {};
    on(event: string, fn: (...a: any[]) => void) { this.handlers[event] = fn; return this; }
    connect() { setImmediate(() => this.handlers.ready()); }
    end() {}
    exec(command: string, cb: (err: any, stream: any) => void) {
      mockCli.push(command);
      const failed = mockState.cliFailure && mockState.cliFailure.test(command);
      const listeners: Record<string, (...a: any[]) => void> = {};
      const stream = {
        on(event: string, fn: (...a: any[]) => void) { listeners[event] = fn; return stream; },
        stderr: { on() { return stream.stderr; } },
      };
      cb(null, stream);
      setImmediate(() => {
        if (failed) listeners.data?.(Buffer.from('Error: command failed: something else'));
        listeners.close?.(failed ? 255 : 0);
      });
    }
  },
}), { virtual: true });

jest.mock('https', () => ({
  request: (options: any, onResponse: (res: any) => void) => {
    let body = '';
    return {
      on() { return this; },
      setTimeout() { return this; },
      write(chunk: string) { body += chunk; },
      end() {
        const path = options.path.replace(/^\/api/, '');
        mockRest.push({ method: options.method, path, body: body ? JSON.parse(body) : null });
        const data = options.method === 'GET' ? JSON.stringify({ records: [{ id: 7, name: 'default' }] }) : '';
        const listeners: Record<string, (...a: any[]) => void> = {};
        onResponse({ statusCode: 200, on(event: string, fn: (...a: any[]) => void) { listeners[event] = fn; } });
        setImmediate(() => { if (data) listeners.data?.(data); listeners.end?.(); });
      },
    };
  },
}));

process.env.AWS_REGION = 'us-east-1';
process.env.PASCAL_CASE_NAME = 'MediaResourceManager';
process.env.ACRONYM = 'MRM';
process.env.STORAGE_TABLE_NAME = 'mrm-storage';
process.env.WORKSTATION_TABLE_NAME = 'mrm-workstations';
process.env.REGIONAL_HUBS_TABLE_NAME = 'mrm-regional-hubs';
process.env.AWS_ACCOUNT_ID = '123456789012';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler, exportRules } = require('../lambda/configure-ontap-cifs/index.js');

const ASSIGNED_LINUX = '10.1.1.193';
const ASSIGNED_MAC = '10.1.2.50';
const UNASSIGNED = '10.1.1.7';
const WINDOWS_IP = '10.1.3.138';
const OTHER_STORAGE_IP = '10.1.2.99';
const AUTO_MOUNT_OFF = '10.1.2.77';

const patches = () => mockRest.filter((r) => r.method === 'PATCH');
const allRuleText = () => JSON.stringify(patches().map((p) => p.body));

beforeEach(() => {
  mockRest.length = 0;
  mockCli.length = 0;
  mockInvokes.length = 0;
  mockState.cliFailure = null;
  mockState.secret = { vsadminPassword: 'vsadmin-test-pw', smbUser: 'MEDIA01\\smbuser', shareName: 'vol1' }; // pragma: allowlist secret
  mockState.storages = [
    { storageId: 'st-a', type: 'fsx-ontap', region: 'us-east-1', parsedOutputs: JSON.stringify({ svmId: 'svm-a' }) },
    { storageId: 'st-b', type: 'fsx-ontap', svmId: 'svm-b' },
    { storageId: 'st-s3', type: 'mountpoint-s3' },
  ];
  mockState.workstations = [
    { instanceId: 'i-1', platform: 'linux', privateIpAddress: ASSIGNED_LINUX, storageConfig: { 'st-a': { autoMount: true } } },
    { instanceId: 'i-2', platform: 'macos', privateIpAddress: ASSIGNED_MAC, storageConfig: { 'st-a': { autoMount: true } } },
    { instanceId: 'i-3', platform: 'linux', privateIpAddress: UNASSIGNED },
    // Attached with Auto mount off: not a client (as for Mountpoint for S3 grants).
    { instanceId: 'i-7', platform: 'linux', privateIpAddress: AUTO_MOUNT_OFF, storageConfig: { 'st-a': { autoMount: false } } },
    { instanceId: 'i-4', platform: 'windows', privateIpAddress: WINDOWS_IP, storageConfig: { 'st-a': { autoMount: true } } },
    { instanceId: 'i-5', platform: 'linux', privateIpAddress: OTHER_STORAGE_IP, storageConfig: { 'st-b': { autoMount: true } } },
    { instanceId: 'i-6', platform: 'linux', region: 'us-west-2', privateIpAddress: '10.2.0.5', storageConfig: { 'st-a': { autoMount: true } } },
  ];
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('exportRules', () => {
  test('one rule for the given IPs: sys access, root squashed to 65534', () => {
    expect(exportRules([ASSIGNED_MAC, ASSIGNED_LINUX, ASSIGNED_LINUX])).toEqual([{
      clients: [{ match: ASSIGNED_LINUX }, { match: ASSIGNED_MAC }],
      protocols: ['nfs'],
      ro_rule: ['sys'],
      rw_rule: ['sys'],
      superuser: ['none'],
      anonymous_user: '65534',
    }]);
  });

  test('no clients gives no rules (the policy then denies every client)', () => {
    expect(exportRules([])).toEqual([]);
    expect(exportRules(undefined)).toEqual([]);
  });

  test.each(['0.0.0.0/0', '10.1.0.0/16', '10.1.1.1/32', '*', 'host.example', '10.1.1', '', '10.1.1.1 ,0.0.0.0'])(
    'a client value that is not a single IPv4 address (%j) is dropped', (value) => {
      expect(exportRules([value])).toEqual([]);
    },
  );
});

describe('sync on attach, detach and workstation delete', () => {
  test('each volume allows only its attached Linux and macOS workstations; an unassigned IP is in no rule', async () => {
    const result = await handler({ action: 'syncAccess' });
    expect(result.success).toBe(true);
    const byPath = Object.fromEntries(patches().map((p) => [p.path, p.body.rules]));
    expect(Object.keys(byPath)).toEqual(['/protocols/nfs/export-policies/7']);
    expect(patches()).toHaveLength(2);
    const [a, b] = patches().map((p) => p.body.rules);
    expect(a[0].clients).toEqual([{ match: ASSIGNED_LINUX }, { match: ASSIGNED_MAC }]);
    expect(b[0].clients).toEqual([{ match: OTHER_STORAGE_IP }]);
    const text = allRuleText();
    expect(text).not.toContain(UNASSIGNED);
    expect(text).not.toContain(AUTO_MOUNT_OFF);
    expect(text).not.toContain(WINDOWS_IP);
    expect(text).not.toContain('10.2.0.5'); // other Region
    expect(text).not.toContain('0.0.0.0');
    expect(text).not.toMatch(/"superuser":\["(any|sys)"/);
    expect(text).not.toMatch(/"anonymous_user":"0"/);
    // The policy is looked up on each SVM by name.
    expect(mockRest.filter((r) => r.method === 'GET').map((r) => r.path)).toEqual([
      '/protocols/nfs/export-policies?svm.name=svm_svm-a&name=default&fields=id',
      '/protocols/nfs/export-policies?svm.name=svm_svm-b&name=default&fields=id',
    ]);
  });

  test('after the last workstation is detached the volume has no rules', async () => {
    mockState.workstations = mockState.workstations.filter((w) => !w.storageConfig?.['st-b']);
    await handler({ action: 'syncAccess' });
    expect(patches()[1].body).toEqual({ rules: [] });
  });

  test('switching Auto mount off removes the workstation from the rule', async () => {
    mockState.workstations = mockState.workstations.map((w) => (w.instanceId === 'i-5'
      ? { ...w, storageConfig: { 'st-b': { autoMount: false } } } : w));
    await handler({ action: 'syncAccess' });
    expect(patches()[1].body).toEqual({ rules: [] });
  });

  test('a workstation with no IP on record is left out', async () => {
    mockState.workstations[0] = { ...mockState.workstations[0], privateIpAddress: undefined };
    await handler({ action: 'syncAccess' });
    expect(patches()[0].body.rules[0].clients).toEqual([{ match: ASSIGNED_MAC }]);
  });

  test('the share is granted to the SMB user, and Everyone is removed', async () => {
    await handler({ action: 'syncAccess' });
    expect(mockCli).toContain('cifs share access-control create -share vol1 -user-or-group MEDIA01\\smbuser -permission Full_Control');
    expect(mockCli).toContain('cifs share access-control delete -share vol1 -user-or-group Everyone');
    expect(mockCli.join('\n')).not.toMatch(/create[^\n]*Everyone/);
  });

  test('storage in a hub Region goes to that Region\'s function with its client list', async () => {
    mockState.storages = [{ storageId: 'st-w', type: 'fsx-ontap', region: 'us-west-2', svmId: 'svm-w' }];
    mockState.workstations = [{ instanceId: 'i-9', platform: 'linux', region: 'us-west-2', privateIpAddress: '10.2.0.5', storageConfig: { 'st-w': { autoMount: true } } }];
    const result = await handler({ action: 'syncAccess' });
    expect(mockInvokes).toEqual([{ action: 'applyAccess', storageId: 'st-w', svmId: 'svm-w', clientIps: ['10.2.0.5'], isRegionalInvocation: true }]);
    expect(result.success).toBe(true);
    expect(patches()).toHaveLength(0);
  });

  test('applyAccess (hub side) applies the list it is given', async () => {
    const result = await handler({ action: 'applyAccess', storageId: 'st-w', svmId: 'svm-w', clientIps: ['10.2.0.5', '0.0.0.0/0'] });
    expect(result).toEqual({ storageId: 'st-w', clients: ['10.2.0.5'], status: 'applied' });
    expect(patches()[0].body.rules[0].clients).toEqual([{ match: '10.2.0.5' }]);
  });

  test('a share ACL failure is reported, not hidden', async () => {
    mockState.cliFailure = /access-control create/;
    const result = await handler({ action: 'syncAccess' });
    expect(result.success).toBe(false);
  });
});

describe('deploy (custom resource)', () => {
  test('Create and Update apply the rules to every ONTAP volume and never fail the deploy', async () => {
    await expect(handler({ RequestType: 'Update', ResponseURL: 'https://example/x', ResourceProperties: {} }))
      .resolves.toEqual({ PhysicalResourceId: 'ontap-access-sync' });
    expect(patches()).toHaveLength(2);
    mockState.cliFailure = /access-control/;
    await expect(handler({ RequestType: 'Create', ResourceProperties: {} })).resolves.toEqual({ PhysicalResourceId: 'ontap-access-sync' });
  });

  test('Delete changes nothing', async () => {
    await handler({ RequestType: 'Delete', ResourceProperties: {} });
    expect(mockRest).toHaveLength(0);
    expect(mockCli).toHaveLength(0);
  });
});

describe('ONTAP commands in the function source', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const src: string = require('fs').readFileSync(require('path').join(__dirname, '..', 'lambda', 'configure-ontap-cifs', 'index.js'), 'utf8');

  test('no open export rule, no root mapping, no 0777 volume root and no Everyone grant', () => {
    expect(src).not.toContain('0.0.0.0/0');
    expect(src).not.toMatch(/-superuser any/);
    expect(src).not.toMatch(/-anon 0\b/);
    expect(src).not.toContain('0777');
    expect(src).not.toMatch(/-user 0 -group 0/);
    expect(src).not.toMatch(/-account Everyone/);
    expect(src).not.toMatch(/-user-or-group Everyone -permission/);
  });

  test('a new volume root is 1777 owned by 65534', () => {
    expect(src).toContain('-unix-permissions 1777 -user 65534 -group 65534');
  });
});

describe('callers', () => {
  const read = (rel: string): string =>
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('fs').readFileSync(require('path').join(__dirname, '..', rel), 'utf8');

  test('the NFS mount manager applies the rules and waits before it mounts', () => {
    const src = read('lambda/fsx-nfs-mount-manager/index.js');
    const branch = src.slice(src.indexOf("case 'updateInstance':"), src.indexOf('default:', src.indexOf("case 'updateInstance':")));
    expect(branch.indexOf('await syncOntapAccess(instanceId)')).toBeGreaterThan(-1);
    expect(branch.indexOf('await syncOntapAccess(instanceId)')).toBeLessThan(branch.indexOf('updateInstanceMounts'));
    expect(src).toMatch(/InvocationType: 'RequestResponse',\s*Payload: JSON.stringify\(\{ action: 'syncAccess' \}\)/);
  });

  test('workstation-manager requests a sync on storage changes and after a delete', () => {
    const src = read('lambda/workstation-manager/index.js');
    expect(src).toContain('await requestOntapAccessSync(instanceId);\n');
    const del = src.slice(src.indexOf('async function deleteWorkstation'), src.indexOf('async function startWorkstation'));
    expect(del.indexOf('requestOntapAccessSync')).toBeGreaterThan(del.indexOf('DeleteCommand'));
  });
});
