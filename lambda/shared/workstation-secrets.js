// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Per-workstation secrets, in the primary Region under
 * /<ProductName>/Workstation/<instanceId>/:
 *
 * - SmbMount: the credentials the workstation's SMB mounts need
 *   (fsx-smb-mount-manager).
 * - AdminPassword: the local administrator password of a standalone
 *   workstation (Windows Administrator, Linux ubuntu or rocky, macOS
 *   ec2-user). Each workstation gets its own random password.
 *
 * Each secret has a resource policy that denies GetSecretValue to every
 * caller except a workstation role session for that instance, so a
 * workstation reads only its own. The functions that write these secrets
 * never read them.
 */

const {
    SecretsManagerClient,
    CreateSecretCommand,
    PutResourcePolicyCommand,
    PutSecretValueCommand,
    DeleteSecretCommand,
    GetRandomPasswordCommand,
} = require('@aws-sdk/client-secrets-manager');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');

const INSTANCE_ID_PATTERN = /^i-[0-9a-f]{8,17}$/;

function assertInstanceId(instanceId) {
    if (typeof instanceId !== 'string' || !INSTANCE_ID_PATTERN.test(instanceId)) {
        throw new Error('Invalid instanceId');
    }
}

/**
 * IAM role ARN patterns of the primary and regional hub workstation roles,
 * plus the primary macOS workstation role when `macOS` is set.
 */
async function workstationRoleArnPatterns(ssm, pascalCaseName, acronym, { macOS = false } = {}) {
    const param = await ssm.send(new GetParameterCommand({
        Name: `/${pascalCaseName}/DCV/InstanceRoleArn`
    }));
    const primaryRoleArn = param.Parameter.Value;
    const account = primaryRoleArn.split(':')[4];
    const patterns = [
        primaryRoleArn,
        `arn:aws:iam::${account}:role/${pascalCaseName}-Regional-Workstation-Role`,
        `arn:aws:iam::${account}:role/${pascalCaseName}-Regional-Workstation-Role-*`,
    ];
    if (acronym) patterns.push(`arn:aws:iam::${account}:role/${acronym}-Regional-Workstation-Role-*`);
    if (macOS) patterns.push(`arn:aws:iam::${account}:role/${pascalCaseName}-MacOS-Workstation-Role`);
    return patterns;
}

/**
 * Resource policy for a per-workstation secret: GetSecretValue is denied to
 * every caller except a workstation role session for this instance. An EC2
 * instance role session's aws:userid is "<role-id>:<instance-id>".
 */
function instanceOnlySecretPolicy(instanceId, roleArnPatterns) {
    return {
        Version: '2012-10-17',
        Statement: [
            {
                Sid: 'ReadOnlyFromThisWorkstation',
                Effect: 'Deny',
                Principal: '*',
                Action: 'secretsmanager:GetSecretValue',
                Resource: '*',
                Condition: { StringNotLike: { 'aws:userid': `*:${instanceId}` } },
            },
            {
                Sid: 'ReadOnlyWithAWorkstationRole',
                Effect: 'Deny',
                Principal: '*',
                Action: 'secretsmanager:GetSecretValue',
                Resource: '*',
                Condition: { ArnNotLike: { 'aws:PrincipalArn': roleArnPatterns } },
            },
        ],
    };
}

function adminPasswordSecretName(pascalCaseName, instanceId) {
    return `/${pascalCaseName}/Workstation/${instanceId}/AdminPassword`;
}

// Password rules of the product's standalone admin password secret
// (lib/dcv-infrastructure-stack.ts). The excluded characters keep the value
// safe in the setup scripts' quoting.
const ADMIN_PASSWORD_RULES = {
    PasswordLength: 16,
    ExcludeCharacters: '"\'`\\/$@',
    ExcludePunctuation: false,
    IncludeSpace: false,
    RequireEachIncludedType: true,
};

let primaryClients;
function clients() {
    if (!primaryClients) {
        primaryClients = {
            secretsManager: new SecretsManagerClient({ region: process.env.AWS_REGION }),
            ssm: new SSMClient({ region: process.env.AWS_REGION }),
        };
    }
    return primaryClients;
}

/**
 * Give the workstation a new random admin password in its own secret and
 * return the secret ARN, which the setup document reads on the instance.
 * Every call sets a new password; the setup document that reads it sets the
 * account password to it. A new secret has no value until its resource
 * policy is in place.
 *
 * Environment: PASCAL_CASE_NAME, and ACRONYM for regional hub role names.
 */
async function putAdminPasswordSecret(instanceId) {
    assertInstanceId(instanceId);
    const pascalCaseName = process.env.PASCAL_CASE_NAME;
    if (!pascalCaseName) throw new Error('PASCAL_CASE_NAME is not set');
    const { secretsManager, ssm } = clients();
    const roleArnPatterns = await workstationRoleArnPatterns(ssm, pascalCaseName, process.env.ACRONYM || '', { macOS: true });

    let secretId = adminPasswordSecretName(pascalCaseName, instanceId);
    try {
        const created = await secretsManager.send(new CreateSecretCommand({
            Name: secretId,
            Description: `Local admin password of workstation ${instanceId}, read by the workstation during setup`,
        }));
        secretId = created.ARN;
    } catch (error) {
        if (error.name !== 'ResourceExistsException') throw error;
    }
    await secretsManager.send(new PutResourcePolicyCommand({
        SecretId: secretId,
        ResourcePolicy: JSON.stringify(instanceOnlySecretPolicy(instanceId, roleArnPatterns)),
        BlockPublicPolicy: true,
    }));
    const { RandomPassword } = await secretsManager.send(new GetRandomPasswordCommand(ADMIN_PASSWORD_RULES));
    if (!RandomPassword) throw new Error('GetRandomPassword returned no password');
    const put = await secretsManager.send(new PutSecretValueCommand({
        SecretId: secretId,
        SecretString: RandomPassword,
    }));
    return put.ARN;
}

/** Delete the workstation's admin password secret if it exists. */
async function deleteAdminPasswordSecret(instanceId) {
    assertInstanceId(instanceId);
    const pascalCaseName = process.env.PASCAL_CASE_NAME;
    if (!pascalCaseName) throw new Error('PASCAL_CASE_NAME is not set');
    try {
        await clients().secretsManager.send(new DeleteSecretCommand({
            SecretId: adminPasswordSecretName(pascalCaseName, instanceId),
            ForceDeleteWithoutRecovery: true,
        }));
        console.log(`Admin password secret deleted for ${instanceId}`);
    } catch (error) {
        if (error.name === 'ResourceNotFoundException') return;
        console.error(`Failed to delete the admin password secret for ${instanceId}:`, error.name, error.message);
    }
}

module.exports = {
    assertInstanceId,
    workstationRoleArnPatterns,
    instanceOnlySecretPolicy,
    adminPasswordSecretName,
    putAdminPasswordSecret,
    deleteAdminPasswordSecret,
};
