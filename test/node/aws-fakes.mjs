// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Stand-ins for the AWS SDK clients and the durable execution SDK that
// lambda/volume-manager/index.mjs imports. aws-fakes-hooks.mjs points every
// one of those packages at this file, so the handler runs with no AWS calls.
//
// Tests drive it through `fake`: set `fake.ec2` to a function that answers
// each EC2 command, and read `fake.calls` and `fake.operations` afterwards.

export const fake = {
  workstation: undefined,
  ec2: async () => ({}),
  calls: [],
  operations: [],
  reset() {
    this.workstation = undefined;
    this.ec2 = async () => ({});
    this.calls = [];
    this.operations = [];
  },
};

function command(name) {
  return class {
    constructor(input) {
      this.commandName = name;
      this.input = input;
    }
  };
}

// @aws-sdk/client-ec2
export const CreateVolumeCommand = command('CreateVolume');
export const AttachVolumeCommand = command('AttachVolume');
export const DetachVolumeCommand = command('DetachVolume');
export const DeleteVolumeCommand = command('DeleteVolume');
export const ModifyVolumeCommand = command('ModifyVolume');
export const DescribeVolumesCommand = command('DescribeVolumes');
export const DescribeInstancesCommand = command('DescribeInstances');

export class EC2Client {
  async send(cmd) {
    fake.calls.push({ name: cmd.commandName, input: cmd.input });
    return fake.ec2(cmd.commandName, cmd.input);
  }
}

// @aws-sdk/client-ssm
export const SendCommandCommand = command('SendCommand');
export const GetCommandInvocationCommand = command('GetCommandInvocation');
export class SSMClient {
  async send() {
    throw new Error('SSM is not used by Add Volume');
  }
}

// @aws-sdk/client-dynamodb and @aws-sdk/lib-dynamodb
export class DynamoDBClient {}
export const GetCommand = command('Get');
export const DynamoDBDocumentClient = {
  from: () => ({
    send: async () => ({ Item: fake.workstation }),
  }),
};

// @aws/durable-execution-sdk-js: a context that runs each operation once,
// in order. A step that throws is reported as failed, as the real SDK does
// once its retries are used up.
function durableContext() {
  return {
    async step(nameOrFn, maybeFn) {
      const name = typeof nameOrFn === 'string' ? nameOrFn : undefined;
      const fn = typeof nameOrFn === 'function' ? nameOrFn : maybeFn;
      const op = { type: 'step', name };
      fake.operations.push(op);
      try {
        return await fn({});
      } catch (err) {
        op.failed = true;
        throw err;
      }
    },
    async waitForCondition(name, check, { initialState, waitStrategy }) {
      fake.operations.push({ type: 'waitForCondition', name });
      let state = initialState;
      for (let i = 0; i < 100; i++) {
        state = await check(state, {});
        if (!waitStrategy(state, i + 1).shouldContinue) return state;
      }
      throw new Error(`${name} never finished`);
    },
  };
}

export function withDurableExecution(handler) {
  return (event) => handler(event, durableContext());
}
