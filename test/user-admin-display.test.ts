// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Users list (lambda/user-group-manager) and user details
 * (lambda/user-details-manager) show a Cognito user as an administrator the
 * way the JWT authorizer decides it: membership of the admin group in the
 * user pool, plus, for a federated user, the groups their IdP maps to
 * custom:groups. custom:isAdmin and a native user's custom:groups don't count.
 */

export {}; // module scope, so names here don't clash with other test files

const mockSend = jest.fn();

// Any *Client is a client whose send() is mockSend; any *Command keeps its input and name.
function mockSdk(): any {
  return new Proxy({}, {
    get: (_t, name: string) => {
      if (name === '__esModule') return false;
      if (name === 'DynamoDBDocumentClient') return { from: () => ({ send: mockSend }) };
      if (name.endsWith('Client')) return jest.fn().mockImplementation(() => ({ send: mockSend }));
      return class { input: any; command = name; constructor(input: any) { this.input = input; } };
    },
  });
}

for (const m of ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/client-ssm',
  '@aws-sdk/client-directory-service', '@aws-sdk/client-directory-service-data',
  '@aws-sdk/client-cognito-identity-provider', '@aws-sdk/client-lambda', '@aws-sdk/client-identitystore',
  '@aws-sdk/client-sso-admin', '@aws-sdk/client-ec2']) {
  jest.doMock(m, () => mockSdk(), { virtual: true });
}

process.env.WORKSTATION_TABLE_NAME = 'workstations';
process.env.GROUPS_TABLE_NAME = 'groups';
process.env.USER_TABLE_NAME = 'users';
process.env.PASCAL_CASE_NAME = 'MediaResourceManager';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const userGroupManager = require('../lambda/user-group-manager/index.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const userDetailsManager = require('../lambda/user-details-manager/index.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isCognitoAdmin } = require('../lambda/shared/authz');

const attrs = (o: Record<string, string>) => Object.entries(o).map(([Name, Value]) => ({ Name, Value }));
const IDENTITIES = '[{"providerName":"Okta","providerType":"SAML"}]';

// Username -> { attributes, user pool groups }
const USERS: Record<string, { attributes: Record<string, string>; poolGroups: string[] }> = {
  // Native user who wrote the custom attributes themselves: not an administrator.
  '11111111-1111-4111-8111-111111111111': {
    attributes: { email: 'self-written@example.invalid', 'custom:isAdmin': 'true', 'custom:groups': 'MRM-Admins' },
    poolGroups: [],
  },
  // Native user in the admin group in the user pool.
  '22222222-2222-4222-8222-222222222222': {
    attributes: { email: 'pool-admin@example.invalid' },
    poolGroups: ['MRM-Admins'],
  },
  // Federated user whose IdP maps them to the admin group.
  'Okta_idp-admin@example.invalid': {
    attributes: { email: 'idp-admin@example.invalid', identities: IDENTITIES, 'custom:groups': '["MRM-Admins"]' },
    poolGroups: [],
  },
  // Federated user with other groups and custom:isAdmin set.
  'Okta_idp-user@example.invalid': {
    attributes: { email: 'idp-user@example.invalid', identities: IDENTITIES, 'custom:groups': 'Editors', 'custom:isAdmin': 'true' },
    poolGroups: [],
  },
};

const PARAMS: Record<string, string> = {
  '/MediaResourceManager/Auth/UseCognitoAuth': 'true',
  '/MediaResourceManager/Auth/UserPoolId': 'us-east-1_EXAMPLE',
  '/MediaResourceManager/Auth/AdminGroupName': 'MRM-Admins',
};

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockImplementation(async (cmd: any) => {
    switch (cmd.command) {
      case 'GetParameterCommand':
        if (PARAMS[cmd.input.Name] === undefined) throw Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
        return { Parameter: { Value: PARAMS[cmd.input.Name] } };
      case 'ListUsersCommand':
        return { Users: Object.entries(USERS).map(([Username, u]) => ({ Username, Enabled: true, Attributes: attrs(u.attributes) })) };
      case 'AdminGetUserCommand': {
        const u = USERS[cmd.input.Username];
        if (!u) throw Object.assign(new Error('not found'), { name: 'UserNotFoundException' });
        return { Username: cmd.input.Username, Enabled: true, UserAttributes: attrs(u.attributes) };
      }
      case 'AdminListGroupsForUserCommand':
        return { Groups: (USERS[cmd.input.Username]?.poolGroups || []).map(GroupName => ({ GroupName })) };
      case 'ScanCommand':
      case 'QueryCommand':
        return { Items: [] };
      default:
        return {};
    }
  });
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

const adminContext = { requestId: 'req-test', authorizer: { userId: 'pool-admin@example.invalid', username: 'pool-admin@example.invalid', isAdmin: 'true' } };

const EXPECTED: Record<string, boolean> = {
  '11111111-1111-4111-8111-111111111111': false,
  '22222222-2222-4222-8222-222222222222': true,
  'Okta_idp-admin@example.invalid': true,
  'Okta_idp-user@example.invalid': false,
};

describe('Users list: administrator from Cognito groups', () => {
  it('marks only pool admin group members and federated users mapped to it as administrators', async () => {
    const res = await userGroupManager.handler({ httpMethod: 'GET', path: '/users', requestContext: adminContext });
    expect(res.statusCode).toBe(200);
    const users: any[] = JSON.parse(res.body);
    const byEmail = new Map(users.map(u => [u.email, u]));
    for (const [username, isAdmin] of Object.entries(EXPECTED)) {
      const user = byEmail.get(USERS[username].attributes.email);
      expect({ username, isAdmin: user?.isAdmin, role: user?.role })
        .toEqual({ username, isAdmin, role: isAdmin ? 'Administrator' : 'User' });
    }
  });
});

describe('User details: administrator from Cognito groups', () => {
  it.each(Object.entries(EXPECTED))('%s isAdmin is %s', async (username, isAdmin) => {
    const res = await userDetailsManager.handler({
      httpMethod: 'GET', path: `/users/${username}`, requestContext: adminContext,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).user.isAdmin).toBe(isAdmin);
  });

  it('shows a user as not an administrator when their groups cannot be read', async () => {
    const base = mockSend.getMockImplementation()!;
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd.command === 'AdminListGroupsForUserCommand') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      return base(cmd);
    });
    const res = await userDetailsManager.handler({
      httpMethod: 'GET', path: '/users/22222222-2222-4222-8222-222222222222', requestContext: adminContext,
    });
    expect(JSON.parse(res.body).user.isAdmin).toBe(false);
  });
});

describe('isCognitoAdmin', () => {
  it('takes a comma-separated admin group setting and ignores case', () => {
    expect(isCognitoAdmin({}, ['mrm-admins'], 'Other,MRM-Admins')).toBe(true);
    expect(isCognitoAdmin({}, ['Editors'], 'Other,MRM-Admins')).toBe(false);
  });

  it('reads a federated user\'s custom:groups as a JSON array or a comma-separated list', () => {
    expect(isCognitoAdmin({ identities: IDENTITIES, 'custom:groups': '[Editors,MRM-Admins]' }, [], 'MRM-Admins')).toBe(true);
    expect(isCognitoAdmin({ identities: IDENTITIES, 'custom:groups': '["Editors"]' }, [], 'MRM-Admins')).toBe(false);
  });

  it('ignores custom:isAdmin and a native user\'s custom:groups', () => {
    expect(isCognitoAdmin({ 'custom:isAdmin': 'true', 'custom:groups': 'MRM-Admins' }, [], 'MRM-Admins')).toBe(false);
  });
});
