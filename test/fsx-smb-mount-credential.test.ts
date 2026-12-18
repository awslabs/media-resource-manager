// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * FSx SMB mount manager: the credentials a workstation's SMB mounts need go
 * into that workstation's own secret, pinned to it by a resource policy. The
 * Run Command and the logon script carry only the secret ARN, and the script
 * maps the drive with New-PSDrive -Persist and a PSCredential. The AWS SDK
 * clients are mocked.
 */

export {};

const AD_PASSWORD = 'ad-service-account-test-pw'; // pragma: allowlist secret
const SHARE_PASSWORD = 'fsx-share-account-test-pw'; // pragma: allowlist secret
const SHARE_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:/MediaResourceManager/Identity/FsxShareAccountCredentials-XyZ123'; // pragma: allowlist secret
const ONTAP_ADMIN_PASSWORD = 'ontap-admin-test-pw'; // pragma: allowlist secret
const SMB_PASSWORD = 'ontap-smb-user-test-pw'; // pragma: allowlist secret
const INSTANCE_ID = 'i-0123456789abcdef0';
const ROLE_ARN = 'arn:aws:iam::123456789012:role/Mrm-Dcv-WorkstationInstanceRole';
const SECRET_ARN = `arn:aws:secretsmanager:us-east-1:123456789012:secret:/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount-AbCdEf`; // pragma: allowlist secret

type Call = { kind: string; input: any };
const mockCalls: Call[] = [];
const mockState: {
  workstation: any;
  // Rows a Scan of the workstation table returns (re-sync).
  workstations: any[];
  // Instance state DescribeInstances reports.
  instanceState: string;
  // SSM agent ping status DescribeInstanceInformation reports.
  ssmPing: string;
  storage: Record<string, any>;
  secretExists: boolean;
  failPutSecret: boolean;
  // CreateSecret calls that fail with "scheduled for deletion" after a delete
  // (the name stays reserved while Secrets Manager removes the secret).
  purgeAttempts: number;
  pendingDeletion: number;
  createFailure: string | null;
  createdArn: string | null;
} = { workstation: null, workstations: [], instanceState: 'running', ssmPing: 'Online', storage: {}, secretExists: false, failPutSecret: false, purgeAttempts: 0, pendingDeletion: 0, createFailure: null, createdArn: null };

function mockCommand(kind: string) {
  return class {
    kind = kind;
    constructor(public input: any) {}
  };
}

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: class {} }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  GetCommand: mockCommand('Get'),
  ScanCommand: mockCommand('Scan'),
  UpdateCommand: mockCommand('Update'),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: Call) => {
        if (cmd.kind === 'Update') {
          mockCalls.push(cmd);
          if (/REMOVE smbScriptPending/.test(cmd.input.UpdateExpression)) {
            const w = mockState.workstations.find((x) => x.instanceId === cmd.input.Key.instanceId) ?? mockState.workstation;
            if (!w?.smbScriptPending) throw Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
          }
          return {};
        }
        if (cmd.kind === 'Get' && cmd.input.TableName === 'mrm-workstations') {
          const id = cmd.input.Key.instanceId;
          return { Item: mockState.workstations.find((w) => w.instanceId === id) ?? mockState.workstation };
        }
        if (cmd.kind === 'Scan' && cmd.input.TableName === 'mrm-workstations') return { Items: mockState.workstations };
        if (cmd.kind === 'Get' && cmd.input.TableName === 'mrm-storage') return { Item: mockState.storage[cmd.input.Key.storageId] };
        return { Items: [] };
      },
    }),
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-ssm', () => ({
  GetParameterCommand: mockCommand('GetParameter'),
  SendCommandCommand: mockCommand('SendCommand'),
  DescribeInstanceInformationCommand: mockCommand('DescribeInstanceInformation'),
  SSMClient: class {
    async send(cmd: Call) {
      mockCalls.push(cmd);
      if (cmd.kind === 'SendCommand') return { Command: { CommandId: 'cmd-1' } };
      if (cmd.kind === 'DescribeInstanceInformation') {
        return { InstanceInformationList: [{ PingStatus: mockState.ssmPing }] };
      }
      const values: Record<string, string> = {
        '/MediaResourceManager/Identity/ActiveDirectoryDomainName': 'example.internal',
        '/MediaResourceManager/Identity/AdServiceAccountSecretArn': 'ad-secret', // pragma: allowlist secret
        '/MediaResourceManager/DCV/InstanceRoleArn': ROLE_ARN,
      };
      return { Parameter: { Value: values[cmd.input.Name] } };
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-ec2', () => ({
  DescribeInstancesCommand: mockCommand('DescribeInstances'),
  EC2Client: class {
    async send() {
      return { Reservations: [{ Instances: [{ State: { Name: mockState.instanceState } }] }] };
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-fsx', () => ({
  DescribeStorageVirtualMachinesCommand: mockCommand('DescribeSvm'),
  FSxClient: class {
    async send() {
      return { StorageVirtualMachines: [{ Endpoints: { Smb: { DNSName: 'svm.example.internal' } } }] };
    }
  },
}), { virtual: true });

jest.mock('@aws-sdk/client-secrets-manager', () => {
  const error = (name: string) => Object.assign(new Error(name), { name });
  return {
    GetSecretValueCommand: mockCommand('GetSecretValue'),
    CreateSecretCommand: mockCommand('CreateSecret'),
    PutSecretValueCommand: mockCommand('PutSecretValue'),
    PutResourcePolicyCommand: mockCommand('PutResourcePolicy'),
    DeleteSecretCommand: mockCommand('DeleteSecret'),
    SecretsManagerClient: class {
      async send(cmd: Call) {
        mockCalls.push(cmd);
        switch (cmd.kind) {
          case 'GetSecretValue':
            if (cmd.input.SecretId === 'ad-secret') { // pragma: allowlist secret
              return { SecretString: JSON.stringify({ username: 'svc-mrm', password: AD_PASSWORD }) };
            }
            if (cmd.input.SecretId === SHARE_SECRET_ARN) {
              return { SecretString: JSON.stringify({ username: 'MRM-FsxShare', password: SHARE_PASSWORD }) };
            }
            return {
              SecretString: JSON.stringify({
                username: 'fsxadmin', password: ONTAP_ADMIN_PASSWORD,
                smbUser: 'mrm-smb', smbPassword: SMB_PASSWORD, shareName: 'media',
              }),
            };
          case 'CreateSecret':
            if (mockState.createFailure) {
              throw Object.assign(new Error(mockState.createFailure), { name: 'InvalidRequestException' });
            }
            if (mockState.pendingDeletion > 0) {
              mockState.pendingDeletion--;
              throw Object.assign(
                new Error("You can't create this secret because a secret with this name is already scheduled for deletion."),
                { name: 'InvalidRequestException' },
              );
            }
            if (mockState.secretExists) throw error('ResourceExistsException');
            mockState.secretExists = true;
            return { ARN: mockState.createdArn ?? SECRET_ARN };
          case 'PutSecretValue':
            if (mockState.failPutSecret) throw error('AccessDeniedException');
            return { ARN: mockState.createdArn ?? SECRET_ARN };
          case 'DeleteSecret':
            if (!mockState.secretExists) throw error('ResourceNotFoundException');
            mockState.secretExists = false;
            mockState.pendingDeletion = mockState.purgeAttempts;
            return {};
          default:
            return {};
        }
      }
    },
  };
}, { virtual: true });

process.env.STORAGE_TABLE_NAME = 'mrm-storage';
process.env.WORKSTATION_TABLE_NAME = 'mrm-workstations';
process.env.PASCAL_CASE_NAME = 'MediaResourceManager';
process.env.ACRONYM = 'MRM';
process.env.AWS_REGION = 'us-east-1';
process.env.FSX_SHARE_ACCOUNT_SECRET_ARN = SHARE_SECRET_ARN; // pragma: allowlist secret

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/fsx-smb-mount-manager/index.js');

const logged: string[] = [];
const delays: number[] = [];
const calls = (kind: string) => mockCalls.filter((c) => c.kind === kind);
const sentScript = () => {
  const sent = calls('SendCommand');
  expect(sent).toHaveLength(1);
  return (sent[0].input.Parameters.commands as string[]).join('\n');
};
const expectNoPassword = (text: string) => {
  for (const pw of [AD_PASSWORD, SHARE_PASSWORD, ONTAP_ADMIN_PASSWORD, SMB_PASSWORD]) expect(text).not.toContain(pw);
};

const FSX_WINDOWS = { storageId: 'st-win', type: 'fsx-windows', name: 'Media', fsxDnsName: 'amznfsx.example.internal' };
const FSX_ONTAP = { storageId: 'st-ontap', type: 'fsx-ontap', name: 'Projects', svmId: 'svm-1' };

function workstation(joinDomain: boolean, storageIds: string[]) {
  return {
    instanceId: INSTANCE_ID,
    platform: 'windows',
    joinDomain,
    ...(joinDomain ? { domainId: 'd-1234567890' } : {}),
    storageConfig: Object.fromEntries(storageIds.map((id, i) => [id, { autoMount: true, driveLetter: 'ZY'[i] }])),
  };
}

beforeEach(() => {
  mockCalls.length = 0;
  logged.length = 0;
  delays.length = 0;
  mockState.secretExists = false;
  mockState.failPutSecret = false;
  mockState.purgeAttempts = 0;
  mockState.pendingDeletion = 0;
  mockState.createFailure = null;
  mockState.createdArn = null;
  mockState.workstations = [];
  mockState.instanceState = 'running';
  mockState.ssmPing = 'Online';
  process.env.FSX_SHARE_ACCOUNT_SECRET_ARN = SHARE_SECRET_ARN; // pragma: allowlist secret
  mockState.storage = { 'st-win': FSX_WINDOWS, 'st-ontap': FSX_ONTAP };
  // Run retry back-offs at once and record their lengths.
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    fn();
    return 0;
  }) as any);
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    });
  }
});

afterEach(() => jest.restoreAllMocks());

describe('standalone workstation with FSx for Windows', () => {
  beforeEach(() => {
    mockState.workstation = workstation(false, ['st-win']);
  });

  test('the Run Command and the logon script carry no password', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    expectNoPassword(script);
    expect(script).not.toMatch(/net use [^\n]*\/user:/);
    expect(script).not.toMatch(/\$password\b/);
  });

  test('the script reads the workstation secret and maps the drive with New-PSDrive -Persist', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    expect(script).toContain(`$secretArn = '${SECRET_ARN}'`);
    expect(script).toContain("$secretRegion = 'us-east-1'"); // pragma: allowlist secret
    expect(script).toContain('Get-SECSecretValue -SecretId $secretArn -Region $secretRegion -ErrorAction Stop');
    expect(script).toContain("Get-MountCredential 'st-win'");
    expect(script).toMatch(/New-PSDrive -Name "Z" -PSProvider FileSystem -Root \$networkPath -Credential \$mountCredential -Persist -Scope Global -ErrorAction Stop/);
    // New-SmbMapping bypasses the network provider, so Explorer does not show its drives.
    expect(script).not.toContain('New-SmbMapping');
    expect(script).not.toContain('GetNetworkCredential');
    expect(script).not.toMatch(/net use [^\n]*\/user:/);
  });

  test('the drive label goes to the MountPoints2 key Explorer reads (##server#share)', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    // $networkPath is \\server\share; replacing \ with # gives ##server#share.
    expect(script).toContain("Explorer\\MountPoints2\\$($networkPath.Replace('\\', '#'))");
    expect(script).not.toContain('MountPoints2\\##');
    expect(script).toContain('New-Object System.Management.Automation.PSCredential');
    expect(script).toContain('Remove-Variable -Name mountCredentials, mountCredential');
  });

  test('the secret gets its resource policy before the credentials are written', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const kinds = mockCalls.filter((c) => ['CreateSecret', 'PutResourcePolicy', 'PutSecretValue'].includes(c.kind)).map((c) => c.kind);
    expect(kinds).toEqual(['CreateSecret', 'PutResourcePolicy', 'PutSecretValue']);
    const create = calls('CreateSecret')[0].input;
    expect(create.Name).toBe(`/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount`);
    expect(create.SecretString).toBe('{}');
    const value = JSON.parse(calls('PutSecretValue')[0].input.SecretString);
    expect(value).toEqual({ version: 1, mounts: { 'st-win': { username: 'example.internal\\MRM-FsxShare', password: SHARE_PASSWORD } } });
  });

  test('the resource policy pins reads to this instance and the workstation roles', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const put = calls('PutResourcePolicy')[0].input;
    expect(put.SecretId).toBe(SECRET_ARN);
    expect(put.BlockPublicPolicy).toBe(true);
    const policy = JSON.parse(put.ResourcePolicy);
    expect(policy.Statement).toEqual([
      expect.objectContaining({
        Effect: 'Deny', Principal: '*', Action: 'secretsmanager:GetSecretValue',
        Condition: { StringNotLike: { 'aws:userid': `*:${INSTANCE_ID}` } },
      }),
      expect.objectContaining({
        Effect: 'Deny', Principal: '*', Action: 'secretsmanager:GetSecretValue',
        Condition: {
          ArnNotLike: {
            'aws:PrincipalArn': [
              ROLE_ARN,
              'arn:aws:iam::123456789012:role/MediaResourceManager-Regional-Workstation-Role',
              'arn:aws:iam::123456789012:role/MediaResourceManager-Regional-Workstation-Role-*',
              'arn:aws:iam::123456789012:role/MRM-Regional-Workstation-Role-*',
            ],
          },
        },
      }),
    ]);
    expect(policy.Statement.some((s: any) => s.Effect === 'Allow')).toBe(false);
  });

  test('an existing secret is updated in place', async () => {
    mockState.secretExists = true;
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('PutResourcePolicy')[0].input.SecretId).toBe(`/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount`);
    expect(calls('PutSecretValue')).toHaveLength(1);
  });

  test('when the secret cannot be written the run fails and no script is sent', async () => {
    mockState.failPutSecret = true;
    await expect(handler({ action: 'updateInstance', instanceId: INSTANCE_ID }))
      .rejects.toThrow(`Could not write the SMB mount secret for ${INSTANCE_ID}: AccessDeniedException`);
    expect(calls('SendCommand')).toHaveLength(0);
  });

  test('the secret is read with the fastest client present, and the read is timed in the log', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    const dotnet = script.indexOf("[System.Reflection.Assembly]::LoadFrom((Join-Path $awsPowerShellBase 'AWSSDK.SecretsManager.dll'))");
    const sigV4 = script.indexOf('$smResponse = Invoke-WebRequest @smRequest');
    expect(sigV4).toBeGreaterThan(-1);
    expect(dotnet).toBeGreaterThan(sigV4);
    const cli = script.indexOf('Get-Command aws.exe');
    const modular = script.indexOf('Get-Module -ListAvailable -Name AWS.Tools.SecretsManager');
    const monolithic = script.indexOf("$readClient = 'AWSPowerShell'");
    expect(dotnet).toBeGreaterThan(-1);
    expect(cli).toBeGreaterThan(dotnet);
    expect(modular).toBeGreaterThan(cli);
    expect(monolithic).toBeGreaterThan(modular);
    // The .NET client uses the default (instance role) credentials and the secret's Region.
    expect(script).toContain('New-Object Amazon.SecretsManager.AmazonSecretsManagerClient([Amazon.RegionEndpoint]::GetBySystemName($secretRegion))');
    expect(script).toContain('$smRequest.SecretId = $secretArn');
    expect(script).not.toMatch(/AmazonSecretsManagerClient\([^)]*(AccessKey|BasicAWSCredentials|SessionAWSCredentials)/);
    // The CLI gets only the ARN and Region; the value goes to a variable, not a file.
    expect(script).toContain('& aws.exe secretsmanager get-secret-value --secret-id $secretArn --region $secretRegion --query SecretString --output text');
    expect(script).not.toMatch(/get-secret-value[^\n]*(>|Out-File|Set-Content)/);
    expect(script).not.toMatch(/Add-Content[^\n]*(SecretString|\$mountCredentials\b|\$secretOutput)/);
    expect(script).toContain('Read the SMB mount credentials with $readClient in');
    expect(script).toContain('.TotalMilliseconds) ms"');
  });

  test('the script has the SDK assembly path and the AWSPowerShell module fallback', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    // Fast path: the AWSPowerShell folder on Amazon AMIs, else the newest installed module.
    expect(script).toContain("Join-Path ${env:ProgramFiles(x86)} 'AWS Tools\\PowerShell\\AWSPowerShell'");
    expect(script).toContain('Get-Module -ListAvailable -Name AWSPowerShell | Sort-Object Version -Descending | Select-Object -First 1).ModuleBase');
    // Assemblies are loaded without type enumeration, after the module's own dependency resolver is registered.
    expect(script).not.toContain('Add-Type -Path');
    const resolver = script.indexOf('([Amazon.PowerShell.Common.AWSModuleAssemblyInitializer]::new()).OnImport()');
    const core = script.indexOf("[System.Reflection.Assembly]::LoadFrom((Join-Path $awsPowerShellBase 'AWSSDK.Core.dll'))");
    const sm = script.indexOf("[System.Reflection.Assembly]::LoadFrom((Join-Path $awsPowerShellBase 'AWSSDK.SecretsManager.dll'))");
    expect(script.indexOf("[System.Reflection.Assembly]::LoadFrom((Join-Path $awsPowerShellBase 'AWSPowerShell.dll'))")).toBeGreaterThan(-1);
    expect(resolver).toBeGreaterThan(-1);
    expect(core).toBeGreaterThan(resolver);
    expect(sm).toBeGreaterThan(core);
    // The call is bounded, and its result is kept as a string until the one parse step.
    expect(script).toContain("if (-not $smTask.Wait(15000)) { throw 'GetSecretValue did not finish within 15 s' }");
    expect(script).toContain('$secretString = $smTask.Result.SecretString');
    expect(script).toContain("$readClient = 'AWS SDK for .NET (AWSPowerShell assemblies)'");
    // A failure logs its elapsed time, type and message, plus up to 3 loader exceptions, then tries the next client.
    expect(script).toContain('Could not read the SMB mount credentials with the AWS SDK for .NET after $([int]((Get-Date) - $readStart).TotalMilliseconds) ms, trying the next client');
    expect(script).toContain('$loadError.LoaderExceptions | Where-Object { $_ } | Select-Object -First 3');
    // Last resort: import the module and use the cmdlet.
    const fallback = script.indexOf("$readClient = 'AWSPowerShell'");
    expect(fallback).toBeGreaterThan(script.indexOf("$readClient = 'AWS SDK for .NET"));
    expect(script.slice(fallback)).toMatch(/^\$readClient = 'AWSPowerShell'\s*\n\s*Import-Module AWSPowerShell -ErrorAction Stop\s*\n\s*\$secretString = \(Get-SECSecretValue -SecretId \$secretArn/);
  });

  test('the secret is parsed once, and a parse error is logged without its message', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    expect(script.match(/\$secretString \| ConvertFrom-Json/g)).toHaveLength(1);
    expect(script).toContain('try { $mountCredentials = $secretString | ConvertFrom-Json } catch {');
    expect(script).toContain('ERROR: The SMB mount credentials are not valid JSON"');
    expect(script).toContain('Remove-Variable -Name secretString');
    expect(script).not.toMatch(/Add-Content[^\n]*\$secretString/);
  });

  test('the Run Command runs the mount task at normal priority (4) as well as queuing starts', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const command = sentScript();
    expect(command).toContain('if ($task.Settings.MultipleInstances -ne "Queue" -or $task.Settings.Priority -ne 4) {');
    expect(command).toContain('$task.Settings.Priority = 4');
    expect(command.indexOf('$task.Settings.Priority = 4')).toBeLessThan(command.indexOf('Set-ScheduledTask -InputObject $task -ErrorAction Stop'));
  });
});

describe('SigV4 read of the mount secret', () => {
  beforeEach(() => {
    mockState.workstation = workstation(false, ['st-win']);
  });

  const scriptFor = async (arn?: string) => {
    if (arn) mockState.createdArn = arn;
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    return sentScript();
  };

  test('is the first client, after a self-test against the AWS SigV4 documentation example', async () => {
    const script = await scriptFor();
    const selfTest = script.indexOf("$sigV4Check = Get-SigV4Signature 'GET' '/' 'Action=ListUsers&Version=2010-05-08'");
    expect(selfTest).toBeGreaterThan(-1);
    expect(script).toContain("'x-amz-date'   = '20150830T123600Z'");
    expect(script).toContain("elseif ($sigV4Check.Signature -ne '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7') {"); // pragma: allowlist secret
    expect(script).toContain('SigV4 self-test failed, trying the next client');
    const request = script.indexOf('$smResponse = Invoke-WebRequest @smRequest');
    expect(request).toBeGreaterThan(selfTest);
    expect(script.indexOf("[System.Reflection.Assembly]::LoadFrom((Join-Path $awsPowerShellBase 'AWSPowerShell.dll'))")).toBeGreaterThan(request);
    // Later clients run only when the signed request got nothing.
    expect(script).toContain('if (-not $secretString -and $awsPowerShellBase -and');
    expect(script).toContain("$readClient = 'SigV4 (instance role from IMDSv2)'");
  });

  test('gets IMDSv2 role credentials with 5 s timeouts and signs a 15 s GetSecretValue call', async () => {
    const script = await scriptFor();
    expect(script).toContain(`$imdsToken = Invoke-RestMethod -Method Put -Uri "$imds/api/token" -Headers @{ 'X-aws-ec2-metadata-token-ttl-seconds' = '60' } -TimeoutSec 5`);
    expect(script.match(/169\.254\.169\.254|\$imds\//g)!.length).toBeGreaterThanOrEqual(3);
    expect(script.match(/Invoke-RestMethod [^\n]*-TimeoutSec 5/g)).toHaveLength(3);
    expect(script).toContain('TimeoutSec      = 15');
    expect(script).toContain("'x-amz-target'         = 'secretsmanager.GetSecretValue'");
    expect(script).toContain("'x-amz-security-token' = $imdsCredentials.Token");
    expect(script).toContain("$smBody = '{\"SecretId\":\"' + $secretArn + '\"}'");
    // TLS certificate validation is left at its default.
    expect(script).not.toMatch(/ServerCertificateValidationCallback|SkipCertificateCheck|CheckCertificateRevocationList/);
  });

  test('logs no credential, Authorization header, token or response body', async () => {
    const script = await scriptFor();
    const logLines = script.split('\n').filter((l) => l.includes('Add-Content'));
    for (const line of logLines) {
      expect(line).not.toMatch(/\$(imdsCredentials|smAuthorization|imdsToken|smResponseText|smResponse|sigV4|smRequest|secretString)\b/);
    }
    // Errors log the HTTP status and AWS's error type, or only the exception type.
    expect(script).toContain('SigV4 request failed after $([int]((Get-Date) - $readStart).TotalMilliseconds) ms (HTTP $sigV4Status $sigV4ErrorType), trying the next client');
    expect(script).toContain('SigV4 request failed after $([int]((Get-Date) - $readStart).TotalMilliseconds) ms ($($_.Exception.GetType().Name)), trying the next client');
    expect(script).toContain('$imdsCredentials = $null; $sigV4 = $null; $smAuthorization = $null; $imdsToken = $null; $smRequest = $null');
    expect(script).toContain('$smResponseText = $null');
  });

  test.each([
    ['aws', 'us-east-1', 'secretsmanager.us-east-1.amazonaws.com'],
    ['aws-cn', 'cn-north-1', 'secretsmanager.cn-north-1.amazonaws.com.cn'],
    ['aws-us-gov', 'us-gov-west-1', 'secretsmanager.us-gov-west-1.amazonaws.com'],
  ])('signs for the %s partition endpoint in the secret ARN Region', async (partition, region, host) => {
    const script = await scriptFor(`arn:${partition}:secretsmanager:${region}:123456789012:secret:/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount-AbCdEf`); // pragma: allowlist secret
    expect(script).toContain(`$smHost = '${host}'`);
    expect(script).toContain(`$secretRegion = '${region}'`);
    expect(script).not.toMatch(/\$smHost = "secretsmanager/);
  });

  test('an unknown partition skips the signed request and keeps the SDK and module clients', async () => {
    const script = await scriptFor(`arn:aws-iso:secretsmanager:us-iso-east-1:123456789012:secret:/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount-AbCdEf`); // pragma: allowlist secret
    expect(script).toContain('$smHost = $null');
    expect(script).toContain("No signed-request endpoint for this secret's partition, trying the next client");
    expect(script).toContain("$readClient = 'AWS SDK for .NET (AWSPowerShell assemblies)'");
    expect(script).toContain("$readClient = 'AWSPowerShell'");
  });

  test('every log line gets the time it is written', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    expect(script).not.toContain('$timestamp');
    const lines = script.split('\n').filter((l) => l.includes('Add-Content -Path $logFile'));
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) expect(line).toContain('[$(Get-LogTime)]');
    // The start line comes before the credential read.
    expect(script.indexOf('Starting FSx mount')).toBeLessThan(script.indexOf('$readStart = Get-Date'));
  });

  test('the Run Command queues task starts and fails if the task cannot start', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const command = sentScript();
    const queue = command.indexOf('$task.Settings.MultipleInstances = "Queue"');
    const setTask = command.indexOf('Set-ScheduledTask -InputObject $task -ErrorAction Stop');
    const start = command.indexOf('Start-ScheduledTask -TaskName "FSxMountScript" -ErrorAction Stop');
    expect(command).toContain('Get-ScheduledTask -TaskName "FSxMountScript" -ErrorAction Stop');
    expect(queue).toBeGreaterThan(-1);
    expect(setTask).toBeGreaterThan(queue);
    expect(start).toBeGreaterThan(setTask);
    // The script file is written before the task is started.
    expect(command.indexOf('$scriptContent | Out-File $scriptFile')).toBeLessThan(start);
    expect(command).not.toMatch(/Start-ScheduledTask[^\n]*SilentlyContinue/);
    expect(command).toContain('Write-Error "Could not start the FSxMountScript task: $($_.Exception.Message)"');
    expect(command.slice(start)).toMatch(/catch \{[^}]*exit 1/);
  });

  test('the log says "completed with errors" when a mount failed', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const script = sentScript();
    expect(script).toContain('$mountErrors = 0');
    expect(script).toMatch(/\$mountErrors\+\+\s*\n\s*Add-Content -Path \$logFile -Value "\[\$\(Get-LogTime\)\] ERROR: Failed to mount Media/);
    expect(script).toContain('if ($mountErrors -gt 0) {');
    expect(script).toContain('FSx mount completed with errors ($mountErrors failed) for user: $env:USERNAME');
  });

  test('no log line carries a password', async () => {
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    mockState.failPutSecret = true;
    await expect(handler({ action: 'updateInstance', instanceId: INSTANCE_ID })).rejects.toThrow();
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expectNoPassword(line);
  });
});

describe('attach, detach and attach again', () => {
  const attached = () => workstation(false, ['st-win']);
  const detached = () => ({ ...workstation(false, []), storageConfig: { 'st-win': { autoMount: false, driveLetter: 'Z' } } });

  test('a re-attach while the deleted secret is still being removed waits, then writes the credentials', async () => {
    mockState.purgeAttempts = 2;
    mockState.workstation = attached();
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    mockState.workstation = detached();
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('DeleteSecret')).toHaveLength(1);
    mockCalls.length = 0;

    mockState.workstation = attached();
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('CreateSecret')).toHaveLength(3);
    expect(delays).toEqual([1000, 2000]);
    expect(calls('PutSecretValue')).toHaveLength(1);
    const script = sentScript();
    expect(script).toContain(`$secretArn = '${SECRET_ARN}'`);
    expect(script).toContain("Get-MountCredential 'st-win'");
    expect(script).not.toContain('CREDENTIALS NOT AVAILABLE');
    expectNoPassword(script);
  });

  test('when the name stays reserved past the retries, the run fails and no script is sent', async () => {
    mockState.pendingDeletion = 100;
    mockState.workstation = attached();
    await expect(handler({ action: 'updateInstance', instanceId: INSTANCE_ID }))
      .rejects.toThrow(`Could not write the SMB mount secret for ${INSTANCE_ID}: InvalidRequestException`);
    expect(calls('CreateSecret')).toHaveLength(5);
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    expect(calls('PutSecretValue')).toHaveLength(0);
    expect(calls('SendCommand')).toHaveLength(0);
  });

  test('other CreateSecret errors are not retried', async () => {
    mockState.createFailure = 'The parameter Name is not valid.';
    mockState.workstation = attached();
    await expect(handler({ action: 'updateInstance', instanceId: INSTANCE_ID }))
      .rejects.toThrow('InvalidRequestException');
    expect(calls('CreateSecret')).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(calls('SendCommand')).toHaveLength(0);
  });

  test('an attach that is still waiting when a later detach is saved does not send its script', async () => {
    // Attach run: the deleted secret's name is still reserved, so it waits.
    // While it waits, the user detaches (the record changes).
    mockState.workstation = attached();
    mockState.pendingDeletion = 1;
    mockState.secretExists = false;
    (global.setTimeout as unknown as jest.Mock).mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      mockState.workstation = detached();
      fn();
      return 0;
    }) as any);
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });

    expect(logged.some((l) => l.includes(`Storage configuration for ${INSTANCE_ID} changed during this run; not sending its script`))).toBe(true);
    // The run starts over from the current (detached) record: the secret it
    // wrote is deleted, and the only script sent mounts nothing.
    expect(calls('PutSecretValue')).toHaveLength(1);
    expect(calls('DeleteSecret')).toHaveLength(1);
    const script = sentScript();
    expect(script).not.toContain("Get-MountCredential '");
    expect(script).not.toContain("$secretArn = '");
    expect(mockState.secretExists).toBe(false);
  });

  test('an unchanged record sends the script once', async () => {
    mockState.workstation = attached();
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('SendCommand')).toHaveLength(1);
    expect(logged.some((l) => l.includes('changed during this run'))).toBe(false);
  });
});

describe('domain-joined workstation', () => {
  test('FSx for Windows uses integrated auth, with no secret and no credential in the script', async () => {
    mockState.workstation = workstation(true, ['st-win']);
    mockState.secretExists = true; // left over from when it was standalone
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('CreateSecret')).toHaveLength(0);
    expect(calls('DeleteSecret')).toHaveLength(1);
    expect(calls('GetSecretValue')).toHaveLength(0);
    const script = sentScript();
    expectNoPassword(script);
    expect(script).toContain('Domain-joined - using integrated auth');
    expect(script).not.toContain('New-PSDrive');
  });

  test('FSx for ONTAP gets only the SMB user, never the ONTAP admin credentials', async () => {
    mockState.workstation = workstation(true, ['st-ontap']);
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const value = JSON.parse(calls('PutSecretValue')[0].input.SecretString);
    expect(value).toEqual({ version: 1, mounts: { 'st-ontap': { username: 'mrm-smb', password: SMB_PASSWORD } } });
    const script = sentScript();
    expectNoPassword(script);
    expect(script).toContain("Get-MountCredential 'st-ontap'");
    expect(script).toContain('$networkPath = "\\\\svm.example.internal\\media"');
  });
});

describe('secret cleanup', () => {
  test('a workstation with no storage has its secret removed', async () => {
    mockState.workstation = { instanceId: INSTANCE_ID, platform: 'windows', joinDomain: false };
    mockState.secretExists = true;
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('DeleteSecret')[0].input).toEqual({
      SecretId: `/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount`,
      ForceDeleteWithoutRecovery: true,
    });
  });

  test('removeInstance deletes the SMB mount and admin password secrets, and a missing secret is not an error', async () => {
    mockState.secretExists = true;
    await expect(handler({ action: 'removeInstance', instanceId: INSTANCE_ID })).resolves.toEqual({ success: true, instanceId: INSTANCE_ID });
    await expect(handler({ action: 'removeInstance', instanceId: INSTANCE_ID })).resolves.toEqual({ success: true, instanceId: INSTANCE_ID });
    const deleted = calls('DeleteSecret').map((c) => c.input);
    const forBoth = [
      { SecretId: `/MediaResourceManager/Workstation/${INSTANCE_ID}/SmbMount`, ForceDeleteWithoutRecovery: true },
      { SecretId: `/MediaResourceManager/Workstation/${INSTANCE_ID}/AdminPassword`, ForceDeleteWithoutRecovery: true },
    ];
    expect(deleted).toEqual([...forBoth, ...forBoth]);
  });

  test.each(['../../Identity/x', 'i-123', '', 'i-0123456789abcdef0/../x'])(
    'instance ID %j is rejected before any secret call',
    async (instanceId) => {
      await expect(handler({ action: 'removeInstance', instanceId })).rejects.toThrow('Invalid instanceId');
      await expect(handler({ action: 'updateInstance', instanceId })).rejects.toThrow('Invalid instanceId');
      expect(mockCalls.filter((c) => c.kind !== 'GetParameter')).toHaveLength(0);
    },
  );
});

describe('workstation-manager delete', () => {
  test('requests SMB mount secret cleanup for the deleted workstation', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path');
    const src: string = fs.readFileSync(path.join(__dirname, '..', 'lambda', 'workstation-manager', 'index.js'), 'utf8');
    const body = src.slice(src.indexOf('async function deleteWorkstation'), src.indexOf('async function startWorkstation'));
    expect(body).toMatch(/action: 'removeInstance', instanceId/);
    expect(body.indexOf('removeInstance')).toBeLessThan(body.indexOf('DeleteCommand'));
  });
});
describe('FSx share account on standalone workstations', () => {
  const AD_USERNAMES = ['svc-mrm', 'ResourceAdmin', 'Admin', 'RM_AdConnectorUser'];
  const secretValue = () => JSON.parse(calls('PutSecretValue')[0].input.SecretString);

  test('the mount secret holds only the share account; no AD service account is read or written', async () => {
    mockState.workstation = workstation(false, ['st-win', 'st-ontap']);
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    const reads = calls('GetSecretValue').map((c) => c.input.SecretId);
    expect(reads).toContain(SHARE_SECRET_ARN);
    expect(reads).not.toContain('ad-secret');
    expect(reads.some((id: string) => /ResourceAdmin|AdConnector|DefaultAdmin/.test(id))).toBe(false);
    expect(calls('GetParameter').map((c) => c.input.Name)).not.toContain('/MediaResourceManager/Identity/AdServiceAccountSecretArn');
    const raw = calls('PutSecretValue')[0].input.SecretString as string;
    expect(raw).not.toContain(AD_PASSWORD);
    for (const name of AD_USERNAMES) expect(raw).not.toContain(name);
    expect(secretValue().mounts['st-win']).toEqual({ username: 'example.internal\\MRM-FsxShare', password: SHARE_PASSWORD });
  });

  test('with no share account configured, FSx for Windows is not mounted and nothing falls back to the service account', async () => {
    delete process.env.FSX_SHARE_ACCOUNT_SECRET_ARN;
    mockState.workstation = workstation(false, ['st-win', 'st-ontap']);
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('GetSecretValue').map((c) => c.input.SecretId)).not.toContain('ad-secret');
    expect(Object.keys(secretValue().mounts)).toEqual(['st-ontap']);
    const script = sentScript();
    expect(script).toContain('no FSx share account is configured for standalone workstations');
    expect(logged.some((l) => l.includes('No FSx share account is configured'))).toBe(true);
  });

  test('with no share account and only FSx for Windows, the old secret is deleted', async () => {
    delete process.env.FSX_SHARE_ACCOUNT_SECRET_ARN;
    mockState.workstation = workstation(false, ['st-win']);
    mockState.secretExists = true;
    await handler({ action: 'updateInstance', instanceId: INSTANCE_ID });
    expect(calls('PutSecretValue')).toHaveLength(0);
    expect(calls('DeleteSecret')).toHaveLength(1);
  });
});

describe('re-sync of SMB mount secrets on upgrade', () => {
  const STOPPED_ID = 'i-0fedcba9876543210';
  const LINUX_ID = 'i-0aaaaaaaaaaaaaaa1';

  beforeEach(() => {
    mockState.workstations = [
      { ...workstation(false, ['st-win']) },
      { ...workstation(false, ['st-win']), instanceId: STOPPED_ID },
      { instanceId: LINUX_ID, platform: 'linux', storageConfig: { 'st-ontap': { autoMount: true } } },
      { instanceId: 'i-0bbbbbbbbbbbbbbb2', platform: 'windows', joinDomain: false },
    ];
  });

  test('the custom resource rewrites each Windows workstation secret with the share account', async () => {
    const result = await handler({ RequestType: 'Update', ResourceProperties: { Version: '1' } });
    expect(result).toEqual({ PhysicalResourceId: 'smb-mount-secret-resync' });
    const written = calls('PutSecretValue').map((c) => c.input.SecretString as string);
    expect(written).toHaveLength(2);
    for (const value of written) {
      expect(value).not.toContain(AD_PASSWORD);
      expect(JSON.parse(value).mounts['st-win'].username).toBe('example.internal\\MRM-FsxShare');
    }
    // The Linux workstation and the one with no storage are left alone.
    expect(calls('CreateSecret').map((c) => c.input.Name).join(' ')).not.toContain(LINUX_ID);
  });

  test('a stopped workstation still gets its new secret, and the deploy does not fail', async () => {
    mockState.instanceState = 'stopped';
    const result = await handler({ action: 'resyncMountSecrets' });
    expect(result.summary).toEqual({ 'secret-only': 2 });
    expect(calls('PutSecretValue')).toHaveLength(2);
    expect(calls('SendCommand')).toHaveLength(0);
    await expect(handler({ RequestType: 'Create', ResourceProperties: {} })).resolves.toEqual({ PhysicalResourceId: 'smb-mount-secret-resync' });
  });

  test('Delete does nothing', async () => {
    await handler({ RequestType: 'Delete', ResourceProperties: {} });
    expect(mockCalls).toHaveLength(0);
  });
});

describe('logon script for workstations stopped during the re-sync', () => {
  const STOPPED_ID = 'i-0fedcba9876543210';
  const updates = (pattern: RegExp) => calls('Update').filter((c) => pattern.test(c.input.UpdateExpression));

  test('the re-sync marks a stopped workstation so it gets the script at its next start', async () => {
    mockState.workstations = [{ ...workstation(false, ['st-win']), instanceId: STOPPED_ID }];
    mockState.instanceState = 'stopped';
    await handler({ action: 'resyncMountSecrets' });
    const marks = updates(/SET smbScriptPending = :pending/);
    expect(marks).toHaveLength(1);
    expect(marks[0].input.Key).toEqual({ instanceId: STOPPED_ID });
    expect(marks[0].input.ExpressionAttributeValues).toEqual({ ':pending': true });
  });

  test('a running workstation is not marked', async () => {
    mockState.workstations = [{ ...workstation(false, ['st-win']) }];
    await handler({ action: 'resyncMountSecrets' });
    expect(updates(/smbScriptPending/)).toHaveLength(0);
    expect(calls('SendCommand')).toHaveLength(1);
  });

  test('refreshPending sends the current script once SSM is online, then clears the flag', async () => {
    mockState.workstations = [{ ...workstation(false, ['st-win']), smbScriptPending: true }];
    await handler({ action: 'refreshPending', instanceId: INSTANCE_ID });
    const script = sentScript();
    expect(script).toContain('$secretArn = ');
    expectNoPassword(script);
    const clears = updates(/REMOVE smbScriptPending/);
    expect(clears).toHaveLength(1);
    expect(clears[0].input.ConditionExpression).toBe('attribute_exists(smbScriptPending)');
  });

  test('refreshPending does nothing when no script is pending', async () => {
    mockState.workstations = [{ ...workstation(false, ['st-win']) }];
    const result = await handler({ action: 'refreshPending', instanceId: INSTANCE_ID });
    expect(result.skipped).toBe(true);
    expect(calls('SendCommand')).toHaveLength(0);
    expect(calls('PutSecretValue')).toHaveLength(0);
  });

  test('refreshPending waits for the SSM agent and fails (for a retry) if it never comes online; the flag stays', async () => {
    mockState.workstations = [{ ...workstation(false, ['st-win']), smbScriptPending: true }];
    mockState.ssmPing = 'ConnectionLost';
    let now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => (now += 60 * 1000));
    await expect(handler({ action: 'refreshPending', instanceId: INSTANCE_ID })).rejects.toThrow('is not online yet');
    expect(calls('SendCommand')).toHaveLength(0);
    expect(updates(/REMOVE smbScriptPending/)).toHaveLength(0);
    expect(calls('DescribeInstanceInformation').length).toBeGreaterThan(1);
  });
});
