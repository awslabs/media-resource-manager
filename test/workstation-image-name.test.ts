// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Windows workstation names come from the image they launch (#175).
 *
 * The "(Latest)" Windows Server entries in the image list are AWS AMIs read
 * from SSM public parameters, so they are in neither the images table nor
 * the image-pipelines table. instance-create-windows then names the
 * workstation from the AMI's own name. The AWS SDK clients are mocked.
 */

export {};

type Call = { kind: string; input: any };
const mockCalls: Call[] = [];
const mockState: { tableItems: Record<string, any>; amiName: string | null } = { tableItems: {}, amiName: null };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  PutCommand: mockCommand('Put'),
  QueryCommand: mockCommand('Query'),
  GetCommand: mockCommand('Get'),
  UpdateCommand: mockCommand('Update'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => {
        mockCalls.push(cmd);
        if (cmd.kind === 'Update' && cmd.input.TableName === 'mrm-hostname-counters') {
          return { Attributes: { counter: 1 } };
        }
        if (cmd.kind === 'Get') return { Item: mockState.tableItems[cmd.input.TableName] };
        return {};
      },
    }),
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  GetParameterCommand: mockCommand('GetParameter'),
  SSMClient: class {
    async send(cmd: Call) {
      if (cmd.input.Name.endsWith('/HostnamePrefix')) return { Parameter: { Value: 'ws-' } };
      if (cmd.input.Name.endsWith('/HostnameDigits')) return { Parameter: { Value: '4' } };
      return { Parameter: { Value: '' } };
    }
  },
}), { virtual: true });
jest.mock('@aws-sdk/client-ec2', () => ({
  RunInstancesCommand: mockCommand('RunInstances'),
  DescribeImagesCommand: mockCommand('DescribeImages'),
  EC2Client: class {
    async send(cmd: Call) {
      mockCalls.push(cmd);
      if (cmd.kind === 'DescribeImages') {
        return { Images: mockState.amiName ? [{ Name: mockState.amiName, RootDeviceName: '/dev/sda1', BlockDeviceMappings: [] }] : [] };
      }
      return { Instances: [{ InstanceId: 'i-1234567890abcdef0', Placement: { AvailabilityZone: 'us-east-1a' } }] };
    }
  },
}), { virtual: true });

Object.assign(process.env, {
  AWS_REGION: 'us-east-1',
  PASCAL_CASE_NAME: 'MediaResourceManager',
  HOSTNAME_COUNTER_TABLE_NAME: 'mrm-hostname-counters',
  WORKSTATION_TABLE_NAME: 'mrm-workstations',
  IMAGE_PIPELINES_TABLE_NAME: 'mrm-image-pipelines',
  IMAGES_TABLE_NAME: 'mrm-images',
  SUBNET_IDS: 'subnet-0a',
  LAUNCH_TEMPLATE_ID: 'lt-0abc',
});

/* eslint-disable-next-line @typescript-eslint/no-var-requires */
const windows = require('../lambda/instance-create-windows/index.js');

const nameTag = () => mockCalls
  .find(c => c.kind === 'RunInstances')
  ?.input.TagSpecifications[0].Tags.find((t: any) => t.Key === 'Name')?.Value;
const savedName = () => mockCalls
  .find(c => c.kind === 'Put' && c.input.TableName === 'mrm-workstations')
  ?.input.Item.workstationName;

const input = { amiId: 'ami-latest', instanceType: 'g5.xlarge', assignedUserId: 'alice' };

beforeEach(() => {
  mockCalls.length = 0;
  mockState.tableItems = {};
  mockState.amiName = null;
});

describe('Windows workstation name', () => {
  test.each([
    ['Windows_Server-2025-English-Full-Base-2026.11.12', 'windows-server-2025-base-0001'],
    ['Windows_Server-2022-English-Full-Base-2026.11.12', 'windows-server-2022-base-0001'],
  ])('a "(Latest)" AMI that is in no table is named from its AMI name %s', async (amiName, expected) => {
    mockState.amiName = amiName;
    await windows.handler(input);
    expect(nameTag()).toBe(expected);
    expect(savedName()).toBe(expected);
    expect(mockCalls.filter(c => c.kind === 'DescribeImages')).toHaveLength(1);
  });

  test('an image in the images table keeps its table name', async () => {
    mockState.tableItems['mrm-images'] = { name: 'Studio Windows 2025' };
    mockState.amiName = 'Windows_Server-2025-English-Full-Base-2026.11.12';
    await windows.handler(input);
    expect(nameTag()).toBe('studio-windows-2025-0001');
  });

  test('a pipeline image keeps its pipeline name', async () => {
    mockState.tableItems['mrm-image-pipelines'] = { name: 'Nuke Workstation' };
    mockState.amiName = 'Windows_Server-2025-English-Full-Base-2026.11.12';
    await windows.handler({ ...input, pipelineId: 'pipe-1' });
    expect(nameTag()).toBe('nuke-workstation-0001');
  });

  test('falls back to Windows Server 2022 Base when the AMI name is unknown', async () => {
    await windows.handler(input);
    expect(nameTag()).toBe('windows-server-2022-base-0001');
  });
});
