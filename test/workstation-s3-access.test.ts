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

function synth(): Template {
  const app = new cdk.App();
  const stack = new DcvInfrastructureStack(app, 'Dcv', {
    env: { account: '123456789012', region: 'us-east-1' },
    productName: 'Media Resource Manager',
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
    workstationTableName: 'mrm-workstations',
    storageTableName: 'mrm-storage',
  });
  return Template.fromStack(stack);
}

const asList = (value: any): any[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

describe('workstation instance role S3 access', () => {
  const template = synth();
  const roles = template.findResources('AWS::IAM::Role');
  const roleId = Object.keys(roles).find((key) => key.startsWith('WorkstationInstanceRole'))!;
  const role = roles[roleId];
  const isRoleRef = (ref: any) => ref?.Ref === roleId;

  // Inline policies on the role plus AWS::IAM::Policy resources attached to it
  const roleStatements: any[] = [
    ...asList(role.Properties.Policies).flatMap((p: any) => p.PolicyDocument.Statement),
    ...Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => asList(p.Properties.Roles).some(isRoleRef))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement),
  ];

  test('has no S3 grant on every bucket', () => {
    const allowed = roleStatements
      .filter((s) => s.Effect === 'Allow')
      .flatMap((s) => asList(s.Resource))
      .filter((r) => typeof r === 'string');
    expect(allowed).not.toContain('arn:aws:s3:::*');
    expect(allowed).not.toContain('arn:aws:s3:::*/*');
    expect(allowed.filter((r) => r.startsWith('arn:aws:s3:::')).sort()).toEqual([
      'arn:aws:s3:::dcv-license.us-east-1.amazonaws.com/*',
      'arn:aws:s3:::dcv-license.us-east-1/*',
    ]);
    expect(asList(role.Properties.Policies).map((p: any) => p.PolicyName)).not.toContain('MountpointS3Access');
  });

  test('denies every S3 action on the product buckets', () => {
    const doc = asList(role.Properties.Policies).find((p: any) => p.PolicyName === 'ProductBucketsDeny').PolicyDocument;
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

  describe('workstation S3 access function', () => {
    const functions = template.findResources('AWS::Lambda::Function', {
      Properties: { FunctionName: 'mrm-workstation-s3-access' },
    });
    const [fnId] = Object.keys(functions);
    const fn: any = functions[fnId];
    const fnRoleId = fn?.Properties.Role['Fn::GetAtt'][0];
    const fnStatements: any[] = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => asList(p.Properties.Roles).some((r: any) => r.Ref === fnRoleId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const statementFor = (action: string) => fnStatements.find((s) => asList(s.Action).includes(action));

    test('exists with the role and policy settings', () => {
      expect(fn).toBeDefined();
      expect(fn.Properties.Environment.Variables).toMatchObject({
        STORAGE_TABLE_NAME: 'mrm-storage',
        WORKSTATION_TABLE_NAME: 'mrm-workstations',
        WORKSTATION_ROLE_NAME: { Ref: roleId },
        POLICY_PATH: '/MediaResourceManager/workstation-s3/',
        POLICY_NAME_PREFIX: 'MediaResourceManager-WorkstationS3-',
        POLICY_COUNT: '4',
      });
    });

    test('can attach only its own policies, only to the workstation role', () => {
      const attach = statementFor('iam:AttachRolePolicy');
      expect(asList(attach.Action).sort()).toEqual(['iam:AttachRolePolicy', 'iam:DetachRolePolicy']);
      expect(attach.Resource).toEqual({ 'Fn::GetAtt': [roleId, 'Arn'] });
      expect(JSON.stringify(attach.Condition.ArnLike['iam:PolicyARN'])).toContain(':policy/MediaResourceManager/workstation-s3/*');
      expect(JSON.stringify(statementFor('iam:CreatePolicy').Resource)).toContain(':policy/MediaResourceManager/workstation-s3/*');
      expect(statementFor('iam:PutRolePolicy')).toBeUndefined();
    });

    test('runs as a custom resource on deploy', () => {
      const resources = template.findResources('AWS::CloudFormation::CustomResource');
      const backfill = Object.entries(resources).find(([id]) => id.startsWith('WorkstationS3Access'));
      expect(backfill).toBeDefined();
      expect((backfill![1] as any).Properties.Version).toBe('1');
    });
  });
});
