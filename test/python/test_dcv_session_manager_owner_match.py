# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for the owner checks of create-session and
get-session-connections in lambda/dcv-session-manager, run by
test/dcv-session-manager.test.ts.

The workstation's whole assignee id must match the caller, ignoring case. A
federated Identity Center sign-in also matches the bare email the Identity
Center sync assigns. For a non-admin, the session owner is the workstation's
default OS user and the session name comes from the caller's identity,
whatever the request says, also when the request goes on to a hub.
"""

import importlib.util
import io
import json
import os
import sys
import types
import unittest
from unittest import mock

# The Lambda imports boto3 at module load; these tests stub every AWS call.
sys.modules.setdefault('boto3', types.ModuleType('boto3'))

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    'dcv_session_manager_owner_match',
    os.path.join(HERE, '..', '..', 'lambda', 'dcv-session-manager', 'index.py'),
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

SERVER_ID = 'i-1234567890abcdef0'
SERVER = {'Id': 'srv-1', 'Availability': 'AVAILABLE', 'ConsoleSessionCount': 1,
          'Host': {'Aws': {'EC2InstanceId': SERVER_ID}}}


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeBroker:
    """Answers the Session Manager URLs the handler calls and records them."""

    def __init__(self, sessions=()):
        self.sessions = list(sessions)
        self.calls = []

    def urlopen(self, request, *args, **kwargs):
        url = request.full_url if hasattr(request, 'full_url') else request
        api = url.split(':8443/', 1)[1].split('?')[0]
        data = request.data.decode() if getattr(request, 'data', None) else None
        self.calls.append((api, json.loads(data) if data else None))
        if api.startswith('oauth2/token'):
            return FakeResponse(json.dumps({'access_token': 'tok'}).encode())
        if api == 'describeServers':
            return FakeResponse(json.dumps({'Servers': [SERVER]}).encode())
        if api == 'describeSessions':
            return FakeResponse(json.dumps({'Sessions': self.sessions}).encode())
        if api == 'createSessions':
            return FakeResponse(json.dumps({'SuccessfulList': [{'Id': 'new-session'}]}).encode())
        if api.startswith('sessionConnectionData/'):
            return FakeResponse(json.dumps({'ConnectionToken': 'conn-token'}).encode())
        raise AssertionError(f'unexpected call {api}')

    def apis(self):
        return [api for api, _ in self.calls]


class FakeAws:
    def __init__(self, assigned, hub_response=None):
        self.assigned = assigned
        self.hub_response = hub_response
        self.invoked = []

    def resource(self, service, region_name=None):
        fake = self

        class Table:
            def __init__(self, name):
                self.name = name

            def get_item(self, Key):
                return {'Item': {'instanceId': SERVER_ID, 'assignedUserId': fake.assigned}}

        return types.SimpleNamespace(Table=Table)

    def client(self, service, region_name=None):
        fake = self
        if service == 'lambda':
            def invoke(FunctionName, InvocationType, Payload):
                fake.invoked.append(json.loads(Payload))
                return {'Payload': io.BytesIO(json.dumps(fake.hub_response).encode())}
            return types.SimpleNamespace(invoke=invoke)

        def get_parameter(Name, WithDecryption=False):
            if Name.endswith('/BrowserGatewayUrl'):
                return {'Parameter': {'Value': 'https://d111111abcdef8.cloudfront.net'}}
            return {'Parameter': {'Value': 'sm.example.com' if Name.endswith('/Endpoint') else 'v'}}
        return types.SimpleNamespace(get_parameter=get_parameter)


def event(username, body, is_admin=False, federated=False, **ctx):
    authorizer = {'username': username, 'isAdmin': 'true' if is_admin else 'false',
                  'federated': 'true' if federated else 'false', **ctx}
    return {'httpMethod': 'POST', 'requestContext': {'authorizer': authorizer}, 'body': json.dumps(body)}


def connect(**extra):
    return {'action': 'create-session', 'serverId': SERVER_ID, 'sessionName': 'Ana Li', 'sessionType': 'console', **extra}


class OwnerMatchTest(unittest.TestCase):
    env = {'AWS_REGION': 'us-east-1', 'WORKSTATION_TABLE_NAME': 'mrm-workstations',
           'AWS_ACCOUNT_ID': '123456789012', 'ACRONYM': 'MRM'}

    def call(self, ev, assigned, broker=None, workstation_region=None, hub_response=None):
        mod._dynamodb_tables.clear()
        broker = broker or FakeBroker()
        fake = FakeAws(assigned, hub_response)
        patches = [
            mock.patch.object(mod, 'boto3', fake),
            mock.patch.object(mod, 'safe_urlopen', broker.urlopen),
            mock.patch.object(mod, 'get_workstation_region', return_value=workstation_region),
            mock.patch.object(mod, 'get_default_session_owner', return_value=('Administrator', None)),
            mock.patch.object(mod, 'native_client_transport_for', return_value='quic'),
            mock.patch.dict(os.environ, self.env, clear=True),
            mock.patch('builtins.print'),
        ]
        for p in patches:
            p.start()
        try:
            return mod.lambda_handler(ev, None), broker, fake
        finally:
            for p in reversed(patches):
                p.stop()

    def test_ids_with_the_same_local_part_are_refused_before_any_broker_call(self):
        for assigned in ('jdoe', 'jdoe@studio.example', 'IdentityCenter_jdoe@corp.example',
                         'Okta_jdoe@corp.example', 'JDOE@corp.example'):
            for action in ('create-session', 'get-session-connections'):
                body = connect() if action == 'create-session' else {
                    'action': action, 'serverId': SERVER_ID, 'dcvSessionId': 'abc'}
                response, broker, _ = self.call(event('jdoe@other.example', body), assigned)
                self.assertEqual(response['statusCode'], 403, (assigned, action))
                self.assertEqual(broker.calls, [], (assigned, action))

    def test_prefix_is_not_cut_from_the_caller(self):
        response, _, _ = self.call(event('a_jdoe@corp.example', connect()), 'jdoe@corp.example')
        self.assertEqual(response['statusCode'], 403)

    def test_identity_center_alias_needs_a_federated_token(self):
        caller = 'IdentityCenter_jdoe@corp.example'
        response, _, _ = self.call(event(caller, connect()), 'jdoe@corp.example')
        self.assertEqual(response['statusCode'], 403)
        response, _, _ = self.call(event(caller, connect(), federated=True), 'jdoe@corp.example')
        self.assertEqual(response['statusCode'], 200)

    def test_other_idp_prefixes_are_not_stripped(self):
        response, _, _ = self.call(event('Okta_jdoe@corp.example', connect(), federated=True), 'jdoe@corp.example')
        self.assertEqual(response['statusCode'], 403)

    def test_assignee_connects_ignoring_case(self):
        response, _, _ = self.call(event('JDoe@Studio.example', connect()), 'jdoe@studio.example')
        self.assertEqual(response['statusCode'], 200)
        response, _, _ = self.call(event('jdoe', connect()), 'jdoe')
        self.assertEqual(response['statusCode'], 200)

    def test_non_admin_gets_the_default_owner_and_their_own_session_name(self):
        ev = event('jdoe@studio.example', connect(owner='../other-session/ubuntu', sessionName='Someone Else'),
                   firstName='Jo', lastName='Doe')
        response, broker, _ = self.call(ev, 'jdoe@studio.example')
        self.assertEqual(response['statusCode'], 200)
        created = [data for api, data in broker.calls if api == 'createSessions']
        self.assertEqual(created[0][0]['Owner'], 'Administrator')
        self.assertEqual(created[0][0]['Name'], 'Jo Doe')
        self.assertIn('sessionConnectionData/new-session/Administrator', broker.apis())

    def test_session_name_falls_back_to_the_email_local_part(self):
        ev = event('jdoe@studio.example', connect(sessionName='Someone Else'), email='jdoe@studio.example')
        _, broker, _ = self.call(ev, 'jdoe@studio.example')
        created = [data for api, data in broker.calls if api == 'createSessions']
        self.assertEqual(created[0][0]['Name'], 'jdoe')

    def test_admin_owner_is_url_encoded(self):
        ev = event('admin@studio.example', connect(owner='../x/ubuntu'), is_admin=True)
        response, broker, _ = self.call(ev, 'someone@studio.example')
        self.assertEqual(response['statusCode'], 200)
        created = [data for api, data in broker.calls if api == 'createSessions']
        self.assertEqual(created[0][0]['Owner'], '../x/ubuntu')
        self.assertIn('sessionConnectionData/new-session/..%2Fx%2Fubuntu', broker.apis())

    def test_hub_request_carries_the_forced_owner_and_name(self):
        hub = {'statusCode': 200, 'headers': {}, 'body': json.dumps({'connectionToken': 't'})}
        ev = event('jdoe@studio.example', connect(owner='root', sessionName='Someone Else', sessionId='x'),
                   firstName='Jo', lastName='Doe')
        response, broker, fake = self.call(ev, 'jdoe@studio.example', workstation_region='us-west-2',
                                           hub_response=hub)
        self.assertEqual(response['statusCode'], 200)
        self.assertEqual(broker.calls, [])
        self.assertEqual(len(fake.invoked), 1)
        forwarded = json.loads(fake.invoked[0]['body'])
        self.assertNotIn('owner', forwarded)
        self.assertNotIn('sessionId', forwarded)
        self.assertEqual(forwarded['sessionName'], 'Jo Doe')


class HelperTest(unittest.TestCase):
    def test_is_assignee(self):
        self.assertTrue(mod.is_assignee('jdoe@studio.example', 'JDOE@studio.example', False))
        self.assertFalse(mod.is_assignee('jdoe@studio.example', 'jdoe@other.example', False))
        self.assertFalse(mod.is_assignee('jdoe', 'jdoe@other.example', False))
        self.assertTrue(mod.is_assignee('jdoe@corp.example', 'IdentityCenter_jdoe@corp.example', True))
        self.assertFalse(mod.is_assignee('jdoe@corp.example', 'IdentityCenter_jdoe@corp.example', False))
        self.assertFalse(mod.is_assignee('', 'IdentityCenter_', True))
        self.assertFalse(mod.is_assignee(None, 'jdoe', False))
        self.assertFalse(mod.is_assignee('jdoe', None, False))

    def test_session_name_for(self):
        self.assertEqual(mod.session_name_for({'firstName': 'Ana', 'lastName': 'Li'}), 'Ana Li')
        self.assertEqual(mod.session_name_for({'firstName': 'Ana'}), 'Ana')
        self.assertEqual(mod.session_name_for({'email': 'ana@studio.example'}), 'ana')
        self.assertEqual(mod.session_name_for({}), 'User')


if __name__ == '__main__':
    unittest.main()
