// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The regional Lambda code bucket (<acronym>-lambda-assets-<account>-<region>)
 * that a hub create or update copies the hub Lambda zips into. Bucket names
 * are global, so another account can hold that name. Every call names this
 * account as the expected owner, and a bucket owned by another account stops
 * the copy before any object is written.
 *
 * The fake S3 below answers the way S3 does: HeadBucket and PutObject on a
 * bucket another account owns succeed when its bucket policy lets the caller
 * in, unless the request sets ExpectedBucketOwner to a different account
 * (403). A bucket in another Region answers 301.
 */

export {}; // module scope, so names here don't clash with other test files

const ACCOUNT = '123456789012';
const OTHER = '111122223333';
const REGION = 'eu-west-1';
const BUCKET = `mrm-lambda-assets-${ACCOUNT}-${REGION}`;

type Bucket = { owner: string; region: string };
let buckets: Record<string, Bucket>;
let calls: { command: string; input: any; region?: string }[];
let failHead: { status: number; name: string } | null;

const s3Error = (status: number, name: string) =>
  Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

function check(input: any, region: string | undefined) {
  const b = buckets[input.Bucket];
  if (!b) throw s3Error(404, 'NotFound');
  if (region && b.region !== region) throw s3Error(301, 'PermanentRedirect');
  if (input.ExpectedBucketOwner && input.ExpectedBucketOwner !== b.owner) throw s3Error(403, 'Forbidden');
}

function send(region: string | undefined) {
  return async (cmd: any) => {
    calls.push({ command: cmd.command, input: cmd.input, region });
    switch (cmd.command) {
      case 'HeadBucketCommand':
        if (failHead) throw s3Error(failHead.status, failHead.name);
        check(cmd.input, region);
        return {};
      case 'CreateBucketCommand':
        if (buckets[cmd.input.Bucket]) throw s3Error(409, 'BucketAlreadyExists');
        buckets[cmd.input.Bucket] = { owner: ACCOUNT, region: region || 'us-east-1' };
        return {};
      case 'GetObjectCommand':
        return { Body: [Buffer.from('zip')] };
      default:
        check(cmd.input, region);
        return {};
    }
  };
}

function mockS3(): any {
  return new Proxy({}, {
    get: (_t, name: string) => {
      if (name === '__esModule') return false;
      if (name === 'S3Client') return jest.fn().mockImplementation((cfg: any = {}) => ({ send: send(cfg.region) }));
      if (name.endsWith('Client')) return jest.fn().mockImplementation(() => ({ send: jest.fn() }));
      return class { input: any; command = name; constructor(input: any) { this.input = input; } };
    },
  });
}

// Hoisted, non-virtual mocks: these SDK clients are installed, and a virtual
// mock of an installed module can miss once another test file in the same
// worker has loaded the generator with the real client.
jest.mock('@aws-sdk/client-s3', () => mockS3());
jest.mock('@aws-sdk/client-ssm', () => mockS3());
jest.mock('@aws-sdk/client-sts', () => mockS3());
// The Lambda runtime provides this client. The repo doesn't install it.
jest.mock('@aws-sdk/client-cloudformation', () => mockS3(), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { copyLambdaAssetsToRegion } = require('../lambda/generate-regional-hub-template/index.js');

const ASSETS = {
  dcvSessionManager: { bucket: `cdk-hnb659fds-assets-${ACCOUNT}-us-east-1`, key: 'abc.zip' },
  dcvSessionCleanup: { bucket: `cdk-hnb659fds-assets-${ACCOUNT}-us-east-1`, key: 'def.zip' },
};

const copy = () => copyLambdaAssetsToRegion(ASSETS, REGION, 'MRM', ACCOUNT);
const writes = () => calls.filter(c => c.command === 'PutObjectCommand');
const ofBucket = () => calls.filter(c => c.input.Bucket === BUCKET);

beforeEach(() => {
  buckets = {};
  calls = [];
  failHead = null;
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('copyLambdaAssetsToRegion bucket owner', () => {
  it('stops with no PutObject when another account owns the bucket', async () => {
    buckets[BUCKET] = { owner: OTHER, region: REGION };
    await expect(copy()).rejects.toThrow(/not owned by account 123456789012/);
    expect(writes()).toEqual([]);
    expect(calls.filter(c => c.command === 'CreateBucketCommand')).toEqual([]);
  });

  it('stops with no PutObject or CreateBucket when HeadBucket answers 403', async () => {
    failHead = { status: 403, name: 'Forbidden' };
    await expect(copy()).rejects.toThrow(/not owned by account/);
    expect(calls.map(c => c.command)).toEqual(['HeadBucketCommand']);
  });

  it('stops when the bucket is in another Region (301)', async () => {
    buckets[BUCKET] = { owner: OTHER, region: 'us-west-2' };
    await expect(copy()).rejects.toThrow(/exists outside eu-west-1/);
    expect(calls.map(c => c.command)).toEqual(['HeadBucketCommand']);
  });

  it('stops on a 400 from HeadBucket', async () => {
    failHead = { status: 400, name: 'BadRequest' };
    await expect(copy()).rejects.toThrow('BadRequest');
    expect(calls.map(c => c.command)).toEqual(['HeadBucketCommand']);
  });

  it('creates a missing bucket and names this account as owner on every call to it', async () => {
    const assets = await copy();
    expect(assets.dcvSessionManager).toEqual({ bucket: BUCKET, key: 'lambda/dcvSessionManager/abc.zip' });
    expect(ofBucket().map(c => c.command)).toEqual(['HeadBucketCommand', 'CreateBucketCommand',
      'PutBucketEncryptionCommand', 'PutPublicAccessBlockCommand', 'PutObjectCommand', 'PutObjectCommand']);
    for (const c of ofBucket().filter(x => x.command !== 'CreateBucketCommand')) {
      expect(`${c.command} ${c.input.ExpectedBucketOwner}`).toBe(`${c.command} ${ACCOUNT}`);
    }
  });

  it('writes to a bucket this account already owns, with the owner on every call', async () => {
    buckets[BUCKET] = { owner: ACCOUNT, region: REGION };
    await copy();
    expect(writes()).toHaveLength(2);
    expect(calls.filter(c => c.command === 'CreateBucketCommand')).toEqual([]);
    for (const c of calls) expect(`${c.command} ${c.input.ExpectedBucketOwner}`).toBe(`${c.command} ${ACCOUNT}`);
  });

  it('refuses to run without an account ID', async () => {
    await expect(copyLambdaAssetsToRegion(ASSETS, REGION, 'MRM', '')).rejects.toThrow(/Account ID/);
    expect(calls).toEqual([]);
  });
});
