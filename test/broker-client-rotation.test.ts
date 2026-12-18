// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * DCV Session Manager broker API client rotation (lambda/broker-client-rotation):
 * the Python unit tests, and how the primary (API stack) and every regional
 * hub deploy it. Run Command is limited to AWS-RunShellScript on the broker's
 * own Auto Scaling group, the rotation runs once on deploy and on each hub
 * update, and the DCV page reaches it through an authorized API route.
 */
import { spawnSync } from 'child_process';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import { ApiStack } from '../lib/api-stack';
import { DcvInfrastructureStack } from '../lib/dcv-infrastructure-stack';
import { REGIONAL_HUB_LAMBDAS } from '../lib/regional-hub-version';
import { StorageStack } from '../lib/storage-stack';

jest.mock('@aws-sdk/client-ec2', () => ({ EC2Client: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/client-route-53', () => ({ Route53Client: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/client-cloudformation', () => ({
  CloudFormationClient: jest.fn(),
  GetTemplateCommand: jest.fn(),
}), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { generateCloudFormationTemplate } = require('../lambda/generate-regional-hub-template/index.js');

const env = { account: '123456789012', region: 'us-east-1' };
const BROKER_TAG = 'ssm:resourceTag/aws:autoscaling:groupName';
const asList = (value: any): any[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

describe('broker-client-rotation Lambda', () => {
  it('passes its Python unit tests', () => {
    const result = spawnSync('python3', ['-m', 'unittest', path.join(__dirname, 'python', 'test_broker_client_rotation.py')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`${result.stdout}\n${result.stderr}`);
    }
    expect(result.stderr).toMatch(/OK/);
  });
});

function apiTemplate(): Template {
  const app = new cdk.App();
  const deps = new cdk.Stack(app, 'Deps', { env });
  const table = (id: string) =>
    new dynamodb.Table(deps, id, { partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING } });
  const stateMachine = (id: string) =>
    new sfn.StateMachine(deps, id, { definitionBody: sfn.DefinitionBody.fromChainable(new sfn.Pass(deps, `${id}Pass`)) });
  const fn = (id: string) =>
    new lambda.Function(deps, id, { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler=async()=>({})') });
  const storageFunctions: Record<string, lambda.Function> = {};
  const storageStack = {
    functions: new Proxy(storageFunctions, { get: (target, key: string) => (target[key] ??= fn(`Storage${key}`)) }),
  } as unknown as StorageStack;
  const api = new ApiStack(app, 'MRM-Api', {
    env,
    productName: 'Media Resource Manager',
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
    useCognitoAuth: true,
    userTable: table('Users'),
    workstationTable: table('Workstations'),
    amiTable: table('Amis'),
    groupsTable: table('Groups'),
    storageTable: table('Storage'),
    regionalHubsTable: table('RegionalHubs'),
    imagePipelinesTable: table('ImagePipelines'),
    softwareLibraryTable: table('SoftwareLibrary'),
    windowsWorkstationCreationStateMachine: stateMachine('WindowsCreate'),
    linuxWorkstationCreationStateMachine: stateMachine('LinuxCreate'),
    workstationStartStateMachine: 'arn:aws:states:us-east-1:123456789012:stateMachine:start',
    vpc: new ec2.Vpc(deps, 'Vpc', { maxAzs: 2, natGateways: 1 }),
    storageStack,
    imageBuilderInstanceProfile: 'profile',
    imageBuilderLogsBucket: 'logs-bucket',
    imageBuilderServiceRoleArn: 'arn:aws:iam::123456789012:role/image-builder',
    imageBuilderUploadsBucket: 'uploads-bucket',
    buildSubnetId: 'subnet-00000000',
    buildSecurityGroupId: 'sg-00000000',
    enableBedrockFeatures: false,
    adServiceAccountSecretArn: new secretsmanager.Secret(deps, 'AdServiceAccount').secretArn,
  } as any);
  return Template.fromStack(api);
}

describe('primary: API stack', () => {
  let template: Template;
  let fnId: string;
  let statements: any[];
  let asgParameter: string;

  beforeAll(() => {
    template = apiTemplate();
    const fns = template.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'mrm-broker-client-rotation' } });
    expect(Object.keys(fns)).toHaveLength(1);
    fnId = Object.keys(fns)[0];
    const roleId = fns[fnId].Properties.Role['Fn::GetAtt'][0];
    statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((p: any) => asList(p.Properties.Roles).some((r: any) => r.Ref === roleId))
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const params = template.toJSON().Parameters as Record<string, any>;
    asgParameter = Object.keys(params).find(k => params[k].Default === '/MediaResourceManager/DCV/SessionManager/AsgName')!;
    expect(asgParameter).toBeDefined();
  });

  it('runs in the VPC with the broker Auto Scaling group name', () => {
    const fn = template.toJSON().Resources[fnId];
    expect(fn.Properties.VpcConfig).toBeDefined();
    expect(fn.Properties.Environment.Variables.BROKER_ASG_NAME).toEqual({ Ref: asgParameter });
    expect(fn.Properties.Handler).toBe('index.lambda_handler');
  });

  it('may run only AWS-RunShellScript, only on the broker instances', () => {
    const send = statements.filter(s => asList(s.Action).includes('ssm:SendCommand'));
    expect(send).toHaveLength(2);
    const resources = send.flatMap(s => asList(s.Resource));
    expect(JSON.stringify(resources)).not.toContain('"*"');
    const doc = send.find(s => JSON.stringify(s.Resource).includes('document/'));
    expect(JSON.stringify(doc.Resource)).toContain('::document/AWS-RunShellScript');
    expect(doc.Condition).toBeUndefined();
    const instances = send.find(s => JSON.stringify(s.Resource).includes(':instance/'));
    expect(instances.Condition).toEqual({ StringEquals: { [BROKER_TAG]: { Ref: asgParameter } } });
    // No wildcard SSM grants.
    expect(statements.filter(s => asList(s.Action).some((a: string) => a === 'ssm:*' || a === '*'))).toEqual([]);
  });

  it('reads only the broker client parameters and writes only the rotation result', () => {
    const reads = statements.filter(s => asList(s.Action).includes('ssm:GetParameter'));
    const text = JSON.stringify(reads.flatMap(s => asList(s.Resource)));
    expect(text).toContain('DCV/SessionManager/ClientPassword');
    expect(text).toContain('DCV/BrokerClientRotation/LastResult');
    const writes = statements.filter(s => asList(s.Action).includes('ssm:PutParameter'));
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0].Resource)).toContain('parameter/MediaResourceManager/DCV/BrokerClientRotation/LastResult');
    expect(JSON.stringify(writes[0].Resource)).not.toContain('SessionManager/Client');
  });

  it('rotates once on deploy through a custom resource', () => {
    const crs = template.findResources('AWS::CloudFormation::CustomResource', { Properties: { Version: '1' } });
    const rotation = Object.entries(crs).filter(([id]) => id.startsWith('BrokerClientRotation'));
    expect(rotation).toHaveLength(1);
    // The provider framework calls the rotation function.
    const providers = template.findResources('AWS::Lambda::Function', {
      Properties: { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: { 'Fn::GetAtt': [fnId, 'Arn'] } } } },
    });
    expect(Object.keys(providers)).toHaveLength(1);
  });

  it('serves GET and POST /dcv/broker-credentials behind the authorizer', () => {
    const resources = template.findResources('AWS::ApiGateway::Resource', { Properties: { PathPart: 'broker-credentials' } });
    expect(Object.keys(resources)).toHaveLength(1);
    const resourceId = Object.keys(resources)[0];
    for (const method of ['GET', 'POST']) {
      template.hasResourceProperties('AWS::ApiGateway::Method', {
        HttpMethod: method,
        ResourceId: { Ref: resourceId },
        AuthorizationType: 'CUSTOM',
        Integration: Match.objectLike({
          Uri: Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([Match.objectLike({ 'Fn::GetAtt': [fnId, 'Arn'] })])]) }),
        }),
      });
    }
  });
});

describe('primary: DCV infrastructure stack', () => {
  it('publishes the broker Auto Scaling group name', () => {
    const app = new cdk.App();
    const stack = new DcvInfrastructureStack(app, 'Dcv', {
      env, productName: 'Media Resource Manager', pascalCaseName: 'MediaResourceManager', acronym: 'MRM',
    });
    const template = Template.fromStack(stack);
    const asgs = template.findResources('AWS::AutoScaling::AutoScalingGroup');
    const brokerAsg = Object.keys(asgs).find(id => id.startsWith('SessionManagerAsg'))!;
    expect(brokerAsg).toBeDefined();
    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/MediaResourceManager/DCV/SessionManager/AsgName',
      Value: { Ref: brokerAsg },
    });
  });
});

describe('regional hub template', () => {
  const ORIGINAL_VERSION = process.env.TEMPLATE_VERSION;
  let template: any;

  beforeAll(() => {
    process.env.TEMPLATE_VERSION = 'abcdef0123456789';
    const bucket = 'mrm-lambda-assets-123456789012-us-west-2';
    template = generateCloudFormationTemplate({
      region: 'us-west-2',
      displayName: 'Oregon',
      productName: 'MediaResourceManager',
      acronym: 'MRM',
      vpcCidr: '10.2.0.0/16',
      availabilityZones: ['us-west-2a', 'us-west-2b'],
      primaryRegion: 'us-east-1',
      enableWindows: true,
      enableLinux: true,
      enableMacOS: false,
      lambdaAssets: Object.fromEntries(['dcvSessionManager', 'dcvSessionCleanup', 'brokerClientRotation']
        .map(n => [n, { bucket, key: `lambda/${n}/0.zip` }])),
      originFacingPrefixListId: 'pl-0123456789abcdef0',
    });
  });

  afterAll(() => {
    if (ORIGINAL_VERSION === undefined) delete process.env.TEMPLATE_VERSION;
    else process.env.TEMPLATE_VERSION = ORIGINAL_VERSION;
  });

  it('ships the rotation Lambda to every hub (hub fingerprint)', () => {
    expect(REGIONAL_HUB_LAMBDAS).toContain('broker-client-rotation');
  });

  it("deploys the hub's copy in the hub VPC, scoped to the hub broker", () => {
    const fn = template.Resources.BrokerClientRotationFunction;
    expect(fn.Properties.FunctionName).toBe('mrm-regional-broker-client-rotation');
    expect(fn.Properties.Environment.Variables).toEqual({
      PASCAL_CASE_NAME: { Ref: 'ProductName' }, BROKER_ASG_NAME: { Ref: 'SessionManagerASG' }, HUB: 'true',
    });
    expect(fn.Properties.VpcConfig.SecurityGroupIds).toEqual([{ Ref: 'DcvLambdaSecurityGroup' }]);
    const statements = template.Resources.BrokerClientRotationRole.Properties.Policies[0].PolicyDocument.Statement;
    const send = statements.filter((s: any) => asList(s.Action).includes('ssm:SendCommand'));
    expect(send.map((s: any) => s.Resource)).toEqual([
      { 'Fn::Sub': 'arn:aws:ssm:${AWS::Region}::document/AWS-RunShellScript' },
      { 'Fn::Sub': 'arn:aws:ec2:${AWS::Region}:${AWS::AccountId}:instance/*' },
    ]);
    expect(send[1].Condition).toEqual({ StringEquals: { [BROKER_TAG]: { Ref: 'SessionManagerASG' } } });
    // The DCV Lambdas' shared role gets no Run Command access.
    expect(JSON.stringify(template.Resources.DcvLambdaRole)).not.toContain('ssm:SendCommand');
  });

  it('rotates on each hub update, after the workstation role and the broker', () => {
    const cr = template.Resources.BrokerClientRotation;
    expect(cr.Type).toBe('Custom::BrokerClientRotation');
    expect(cr.DependsOn).toEqual(expect.arrayContaining(['WorkstationRole', 'SessionManagerASG']));
    expect(cr.Properties.ServiceToken).toEqual({ 'Fn::GetAtt': ['BrokerClientRotationFunction', 'Arn'] });
    // A new hub code fingerprint changes the property, so CloudFormation runs it on the update.
    expect(cr.Properties.CodeVersion).toBe('abcdef0123456789');
  });

  it('leaves the rotation out when the generator has no code for it', () => {
    const bare = generateCloudFormationTemplate({
      region: 'us-west-2', displayName: 'Oregon', productName: 'MediaResourceManager', acronym: 'MRM',
      vpcCidr: '10.2.0.0/16', availabilityZones: ['us-west-2a', 'us-west-2b'], primaryRegion: 'us-east-1',
      enableWindows: true, enableLinux: false, enableMacOS: false, lambdaAssets: {},
      originFacingPrefixListId: 'pl-0123456789abcdef0',
    });
    expect(bare.Resources.BrokerClientRotation).toBeUndefined();
    expect(bare.Resources.BrokerClientRotationRole).toBeUndefined();
  });
});
