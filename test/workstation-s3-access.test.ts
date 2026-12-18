// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Workstation instance role S3 access (lib/dcv-infrastructure-stack.ts).
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DcvInfrastructureStack } from '../lib/dcv-infrastructure-stack';

jest.mock('@aws-sdk/client-ec2', () => ({ EC2Client: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/client-route-53', () => ({ Route53Client: jest.fn() }), { virtual: true });

function workstationRole(): any {
  const app = new cdk.App();
  const stack = new DcvInfrastructureStack(app, 'Dcv', {
    env: { account: '123456789012', region: 'us-east-1' },
    productName: 'Media Resource Manager',
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
  });
  const roles = Template.fromStack(stack).findResources('AWS::IAM::Role');
  const id = Object.keys(roles).find((key) => key.startsWith('WorkstationInstanceRole'));
  if (!id) throw new Error('WorkstationInstanceRole not found');
  return roles[id];
}

function policy(role: any, name: string): any {
  return role.Properties.Policies.find((p: any) => p.PolicyName === name)?.PolicyDocument;
}

const asList = (value: any): any[] => (Array.isArray(value) ? value : [value]);

describe('workstation instance role S3 access', () => {
  const role = workstationRole();

  test('denies every S3 action on the product buckets', () => {
    const doc = policy(role, 'ProductBucketsDeny');
    expect(doc).toBeDefined();
    const [statement] = doc.Statement;
    expect(statement.Effect).toBe('Deny');
    expect(statement.Action).toBe('s3:*');
    const resources = asList(statement.Resource);
    for (const bucket of [
      'mrm-frontend-123456789012-*',
      'mrm-logs-123456789012-*',
      'mrm-image-builder-uploads-123456789012-*',
      'mrm-image-builder-logs-123456789012-*',
      'mrm-regional-hub-templates-123456789012-*',
      'cdk-*-assets-123456789012-*',
    ]) {
      expect(resources).toContain(`arn:aws:s3:::${bucket}`);
      expect(resources).toContain(`arn:aws:s3:::${bucket}/*`);
    }
    // The media bucket can be attached as Mountpoint for S3 storage.
    expect(resources.some((r: string) => r.startsWith('arn:aws:s3:::mrm-media-123456789012'))).toBe(false);
  });
});
