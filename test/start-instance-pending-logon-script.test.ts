// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * A regional hub Windows workstation whose SMB mount secret was rewritten
 * while it was stopped (smbScriptPending) gets its current logon script at
 * its next start: start-instance asks the SMB mount manager for it, because
 * hub Regions' EC2 state events don't reach ec2-state-handler. The Python
 * unit tests cover the request; this checks the function's setting and grant.
 */

import { spawnSync } from 'child_process';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Template } from 'aws-cdk-lib/assertions';
import { WorkstationStartStack } from '../lib/workstation-start-stack';

describe('start-instance pending logon script', () => {
  it('passes its Python unit tests', () => {
    const result = spawnSync('python3', ['-m', 'unittest', path.join(__dirname, 'python', 'test_start_instance_pending_script.py')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`${result.stdout}\n${result.stderr}`);
    }
    expect(result.stderr).toMatch(/\nOK\s*$/);
  });

  it('knows the SMB mount manager and may invoke only it', () => {
    const app = new cdk.App();
    const env = { account: '123456789012', region: 'us-east-1' };
    const deps = new cdk.Stack(app, 'Deps', { env });
    const fn = (id: string) => new lambda.Function(deps, id, {
      runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    const vpc = new ec2.Vpc(deps, 'Vpc', { maxAzs: 1, natGateways: 0 });
    const stack = new WorkstationStartStack(app, 'MRM-Workstation-Start', {
      env,
      productName: 'Media Resource Manager',
      pascalCaseName: 'MediaResourceManager',
      acronym: 'MRM',
      workstationTableName: 'mrm-workstations',
      storageTableName: 'mrm-storage',
      progressTableName: 'mrm-progress',
      checkDCVReadinessFunction: fn('CheckDcv'),
      checkInstanceStatusFunction: fn('CheckInstance'),
      checkSessionStatusFunction: fn('CheckSession'),
      deleteTestSessionFunction: fn('DeleteSession'),
      verifySessionDeletedFunction: fn('VerifySession'),
      vpc,
      workstationSecurityGroup: new ec2.SecurityGroup(deps, 'Sg', { vpc }),
    });
    const template = Template.fromStack(stack);

    const starts = template.findResources('AWS::Lambda::Function', { Properties: { FunctionName: 'mrm-start-instance' } });
    const [startId] = Object.keys(starts);
    expect(startId).toBeDefined();
    expect(starts[startId].Properties.Environment.Variables.SMB_MOUNT_MANAGER_FUNCTION).toBe('mrm-fsx-mount-manager');

    const roleId = starts[startId].Properties.Role['Fn::GetAtt'][0];
    const policies = template.findResources('AWS::IAM::Policy', { Properties: { Roles: [{ Ref: roleId }] } });
    const statements = Object.values(policies).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const invokes = statements.filter((s: any) => [s.Action].flat().includes('lambda:InvokeFunction'));
    expect(invokes.map((s: any) => [s.Effect, s.Resource])).toEqual([
      ['Allow', 'arn:aws:lambda:us-east-1:123456789012:function:mrm-fsx-mount-manager'],
    ]);
  });
});
