// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * lambda/workstation-s3-access: the grants for every Mountpoint for S3
 * storage are packed into a fixed set of managed policies on the workstation
 * role, each scoped to the workstations the storage is attached to with auto
 * mount on. The IAM and DynamoDB clients are mocked.
 */

export {};

const PATH = '/MediaResourceManager/workstation-s3/';
const PREFIX = 'MediaResourceManager-WorkstationS3-';
const ARN_BASE = 'arn:aws:iam::123456789012:policy';
const ROLE = 'Mrm-Dcv-WorkstationInstanceRole';
const S1 = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const S2 = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const IAM_LIMIT = 6144;
const arnFor = (n: number) => `${ARN_BASE}${PATH}${PREFIX}${n}`;

Object.assign(process.env, {
  STORAGE_TABLE_NAME: 'mrm-storage',
  WORKSTATION_TABLE_NAME: 'mrm-workstations',
  WORKSTATION_ROLE_NAME: ROLE,
  POLICY_PATH: PATH,
  POLICY_NAME_PREFIX: PREFIX,
  POLICY_ARN_BASE: ARN_BASE,
  S3_ARN_BASE: 'arn:aws:s3:::',
});

type Call = { kind: string; input: any };
const calls: Call[] = [];
const state: {
  storages: Record<string, any>;
  workstations: any[];
  // policy ARN -> list of { id, doc, isDefault }
  policies: Record<string, { id: string; doc: string; isDefault: boolean }[]>;
  attached: Set<string>;
} = { storages: {}, workstations: [], policies: {}, attached: new Set() };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

function noSuchEntity(): Error {
  const error = new Error('not found');
  error.name = 'NoSuchEntityException';
  return error;
}

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  ScanCommand: mockCommand('Scan'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => {
        if (cmd.input.TableName === 'mrm-workstations') return { Items: state.workstations };
        return { Items: Object.values(state.storages).filter((s: any) => s.type === 'mountpoint-s3') };
      },
    }),
  },
}), { virtual: true });

const iamKinds = [
  'GetPolicy', 'GetPolicyVersion', 'CreatePolicy', 'CreatePolicyVersion', 'ListPolicyVersions',
  'DeletePolicyVersion', 'DeletePolicy', 'ListPolicies', 'AttachRolePolicy', 'DetachRolePolicy',
  'ListAttachedRolePolicies',
];
jest.mock('@aws-sdk/client-iam', () => {
  const commands: Record<string, any> = {};
  for (const kind of iamKinds) commands[`${kind}Command`] = mockCommand(kind);
  return {
    ...commands,
    IAMClient: class {
      async send(cmd: Call) {
        calls.push(cmd);
        const { input } = cmd;
        const versions = state.policies[input.PolicyArn];
        switch (cmd.kind) {
          case 'GetPolicy':
            if (!versions) throw noSuchEntity();
            return { Policy: { DefaultVersionId: versions.find((v) => v.isDefault)!.id } };
          case 'GetPolicyVersion':
            return { PolicyVersion: { Document: encodeURIComponent(versions!.find((v) => v.id === input.VersionId)!.doc) } };
          case 'CreatePolicy': {
            if (input.PolicyDocument.length > 6144) throw new Error('policy too large');
            const arn = `${ARN_BASE}${input.Path}${input.PolicyName}`;
            state.policies[arn] = [{ id: 'v1', doc: input.PolicyDocument, isDefault: true }];
            return {};
          }
          case 'CreatePolicyVersion':
            if (input.PolicyDocument.length > 6144) throw new Error('policy too large');
            versions!.forEach((v) => { v.isDefault = false; });
            versions!.push({ id: `v${versions!.length + 1}`, doc: input.PolicyDocument, isDefault: true });
            return {};
          case 'ListPolicyVersions':
            if (!versions) throw noSuchEntity();
            return { Versions: versions.map((v) => ({ VersionId: v.id, IsDefaultVersion: v.isDefault })) };
          case 'DeletePolicyVersion':
            state.policies[input.PolicyArn] = versions!.filter((v) => v.id !== input.VersionId);
            return {};
          case 'DeletePolicy':
            if (!versions) throw noSuchEntity();
            delete state.policies[input.PolicyArn];
            return {};
          case 'ListPolicies':
            return {
              Policies: Object.keys(state.policies).map((arn) => ({ Arn: arn, PolicyName: arn.split('/').pop() })),
            };
          case 'AttachRolePolicy':
            state.attached.add(input.PolicyArn);
            return {};
          case 'DetachRolePolicy':
            state.attached.delete(input.PolicyArn);
            return {};
          case 'ListAttachedRolePolicies':
            return { AttachedPolicies: [...state.attached].map((arn) => ({ PolicyArn: arn })) };
          default:
            throw new Error(`unexpected ${cmd.kind}`);
        }
      }
    },
  };
}, { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const access = require('../lambda/workstation-s3-access/index.js');

const s3Storage = (storageId: string, extra: Record<string, any> = {}) => ({
  storageId,
  type: 'mountpoint-s3',
  bucketName: 'studio-media-bucket',
  prefix: '',
  accessMode: 'read-write',
  allowDelete: true,
  ...extra,
});
const workstation = (instanceId: string, config: Record<string, any>) => ({ instanceId, storageConfig: config });
const policyDoc = (n: number) => {
  const versions = state.policies[arnFor(n)];
  return versions && JSON.parse(versions.find((v) => v.isDefault)!.doc);
};
const sidOf = (id: string) => `S${id.replace(/-/g, '')}`;
const sidsIn = (n: number) => (policyDoc(n)?.Statement || []).map((s: any) => s.Sid).filter(Boolean);
const writes = () => calls.filter((c) => !/^(Get|List)/.test(c.kind)).map((c) => c.kind);
const sync = () => access.handler({ action: 'sync' });

// Storage ids that sort in the order given, and many workstations with each
// storage attached, so a few storages fill a policy.
const storageId = (n: number) => `${String(n).padStart(8, '0')}-cccc-4ccc-8ccc-cccccccccccc`;
const instanceId = (s: number, n: number) => `i-1${s.toString(16).padStart(4, '0')}${n.toString(16).padStart(12, '0')}`;
function attachMany(storage: string, s: number, count: number) {
  for (let n = 0; n < count; n++) {
    const id = instanceId(s, n);
    let ws = state.workstations.find((w) => w.instanceId === id);
    if (!ws) {
      ws = workstation(id, {});
      state.workstations.push(ws);
    }
    ws.storageConfig[storage] = { type: 'mountpoint-s3', autoMount: true };
  }
}
const detachAll = (storage: string) => state.workstations.forEach((w) => {
  if (w.storageConfig[storage]) w.storageConfig[storage].autoMount = false;
});

beforeEach(() => {
  calls.length = 0;
  state.storages = {};
  state.workstations = [];
  state.policies = {};
  state.attached = new Set();
});

describe('grant add', () => {
  test('grants a storage to the attached workstations only, in one statement', async () => {
    state.storages[S1] = s3Storage(S1);
    state.workstations = [
      workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { type: 'mountpoint-s3', autoMount: true } }),
      workstation('i-1aaaaaaaaaaaaaaa2', { [S1]: { type: 'mountpoint-s3', autoMount: false } }),
      workstation('i-1aaaaaaaaaaaaaaa3', {}),
    ];

    const result = await sync();

    expect(result).toEqual({ changed: true, full: [] });
    expect(writes()).toEqual(['CreatePolicy', 'AttachRolePolicy']);
    expect(calls.find((c) => c.kind === 'CreatePolicy')!.input).toMatchObject({ PolicyName: `${PREFIX}1`, Path: PATH });
    expect(calls.find((c) => c.kind === 'AttachRolePolicy')!.input).toEqual({ RoleName: ROLE, PolicyArn: arnFor(1) });
    expect(policyDoc(1).Statement).toEqual([{
      Sid: sidOf(S1),
      Effect: 'Allow',
      Action: ['s3:ListBucket', 's3:GetObject', 's3:PutObject', 's3:DeleteObject'],
      Resource: ['arn:aws:s3:::studio-media-bucket', 'arn:aws:s3:::studio-media-bucket/*'],
      Condition: { StringLike: { 'aws:userid': ['*:i-1aaaaaaaaaaaaaaa1'] } },
    }]);
  });

  test('scopes a storage with a prefix to that prefix', async () => {
    state.storages[S1] = s3Storage(S1, { prefix: 'projects/show-a/' });
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true } })];

    await sync();

    const [list, objects] = policyDoc(1).Statement;
    expect(list).toMatchObject({
      Action: 's3:ListBucket',
      Resource: 'arn:aws:s3:::studio-media-bucket',
      Condition: { StringLike: { 'aws:userid': ['*:i-1aaaaaaaaaaaaaaa1'], 's3:prefix': 'projects/show-a/*' } },
    });
    expect(objects).toMatchObject({
      Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
      Resource: 'arn:aws:s3:::studio-media-bucket/projects/show-a/*',
      Condition: { StringLike: { 'aws:userid': ['*:i-1aaaaaaaaaaaaaaa1'] } },
    });
  });

  test('grants read-only storage read access only, and read-write without delete no DeleteObject', async () => {
    state.storages[S1] = s3Storage(S1, { accessMode: 'read-only', allowDelete: false });
    state.storages[S2] = s3Storage(S2, { allowDelete: false });
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true }, [S2]: { autoMount: true } })];

    await sync();

    const [ro, rw] = policyDoc(1).Statement;
    expect(ro.Action).toEqual(['s3:ListBucket', 's3:GetObject']);
    expect(rw.Action).toEqual(['s3:ListBucket', 's3:GetObject', 's3:PutObject']);
  });

  test('adds a workstation as a new default version and drops older versions', async () => {
    state.storages[S1] = s3Storage(S1);
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true } })];
    await sync();
    state.workstations.push(workstation('i-1aaaaaaaaaaaaaaa2', { [S1]: { autoMount: true } }));
    calls.length = 0;

    const result = await sync();

    expect(result.changed).toBe(true);
    expect(writes()).toEqual(['CreatePolicyVersion']);
    expect(policyDoc(1).Statement[0].Condition.StringLike['aws:userid']).toEqual(['*:i-1aaaaaaaaaaaaaaa1', '*:i-1aaaaaaaaaaaaaaa2']);

    state.workstations.push(workstation('i-1aaaaaaaaaaaaaaa3', { [S1]: { autoMount: true } }));
    await sync();
    // The previous default and the new one; IAM allows 5.
    expect(state.policies[arnFor(1)].map((v) => v.isDefault)).toEqual([false, true]);
  });

  test('changes nothing when the grants are already current', async () => {
    state.storages[S1] = s3Storage(S1);
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true } })];
    await sync();
    calls.length = 0;

    expect(await sync()).toEqual({ changed: false, full: [] });
    expect(writes()).toEqual([]);
  });

  test.each([
    ['a wildcard bucket name', { bucketName: '*' }],
    ['a wildcard prefix', { prefix: 'projects/*' }],
    ['a policy variable in the prefix', { prefix: '${aws:username}/' }],
  ])('grants nothing for %s', async (_label, extra) => {
    state.storages[S1] = s3Storage(S1, extra);
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true } })];

    expect(await sync()).toEqual({ changed: false, full: [] });
    expect(writes()).toEqual([]);
  });
});

describe('grant remove', () => {
  beforeEach(async () => {
    state.storages[S1] = s3Storage(S1);
    state.workstations = [workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true } })];
    await sync();
    calls.length = 0;
  });

  test('detaches and deletes the policy when the last workstation turns auto mount off', async () => {
    state.workstations[0].storageConfig[S1].autoMount = false;

    expect(await sync()).toEqual({ changed: true, full: [] });
    expect(writes()).toEqual(['DetachRolePolicy', 'DeletePolicy']);
    expect(state.attached.size).toBe(0);
    expect(state.policies).toEqual({});
  });

  test('removes the grant of a deleted storage', async () => {
    delete state.storages[S1];

    await sync();

    expect(state.policies).toEqual({});
    expect(state.attached.size).toBe(0);
  });

  test('removes every policy on custom resource Delete', async () => {
    expect(await access.handler({ RequestType: 'Delete' })).toEqual({ PhysicalResourceId: 'workstation-s3-access' });
    expect(state.policies).toEqual({});
    expect(state.attached.size).toBe(0);
  });
});

describe('packing', () => {
  // About 2,800 characters each: two fit in one policy.
  const PER_STORAGE = 110;
  function addStorages(count: number, first = 1) {
    for (let s = first; s < first + count; s++) {
      state.storages[storageId(s)] = s3Storage(storageId(s), { bucketName: `bucket-${s}` });
      attachMany(storageId(s), s, PER_STORAGE);
    }
  }
  const allDocsWithinLimit = () => Object.values(state.policies)
    .every((versions) => versions.every((v) => v.doc.length <= IAM_LIMIT));

  test('fills the policies first-fit in storage order, each under the IAM limit', async () => {
    addStorages(5);

    expect(await sync()).toEqual({ changed: true, full: [] });

    expect(sidsIn(1)).toEqual([sidOf(storageId(1)), sidOf(storageId(2))]);
    expect(sidsIn(2)).toEqual([sidOf(storageId(3)), sidOf(storageId(4))]);
    expect(sidsIn(3)).toEqual([sidOf(storageId(5))]);
    expect(policyDoc(4)).toBeUndefined();
    expect([...state.attached].sort()).toEqual([arnFor(1), arnFor(2), arnFor(3)]);
    expect(allDocsWithinLimit()).toBe(true);
  });

  test('a storage removed from the middle leaves the other storages where they are', async () => {
    addStorages(6);
    await sync();
    detachAll(storageId(3));
    calls.length = 0;

    expect(await sync()).toEqual({ changed: true, full: [] });

    expect(sidsIn(1)).toEqual([sidOf(storageId(1)), sidOf(storageId(2))]);
    expect(sidsIn(2)).toEqual([sidOf(storageId(4))]);
    expect(sidsIn(3)).toEqual([sidOf(storageId(5)), sidOf(storageId(6))]);
    // Only the policy that held the removed storage is rewritten.
    expect(calls.filter((c) => c.kind === 'CreatePolicyVersion').map((c) => c.input.PolicyArn)).toEqual([arnFor(2)]);

    // A new storage takes the free room in policy 2.
    addStorages(1, 7);
    await sync();
    expect(sidsIn(2)).toEqual([sidOf(storageId(4)), sidOf(storageId(7))]);
  });

  test('reports a storage that fits nowhere and grants nothing for it', async () => {
    addStorages(8);
    await sync();
    // Sorts first, but the storages already granted keep their room.
    state.storages[storageId(0)] = s3Storage(storageId(0), { bucketName: 'bucket-0' });
    attachMany(storageId(0), 0, PER_STORAGE);
    calls.length = 0;

    const result = await sync();

    expect(result.full).toEqual([storageId(0)]);
    expect(result.message).toMatch(/Mountpoint for S3 access is full: storage 00000000-cccc-4ccc-8ccc-cccccccccccc has no grant/);
    expect(writes()).toEqual([]);
    const granted = [1, 2, 3, 4].flatMap((n) => sidsIn(n));
    expect(granted).toHaveLength(8);
    expect(granted).not.toContain(sidOf(storageId(0)));
    expect(allDocsWithinLimit()).toBe(true);
  });

  test('custom resource Create fails when the existing attachments do not fit, Update does not', async () => {
    addStorages(9);

    await expect(access.handler({ RequestType: 'Create' })).rejects.toThrow(/Mountpoint for S3 access is full/);
    expect(await access.handler({ RequestType: 'Update' })).toEqual({ PhysicalResourceId: 'workstation-s3-access' });
  });

  test('a storage attached to more workstations than one policy holds is reported full', async () => {
    state.storages[S1] = s3Storage(S1);
    attachMany(S1, 1, 300);

    expect((await sync()).full).toEqual([S1]);
    expect(state.policies).toEqual({});
  });
});

test('custom resource Create grants existing attachments (upgrade back-fill)', async () => {
  state.storages[S1] = s3Storage(S1);
  state.storages[S2] = s3Storage(S2, { bucketName: 'other-bucket' });
  state.storages.fsx = { storageId: 'fsx', type: 'fsx-ontap' };
  state.workstations = [
    workstation('i-1aaaaaaaaaaaaaaa1', { [S1]: { autoMount: true }, fsx: { autoMount: true } }),
    workstation('i-1aaaaaaaaaaaaaaa2', { [S1]: { autoMount: true }, [S2]: { autoMount: true } }),
    // Records with an id that is not an instance ID are skipped.
    workstation('zz-fixture-record', { [S1]: { autoMount: true } }),
  ];

  expect(await access.handler({ RequestType: 'Create' })).toEqual({ PhysicalResourceId: 'workstation-s3-access' });

  expect([...state.attached]).toEqual([arnFor(1)]);
  const [s1, s2] = policyDoc(1).Statement;
  expect(s1.Condition.StringLike['aws:userid']).toEqual(['*:i-1aaaaaaaaaaaaaaa1', '*:i-1aaaaaaaaaaaaaaa2']);
  expect(s2.Resource).toEqual(['arn:aws:s3:::other-bucket', 'arn:aws:s3:::other-bucket/*']);
  expect(s2.Condition.StringLike['aws:userid']).toEqual(['*:i-1aaaaaaaaaaaaaaa2']);
});
