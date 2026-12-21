// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Unit tests for Add Volume in lambda/volume-manager/index.mjs
// (run by test/volume-manager-add-volume.test.ts). Every AWS call is faked
// by aws-fakes.mjs.

import { register } from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

register('./aws-fakes-hooks.mjs', import.meta.url);
const { fake } = await import('./aws-fakes.mjs');
const { handler } = await import('../../lambda/volume-manager/index.mjs');

const INSTANCE_ID = 'i-0123456789abcdef0';
const NEW_VOLUME_ID = 'vol-0new';

function awsError(name, message = name) {
  const err = new Error(message);
  err.name = name;
  return err;
}

function addVolume(deviceName) {
  return handler({
    httpMethod: 'POST',
    path: '/workstations/volumes/add',
    body: JSON.stringify({ instanceId: INSTANCE_ID, size: 100, volumeType: 'gp3', deviceName }),
  });
}

// An instance with its root volume on /dev/xvda and a data volume on /dev/xvdb.
// `attach` and `remove` answer AttachVolume and DeleteVolume.
function ec2({ attach = async () => ({}), remove = async () => ({}) } = {}) {
  return async (name, input) => {
    switch (name) {
      case 'DescribeInstances':
        return {
          Reservations: [{
            Instances: [{
              InstanceId: INSTANCE_ID,
              Placement: { AvailabilityZone: 'us-west-2a' },
              RootDeviceName: '/dev/xvda',
              BlockDeviceMappings: [
                { DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-root' } },
                { DeviceName: '/dev/xvdb', Ebs: { VolumeId: 'vol-data' } },
              ],
            }],
          }],
        };
      case 'CreateVolume':
        return { VolumeId: NEW_VOLUME_ID };
      case 'DescribeVolumes':
        return { Volumes: [{ VolumeId: input.VolumeIds[0], State: 'available' }] };
      case 'AttachVolume':
        return attach(input);
      case 'DeleteVolume':
        return remove(input);
      default:
        throw new Error(`unexpected EC2 call ${name}`);
    }
  };
}

const callNames = () => fake.calls.map(c => c.name);

describe('Add Volume', () => {
  const quiet = {};
  before(() => {
    for (const level of ['log', 'error']) {
      quiet[level] = console[level];
      console[level] = () => {};
    }
  });
  after(() => Object.assign(console, quiet));

  beforeEach(() => {
    fake.reset();
    fake.workstation = { instanceId: INSTANCE_ID, workstationName: 'ws-1' };
  });

  it('creates and attaches a volume on a free device name', async () => {
    fake.ec2 = ec2();
    const res = await addVolume('/dev/xvdc');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(callNames(), ['DescribeInstances', 'CreateVolume', 'DescribeVolumes', 'AttachVolume']);
    assert.deepEqual(fake.calls[3].input, { VolumeId: NEW_VOLUME_ID, InstanceId: INSTANCE_ID, Device: '/dev/xvdc' });
  });

  it('refuses a device name that a data volume already uses, before creating a volume', async () => {
    fake.ec2 = ec2();
    const res = await addVolume('/dev/xvdb');
    assert.equal(res.statusCode, 409);
    assert.match(JSON.parse(res.body).error, /\/dev\/xvdb is already in use/);
    assert.deepEqual(callNames(), ['DescribeInstances']);
  });

  it('refuses the root device name, before creating a volume', async () => {
    fake.ec2 = ec2();
    const res = await addVolume('/dev/xvda');
    assert.equal(res.statusCode, 409);
    assert.deepEqual(callNames(), ['DescribeInstances']);
  });

  it('deletes the new volume when the attach fails, and still fails', async () => {
    const attachError = awsError('InvalidParameterValue', 'Invalid value /dev/xvdc for unixDevice. Attachment point /dev/xvdc is already in use');
    fake.ec2 = ec2({ attach: async () => { throw attachError; } });

    await assert.rejects(addVolume('/dev/xvdc'), attachError);

    assert.deepEqual(callNames(), ['DescribeInstances', 'CreateVolume', 'DescribeVolumes', 'AttachVolume', 'DeleteVolume']);
    assert.deepEqual(fake.calls[4].input, { VolumeId: NEW_VOLUME_ID });
    const cleanup = fake.operations.find(op => op.name === 'delete-unattached-volume');
    assert.ok(cleanup, 'the delete runs in its own durable step');
    assert.equal(cleanup.failed, undefined);
  });

  it('keeps the volume when it turns out to be attached after all', async () => {
    const attachError = awsError('RequestTimeout');
    fake.ec2 = ec2({
      attach: async () => { throw attachError; },
      remove: async () => { throw awsError('VolumeInUse'); },
    });

    await assert.rejects(addVolume('/dev/xvdc'), attachError);

    assert.equal(callNames().filter(n => n === 'DeleteVolume').length, 1);
    assert.equal(fake.operations.find(op => op.name === 'delete-unattached-volume').failed, undefined);
  });

  it('treats a volume that is already gone as cleaned up', async () => {
    const attachError = awsError('IncorrectState');
    fake.ec2 = ec2({
      attach: async () => { throw attachError; },
      remove: async () => { throw awsError('InvalidVolume.NotFound'); },
    });

    await assert.rejects(addVolume('/dev/xvdc'), attachError);
    assert.equal(fake.operations.find(op => op.name === 'delete-unattached-volume').failed, undefined);
  });

  it('reports the attach error when the delete also fails', async () => {
    const attachError = awsError('IncorrectState');
    fake.ec2 = ec2({
      attach: async () => { throw attachError; },
      remove: async () => { throw awsError('UnauthorizedOperation'); },
    });

    await assert.rejects(addVolume('/dev/xvdc'), attachError);
    assert.equal(fake.operations.find(op => op.name === 'delete-unattached-volume').failed, true);
  });
});
