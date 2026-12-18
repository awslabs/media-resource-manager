# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""Unit tests for agents/install-script-agent-python (run by test/task-token-logging.test.ts).

The Step Functions task token of a script generation stays in the entrypoint:
it is not in the prompt sent to the model, not an argument of the callback
tool, and not in a log line. The callback tool uses the token the entrypoint
stored for the current invocation.
"""

import importlib.util
import inspect
import json
import logging
import os
import sys
import types
import unittest
from unittest import mock

TOKEN = 'AQCEAAAAKgAAAAMAAAAAAAAAAexampletasktoken0123456789abcdefTOKEN'


def _stub_modules():
    """The agent imports boto3, Strands and the AgentCore runtime at module load."""
    boto3 = types.ModuleType('boto3')
    boto3.client = lambda *a, **k: mock.MagicMock()
    boto3.resource = lambda *a, **k: mock.MagicMock()
    botocore = types.ModuleType('botocore')
    botocore_exceptions = types.ModuleType('botocore.exceptions')
    botocore_exceptions.ClientError = type('ClientError', (Exception,), {})
    botocore.exceptions = botocore_exceptions

    runtime = types.ModuleType('bedrock_agentcore.runtime')

    class App:
        def entrypoint(self, fn):
            return fn

        def ping(self, fn):
            return fn

        def add_async_task(self, *a, **k):
            return 1

        def complete_async_task(self, *a, **k):
            return True

        def run(self):
            pass

    runtime.BedrockAgentCoreApp = App
    agentcore = types.ModuleType('bedrock_agentcore')
    agentcore.runtime = runtime

    strands = types.ModuleType('strands')

    class Agent:
        def __init__(self, **kwargs):
            self.kwargs = kwargs

        def __call__(self, prompt):
            raise AssertionError('replaced in tests')

    strands.Agent = Agent
    strands.tool = lambda fn: fn
    models = types.ModuleType('strands.models')
    models.BedrockModel = lambda **k: object()
    strands.models = models

    for name, module in {
        'boto3': boto3, 'botocore': botocore, 'botocore.exceptions': botocore_exceptions,
        'bedrock_agentcore': agentcore, 'bedrock_agentcore.runtime': runtime,
        'strands': strands, 'strands.models': models,
    }.items():
        sys.modules.setdefault(name, module)


_stub_modules()

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location(
    'install_script_agent',
    os.path.join(HERE, '..', '..', 'agents', 'install-script-agent-python', 'agent.py'),
)
agent_mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent_mod)


class _Capture(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.lines = []

    def emit(self, record):
        self.lines.append(record.getMessage())


class _Response:
    def __init__(self, text):
        self.message = {'content': [{'text': text}]}


class FakeAgent:
    """Records each prompt and, like the model, calls the callback tool."""

    def __init__(self, call_tool=True):
        self.prompts = []
        self.call_tool = call_tool
        self.tool_results = []

    def __call__(self, prompt):
        self.prompts.append(prompt)
        if self.call_tool:
            self.tool_results.append(agent_mod.send_stepfunctions_callback(json.dumps({
                'status': 'success', 'script': 'Write-Host ok', 'verified': False,
            })))
        return _Response('```powershell\nWrite-Host ok\nexit 0\n```')


PAYLOAD = {
    'action': 'generate', 'taskToken': TOKEN, 'executionId': 'exec-1', 'softwareId': 'sw-1',
    'softwareName': '7-Zip', 'platform': 'Windows', 'testAutomatically': False,
}


class TaskTokenTests(unittest.TestCase):
    def setUp(self):
        self.capture = _Capture()
        logging.getLogger().addHandler(self.capture)
        self.sfn = mock.MagicMock()
        self.patches = [
            mock.patch.object(agent_mod, 'stepfunctions', self.sfn),
            mock.patch.object(agent_mod, 'set_execution_id', lambda *_: None),
        ]
        for p in self.patches:
            p.start()
        agent_mod.set_task_token(None)

    def tearDown(self):
        for p in self.patches:
            p.stop()
        logging.getLogger().removeHandler(self.capture)
        agent_mod.set_task_token(None)

    def run_invoke(self, payload, fake):
        with mock.patch.object(agent_mod, 'agent', fake):
            return agent_mod.invoke(dict(payload))

    def test_prompt_and_system_prompt_have_no_task_token(self):
        fake = FakeAgent()
        self.run_invoke(PAYLOAD, fake)
        self.assertEqual(len(fake.prompts), 1)
        self.assertNotIn(TOKEN, fake.prompts[0])
        self.assertIn('send_stepfunctions_callback', fake.prompts[0])
        self.assertNotIn(TOKEN, agent_mod.SYSTEM_PROMPT)

    def test_callback_tool_takes_no_token_argument(self):
        self.assertEqual(list(inspect.signature(agent_mod.send_stepfunctions_callback).parameters), ['result_data'])

    def test_callback_tool_uses_the_invocation_token(self):
        fake = FakeAgent()
        self.run_invoke(PAYLOAD, fake)
        first = self.sfn.send_task_success.call_args_list[0]
        self.assertEqual(first.kwargs['taskToken'], TOKEN)
        self.assertEqual(json.loads(first.kwargs['output'])['status'], 'success')

    def test_no_log_line_has_the_token(self):
        self.sfn.send_task_success.side_effect = [None, Exception('Task already completed')]
        self.run_invoke(PAYLOAD, FakeAgent())
        self.assertTrue(self.capture.lines)
        for line in self.capture.lines:
            self.assertNotIn(TOKEN, line)

    def test_failure_path_logs_no_token(self):
        class Boom:
            def __call__(self, prompt):
                raise RuntimeError('model error')

        result = self.run_invoke(PAYLOAD, Boom())
        self.assertEqual(result['status'], 'error')
        self.assertEqual(self.sfn.send_task_failure.call_args.kwargs['taskToken'], TOKEN)
        for line in self.capture.lines:
            self.assertNotIn(TOKEN, line)

    def test_later_invocation_without_token_does_not_reuse_it(self):
        self.run_invoke(PAYLOAD, FakeAgent())
        self.sfn.reset_mock()
        fake = FakeAgent()
        self.run_invoke({**PAYLOAD, 'taskToken': None}, fake)
        self.assertEqual(fake.tool_results, ['No Step Functions callback is expected for this request'])
        self.sfn.send_task_success.assert_not_called()


if __name__ == '__main__':
    unittest.main()
