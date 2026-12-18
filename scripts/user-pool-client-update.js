#!/usr/bin/env node
// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Builds the input for `aws cognito-idp update-user-pool-client --cli-input-json`
 * from the app client's current settings, for the SAML setup scripts.
 *
 * UpdateUserPoolClient replaces every client setting, so the current values
 * are carried through. The input sets the identity providers and the OAuth
 * settings, adds the given callback and logout URLs to the current ones, and
 * sets WriteAttributes to the attributes users may change themselves.
 *
 * Usage (the describe-user-pool-client output on stdin):
 *   aws cognito-idp describe-user-pool-client --user-pool-id <id> --client-id <id> \
 *     --query UserPoolClient --output json |
 *   node scripts/user-pool-client-update.js --providers "COGNITO Okta" [--urls "http://localhost:3000/ https://..."]
 */

'use strict';

// CLIENT_WRITE_ATTRIBUTES in lib/constructs/auth-construct.ts
const WRITE_ATTRIBUTES = ['email', 'family_name', 'given_name'];

const CARRIED_FIELDS = [
  'ClientName', 'RefreshTokenValidity', 'AccessTokenValidity', 'IdTokenValidity', 'TokenValidityUnits',
  'ReadAttributes', 'ExplicitAuthFlows', 'CallbackURLs', 'LogoutURLs', 'DefaultRedirectURI',
  'AnalyticsConfiguration', 'PreventUserExistenceErrors', 'EnableTokenRevocation',
  'EnablePropagateAdditionalUserContextData', 'AuthSessionValidity', 'RefreshTokenRotation',
];

const words = (s) => String(s || '').split(/\s+/).filter(Boolean);
const unique = (list) => [...new Set(list)];

function buildUpdateInput(client, { providers = '', urls = '' } = {}) {
  if (!client || !client.UserPoolId || !client.ClientId) {
    throw new Error('describe-user-pool-client output with UserPoolId and ClientId is required');
  }
  const input = { UserPoolId: client.UserPoolId, ClientId: client.ClientId };
  for (const field of CARRIED_FIELDS) {
    if (client[field] !== undefined && client[field] !== null) input[field] = client[field];
  }
  const added = words(urls);
  input.CallbackURLs = unique([...(input.CallbackURLs || []), ...added]);
  input.LogoutURLs = unique([...(input.LogoutURLs || []), ...added]);
  input.SupportedIdentityProviders = unique(['COGNITO', ...words(providers)]);
  input.AllowedOAuthFlowsUserPoolClient = true;
  input.AllowedOAuthFlows = ['code'];
  input.AllowedOAuthScopes = ['email', 'openid', 'profile'];
  input.WriteAttributes = [...WRITE_ATTRIBUTES];
  return input;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (name !== '--providers' && name !== '--urls') throw new Error(`Unknown argument: ${name}`);
    args[name.slice(2)] = argv[i + 1] || '';
  }
  return args;
}

module.exports = { WRITE_ATTRIBUTES, CARRIED_FIELDS, buildUpdateInput, parseArgs };

if (require.main === module) {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { stdin += chunk; });
  process.stdin.on('end', () => {
    try {
      process.stdout.write(JSON.stringify(buildUpdateInput(JSON.parse(stdin), parseArgs(process.argv.slice(2)))));
    } catch (error) {
      console.error(`user-pool-client-update: ${error.message}`);
      process.exit(1);
    }
  });
}
