// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Workstation roles and the DCV Session Manager API client parameters
 * (/<ProductName>/DCV/SessionManager/Client*): primary Windows/Linux role
 * (lib/dcv-infrastructure-stack.ts), primary macOS role
 * (lib/workstation-creation-stack-macos.ts) and the regional hub
 * WorkstationRole (lambda/generate-regional-hub-template).
 *
 * Every workstation role has AmazonSSMManagedInstanceCore, which allows
 * ssm:GetParameter(s) on every parameter, so only an explicit Deny keeps the
 * client credentials from a workstation.
 *
 * The same roles read each workstation's own admin password secret
 * (/<ProductName>/Workstation/<instanceId>/AdminPassword), not the
 * product-wide standalone admin password secret.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { DcvInfrastructureStack } from '../lib/dcv-infrastructure-stack';
import { MacOSWorkstationCreationStack } from '../lib/workstation-creation-stack-macos';

jest.mock('@aws-sdk/client-ec2', () => ({ EC2Client: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/client-route-53', () => ({ Route53Client: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: jest.fn(),
  GetTemplateCommand: jest.fn(),
}), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { generateCloudFormationTemplate } = require('../lambda/generate-regional-hub-template/index.js');

const ACCOUNT = '123456789012';
const PRIMARY = 'us-east-1';
const HUB = 'us-west-2';
const PRODUCT = 'MediaResourceManager';

const param = (region: string, name: string) => `arn:aws:ssm:${region}:${ACCOUNT}:parameter/${PRODUCT}/${name}`;
const CLIENT_PARAMS = ['ClientId', 'ClientPassword', 'ClientName'].flatMap((n) =>
  [PRIMARY, HUB].map((region) => param(region, `DCV/SessionManager/${n}`)));
const READ_ACTIONS = ['ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParameterHistory'];
const secret = (name: string) => `arn:aws:secretsmanager:${PRIMARY}:${ACCOUNT}:secret:/${PRODUCT}/${name}`;
const OWN_ADMIN_PASSWORD_SECRET = secret('Workstation/i-0123456789abcdef0/AdminPassword-AbCdEf'); // pragma: allowlist secret
const SHARED_ADMIN_PASSWORD_SECRET = secret('Workstation/StandaloneAdminPassword-AbCdEf'); // pragma: allowlist secret

const asList = (value: any): any[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** IAM wildcard match (* and ?), case-sensitive as for ARNs. */
function wildcardMatch(pattern: string, value: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(value);
}

/** Resolves the Fn::Sub strings the hub template uses. */
function resolve(value: any, vars: Record<string, string>): string {
  if (typeof value === 'string') return value;
  if (value && typeof value['Fn::Sub'] === 'string') {
    return value['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (_: string, name: string) => {
      if (!(name in vars)) throw new Error(`unresolved \${${name}}`);
      return vars[name];
    });
  }
  throw new Error(`unsupported value ${JSON.stringify(value)}`);
}

function matches(statement: any, action: string, arn: string, vars: Record<string, string>): boolean {
  const actionMatch = asList(statement.Action).some((a: string) => wildcardMatch(a, action));
  const resourceMatch = asList(statement.Resource).some((r: any) => wildcardMatch(resolve(r, vars), arn));
  return actionMatch && resourceMatch && !statement.Condition;
}

const denied = (statements: any[], action: string, arn: string, vars: Record<string, string> = {}) =>
  statements.some((s) => s.Effect === 'Deny' && matches(s, action, arn, vars));

/** Allowed by the role's own statements (string and Fn::Sub resources only) and not denied. */
const allowed = (statements: any[], action: string, arn: string, vars: Record<string, string> = {}) =>
  statements.some((s) => s.Effect === 'Allow' && matches({
    ...s,
    Resource: asList(s.Resource).filter((r: any) => typeof r === 'string' || typeof r?.['Fn::Sub'] === 'string'),
  }, action, arn, vars)) && !denied(statements, action, arn, vars);

/** Product parameters (/<ProductName>/...) the role's own statements allow reading. */
const allowedProductParams = (statements: any[], vars: Record<string, string> = {}) => statements
  .filter((s) => s.Effect === 'Allow' && asList(s.Action).some((a: string) => a.startsWith('ssm:GetParameter')))
  .flatMap((s) => asList(s.Resource).map((r: any) => resolve(r, vars)))
  .filter((r) => r.includes(`:parameter/${PRODUCT}/`));

/** Inline policies on a CDK role plus AWS::IAM::Policy resources attached to it. */
function cdkRoleStatements(template: Template, logicalIdPrefix: string): any[] {
  const roles = template.findResources('AWS::IAM::Role');
  const roleId = Object.keys(roles).find((key) => key.startsWith(logicalIdPrefix))!;
  expect(roleId).toBeDefined();
  return [
    ...asList(roles[roleId].Properties.Policies).flatMap((p: any) => p.PolicyDocument.Statement),
    ...Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => asList(p.Properties.Roles).some((r: any) => r?.Ref === roleId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement),
  ];
}

function primaryWorkstationStatements(): any[] {
  const app = new cdk.App();
  const stack = new DcvInfrastructureStack(app, 'Dcv', {
    env: { account: ACCOUNT, region: PRIMARY },
    productName: 'Media Resource Manager',
    pascalCaseName: PRODUCT,
    acronym: 'MRM',
  });
  return cdkRoleStatements(Template.fromStack(stack), 'WorkstationInstanceRole');
}

function macOSWorkstationStatements(): any[] {
  const app = new cdk.App();
  const env = { account: ACCOUNT, region: PRIMARY };
  const deps = new cdk.Stack(app, 'Deps', { env });
  const table = (id: string) => new dynamodb.Table(deps, id, {
    partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
  });
  const vpc = new ec2.Vpc(deps, 'Vpc', { maxAzs: 2 });
  const stack = new MacOSWorkstationCreationStack(app, 'MacOS', {
    env,
    productName: 'Media Resource Manager',
    pascalCaseName: PRODUCT,
    acronym: 'MRM',
    workstationTable: table('Workstations'),
    imagePipelinesTable: table('Pipelines'),
    amiTable: table('Amis'),
    hostnameCounterTable: table('Hostnames'),
    regionalHubsTable: table('Hubs'),
    vpc,
    workstationSecurityGroup: new ec2.SecurityGroup(deps, 'Sg', { vpc }),
    sessionCleanupFunction: new lambda.Function(deps, 'Cleanup', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(e, c): return e'),
    }),
    dataEncryptionKey: new kms.Key(deps, 'Key'),
  });
  return cdkRoleStatements(Template.fromStack(stack), 'MacOSWorkstationRole');
}

const HUB_VARS = { 'AWS::AccountId': ACCOUNT, 'AWS::Region': HUB, ProductName: PRODUCT };

function hubWorkstationStatements(): any[] {
  const template = generateCloudFormationTemplate({
    productName: PRODUCT,
    acronym: 'MRM',
    region: HUB,
    displayName: 'US West (Oregon)',
    vpcCidr: '10.1.0.0/16',
    availabilityZones: ['usw2-az1', 'usw2-az2'],
    primaryRegion: PRIMARY,
    enableWindows: true,
    enableLinux: true,
    enableMacOS: true,
    lambdaAssets: {
      dcvSessionManager: { bucket: 'assets', key: 'dcv-session-manager.zip' },
      configureOntapCifs: { bucket: 'assets', key: 'configure-ontap-cifs.zip' },
    },
    originFacingPrefixListId: 'pl-0123456789abcdef0',
  });
  const role = template.Resources.WorkstationRole;
  expect(role.Properties.ManagedPolicyArns).toContain('arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore');
  return role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
}

describe.each([
  ['primary Windows/Linux', primaryWorkstationStatements, {}],
  ['primary macOS', macOSWorkstationStatements, {}],
  ['regional hub', hubWorkstationStatements, HUB_VARS],
] as [string, () => any[], Record<string, string>][])('%s workstation role', (_name, load, vars) => {
  const statements = load();

  it.each(CLIENT_PARAMS)('cannot read %s', (arn) => {
    for (const action of READ_ACTIONS) {
      expect(denied(statements, action, arn, vars)).toBe(true);
    }
  });

  it('reads its own admin password secret, and not the product-wide standalone secret', () => {
    // The per-workstation secret's resource policy limits it to that instance
    // (test/workstation-admin-password.test.ts).
    expect(allowed(statements, 'secretsmanager:GetSecretValue', OWN_ADMIN_PASSWORD_SECRET, vars)).toBe(true);
    expect(allowed(statements, 'secretsmanager:GetSecretValue', SHARED_ADMIN_PASSWORD_SECRET, vars)).toBe(false);
    expect(JSON.stringify(statements)).not.toMatch(/StandaloneAdminPassword/);
  });
});

describe.each([
  ['primary Windows/Linux', primaryWorkstationStatements, {}],
  ['regional hub', hubWorkstationStatements, HUB_VARS],
] as [string, () => any[], Record<string, string>][])('%s workstation role parameter grants', (_name, load, vars) => {
  it('allow no product parameter', () => {
    expect(allowedProductParams(load(), vars)).toEqual([]);
  });
});
