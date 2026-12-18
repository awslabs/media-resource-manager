// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The Step Functions task token of an install script generation is not
 * written to any log line: lambda/invoke-agentcore-with-token passes it to the
 * agent and logs the payload with the token redacted, and the agent
 * (agents/install-script-agent-python) keeps it out of the model prompt
 * (its Python unit tests).
 */
import { spawnSync } from 'child_process';
import * as path from 'path';

const mockSend = jest.fn();

function mockSdk(): any {
  return new Proxy({}, {
    get: (_t, name: string) => {
      if (name === '__esModule') return false;
      if (name.endsWith('Client')) return jest.fn().mockImplementation(() => ({ send: mockSend }));
      return class { input: any; command = name; constructor(input: any) { this.input = input; } };
    },
  });
}

for (const m of ['@aws-sdk/client-bedrock-agentcore', '@aws-sdk/client-sfn', '@aws-sdk/client-ssm']) {
  jest.doMock(m, () => mockSdk(), { virtual: true });
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const invoke = require('../lambda/invoke-agentcore-with-token/index.js');

const TOKEN = 'AQCEAAAAKgAAAAMAAAAAAAAAAexampletasktoken0123456789abcdefTOKEN';
const EVENT = {
  TaskToken: TOKEN,
  requestData: { executionId: 'exec-1', softwareId: 'sw-1', softwareName: '7-Zip', platform: 'Windows' },
};

let lines: string[];

beforeEach(() => {
  // The handler races the invocation against a 2-second timer; the mocked
  // invocation settles first, and fake timers leave no timer behind.
  jest.useFakeTimers();
  lines = [];
  mockSend.mockReset();
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: any[]) => {
      lines.push(args.map(a => (typeof a === 'string' ? a : a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    });
  }
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('invoke-agentcore-with-token', () => {
  it('passes the token to the agent and logs none', async () => {
    let payload: any;
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd.command === 'GetParameterCommand') return { Parameter: { Value: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/x' } };
      if (cmd.command === 'InvokeAgentRuntimeCommand') {
        payload = JSON.parse(Buffer.from(cmd.input.payload).toString());
        return {};
      }
      return {};
    });
    const res = await invoke.handler(EVENT);
    expect(res.statusCode).toBe(200);
    expect(payload.taskToken).toBe(TOKEN);
    expect(lines.some(l => l.includes('Agent payload'))).toBe(true);
    expect(lines.filter(l => l.includes(TOKEN))).toEqual([]);
  });

  it('logs no token when the invocation fails', async () => {
    mockSend.mockImplementation(async (cmd: any) => {
      if (cmd.command === 'GetParameterCommand') return { Parameter: { Value: 'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/x' } };
      if (cmd.command === 'InvokeAgentRuntimeCommand') throw new Error('AccessDenied');
      return {};
    });
    await expect(invoke.handler(EVENT)).rejects.toThrow('AccessDenied');
    expect(mockSend.mock.calls.some(([c]) => c.command === 'SendTaskFailureCommand' && c.input.taskToken === TOKEN)).toBe(true);
    expect(lines.filter(l => l.includes(TOKEN))).toEqual([]);
  });
});

describe('install script agent', () => {
  it('passes its Python unit tests', () => {
    const result = spawnSync('python3', ['-m', 'unittest', path.join(__dirname, 'python', 'test_install_script_agent_task_token.py')], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      throw new Error(`${result.stdout}\n${result.stderr}`);
    }
    expect(result.stderr).toMatch(/OK/);
  });
});
