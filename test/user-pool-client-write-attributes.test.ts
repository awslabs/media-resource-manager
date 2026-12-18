// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Every update of the Cognito app client keeps WriteAttributes at the
 * attributes users may change themselves (CLIENT_WRITE_ATTRIBUTES).
 * UpdateUserPoolClient replaces every client setting, so each caller carries
 * the current settings through: preserve-saml-providers, cors-updater (its
 * Python unit tests run here) and the SAML setup scripts, through
 * scripts/user-pool-client-update.js.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CLIENT_WRITE_ATTRIBUTES } from '../lib/constructs/auth-construct';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const helper = require('../scripts/user-pool-client-update.js');

const ROOT = path.join(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const ALLOW_LIST = ['email', 'family_name', 'given_name'];

const CURRENT_CLIENT = {
  UserPoolId: 'us-east-1_EXAMPLE',
  ClientId: 'exampleclientid',
  ClientName: 'AuthUserPoolClient-example',
  ClientSecret: 'not-a-real-secret',
  CreationDate: '2026-01-01T00:00:00Z',
  LastModifiedDate: '2026-01-02T00:00:00Z',
  RefreshTokenValidity: 720,
  TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
  ExplicitAuthFlows: ['ALLOW_ADMIN_USER_PASSWORD_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH', 'ALLOW_USER_SRP_AUTH'],
  SupportedIdentityProviders: ['COGNITO'],
  CallbackURLs: ['https://app.example.invalid', 'https://app.example.invalid/'],
  LogoutURLs: ['https://app.example.invalid'],
  EnableTokenRevocation: true,
  AuthSessionValidity: 3,
};

describe('app client WriteAttributes', () => {
  it('has one allow-list: the CDK client, preserve-saml-providers, cors-updater and the script helper', () => {
    expect(CLIENT_WRITE_ATTRIBUTES).toEqual(ALLOW_LIST);
    expect(helper.WRITE_ATTRIBUTES).toEqual(CLIENT_WRITE_ATTRIBUTES);
    expect(read('lambda/cors-updater/index.py')).toContain(`DEFAULT_WRITE_ATTRIBUTES = '${CLIENT_WRITE_ATTRIBUTES.join(',')}'`);
    expect(read('lib/constructs/auth-construct.ts')).toContain('ENFORCED_WRITE_ATTRIBUTES: CLIENT_WRITE_ATTRIBUTES.join');
    expect(read('lib/api-stack.ts')).toContain('ENFORCED_WRITE_ATTRIBUTES: CLIENT_WRITE_ATTRIBUTES.join');
  });

  it('cors-updater passes its Python unit tests (update keeps WriteAttributes at the allow-list)', () => {
    const result = spawnSync('python3', ['-m', 'unittest', path.join(__dirname, 'python', 'test_cors_updater_client_update.py')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`${result.stdout}\n${result.stderr}`);
    }
    expect(result.stderr).toMatch(/OK/);
  });
});

describe('scripts/user-pool-client-update.js', () => {
  it('sets WriteAttributes to the allow-list', () => {
    const input = helper.buildUpdateInput({ ...CURRENT_CLIENT, WriteAttributes: ['email', 'custom:isAdmin', 'custom:groups'] },
      { providers: 'COGNITO Okta' });
    expect(input.WriteAttributes).toEqual(ALLOW_LIST);
    expect(helper.buildUpdateInput(CURRENT_CLIENT, {}).WriteAttributes).toEqual(ALLOW_LIST);
  });

  it('carries the current settings through and leaves out fields the update does not take', () => {
    const input = helper.buildUpdateInput(CURRENT_CLIENT, { providers: 'COGNITO Okta' });
    for (const field of ['UserPoolId', 'ClientId', 'ClientName', 'RefreshTokenValidity', 'TokenValidityUnits',
      'ExplicitAuthFlows', 'EnableTokenRevocation', 'AuthSessionValidity']) {
      expect(input[field]).toEqual((CURRENT_CLIENT as any)[field]);
    }
    for (const field of ['ClientSecret', 'CreationDate', 'LastModifiedDate']) {
      expect(input).not.toHaveProperty(field);
    }
  });

  it('sets the providers and OAuth settings and adds callback and logout URLs to the current ones', () => {
    const input = helper.buildUpdateInput(CURRENT_CLIENT,
      { providers: 'COGNITO Okta Okta', urls: 'http://localhost:3000/ https://app.example.invalid' });
    expect(input.SupportedIdentityProviders).toEqual(['COGNITO', 'Okta']);
    expect(input.AllowedOAuthFlows).toEqual(['code']);
    expect(input.AllowedOAuthScopes).toEqual(['email', 'openid', 'profile']);
    expect(input.AllowedOAuthFlowsUserPoolClient).toBe(true);
    expect(input.CallbackURLs).toEqual(['https://app.example.invalid', 'https://app.example.invalid/', 'http://localhost:3000/']);
    expect(input.LogoutURLs).toEqual(['https://app.example.invalid', 'http://localhost:3000/']);
  });

  it('reads the client on stdin and prints the update input', () => {
    const result = spawnSync('node', [path.join(ROOT, 'scripts', 'user-pool-client-update.js'), '--providers', 'COGNITO EntraID'], {
      input: JSON.stringify(CURRENT_CLIENT), encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    const input = JSON.parse(result.stdout);
    expect(input.WriteAttributes).toEqual(ALLOW_LIST);
    expect(input.SupportedIdentityProviders).toEqual(['COGNITO', 'EntraID']);
  });

  it('refuses input without the client ids', () => {
    expect(() => helper.buildUpdateInput({}, {})).toThrow(/UserPoolId and ClientId/);
    const result = spawnSync('node', [path.join(ROOT, 'scripts', 'user-pool-client-update.js')], { input: '{}', encoding: 'utf8' });
    expect(result.status).toBe(1);
  });
});

describe('SAML setup scripts', () => {
  it.each(['scripts/setup-okta-saml.sh', 'scripts/setup-identity-center-saml.sh', 'scripts/setup-entra-saml.sh'])(
    '%s updates the app client only with the input from the helper', (script) => {
      const text = read(script);
      const updates = text.match(/aws cognito-idp update-user-pool-client(?:[^\n]*\\\n)*[^\n]*/g) || [];
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain('--cli-input-json "$CLIENT_UPDATE"');
      expect(text).toMatch(/CLIENT_UPDATE=\$\(echo "\$CLIENT_CONFIG" \| node "\$\(dirname "\$0"\)\/user-pool-client-update\.js"/);
      expect(text).toMatch(/describe-user-pool-client[\s\S]*--query "UserPoolClient" --output json/);
    });
});
