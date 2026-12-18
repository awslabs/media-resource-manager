// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-workstation admin password (lambda/shared/workstation-secrets.js): each
 * standalone workstation gets its own random password in
 * /<ProductName>/Workstation/<instanceId>/AdminPassword, whose resource policy
 * lets only that instance read it, and the setup functions pass that
 * secret's ARN to the Windows, Linux and macOS setup documents. Workstation
 * security groups have no SMB (445) ingress. The AWS SDK clients are mocked.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { DcvInfrastructureStack, adminPasswordSecretWriteStatements } from '../lib/dcv-infrastructure-stack';

const ACCOUNT = '123456789012';
const PRODUCT = 'MediaResourceManager';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/MRM-Dcv-WorkstationInstanceRole`;
const INSTANCE_A = 'i-0123456789abcdef0';
const INSTANCE_B = 'i-0fedcba9876543210';
const RANDOM_PASSWORDS = ['Rnd-Test-Pw-A1!x', 'Rnd-Test-Pw-B2!y']; // pragma: allowlist secret
const arnFor = (instanceId: string) =>
  `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:/${PRODUCT}/Workstation/${instanceId}/AdminPassword-AbCdEf`; // pragma: allowlist secret

type Call = { kind: string; input: any };
const mockCalls: Call[] = [];
const mockState = { existing: new Set<string>(), passwords: [] as string[], failCreate: null as string | null };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

function mockError(name: string) {
  return Object.assign(new Error(name), { name });
}

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  CreateSecretCommand: mockCommand('CreateSecret'),
  PutResourcePolicyCommand: mockCommand('PutResourcePolicy'),
  PutSecretValueCommand: mockCommand('PutSecretValue'),
  DeleteSecretCommand: mockCommand('DeleteSecret'),
  GetRandomPasswordCommand: mockCommand('GetRandomPassword'),
  SecretsManagerClient: class {
    async send(cmd: Call) {
      mockCalls.push(cmd);
      const instanceOf = (id: string) => id.split('/')[3];
      switch (cmd.kind) {
        case 'CreateSecret': {
          if (mockState.failCreate) throw mockError(mockState.failCreate);
          const instanceId = instanceOf(cmd.input.Name);
          if (mockState.existing.has(instanceId)) throw mockError('ResourceExistsException');
          mockState.existing.add(instanceId);
          return { ARN: arnFor(instanceId) };
        }
        case 'GetRandomPassword':
          return { RandomPassword: mockState.passwords.shift() };
        case 'PutSecretValue': {
          const id: string = cmd.input.SecretId;
          return { ARN: id.startsWith('arn:') ? id : arnFor(instanceOf(id)) };
        }
        case 'DeleteSecret':
          if (!mockState.existing.delete(instanceOf(cmd.input.SecretId))) throw mockError('ResourceNotFoundException');
          return {};
        default:
          return {};
      }
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-ssm', () => ({
  GetParameterCommand: mockCommand('GetParameter'),
  SendCommandCommand: mockCommand('SendCommand'),
  SSMClient: class {
    async send(cmd: Call) {
      mockCalls.push(cmd);
      if (cmd.kind === 'GetParameter') {
        if (cmd.input.Name === `/${PRODUCT}/DCV/InstanceRoleArn`) return { Parameter: { Value: ROLE_ARN } };
        if (cmd.input.Name === `/${PRODUCT}/DCV/SessionManager/Endpoint`) return { Parameter: { Value: 'broker.example.internal' } };
        throw mockError('ParameterNotFound');
      }
      if (cmd.kind === 'SendCommand') return { Command: { CommandId: 'cmd-1' } };
      return {};
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: class { async send() { return {}; } },
  GetItemCommand: mockCommand('GetItem'),
}), { virtual: true });

process.env.PASCAL_CASE_NAME = PRODUCT;
process.env.ACRONYM = 'MRM';
process.env.AWS_REGION = 'us-east-1';

/* eslint-disable @typescript-eslint/no-var-requires */
const secrets = require('../lambda/shared/workstation-secrets.js');
const windowsAutologin = require('../lambda/autologin-configure/index.js');
const linuxRun = require('../lambda/ssm-command-run-linux/index.js');
const macosRun = require('../lambda/ssm-command-run-macos/index.js');
/* eslint-enable @typescript-eslint/no-var-requires */

const calls = (kind: string) => mockCalls.filter((c) => c.kind === kind);
const logged: string[] = [];

beforeEach(() => {
  mockCalls.length = 0;
  logged.length = 0;
  mockState.existing.clear();
  mockState.passwords = [...RANDOM_PASSWORDS];
  mockState.failCreate = null;
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

afterEach(() => jest.restoreAllMocks());

describe('putAdminPasswordSecret', () => {
  test('creates the secret empty, pins it to the instance, then stores a random password', async () => {
    await expect(secrets.putAdminPasswordSecret(INSTANCE_A)).resolves.toBe(arnFor(INSTANCE_A));

    const order = mockCalls.filter((c) => c.kind !== 'GetParameter').map((c) => c.kind);
    expect(order).toEqual(['CreateSecret', 'PutResourcePolicy', 'GetRandomPassword', 'PutSecretValue']);

    const create = calls('CreateSecret')[0].input;
    expect(create.Name).toBe(`/${PRODUCT}/Workstation/${INSTANCE_A}/AdminPassword`);
    expect(create.SecretString).toBeUndefined();

    const policyCall = calls('PutResourcePolicy')[0].input;
    expect(policyCall.SecretId).toBe(arnFor(INSTANCE_A));
    expect(policyCall.BlockPublicPolicy).toBe(true);
    expect(JSON.parse(policyCall.ResourcePolicy).Statement).toEqual([
      expect.objectContaining({
        Effect: 'Deny',
        Action: 'secretsmanager:GetSecretValue',
        Condition: { StringNotLike: { 'aws:userid': `*:${INSTANCE_A}` } },
      }),
      expect.objectContaining({
        Effect: 'Deny',
        Action: 'secretsmanager:GetSecretValue',
        Condition: {
          ArnNotLike: {
            'aws:PrincipalArn': [
              ROLE_ARN,
              `arn:aws:iam::${ACCOUNT}:role/${PRODUCT}-Regional-Workstation-Role`,
              `arn:aws:iam::${ACCOUNT}:role/${PRODUCT}-Regional-Workstation-Role-*`,
              `arn:aws:iam::${ACCOUNT}:role/MRM-Regional-Workstation-Role-*`,
              `arn:aws:iam::${ACCOUNT}:role/${PRODUCT}-MacOS-Workstation-Role`,
            ],
          },
        },
      }),
    ]);

    expect(calls('GetRandomPassword')[0].input).toEqual({
      PasswordLength: 16,
      ExcludeCharacters: '"\'`\\/$@',
      ExcludePunctuation: false,
      IncludeSpace: false,
      RequireEachIncludedType: true,
    });
    expect(calls('PutSecretValue')[0].input).toEqual({ SecretId: arnFor(INSTANCE_A), SecretString: RANDOM_PASSWORDS[0] });
  });

  test('each workstation gets its own secret and password, and a second run sets a new one', async () => {
    await secrets.putAdminPasswordSecret(INSTANCE_A);
    await secrets.putAdminPasswordSecret(INSTANCE_B);
    mockState.passwords = ['Rnd-Test-Pw-C3!z']; // pragma: allowlist secret
    await expect(secrets.putAdminPasswordSecret(INSTANCE_A)).resolves.toBe(arnFor(INSTANCE_A));

    const puts = calls('PutSecretValue').map((c) => c.input);
    expect(puts.map((p) => p.SecretId)).toEqual([
      arnFor(INSTANCE_A),
      arnFor(INSTANCE_B),
      `/${PRODUCT}/Workstation/${INSTANCE_A}/AdminPassword`,
    ]);
    expect(new Set(puts.map((p) => p.SecretString)).size).toBe(3);
    // The existing secret gets its policy again before the new value.
    const lastRun = mockCalls.slice(-4).map((c) => c.kind);
    expect(lastRun).toEqual(['CreateSecret', 'PutResourcePolicy', 'GetRandomPassword', 'PutSecretValue']);
  });

  test('stops before writing a value when the secret cannot be created', async () => {
    mockState.failCreate = 'AccessDeniedException';
    await expect(secrets.putAdminPasswordSecret(INSTANCE_A)).rejects.toThrow('AccessDeniedException');
    expect(calls('PutResourcePolicy')).toHaveLength(0);
    expect(calls('PutSecretValue')).toHaveLength(0);
  });

  test.each(['../../Identity/x', 'i-123', '', `${INSTANCE_A}/../x`, undefined])(
    'instance ID %j is rejected before any call',
    async (instanceId) => {
      await expect(secrets.putAdminPasswordSecret(instanceId)).rejects.toThrow('Invalid instanceId');
      await expect(secrets.deleteAdminPasswordSecret(instanceId)).rejects.toThrow('Invalid instanceId');
      expect(mockCalls).toHaveLength(0);
    },
  );

  test('deleteAdminPasswordSecret force-deletes the secret; a missing one is not an error', async () => {
    await secrets.putAdminPasswordSecret(INSTANCE_A);
    await secrets.deleteAdminPasswordSecret(INSTANCE_A);
    await expect(secrets.deleteAdminPasswordSecret(INSTANCE_A)).resolves.toBeUndefined();
    expect(calls('DeleteSecret').map((c) => c.input)).toEqual([
      { SecretId: `/${PRODUCT}/Workstation/${INSTANCE_A}/AdminPassword`, ForceDeleteWithoutRecovery: true },
      { SecretId: `/${PRODUCT}/Workstation/${INSTANCE_A}/AdminPassword`, ForceDeleteWithoutRecovery: true },
    ]);
  });
});

describe('setup functions pass the workstation its own secret ARN', () => {
  const sentParameters = () => {
    const sent = calls('SendCommand');
    expect(sent).toHaveLength(1);
    return sent[0].input.Parameters;
  };
  const expectNoSharedSecret = () => {
    for (const c of calls('GetParameter')) expect(c.input.Name).not.toMatch(/StandaloneAdminPassword/);
    for (const line of logged) for (const pw of RANDOM_PASSWORDS) expect(line).not.toContain(pw);
  };

  test('Windows auto-login', async () => {
    await windowsAutologin.handler({ instanceId: INSTANCE_A, region: 'us-west-2' });
    expect(sentParameters()).toEqual({ AdminPasswordSecretArn: [arnFor(INSTANCE_A)], PrimaryRegion: ['us-east-1'] });
    expect(calls('SendCommand')[0].input.InstanceIds).toEqual([INSTANCE_A]);
    expectNoSharedSecret();
  });

  test('Linux phase 1', async () => {
    await linuxRun.handler({ instanceId: INSTANCE_B, documentName: 'MRM-Linux-Phase1', phase: 1 });
    expect(sentParameters()).toEqual({ SessMgrDNS: ['broker.example.internal'], AdminPasswordSecretArn: [arnFor(INSTANCE_B)] });
    expectNoSharedSecret();
  });

  test('Linux phases other than 1 create no secret', async () => {
    await linuxRun.handler({ instanceId: INSTANCE_B, documentName: 'MRM-Linux-Phase2', phase: 2 });
    expect(calls('CreateSecret')).toHaveLength(0);
  });

  test('macOS phase 2', async () => {
    await macosRun.handler({ instanceId: INSTANCE_A, documentName: 'MRM-MacOS-Phase2', phase: 2 });
    expect(sentParameters()).toEqual({ Username: ['ec2-user'], AdminPasswordSecretArn: [arnFor(INSTANCE_A)] });
    expectNoSharedSecret();
  });

  test('no setup function or setup document reads the product-wide secret ARN parameter', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path');
    const root = path.join(__dirname, '..');
    for (const file of [
      'lambda/autologin-configure/index.js',
      'lambda/ssm-command-run-linux/index.js',
      'lambda/ssm-command-run-macos/index.js',
      'ssm-documents/windows-autologin-configure.js',
      'ssm-documents/linux-phase1-base-install.js',
      'ssm-documents/macos-phase2-auto-login.js',
    ]) {
      expect(fs.readFileSync(path.join(root, file), 'utf8')).not.toMatch(/StandaloneAdminPassword/);
    }
  });
});

describe('IAM for the setup functions', () => {
  /** IAM wildcard match (* and ?), case-sensitive as for ARNs. */
  const wildcardMatch = (pattern: string, value: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(value);

  test('write only per-workstation admin password secrets, not the product-wide one', () => {
    const statements = adminPasswordSecretWriteStatements(PRODUCT, 'us-east-1', ACCOUNT).map((s) => s.toStatementJson());
    const write = statements.find((s) => [].concat(s.Action).includes('secretsmanager:PutSecretValue' as never))!;
    const resources: string[] = [].concat(write.Resource);
    expect(resources.some((r) => wildcardMatch(r, arnFor(INSTANCE_A)))).toBe(true);
    expect(resources.some((r) => wildcardMatch(r, `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:/${PRODUCT}/Workstation/StandaloneAdminPassword-AbCdEf`))).toBe(false);
    expect(resources.some((r) => wildcardMatch(r, `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:/${PRODUCT}/Workstation/${INSTANCE_A}/SmbMount-AbCdEf`))).toBe(false);
    expect(JSON.stringify(statements)).not.toMatch(/GetSecretValue/);
  });
});

describe('workstation security groups', () => {
  const ingressRules = (template: any, groupLogicalId: string): any[] => [
    ...(template.Resources[groupLogicalId].Properties.SecurityGroupIngress || []),
    ...Object.values(template.Resources)
      .filter((r: any) => r.Type === 'AWS::EC2::SecurityGroupIngress')
      .map((r: any) => r.Properties)
      .filter((p: any) => JSON.stringify(p.GroupId).includes(groupLogicalId)),
  ];
  const allowsSmb = (rule: any) =>
    ['tcp', '6', '-1'].includes(String(rule.IpProtocol)) &&
    (String(rule.IpProtocol) === '-1' || (rule.FromPort <= 445 && rule.ToPort >= 445));

  test('primary workstation security group has no SMB ingress', () => {
    const app = new cdk.App();
    const stack = new DcvInfrastructureStack(app, 'Dcv', {
      env: { account: ACCOUNT, region: 'us-east-1' },
      productName: 'Media Resource Manager',
      pascalCaseName: PRODUCT,
      acronym: 'MRM',
    });
    const template = Template.fromStack(stack).toJSON();
    const groupId = Object.keys(template.Resources).find((k) =>
      template.Resources[k].Type === 'AWS::EC2::SecurityGroup' &&
      template.Resources[k].Properties.GroupName === `${PRODUCT}-DCV-Workstation-SG`)!;
    expect(groupId).toBeDefined();
    const rules = ingressRules(template, groupId);
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter(allowsSmb)).toEqual([]);
  });

  test('regional hub workstation security group has no SMB ingress', () => {
    jest.isolateModules(() => {
      jest.doMock('@aws-sdk/client-ec2', () => ({ EC2Client: jest.fn() }), { virtual: true });
      jest.doMock('@aws-sdk/client-route-53', () => ({ Route53Client: jest.fn() }), { virtual: true });
      jest.doMock('@aws-sdk/client-cloudformation', () => ({ CloudFormationClient: jest.fn(), GetTemplateCommand: jest.fn() }), { virtual: true });
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { generateCloudFormationTemplate } = require('../lambda/generate-regional-hub-template/index.js');
      const template = generateCloudFormationTemplate({
        productName: PRODUCT,
        acronym: 'MRM',
        region: 'us-west-2',
        displayName: 'US West (Oregon)',
        vpcCidr: '10.1.0.0/16',
        availabilityZones: ['usw2-az1', 'usw2-az2'],
        primaryRegion: 'us-east-1',
        enableWindows: true,
        enableLinux: true,
        enableMacOS: true,
        lambdaAssets: {
          dcvSessionManager: { bucket: 'assets', key: 'dcv-session-manager.zip' },
          configureOntapCifs: { bucket: 'assets', key: 'configure-ontap-cifs.zip' },
        },
        originFacingPrefixListId: 'pl-0123456789abcdef0',
      });
      const rules = ingressRules(template, 'WorkstationSecurityGroup');
      expect(rules.length).toBeGreaterThan(0);
      expect(rules.filter(allowsSmb)).toEqual([]);
    });
  });
});
