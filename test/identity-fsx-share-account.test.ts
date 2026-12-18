// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * FSx share account: standalone Windows workstations mount FSx for Windows
 * with a domain user that is not an administrator. MRM creates it in
 * AdMode=managed; in AdMode=connector the customer may supply one. The SMB
 * mount manager is granted that account only, never the AD service account.
 */
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { IdentityConstruct, FSX_SHARE_USERNAME } from '../lib/constructs/identity-construct';

const SVC_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:svc-abc123'; // pragma: allowlist secret
const SHARE_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:share-abc123'; // pragma: allowlist secret

function synth(adMode: 'managed' | 'connector', fsxShareAccountSecretArn?: string) {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'Identity', { env: { account: '123456789012', region: 'us-east-1' } });
  const vpc = new ec2.Vpc(stack, 'Vpc', { maxAzs: 2 });
  const identity = new IdentityConstruct(stack, 'Identity', {
    vpc,
    privateSubnets: vpc.privateSubnets,
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
    userTableName: 'mrm-users',
    encryptionKey: new kms.Key(stack, 'DataKey'),
    adMode,
    adConnectorConfig: adMode === 'connector'
      ? { domainName: 'example.internal', dnsServerIps: ['10.0.0.10'], serviceAccountSecretArn: SVC_ARN, fsxShareAccountSecretArn }
      : undefined,
  });
  return { template: Template.fromStack(stack), identity, stack };
}

describe('AdMode=managed', () => {
  const { template, identity, stack } = synth('managed');

  it('creates a share account that is not an administrator', () => {
    const users = Object.values(template.findResources('AWS::CloudFormation::CustomResource', {
      Properties: { Username: FSX_SHARE_USERNAME },
    })) as any[];
    expect(users).toHaveLength(1);
    expect(users[0].Properties.IsAdmin).toBe('false');
    expect(FSX_SHARE_USERNAME.length).toBeLessThanOrEqual(20); // sAMAccountName limit
  });

  it('keeps the share account secret separate from ResourceAdmin and publishes its ARN', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: '/MediaResourceManager/Identity/FsxShareAccountCredentials',
      GenerateSecretString: Match.objectLike({ SecretStringTemplate: JSON.stringify({ username: FSX_SHARE_USERNAME }) }),
    });
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/MediaResourceManager/Identity/FsxShareAccountSecretArn',
    });
    expect(stack.resolve(identity.fsxShareAccountSecretArn)).not.toEqual(stack.resolve(identity.serviceAccountSecretArn));
  });

  it('refreshes the share account password on a schedule, and keeps the ResourceAdmin refresh as it was', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'mrm-fsxshare-password-refresh',
      Environment: { Variables: Match.objectLike({ USERNAME: FSX_SHARE_USERNAME }) },
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'mrm-resourceadmin-password-refresh',
      Description: 'Sets the ResourceAdmin password to its stored value so the directory password age does not expire it',
      Environment: { Variables: Match.objectLike({ USERNAME: 'ResourceAdmin' }) },
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'MRM-ResourceAdmin-Password-Refresh-Failed' });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: 'MRM-FsxShare-Password-Refresh-Failed' });
    // Construct IDs of the existing ResourceAdmin resources are unchanged.
    const ids = Object.keys(template.toJSON().Resources);
    for (const prefix of ['IdentityResourceAdminPasswordRefreshFunction', 'IdentityResourceAdminPasswordRefreshSchedule', 'IdentityResourceAdminPasswordRefreshAlarm']) {
      expect(ids.some((id) => id.startsWith(prefix))).toBe(true);
    }
  });
});

describe('AdMode=connector', () => {
  it('uses the customer share account when one is given', () => {
    const { template, identity } = synth('connector', SHARE_ARN);
    expect(identity.fsxShareAccountSecretArn).toBe(SHARE_ARN);
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/MediaResourceManager/Identity/FsxShareAccountSecretArn',
      Value: SHARE_ARN,
    });
  });

  it('has no share account (and never falls back to the service account) when none is given', () => {
    const { template, identity } = synth('connector');
    expect(identity.fsxShareAccountSecretArn).toBeUndefined();
    expect(template.findResources('AWS::SSM::Parameter', {
      Properties: { Name: '/MediaResourceManager/Identity/FsxShareAccountSecretArn' },
    })).toEqual({});
  });
});
