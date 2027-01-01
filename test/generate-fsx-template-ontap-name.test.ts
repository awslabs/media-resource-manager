// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
/**
 * Unit tests for how lambda/generate-fsx-template names FSx for ONTAP
 * resources. The storage name becomes the SVM name and the volume name
 * prefix. ONTAP requires those names to begin with a letter or underscore.
 */

export {};

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: jest.fn(() => ({ send: jest.fn() })),
  GetSecretValueCommand: jest.fn((input: unknown) => ({ input })),
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({
    send: jest.fn(async (command: { input: { Name: string } }) => {
      throw Object.assign(new Error(`unexpected parameter ${command.input.Name}`), { name: 'ParameterNotFound' });
    }),
  })),
  GetParameterCommand: jest.fn((input: unknown) => ({ input })),
}), { virtual: true });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/generate-fsx-template/index.js');

const SVM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ONTAP_CONFIGURATION = {
  haPairs: 1,
  throughputCapacityPerHaPair: 128,
  deploymentType: 'SINGLE_AZ_2',
  storageCapacity: 1024,
};

function ontapEvent(name: string) {
  return {
    storageId: 'stor-0001',
    name,
    type: 'fsx-ontap',
    configuration: ONTAP_CONFIGURATION,
  };
}

function sanitizedNameFrom(result: { parameters: { ParameterKey: string; ParameterValue: string }[] }): string {
  const parameter = result.parameters.find(p => p.ParameterKey === 'SanitizedName');
  if (!parameter) throw new Error('SanitizedName parameter missing');
  return parameter.ParameterValue;
}

describe('generate-fsx-template ONTAP names', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.PRODUCT_NAME = 'MediaResourceManager';
    process.env.ACRONYM = 'MRM';
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it('gives a digit-leading storage name a valid SVM name that the volume name uses', async () => {
    const result = await handler(ontapEvent('202612181204'));
    const template = JSON.parse(result.template);
    const sanitizedName = sanitizedNameFrom(result);

    expect(sanitizedName).toMatch(SVM_NAME);
    expect(template.Parameters.SanitizedName.Default).toBe(sanitizedName);
    expect(template.Resources.FsxOntapSvm.Properties.Name).toEqual({ Ref: 'SanitizedName' });
    expect(template.Resources.FsxOntapVolume.Properties.Name).toEqual({
      'Fn::Sub': '${SanitizedName}_vol1',
    });
    expect(`${sanitizedName}_vol1`).toMatch(SVM_NAME);
  });

  it('leaves names that already start with a letter or underscore unchanged', async () => {
    const cases: [string, string][] = [
      ['Media Share', 'Media_Share'],
      ['ontap-team-a', 'ontap_team_a'],
      ['_scratch', '_scratch'],
      ['vol1', 'vol1'],
    ];
    for (const [name, expected] of cases) {
      const result = await handler(ontapEvent(name));
      const template = JSON.parse(result.template);
      expect(sanitizedNameFrom(result)).toBe(expected);
      expect(template.Parameters.SanitizedName.Default).toBe(expected);
    }
  });
});
