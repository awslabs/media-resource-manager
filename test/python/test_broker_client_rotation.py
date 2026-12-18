# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for lambda/broker-client-rotation (run by test/broker-client-rotation.test.ts).

A rotation registers a new broker API client, checks that it gets a token, and
only then unregisters the old clients. The new password must never reach the
Run Command output or the function's result.
"""

import importlib.util
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unittest
from unittest import mock

# The Lambda imports boto3 at module load; these tests stub every AWS call.
sys.modules.setdefault('boto3', types.ModuleType('boto3'))

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    'broker_client_rotation',
    os.path.join(HERE, '..', '..', 'lambda', 'broker-client-rotation', 'index.py'),
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

PREFIX = '/MediaResourceManager/DCV/SessionManager'
OLD_A = '11111111-aaaa-4aaa-8aaa-111111111111'
OLD_B = '22222222-bbbb-4bbb-8bbb-222222222222'
OLD_INACTIVE = '33333333-cccc-4ccc-8ccc-333333333333'
NEW_ID = '44444444-dddd-4ddd-8ddd-444444444444'
NEW_NAME = 'client-ip-10-0-0-1.ec2.internal-1797500000-rotated'
NEW_CLIENT_VALUE = 'NewClientValue1234567890'

CLIENTS_OUTPUT = 'Api clients\n' + json.dumps([
    {'name': 'client-a', 'id': OLD_A, 'active': True},
    {'name': 'client-b', 'id': OLD_B, 'active': True},
    {'name': 'client-c', 'id': OLD_INACTIVE, 'active': False},
], indent=1)


def register_output(code_line):
    return f'MRM_CLIENTS_BEGIN\n{CLIENTS_OUTPUT}\nMRM_CLIENTS_END\n{code_line}\n'


class NotFound(Exception):
    pass


NotFound.__name__ = 'ParameterNotFound'


class InvalidInstance(Exception):
    pass


InvalidInstance.__name__ = 'InvalidInstanceId'


class FakeSsm:
    def __init__(self, outputs, params=None, store_on_register=True):
        self.params = dict(params if params is not None else {
            f'{PREFIX}/ClientId': OLD_A, f'{PREFIX}/ClientPassword': 'old', f'{PREFIX}/Endpoint': 'nlb.example.internal',
        })
        self.outputs = list(outputs)
        self.sent = []
        self.store_on_register = store_on_register
        self.send_error = None

    def get_parameter(self, Name, WithDecryption=False):
        if Name not in self.params:
            raise NotFound(Name)
        return {'Parameter': {'Value': self.params[Name]}}

    def put_parameter(self, Name, Value, **kwargs):
        self.params[Name] = Value

    def send_command(self, **kwargs):
        if self.send_error:
            raise self.send_error
        self.sent.append(kwargs)
        script = kwargs['Parameters']['commands'][0]
        if 'register-api-client' in script and self.store_on_register:
            # What the broker script does when it succeeds.
            self.params[f'{PREFIX}/ClientId'] = NEW_ID
            self.params[f'{PREFIX}/ClientPassword'] = NEW_CLIENT_VALUE
        return {'Command': {'CommandId': f'cmd-{len(self.sent)}'}}

    def get_command_invocation(self, CommandId, InstanceId):
        status, output = self.outputs.pop(0)
        return {'Status': status, 'StandardOutputContent': output}


class FakeAutoscaling:
    def __init__(self, instances):
        self.instances = instances

    def describe_auto_scaling_groups(self, AutoScalingGroupNames):
        return {'AutoScalingGroups': [{'Instances': self.instances}]}


def in_service(instance_id='i-0broker'):
    return {'InstanceId': instance_id, 'LifecycleState': 'InService', 'HealthStatus': 'Healthy'}


def rotation(ssm, instances=None, token_error=None):
    tokens = []

    def fetch(endpoint, client_id, password):
        tokens.append((endpoint, client_id, password))
        if token_error:
            raise token_error

    rot = mod.Rotation('us-east-1', ssm, FakeAutoscaling([in_service()] if instances is None else instances),
                       'mrm-broker-asg', token_fetcher=fetch, sleep=lambda s: None)
    return rot, tokens


def unregister_scripts(ssm):
    return [c['Parameters']['commands'][0] for c in ssm.sent if 'unregister-api-client --client-id' in c['Parameters']['commands'][0]
            and 'register-api-client --client-name' not in c['Parameters']['commands'][0]]


class RotateTest(unittest.TestCase):
    def setUp(self):
        os.environ['PASCAL_CASE_NAME'] = 'MediaResourceManager'

    def test_rotates_then_unregisters_only_the_other_active_clients(self):
        after = 'Api clients\n' + json.dumps([
            {'name': 'a', 'id': OLD_A, 'active': False}, {'name': 'b', 'id': OLD_B, 'active': False},
            {'name': 'c', 'id': OLD_INACTIVE, 'active': False}, {'name': 'n', 'id': NEW_ID, 'active': True}])
        ssm = FakeSsm([
            ('Success', register_output(f'MRM_RESULT=STORED {NEW_ID} {NEW_NAME}')),
            ('Success', f'MRM_UNREGISTERED {OLD_A}\nMRM_UNREGISTERED {OLD_B}\nMRM_CLIENTS_BEGIN\n{after}\nMRM_CLIENTS_END\n'),
        ])
        rot, tokens = rotation(ssm)
        result = rot.rotate()
        self.assertEqual(result['status'], 'rotated')
        self.assertEqual(result['clientId'], NEW_ID)
        self.assertEqual(result['clientName'], NEW_NAME)
        self.assertEqual(result['unregistered'], [OLD_A, OLD_B])
        # The token check used the stored client through the broker endpoint.
        self.assertEqual(tokens, [('nlb.example.internal', NEW_ID, NEW_CLIENT_VALUE)])
        scripts = unregister_scripts(ssm)
        self.assertEqual(len(scripts), 1)
        self.assertIn(OLD_A, scripts[0])
        self.assertIn(OLD_B, scripts[0])
        self.assertNotIn(OLD_INACTIVE, scripts[0])
        self.assertNotIn(NEW_ID, scripts[0].split('MRM_CLIENTS_BEGIN')[0])
        self.assertNotIn(NEW_CLIENT_VALUE, json.dumps(result))
        for call in ssm.sent:
            self.assertEqual(call['DocumentName'], 'AWS-RunShellScript')
            self.assertEqual(call['InstanceIds'], ['i-0broker'])
            self.assertNotIn(NEW_CLIENT_VALUE, json.dumps(call))

    def test_failed_token_check_keeps_the_old_clients(self):
        ssm = FakeSsm([('Success', register_output(f'MRM_RESULT=STORED {NEW_ID} {NEW_NAME}'))])
        rot, tokens = rotation(ssm, token_error=RuntimeError('HTTP Error 401'))
        result = rot.rotate()
        self.assertEqual(result['status'], 'failed')
        self.assertIn('Old clients are kept', result['message'])
        self.assertEqual(len(tokens), 3)
        self.assertEqual(unregister_scripts(ssm), [])
        self.assertEqual(len(ssm.sent), 1)

    def test_client_id_changed_by_someone_else_keeps_the_old_clients(self):
        ssm = FakeSsm([('Success', register_output(f'MRM_RESULT=STORED {NEW_ID} {NEW_NAME}'))], store_on_register=False)
        rot, tokens = rotation(ssm)
        result = rot.rotate()
        self.assertEqual(result['status'], 'failed')
        self.assertIn('changed during the rotation', result['message'])
        self.assertEqual(tokens, [])
        self.assertEqual(len(ssm.sent), 1)

    def test_register_failure_on_the_broker_sends_no_unregister(self):
        for line in ('MRM_RESULT=LOCAL_TOKEN_FAILED 401', 'MRM_RESULT=REGISTER_FAILED', 'MRM_RESULT=STORE_FAILED'):
            ssm = FakeSsm([('Failed', register_output(line))], store_on_register=False)
            rot, tokens = rotation(ssm)
            result = rot.rotate()
            self.assertEqual(result['status'], 'failed', line)
            self.assertIn('old clients are kept', result['message'])
            self.assertEqual(len(ssm.sent), 1)
            self.assertEqual(tokens, [])

    def test_skips_while_broker_setup_runs_or_the_broker_is_stopped(self):
        for line, text in (('MRM_RESULT=SETUP_PENDING', 'setup is still running'), ('MRM_RESULT=BROKER_STOPPED', 'not running')):
            ssm = FakeSsm([('Success', line + '\n')], store_on_register=False)
            result = rotation(ssm)[0].rotate()
            self.assertEqual(result['status'], 'skipped')
            self.assertIn(text, result['message'])

    def test_skips_without_exactly_one_broker_in_service(self):
        for instances, text in (([], 'No broker'), ([in_service('i-0a'), in_service('i-0b')], '2 brokers')):
            ssm = FakeSsm([])
            result = rotation(ssm, instances=instances)[0].rotate()
            self.assertEqual(result['status'], 'skipped')
            self.assertIn(text, result['message'])
            self.assertEqual(ssm.sent, [])

    def test_skips_when_no_client_was_stored_yet(self):
        ssm = FakeSsm([], params={})
        result = rotation(ssm)[0].rotate()
        self.assertEqual(result['status'], 'skipped')
        self.assertEqual(ssm.sent, [])

    def test_skips_when_the_broker_is_not_a_managed_node(self):
        ssm = FakeSsm([])
        ssm.send_error = InvalidInstance('instance not managed')
        result = rotation(ssm)[0].rotate()
        self.assertEqual(result['status'], 'skipped')
        self.assertIn('Systems Manager', result['message'])

    def test_old_client_left_active_is_reported(self):
        after = 'Api clients\n' + json.dumps([{'name': 'a', 'id': OLD_A, 'active': True}, {'name': 'b', 'id': OLD_B, 'active': False}])
        ssm = FakeSsm([
            ('Success', register_output(f'MRM_RESULT=STORED {NEW_ID} {NEW_NAME}')),
            ('Success', f'MRM_UNREGISTER_FAILED {OLD_A}\nMRM_UNREGISTERED {OLD_B}\nMRM_CLIENTS_BEGIN\n{after}\nMRM_CLIENTS_END\n'),
        ])
        result = rotation(ssm)[0].rotate()
        self.assertEqual(result['status'], 'rotated')
        self.assertEqual(result['unregistered'], [OLD_B])
        self.assertEqual(result['stillActive'], [OLD_A])


class ScriptTest(unittest.TestCase):
    def setUp(self):
        os.environ['PASCAL_CASE_NAME'] = 'MediaResourceManager'

    def test_parse_clients_reads_the_documented_output(self):
        doc = 'Api clients\n[ {\n"name" : "client-abc",\n"id" : "f855b54b-40d4-4769-b792-b727bEXAMPLE",\n"active" : false\n}, {\n"name" : "client-xyz",\n"id" : "21cfe9cf-61d7-4c53-b1b6-cf248EXAMPLE",\n"active" : true\n}]'
        self.assertEqual(mod.parse_clients(doc), [
            {'id': 'f855b54b-40d4-4769-b792-b727bEXAMPLE', 'name': 'client-abc', 'active': False},
            {'id': '21cfe9cf-61d7-4c53-b1b6-cf248EXAMPLE', 'name': 'client-xyz', 'active': True},
        ])
        self.assertIsNone(mod.parse_clients('ERROR: broker not running'))

    def test_unregister_script_takes_only_client_ids(self):
        with self.assertRaises(ValueError):
            mod.unregister_script([OLD_A, 'x; rm -rf /'])

    def test_register_script_needs_a_region_name(self):
        with self.assertRaises(ValueError):
            mod.register_script("us-east-1'; reboot; '")

    def test_scripts_are_valid_bash(self):
        for script in (mod.register_script('us-west-2'), mod.unregister_script([OLD_A, OLD_B])):
            result = subprocess.run(['bash', '-n'], input=script, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_password_is_used_only_by_the_token_check_and_the_parameter_write(self):
        lines = [l for l in mod.register_script('us-east-1').splitlines()
                 if '$W' in l and 'W=$(' not in l and '-z "$W"' not in l]
        self.assertEqual(len(lines), 2)
        self.assertIn('curl', lines[0])
        self.assertIn('ClientPassword', lines[1])
        for line in mod.register_script('us-east-1').splitlines():
            for part in line.split(';'):
                if 'echo' in part:
                    self.assertNotIn('$W', part)
                    self.assertNotIn('$O', part)

    def run_on_fake_broker(self, curl_code='200'):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        log = os.path.join(tmp, 'calls.log')
        tools = {
            'dcv-session-manager-broker': (
                '#!/bin/bash\necho "broker $*" >> "$LOG"\n'
                'case "$1" in\n'
                f'  describe-api-clients) printf \'%s\\n\' \'{CLIENTS_OUTPUT.replace(chr(10), " ")}\';;\n'
                f'  register-api-client) echo "client-id: {NEW_ID}"; echo "client-password: {NEW_CLIENT_VALUE}";;\n'
                '  unregister-api-client) echo "unregistered.";;\n'
                'esac\n'),
            'systemctl': '#!/bin/bash\nexit 0\n',
            'curl': f'#!/bin/bash\ncat > "$LOG.curlcfg"\nprintf {curl_code}\n',
            'aws': '#!/bin/bash\necho "aws $*" >> "$LOG"\n',
        }
        for name, body in tools.items():
            path = os.path.join(tmp, name)
            with open(path, 'w') as f:
                f.write(body)
            os.chmod(path, stat.S_IRWXU)
        env = {**os.environ, 'PATH': f'{tmp}:{os.environ["PATH"]}', 'LOG': log}
        result = subprocess.run(['bash'], input=mod.register_script('us-east-1'), text=True, capture_output=True, env=env)
        def read(path):
            if not os.path.exists(path):
                return ''
            with open(path) as f:
                return f.read()
        return result, read(log), read(log + '.curlcfg')

    def test_register_script_on_a_fake_broker_prints_only_the_id_and_name(self):
        result, calls, curl_cfg = self.run_on_fake_broker()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(NEW_CLIENT_VALUE, result.stdout)
        self.assertNotIn(NEW_CLIENT_VALUE, result.stderr)
        code, details = mod.parse_register_result(result.stdout)
        self.assertEqual(code, 'STORED')
        self.assertEqual(details[0], NEW_ID)
        self.assertEqual(len(mod.parse_clients(mod._between(result.stdout, 'MRM_CLIENTS_BEGIN', 'MRM_CLIENTS_END'))), 3)
        # The token check got the credentials on stdin.
        self.assertIn(f'{NEW_ID}:{NEW_CLIENT_VALUE}', curl_cfg)
        self.assertIn(f'--name {PREFIX}/ClientPassword --value {NEW_CLIENT_VALUE} --type SecureString', calls)
        self.assertIn(f'--name {PREFIX}/ClientId --value {NEW_ID}', calls)
        self.assertNotIn('unregister-api-client', calls)

    def test_register_script_unregisters_a_client_that_gets_no_token(self):
        result, calls, _ = self.run_on_fake_broker(curl_code='401')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(mod.parse_register_result(result.stdout)[0], 'LOCAL_TOKEN_FAILED')
        self.assertIn(f'broker unregister-api-client --client-id {NEW_ID}', calls)
        self.assertNotIn('put-parameter', calls)
        self.assertNotIn(NEW_CLIENT_VALUE, result.stdout)


class EntryPointTest(unittest.TestCase):
    def setUp(self):
        os.environ['PASCAL_CASE_NAME'] = 'MediaResourceManager'
        os.environ['AWS_REGION'] = 'us-east-1'

    def api_event(self, method, admin):
        return {'httpMethod': method, 'requestContext': {'authorizer': {'isAdmin': 'true' if admin else 'false', 'username': 'u'}}}

    def test_api_is_admin_only(self):
        lambda_client = mock.Mock()
        with mock.patch.object(mod, 'boto3', mock.Mock(client=mock.Mock(return_value=lambda_client))):
            for method in ('GET', 'POST'):
                response = mod.lambda_handler(self.api_event(method, admin=False), None)
                self.assertEqual(response['statusCode'], 403)
        lambda_client.invoke.assert_not_called()

    def test_admin_post_starts_an_asynchronous_rotation(self):
        lambda_client = mock.Mock()
        context = mock.Mock(function_name='mrm-broker-client-rotation')
        with mock.patch.object(mod, 'status_all', return_value=[{'region': 'us-east-1', 'status': 'rotated'}]), \
                mock.patch.object(mod, 'boto3', mock.Mock(client=mock.Mock(return_value=lambda_client))):
            response = mod.lambda_handler(self.api_event('POST', admin=True), context)
        self.assertEqual(response['statusCode'], 202)
        kwargs = lambda_client.invoke.call_args.kwargs
        self.assertEqual(kwargs['InvocationType'], 'Event')
        self.assertEqual(json.loads(kwargs['Payload']), {'action': 'rotate-all', 'trigger': 'console'})

    def test_admin_post_while_running_is_refused(self):
        lambda_client = mock.Mock()
        running = {'region': 'us-east-1', 'status': 'running', 'startedAt': mod.now_iso()}
        with mock.patch.object(mod, 'status_all', return_value=[running]), \
                mock.patch.object(mod, 'boto3', mock.Mock(client=mock.Mock(return_value=lambda_client))):
            response = mod.lambda_handler(self.api_event('POST', admin=True), mock.Mock(function_name='f'))
        self.assertEqual(response['statusCode'], 409)
        lambda_client.invoke.assert_not_called()

    def test_admin_get_returns_each_region(self):
        rows = [{'region': 'us-east-1', 'status': 'rotated', 'clientId': NEW_ID}]
        with mock.patch.object(mod, 'status_all', return_value=rows):
            response = mod.lambda_handler(self.api_event('GET', admin=True), None)
        self.assertEqual(response['statusCode'], 200)
        self.assertEqual(json.loads(response['body']), {'regions': rows})

    def test_hub_custom_resource_always_answers_success(self):
        event = {'RequestType': 'Update', 'ResponseURL': 'https://cfn-response.example/path', 'StackId': 's',
                 'RequestId': 'r', 'LogicalResourceId': 'BrokerClientRotation', 'PhysicalResourceId': 'broker-client-rotation'}
        sent = []
        with mock.patch.dict(os.environ, {'HUB': 'true'}), \
                mock.patch.object(mod, 'rotate_this_region', side_effect=RuntimeError('boom')), \
                mock.patch.object(mod, 'send_cfn_response', side_effect=lambda e, s, d, r='': sent.append((s, d))):
            mod.lambda_handler(event, None)
        self.assertEqual(sent[0][0], 'SUCCESS')
        self.assertEqual(sent[0][1]['Status'], 'failed')

    def test_primary_custom_resource_rotates_on_create_and_update_only(self):
        with mock.patch.object(mod, 'rotate_this_region', return_value={'status': 'rotated', 'message': 'ok'}) as rotate:
            for request in ('Create', 'Update'):
                response = mod.lambda_handler({'RequestType': request}, None)
                self.assertEqual(response['Data'], {'Status': 'rotated', 'Message': 'ok'})
            mod.lambda_handler({'RequestType': 'Delete', 'PhysicalResourceId': 'broker-client-rotation'}, None)
        self.assertEqual(rotate.call_count, 2)
        self.assertEqual(rotate.call_args.args[0], 'deploy')

    def test_a_running_marker_goes_stale(self):
        self.assertTrue(mod.is_running({'status': 'running', 'startedAt': mod.now_iso()}))
        self.assertFalse(mod.is_running({'status': 'running', 'startedAt': '2020-01-01T00:00:00Z'}))
        self.assertFalse(mod.is_running({'status': 'rotated', 'startedAt': mod.now_iso()}))


if __name__ == '__main__':
    unittest.main()
