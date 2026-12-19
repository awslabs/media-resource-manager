// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

export {};

const mockDynamoSend = jest.fn();
const mockStart = jest.fn();

jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(),
}), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: mockDynamoSend }) },
  PutCommand: jest.fn((input: unknown) => ({ input })),
  ScanCommand: jest.fn(),
}));
jest.mock('@aws-sdk/client-sfn', () => ({
  SFNClient: jest.fn(() => ({ send: mockStart })),
  StartExecutionCommand: jest.fn((input: unknown) => ({ input })),
}), { virtual: true });

const { handler: createStorage } = require('../lambda/create-storage/index.js');
const { handler: listStorage } = require('../lambda/list-storage/index.js');
const { handler: generateTemplate } = require('../lambda/generate-fsx-template/index.js');

describe('FSx for ONTAP automatic backup retention', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const cases = [
    { backupRetention: 0, expected: 0 },
    { backupRetention: undefined, expected: 30 },
    { backupRetention: null, expected: 30 },
    { backupRetention: '', expected: 30 },
    { backupRetention: 7, expected: 7 },
  ];

  it.each(cases)('stores and forwards $expected days for $backupRetention', async ({ backupRetention, expected }) => {
    const response = await createStorage({
      requestContext: { authorizer: { isAdmin: 'true' } },
      body: JSON.stringify({ type: 'fsx-ontap', name: 'Media', configuration: { backupRetention } }),
    });
    expect(response.statusCode).toBe(201);
    expect(mockDynamoSend.mock.calls[0][0].input.Item.backupRetention).toBe(expected);
    expect(JSON.parse(mockStart.mock.calls[0][0].input.input).configuration.backupRetention).toBe(expected);
  });

  it('lists zero days even when a legacy configuration has a nonzero default', async () => {
    mockDynamoSend.mockResolvedValueOnce({
      Items: [{ type: 'fsx-ontap', backupRetention: 0, configuration: { automaticBackupRetentionPeriod: 7 } }],
    });
    const response = await listStorage({ requestContext: { authorizer: { isAdmin: 'true' } } });
    expect(JSON.parse(response.body)[0].backupRetention).toBe(0);
  });

  it.each(cases)('sets both template and stack to $expected days for $backupRetention', async ({ backupRetention, expected }) => {
    const result = await generateTemplate({
      storageId: 'stor-0001', type: 'fsx-ontap', name: 'Media', configuration: { backupRetention },
    });
    expect(JSON.parse(result.template).Parameters.AutomaticBackupRetentionDays.Default).toBe(expected);
    expect(result.parameters).toContainEqual({ ParameterKey: 'AutomaticBackupRetentionDays', ParameterValue: String(expected) });
  });
});
