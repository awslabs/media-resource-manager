// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * A changed email takes effect only after the user confirms it: the pool keeps
 * the verified email active while an update is pending. The setting is an
 * in-place property of the existing user pool.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AuthConstruct } from '../lib/constructs/auth-construct';

function synthPool() {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'AuthTestStack', { env: { account: '123456789012', region: 'us-east-1' } });
  new AuthConstruct(stack, 'Auth', {
    pascalCaseName: 'MediaResourceManager',
    acronym: 'MRM',
    adminGroupName: 'MRM-Admins',
  });
  const pools = Template.fromStack(stack).findResources('AWS::Cognito::UserPool');
  expect(Object.keys(pools)).toHaveLength(1);
  return Object.values(pools)[0].Properties;
}

describe('Cognito email updates', () => {
  it('requires verification before an email update takes effect', () => {
    const pool = synthPool();
    expect(pool.UserAttributeUpdateSettings).toEqual({ AttributesRequireVerificationBeforeUpdate: ['email'] });
    expect(pool.AutoVerifiedAttributes).toEqual(['email']);
  });

  it('keeps the sign-in and schema settings of existing pools', () => {
    const pool = synthPool();
    expect(pool.UsernameAttributes).toEqual(['email']);
    expect(pool.UserPoolName).toBe('MRM-UserPool');
    const email = pool.Schema.find((a: { Name: string }) => a.Name === 'email');
    expect(email).toMatchObject({ Mutable: true, Required: true });
  });
});
