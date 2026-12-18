# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for the pending logon script request in lambda/start-instance
(run by test/start-instance-pending-logon-script.test.ts).

A regional hub workstation with smbScriptPending asks the SMB mount manager
for its current logon script when it starts; in the primary Region
ec2-state-handler does that. Every AWS call is stubbed.
"""

import contextlib
import importlib.util
import io
import json
import os
import sys
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))

# start-instance imports boto3 at module load; the tests stub it.
sys.modules.setdefault('boto3', types.ModuleType('boto3'))
SPEC = importlib.util.spec_from_file_location(
    'start_instance_pending',
    os.path.join(HERE, '..', '..', 'lambda', 'start-instance', 'index.py'),
)
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)

INSTANCE = 'i-0123456789abcdef0'
ENV = {'WORKSTATION_TABLE_NAME': 'mrm-workstations', 'AWS_REGION': 'us-east-1',
       'SMB_MOUNT_MANAGER_FUNCTION': 'mrm-fsx-mount-manager'}


class FakeTable:
    def __init__(self, item):
        self.item = item
        self.updates = []

    def get_item(self, Key):
        return {'Item': self.item}

    def update_item(self, **kwargs):
        self.updates.append(kwargs)


def run_handler(item, env=ENV, start_error=None, invoke_error=None):
    table = FakeTable(item)
    resource = mock.Mock()
    resource.Table.return_value = table
    ec2 = mock.Mock()
    if start_error:
        ec2.start_instances.side_effect = start_error
    lam = mock.Mock()
    if invoke_error:
        lam.invoke.side_effect = invoke_error
    clients = {'ec2': ec2, 'lambda': lam}
    boto3 = mock.Mock()
    boto3.resource.return_value = resource
    boto3.client.side_effect = lambda name, **kwargs: clients[name]
    with mock.patch.object(mod, 'boto3', boto3), mock.patch.dict(os.environ, env, clear=True), \
            contextlib.redirect_stdout(io.StringIO()):
        result = mod.handler({'instanceId': INSTANCE}, None)
    return result, ec2, lam


class PendingLogonScriptTest(unittest.TestCase):
    def test_a_hub_workstation_with_a_pending_script_requests_it_at_start(self):
        result, ec2, lam = run_handler({'instanceId': INSTANCE, 'platform': 'windows', 'region': 'us-west-2',
                                        'smbScriptPending': True})
        self.assertTrue(result['instanceStarted'])
        ec2.start_instances.assert_called_once_with(InstanceIds=[INSTANCE])
        lam.invoke.assert_called_once()
        kwargs = lam.invoke.call_args.kwargs
        self.assertEqual(kwargs['FunctionName'], 'mrm-fsx-mount-manager')
        self.assertEqual(kwargs['InvocationType'], 'Event')
        self.assertEqual(json.loads(kwargs['Payload']), {'action': 'refreshPending', 'instanceId': INSTANCE})

    def test_a_primary_region_workstation_is_left_to_the_state_handler(self):
        for item in ({'region': 'us-east-1', 'smbScriptPending': True}, {'smbScriptPending': True}):
            result, _, lam = run_handler({'instanceId': INSTANCE, 'platform': 'windows', **item})
            self.assertTrue(result['instanceStarted'])
            lam.invoke.assert_not_called()

    def test_nothing_pending_requests_nothing(self):
        for pending in (None, False):
            item = {'instanceId': INSTANCE, 'platform': 'windows', 'region': 'us-west-2'}
            if pending is not None:
                item['smbScriptPending'] = pending
            _, _, lam = run_handler(item)
            lam.invoke.assert_not_called()

    def test_without_the_function_setting_nothing_is_requested(self):
        env = {k: v for k, v in ENV.items() if k != 'SMB_MOUNT_MANAGER_FUNCTION'}
        _, _, lam = run_handler({'instanceId': INSTANCE, 'region': 'us-west-2', 'smbScriptPending': True}, env=env)
        lam.invoke.assert_not_called()

    def test_a_failed_start_requests_nothing(self):
        result, _, lam = run_handler({'instanceId': INSTANCE, 'region': 'us-west-2', 'smbScriptPending': True},
                                     start_error=RuntimeError('IncorrectInstanceState'))
        self.assertFalse(result['instanceStarted'])
        lam.invoke.assert_not_called()

    def test_a_failed_request_does_not_fail_the_start(self):
        result, _, lam = run_handler({'instanceId': INSTANCE, 'region': 'us-west-2', 'smbScriptPending': True},
                                     invoke_error=RuntimeError('TooManyRequestsException'))
        self.assertTrue(result['instanceStarted'])
        lam.invoke.assert_called_once()


if __name__ == '__main__':
    unittest.main()
