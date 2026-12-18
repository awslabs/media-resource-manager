// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The JWT authorizer's Cognito path. A native user is known by their email, so
 * only a verified email is accepted. A user is federated only when the token
 * carries Cognito's identities claim; the username's form does not decide it.
 * The authorizer context says which (federated), for the ownership checks.
 * The token signature check (aws-jwt-verify) is replaced by a fake that
 * returns the claims of the token's payload.
 */

export {}; // module scope, so names here don't clash with other test files

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(),
  GetSecretValueCommand: jest.fn(),
}), { virtual: true });
jest.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: () => ({
      verify: async (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()),
    }),
  },
}), { virtual: true });

process.env.COGNITO_USER_POOL_ID = 'us-east-1_example';
process.env.COGNITO_APP_CLIENT_ID = 'example-client';
process.env.ADMIN_GROUP_NAME = 'MRM-Admins';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/jwt-authorizer/index.js');

const ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example';
const SUB = '0f1e2d3c-4b5a-4968-8776-aabbccddeeff';
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (claims: Record<string, unknown>) => `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: ISS, ...claims })}.sig`;
const authorize = (claims: Record<string, unknown>) =>
  handler({ authorizationToken: `Bearer ${token(claims)}`, methodArn: 'arn:aws:execute-api:us-east-1:123456789012:api/prod/POST/dcv' });

const native = { sub: SUB, 'cognito:username': SUB, email: 'artist@studio.example', given_name: 'Ana', family_name: 'Li' };
const identityCenter = {
  sub: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
  'cognito:username': 'IdentityCenter_artist@corp.example',
  email: 'artist@corp.example',
  email_verified: false,
  identities: [{ providerName: 'IdentityCenter', providerType: 'SAML', userId: 'artist@corp.example', primary: 'true' }],
};

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('jwt-authorizer Cognito native users', () => {
  test.each([true, 'true'])('accepts a verified email (email_verified %p)', async (verified) => {
    const res = await authorize({ ...native, email_verified: verified });
    expect(res.policyDocument.Statement[0].Effect).toBe('Allow');
    expect(res.context.userId).toBe('artist@studio.example');
    expect(res.context.username).toBe('artist@studio.example');
    expect(res.context.federated).toBe('false');
  });

  test.each([false, 'false', undefined])('refuses an unverified email (email_verified %p)', async (verified) => {
    await expect(authorize({ ...native, email_verified: verified })).rejects.toThrow('Unauthorized');
  });

  test('refuses a token without an email', async () => {
    const { email: _email, ...noEmail } = native;
    await expect(authorize({ ...noEmail, email_verified: true })).rejects.toThrow('Unauthorized');
  });

  test('a username that looks federated, without the identities claim, is a native user', async () => {
    const claims = { ...native, 'cognito:username': 'IdentityCenter_other@corp.example', email_verified: true };
    const res = await authorize(claims);
    expect(res.context.userId).toBe('artist@studio.example');
    expect(res.context.federated).toBe('false');
    await expect(authorize({ ...claims, email_verified: false })).rejects.toThrow('Unauthorized');
  });

  test('a native user linked to an IdP (username is the sub) stays native', async () => {
    const linked = { ...native, identities: identityCenter.identities };
    const res = await authorize({ ...linked, email_verified: true });
    expect(res.context.userId).toBe('artist@studio.example');
    expect(res.context.federated).toBe('false');
    await expect(authorize({ ...linked, email_verified: false })).rejects.toThrow('Unauthorized');
  });

  test('admin still comes only from cognito:groups', async () => {
    const res = await authorize({ ...native, email_verified: true, 'cognito:groups': ['MRM-Admins'] });
    expect(res.context.isAdmin).toBe('true');
    const user = await authorize({ ...native, email_verified: true, 'custom:isAdmin': 'true' });
    expect(user.context.isAdmin).toBe('false');
  });
});

describe('jwt-authorizer Cognito federated users', () => {
  test('uses the Cognito username and marks the token federated; email_verified is not needed', async () => {
    const res = await authorize(identityCenter);
    expect(res.policyDocument.Statement[0].Effect).toBe('Allow');
    expect(res.context.userId).toBe('IdentityCenter_artist@corp.example');
    expect(res.context.federated).toBe('true');
  });

  test('accepts the identities claim as a JSON string', async () => {
    const res = await authorize({ ...identityCenter, identities: JSON.stringify(identityCenter.identities) });
    expect(res.context.userId).toBe('IdentityCenter_artist@corp.example');
    expect(res.context.federated).toBe('true');
  });

  test.each([[[]], [''], ['not json']])('an empty or unreadable identities claim (%p) is not federated', async (identities) => {
    await expect(authorize({ ...identityCenter, identities })).rejects.toThrow('Unauthorized');
  });
});
