# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for the app client update in lambda/cors-updater/index.py
(run by test/user-pool-client-write-attributes.test.ts).

UpdateUserPoolClient replaces every client setting. The update keeps the
client's current settings and sets WriteAttributes to the attributes users may
change themselves; every Cognito call is stubbed.
"""

import contextlib
import importlib.util
import io
import os
import sys
import types
import unittest
from unittest import mock

# The function imports boto3 and urllib3 at module load.
sys.modules.setdefault('boto3', types.ModuleType('boto3'))
sys.modules.setdefault('urllib3', types.ModuleType('urllib3'))

HERE = os.path.dirname(os.path.abspath(__file__))
SOURCE = os.path.join(HERE, '..', '..', 'lambda', 'cors-updater', 'index.py')
SPEC = importlib.util.spec_from_file_location('cors_updater', SOURCE)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

ALLOW_LIST = ['email', 'family_name', 'given_name']

CURRENT_CLIENT = {
    'UserPoolId': 'us-east-1_EXAMPLE',
    'ClientId': 'exampleclientid',
    'ClientName': 'AuthUserPoolClient-example',
    'ClientSecret': 'not-a-real-secret',
    'CreationDate': '2026-01-01T00:00:00Z',
    'LastModifiedDate': '2026-01-02T00:00:00Z',
    'RefreshTokenValidity': 720,
    'AccessTokenValidity': 60,
    'IdTokenValidity': 60,
    'TokenValidityUnits': {'AccessToken': 'minutes', 'IdToken': 'minutes', 'RefreshToken': 'minutes'},
    'ExplicitAuthFlows': ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
    'EnableTokenRevocation': True,
    'PreventUserExistenceErrors': 'ENABLED',
    'AuthSessionValidity': 3,
    'CallbackURLs': ['https://old.example.invalid'],
}


def run_update(client, env=None):
    ssm = mock.Mock()
    ssm.get_parameter.side_effect = lambda Name: {'Parameter': {'Value': 'us-east-1_EXAMPLE' if Name.endswith('UserPoolId') else 'exampleclientid'}}
    cognito = mock.Mock()
    cognito.describe_user_pool_client.return_value = {'UserPoolClient': dict(client)}
    cognito.list_identity_providers.return_value = {'Providers': [{'ProviderName': 'Okta'}]}
    clients = {'ssm': ssm, 'cognito-idp': cognito}
    with mock.patch.object(mod, 'boto3', create=True) as boto3, \
            mock.patch.dict(os.environ, env or {}, clear=False), \
            contextlib.redirect_stdout(io.StringIO()):
        if env is None:
            os.environ.pop('ENFORCED_WRITE_ATTRIBUTES', None)
        boto3.client.side_effect = lambda name: clients[name]
        ok = mod.update_cognito_callback_urls('https://app.example.invalid/', 'MediaResourceManager')
    return ok, cognito


class CorsUpdaterClientUpdateTest(unittest.TestCase):
    def test_write_attributes_are_set_to_the_allow_list(self):
        ok, cognito = run_update(CURRENT_CLIENT, {'ENFORCED_WRITE_ATTRIBUTES': 'email,family_name,given_name'})
        self.assertTrue(ok)
        kwargs = cognito.update_user_pool_client.call_args.kwargs
        self.assertEqual(kwargs['WriteAttributes'], ALLOW_LIST)

    def test_write_attributes_default_to_the_allow_list_without_the_env_var(self):
        ok, cognito = run_update(CURRENT_CLIENT)
        self.assertTrue(ok)
        self.assertEqual(cognito.update_user_pool_client.call_args.kwargs['WriteAttributes'], ALLOW_LIST)

    def test_a_client_with_all_attributes_writable_gets_the_allow_list(self):
        client = dict(CURRENT_CLIENT, WriteAttributes=['email', 'custom:isAdmin', 'custom:groups', 'custom:department'])
        _, cognito = run_update(client, {'ENFORCED_WRITE_ATTRIBUTES': 'email,family_name,given_name'})
        self.assertEqual(cognito.update_user_pool_client.call_args.kwargs['WriteAttributes'], ALLOW_LIST)

    def test_current_settings_are_carried_through(self):
        client = dict(CURRENT_CLIENT, ReadAttributes=['email', 'custom:department'])
        _, cognito = run_update(client)
        kwargs = cognito.update_user_pool_client.call_args.kwargs
        for field in ('ClientName', 'RefreshTokenValidity', 'AccessTokenValidity', 'IdTokenValidity',
                      'TokenValidityUnits', 'ExplicitAuthFlows', 'EnableTokenRevocation',
                      'PreventUserExistenceErrors', 'AuthSessionValidity', 'ReadAttributes'):
            self.assertEqual(kwargs[field], client[field], field)
        for field in ('ClientSecret', 'CreationDate', 'LastModifiedDate'):
            self.assertNotIn(field, kwargs)

    def test_urls_providers_and_oauth_settings_are_set(self):
        _, cognito = run_update(CURRENT_CLIENT)
        kwargs = cognito.update_user_pool_client.call_args.kwargs
        self.assertEqual(kwargs['UserPoolId'], 'us-east-1_EXAMPLE')
        self.assertEqual(kwargs['ClientId'], 'exampleclientid')
        urls = ['https://app.example.invalid', 'https://app.example.invalid/', 'http://localhost:3000', 'http://localhost:3000/']
        self.assertEqual(kwargs['CallbackURLs'], urls)
        self.assertEqual(kwargs['LogoutURLs'], urls)
        self.assertEqual(kwargs['SupportedIdentityProviders'], ['COGNITO', 'Okta'])
        self.assertEqual(kwargs['AllowedOAuthFlows'], ['code'])
        self.assertEqual(kwargs['AllowedOAuthScopes'], ['email', 'openid', 'profile'])
        self.assertIs(kwargs['AllowedOAuthFlowsUserPoolClient'], True)

    def test_explicit_auth_flows_default_when_the_client_has_none(self):
        client = {k: v for k, v in CURRENT_CLIENT.items() if k != 'ExplicitAuthFlows'}
        _, cognito = run_update(client)
        self.assertEqual(cognito.update_user_pool_client.call_args.kwargs['ExplicitAuthFlows'],
                         mod.DEFAULT_EXPLICIT_AUTH_FLOWS)


if __name__ == '__main__':
    unittest.main()
