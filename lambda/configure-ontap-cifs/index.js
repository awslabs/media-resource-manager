// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const crypto = require('crypto');
const { Client } = require('ssh2');
const https = require('https');
const { SecretsManagerClient, GetSecretValueCommand, UpdateSecretCommand } = require('@aws-sdk/client-secrets-manager');
const { FSxClient, DescribeStorageVirtualMachinesCommand } = require('@aws-sdk/client-fsx');
const { LambdaClient, InvokeCommand } = require('@aws-sdk/client-lambda');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, ScanCommand } = require('@aws-sdk/lib-dynamodb');

const secretsManager = new SecretsManagerClient();
const fsx = new FSxClient();
const lambdaClient = new LambdaClient();
const dynamoClient = new DynamoDBClient({});
const dynamodb = DynamoDBDocumentClient.from(dynamoClient);

const PASCAL_CASE_NAME = process.env.PASCAL_CASE_NAME || 'MediaResourceManager';
const ACRONYM = process.env.ACRONYM || 'acem';
const PRIMARY_REGION = process.env.AWS_REGION;
const REGIONAL_HUBS_TABLE = process.env.REGIONAL_HUBS_TABLE_NAME;
// Primary only: read to work out which workstations each volume is attached to.
const STORAGE_TABLE_NAME = process.env.STORAGE_TABLE_NAME;
const WORKSTATION_TABLE_NAME = process.env.WORKSTATION_TABLE_NAME;

/**
 * Check if a region has a regional hub with the configure-ontap-cifs Lambda deployed
 * Returns the Lambda ARN if available, null otherwise
 */
async function getRegionalOntapConfigLambda(region) {
  if (!region || region === PRIMARY_REGION || !REGIONAL_HUBS_TABLE) {
    return null;
  }
  
  try {
    const hubResult = await dynamodb.send(new GetCommand({
      TableName: REGIONAL_HUBS_TABLE,
      Key: { region }
    }));
    
    if (!hubResult.Item || hubResult.Item.status !== 'available') {
      return null;
    }
    
    // Check if the regional hub has the configure-ontap-cifs Lambda
    // The Lambda ARN follows the pattern: arn:aws:lambda:{region}:{account}:function:{acronym}-regional-configure-ontap-cifs
    const accountId = process.env.AWS_ACCOUNT_ID || hubResult.Item.accountId;
    if (!accountId) {
      console.log('Cannot determine AWS account ID for regional Lambda invocation');
      return null;
    }
    
    return `arn:aws:lambda:${region}:${accountId}:function:${ACRONYM.toLowerCase()}-regional-configure-ontap-cifs`;
  } catch (error) {
    console.error('Error checking regional hub:', error);
    return null;
  }
}

/**
 * Invoke the regional configure-ontap-cifs Lambda
 * This is used when storage is in a satellite region and we need to
 * route the request to the Lambda in that region (which has VPC access)
 */
async function invokeRegionalLambda(region, event) {
  const regionalFunctionArn = await getRegionalOntapConfigLambda(region);
  
  if (!regionalFunctionArn) {
    console.log(`No regional configure-ontap-cifs Lambda available for region ${region}`);
    return null;
  }
  
  console.log(`Routing ONTAP configuration to regional Lambda: ${regionalFunctionArn}`);
  
  const regionalLambdaClient = new LambdaClient({ region });
  
  const response = await regionalLambdaClient.send(new InvokeCommand({
    FunctionName: regionalFunctionArn,
    InvocationType: 'RequestResponse',
    Payload: JSON.stringify({
      ...event,
      isRegionalInvocation: true // Prevent infinite routing loops
    })
  }));
  
  const responsePayload = JSON.parse(Buffer.from(response.Payload).toString());
  console.log('Regional Lambda response:', JSON.stringify(responsePayload));
  
  return responsePayload;
}

/**
 * Generate a secure random password for CIFS local user
 * Must meet ONTAP password requirements:
 * - At least 6 characters
 * - Characters from 3 of 4 categories: uppercase, lowercase, digits, special
 * Uses crypto.randomInt, which is cryptographically secure and unbiased.
 */
function generatePassword() {
    const length = 16;
    const lowercase = 'abcdefghijklmnopqrstuvwxyz';
    const uppercase = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const digits = '0123456789';
    const special = '!@#$%^&*';
    const allChars = lowercase + uppercase + digits + special;
    const pick = (chars) => chars[crypto.randomInt(chars.length)];

    // Ensure at least one from each required category
    const password = [pick(lowercase), pick(uppercase), pick(digits), pick(special)];

    // Fill the rest with mixed characters
    while (password.length < length) {
        password.push(pick(allChars));
    }

    // Fisher-Yates shuffle so the required characters can be anywhere
    for (let i = password.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [password[i], password[j]] = [password[j], password[i]];
    }
    return password.join('');
}

/**
 * Make ONTAP REST API call
 */
function ontapRestCall(host, username, password, method, path, body = null) {
    return new Promise((resolve, reject) => {
        const auth = Buffer.from(`${username}:${password}`).toString('base64');
        
        // nosemgrep: bypass-tls-verification — FSxN ONTAP management endpoint uses self-signed cert, VPC-internal
        const options = {
            hostname: host,
            port: 443,
            path: `/api${path}`,
            method: method,
            headers: {
                'Authorization': `Basic ${auth}`,
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },
            rejectUnauthorized: false // FSxN uses self-signed certs that rotate automatically. No API to pin cert.
        };
        
        console.log(`ONTAP REST ${method} ${path}`);
        
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                console.log(`ONTAP REST response: ${res.statusCode} - ${data.substring(0, 500)}`);
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve({ statusCode: res.statusCode, data: data ? JSON.parse(data) : null });
                } else {
                    reject(new Error(`ONTAP REST API error ${res.statusCode}: ${data}`));
                }
            });
        });
        
        req.on('error', reject);
        req.setTimeout(30000, () => {
            req.destroy();
            reject(new Error('ONTAP REST API timeout'));
        });
        
        if (body) {
            req.write(JSON.stringify(body));
        }
        req.end();
    });
}

/**
 * Execute ONTAP CLI command via SSH and return output
 */
function executeOntapCommand(host, username, password, command, timeout = 30000) {
    return new Promise((resolve, reject) => {
        const conn = new Client();
        let output = '';
        let errorOutput = '';
        
        const timer = setTimeout(() => {
            conn.end();
            reject(new Error(`SSH command timed out after ${timeout}ms`));
        }, timeout);
        
        conn.on('ready', () => {
            console.log(`SSH connected to ${host}, executing: ${command}`);
            conn.exec(command, (err, stream) => {
                if (err) {
                    clearTimeout(timer);
                    conn.end();
                    return reject(err);
                }
                
                stream.on('close', (code) => {
                    clearTimeout(timer);
                    conn.end();
                    console.log(`Command exit code: ${code}, output: ${output}`);
                    resolve({ code, output: output.trim(), error: errorOutput.trim() });
                });
                
                stream.on('data', (data) => {
                    output += data.toString();
                });
                
                stream.stderr.on('data', (data) => {
                    errorOutput += data.toString();
                });
            });
        });
        
        conn.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        
        conn.connect({
            host,
            port: 22,
            username,
            password,
            readyTimeout: 20000,
            algorithms: {
                kex: [
                    'curve25519-sha256',
                    'curve25519-sha256@libssh.org',
                    'ecdh-sha2-nistp256',
                    'ecdh-sha2-nistp384',
                    'ecdh-sha2-nistp521',
                    'diffie-hellman-group-exchange-sha256',
                    'diffie-hellman-group14-sha256',
                    'diffie-hellman-group14-sha1'
                ],
                cipher: [
                    'aes128-ctr',
                    'aes192-ctr', 
                    'aes256-ctr',
                    'aes128-gcm@openssh.com',
                    'aes256-gcm@openssh.com'
                ],
                hmac: [
                    'hmac-sha2-256',
                    'hmac-sha2-512',
                    'hmac-sha1'
                ]
            }
        });
    });
}

/**
 * Configure CIFS/SMB and NFS export policy on FSxN SVM
 */
exports.handler = async (event) => {
    console.log('Configure ONTAP CIFS/NFS event:', JSON.stringify(event.ResponseURL ? { ...event, ResponseURL: '[REDACTED]' } : event, null, 2));

    // Custom resource (deploy): apply the access rules to every ONTAP storage.
    // A failure is logged and does not fail the deploy.
    if (event.RequestType) {
        if (event.RequestType !== 'Delete') {
            try {
                const result = await syncAll();
                console.log('ONTAP access sync:', JSON.stringify(result.results.map((r) => ({ storageId: r.storageId, status: r.status, clients: r.clients?.length }))));
            } catch (error) {
                console.error('ONTAP access sync failed:', error.message);
            }
        }
        return { PhysicalResourceId: 'ontap-access-sync' };
    }
    // Attach, detach or workstation delete (primary): every ONTAP storage.
    if (event.action === 'syncAccess') {
        return await syncAll();
    }
    // From the primary function for storage in this Region (regional hub).
    if (event.action === 'applyAccess') {
        try {
            const applied = await applyAccess(event.storageId, event.svmId, event.clientIps);
            return { ...applied, status: 'applied' };
        } catch (error) {
            console.error(`Access rules for ONTAP storage ${event.storageId} failed:`, error.message);
            return { storageId: event.storageId, status: 'failed', error: error.message };
        }
    }

    const { storageId, type, parsedOutputs, region, isRegionalInvocation } = event;
    
    // Only configure for FSxN storage
    if (type !== 'fsx-ontap') {
        console.log(`Skipping configuration for non-ONTAP storage type: ${type}`);
        return { ...event, cifsConfigured: false, nfsConfigured: false, cifsSkipped: true, reason: 'Not FSxN storage' };
    }
    
    // Check if we need to route to a regional Lambda
    // Skip routing if this is already a regional invocation (prevents loops)
    if (!isRegionalInvocation && region && region !== PRIMARY_REGION) {
        console.log(`Storage is in region ${region}, checking for regional Lambda...`);
        try {
            const regionalResult = await invokeRegionalLambda(region, event);
            if (regionalResult) {
                console.log('Regional Lambda handled the configuration');
                return regionalResult;
            }
            console.log('No regional Lambda available, will attempt direct configuration (may fail if VPC access required)');
        } catch (error) {
            console.error('Error invoking regional Lambda:', error);
            // Fall through to try direct configuration
        }
    }
    
    const svmId = parsedOutputs?.svmId;
    if (!svmId) {
        console.log('No SVM ID found, skipping configuration');
        return { ...event, cifsConfigured: false, nfsConfigured: false, cifsSkipped: true, reason: 'No SVM ID' };
    }
    
    try {
        // Get SVM details
        const svmResponse = await fsx.send(new DescribeStorageVirtualMachinesCommand({
            StorageVirtualMachineIds: [svmId]
        }));
        
        const svm = svmResponse.StorageVirtualMachines?.[0];
        if (!svm) {
            throw new Error(`SVM not found: ${svmId}`);
        }
        
        const svmName = svm.Name;
        const svmUuid = svm.UUID;
        const managementEndpoint = svm.Endpoints?.Management?.DNSName;
        const smbEndpoint = svm.Endpoints?.Smb?.DNSName;
        
        console.log(`SVM ${svmName} (${svmUuid}): management=${managementEndpoint}, smb=${smbEndpoint}`);
        
        if (!managementEndpoint) {
            throw new Error('SVM management endpoint not available');
        }
        
        // Get ONTAP admin credentials
        const secretResponse = await secretsManager.send(new GetSecretValueCommand({
            SecretId: `/${PASCAL_CASE_NAME}/Storage/${storageId}/OntapAdminCredentials`
        }));
        const credentials = JSON.parse(secretResponse.SecretString);
        const vsadminPassword = credentials.vsadminPassword;
        
        // NFS export policy first (always): only the workstations the storage
        // is attached to (none for a new volume, until an attach).
        let nfsConfigured = false;
        try {
            let clientIps = event.clientIps || [];
            if (!event.clientIps && STORAGE_TABLE_NAME && WORKSTATION_TABLE_NAME) {
                clientIps = (await assignedClients()).find((t) => t.storageId === storageId)?.clientIps || [];
            }
            await applyNfsExportPolicy(managementEndpoint, vsadminPassword, svmName, clientIps);
            nfsConfigured = true;
        } catch (nfsError) {
            console.error('NFS export policy configuration failed:', nfsError.message);
        }
        
        // Check if SMB is already configured
        if (smbEndpoint) {
            console.log('SMB endpoint already exists - CIFS is configured');
            return {
                ...event,
                cifsConfigured: true,
                nfsConfigured,
                smbEndpoint,
                reason: 'CIFS already configured'
            };
        }
        
        // Create CIFS server name (max 15 chars for NetBIOS)
        const cifsServerName = svmName.substring(0, 15).toUpperCase().replace(/[^A-Z0-9]/g, '');
        
        // Generate password for SMB local user
        const smbUserPassword = generatePassword();
        
        console.log(`Configuring CIFS on SVM ${svmName} with server name ${cifsServerName}`);
        
        // Step 1: Create CIFS server in workgroup mode (via SSH - REST API requires AD)
        console.log('Step 1: Creating CIFS server...');
        try {
            const result = await executeOntapCommand(
                managementEndpoint, 
                'vsadmin', 
                vsadminPassword,
                `cifs create -cifs-server ${cifsServerName} -workgroup WORKGROUP`
            );
            console.log('CIFS server create result:', result);
        } catch (err) {
            if (err.message?.includes('already exists') || err.output?.includes('already exists') ||
                err.message?.includes('Only one CIFS server')) {
                console.log('CIFS server already exists, continuing...');
            } else {
                console.warn('CIFS server create warning:', err.message);
            }
        }
        
        // Step 2: Create local SMB user via REST API (non-interactive, includes password)
        console.log('Step 2: Creating local SMB user via REST API...');
        const localUserName = `${cifsServerName}\\smbuser`;
        try {
            const userResult = await ontapRestCall(
                managementEndpoint,
                'vsadmin',
                vsadminPassword,
                'POST',
                '/protocols/cifs/local-users',
                {
                    svm: { name: svmName },
                    name: localUserName,
                    password: smbUserPassword,
                    full_name: 'SMB Mount User',
                    account_disabled: false
                }
            );
            console.log('User create result:', userResult);
        } catch (err) {
            if (err.message?.includes('already exists') || err.message?.includes('655736')) {
                console.log('User already exists, deleting and recreating to reset password...');
                // User exists - delete and recreate to ensure password is fresh without "must change" flag
                try {
                    // Get the user's SID first via REST API
                    const usersResponse = await ontapRestCall(
                        managementEndpoint,
                        'vsadmin',
                        vsadminPassword,
                        'GET',
                        `/protocols/cifs/local-users?svm.name=${encodeURIComponent(svmName)}&name=${encodeURIComponent(localUserName)}`
                    );
                    
                    if (usersResponse.data?.records?.length > 0) {
                        const userSid = usersResponse.data.records[0].sid;
                        const svmUuid = usersResponse.data.records[0].svm?.uuid;
                        console.log(`Found existing user with SID: ${userSid}, SVM UUID: ${svmUuid}`);
                        
                        // Delete the existing user
                        try {
                            await ontapRestCall(
                                managementEndpoint,
                                'vsadmin',
                                vsadminPassword,
                                'DELETE',
                                `/protocols/cifs/local-users/${svmUuid}/${userSid}`
                            );
                            console.log('Existing user deleted');
                        } catch (deleteErr) {
                            console.warn('Failed to delete user:', deleteErr.message);
                        }
                        
                        // Recreate the user with fresh password
                        try {
                            await ontapRestCall(
                                managementEndpoint,
                                'vsadmin',
                                vsadminPassword,
                                'POST',
                                '/protocols/cifs/local-users',
                                {
                                    svm: { name: svmName },
                                    name: localUserName,
                                    password: smbUserPassword,
                                    full_name: 'SMB Mount User',
                                    account_disabled: false
                                }
                            );
                            console.log('User recreated with fresh password');
                        } catch (createErr) {
                            console.warn('Failed to recreate user:', createErr.message);
                        }
                    } else {
                        console.warn('Could not find existing user to update');
                    }
                } catch (updateErr) {
                    console.warn('Failed to update user:', updateErr.message);
                }
            } else {
                console.warn('User create warning:', err.message);
            }
        }
        
        // Step 3: Create SMB share for the volume (via SSH)
        console.log('Step 3: Creating SMB share...');
        try {
            const result = await executeOntapCommand(
                managementEndpoint,
                'vsadmin',
                vsadminPassword,
                `cifs share create -share-name vol1 -path /vol1`
            );
            console.log('Share create result:', result);
        } catch (err) {
            if (err.message?.includes('already exists') || err.output?.includes('already exists') ||
                err.message?.includes('duplicate entry') || err.output?.includes('duplicate entry')) {
                console.log('Share already exists, continuing...');
            } else {
                console.warn('Share create warning:', err.message);
            }
        }
        
        // Step 4: Share access for the SMB user only (replaces the Everyone
        // entry ONTAP gives a new share)
        console.log('Step 4: Setting share permissions...');
        try {
            await applyShareAcl(managementEndpoint, vsadminPassword, 'vol1', localUserName);
        } catch (err) {
            console.warn('Share access warning:', err.message);
        }
        
        // Step 5: Change volume security style to UNIX for proper NFS access
        // UNIX security style works best for multi-protocol without AD; SMB
        // users map to the default UNIX user (pcuser, 65534). The volume root
        // is 1777 (sticky: users can't remove each other's files) owned by
        // 65534, so NFS and SMB users of the attached workstations can write.
        // Which workstations reach the volume at all is set by the export
        // policy.
        console.log('Step 5: Setting volume to UNIX security style...');
        try {
            const result = await executeOntapCommand(
                managementEndpoint,
                'vsadmin',
                vsadminPassword,
                `volume modify -volume *_vol1 -security-style unix -unix-permissions 1777 -user 65534 -group 65534`,
                30000
            );
            if (result.code !== 0) throw new Error(result.output);
            console.log('Volume security style set to UNIX, root 1777 owned by 65534');
        } catch (err) {
            console.warn('Volume security style change warning:', err.message);
        }
        
        // Update the secret with SMB credentials
        console.log('Updating secret with SMB credentials...');
        credentials.smbUser = localUserName;
        credentials.smbPassword = smbUserPassword;
        credentials.cifsServerName = cifsServerName;
        credentials.shareName = 'vol1';
        
        await secretsManager.send(new UpdateSecretCommand({
            SecretId: `/${PASCAL_CASE_NAME}/Storage/${storageId}/OntapAdminCredentials`,
            SecretString: JSON.stringify(credentials)
        }));
        
        // Wait a moment and check for SMB endpoint
        console.log('Waiting for SMB endpoint to become available...');
        await new Promise(resolve => setTimeout(resolve, 5000));
        
        const updatedSvmResponse = await fsx.send(new DescribeStorageVirtualMachinesCommand({
            StorageVirtualMachineIds: [svmId]
        }));
        const updatedSvm = updatedSvmResponse.StorageVirtualMachines?.[0];
        const newSmbEndpoint = updatedSvm?.Endpoints?.Smb?.DNSName;
        
        console.log('CIFS configuration completed. SMB endpoint:', newSmbEndpoint);
        
        return {
            ...event,
            cifsConfigured: true,
            nfsConfigured,
            cifsServerName,
            smbEndpoint: newSmbEndpoint || managementEndpoint,
            smbUser: localUserName,
            shareName: 'vol1'
        };
        
    } catch (error) {
        console.error('Error configuring CIFS:', error);
        // Don't fail the whole storage creation - return error info but continue
        return {
            ...event,
            cifsConfigured: false,
            nfsConfigured: false,
            cifsError: error.message,
            reason: `CIFS configuration failed: ${error.message}`
        };
    }
};

const IPV4_PATTERN = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * NFS export rules for an MRM volume: one rule that matches only the given
 * workstation IPs. Root on a client maps to the anonymous user (65534), as
 * does any unauthenticated request. With no clients the list is empty, and
 * an export policy with no rules denies every client.
 */
function exportRules(clientIps) {
    const clients = [...new Set(clientIps || [])].filter((ip) => IPV4_PATTERN.test(ip)).sort();
    if (clients.length === 0) return [];
    return [{
        clients: clients.map((ip) => ({ match: ip })),
        protocols: ['nfs'],
        ro_rule: ['sys'],
        rw_rule: ['sys'],
        superuser: ['none'],
        anonymous_user: '65534',
    }];
}

/**
 * Replace every rule of the SVM's `default` export policy (the policy MRM's
 * volume uses) with exportRules(clientIps). ONTAP REST PATCH on an export
 * policy replaces its whole rule list. Returns the client list applied.
 */
async function applyNfsExportPolicy(managementEndpoint, vsadminPassword, svmName, clientIps) {
    const rules = exportRules(clientIps);
    const clients = rules.length ? rules[0].clients.map((c) => c.match) : [];
    const found = await ontapRestCall(
        managementEndpoint, 'vsadmin', vsadminPassword, 'GET',
        `/protocols/nfs/export-policies?svm.name=${encodeURIComponent(svmName)}&name=default&fields=id`
    );
    const policyId = found.data?.records?.[0]?.id;
    if (policyId === undefined || policyId === null) {
        throw new Error(`Export policy "default" not found on SVM ${svmName}`);
    }
    await ontapRestCall(
        managementEndpoint, 'vsadmin', vsadminPassword, 'PATCH',
        `/protocols/nfs/export-policies/${encodeURIComponent(policyId)}`,
        { rules }
    );
    console.log(`NFS export policy "default" on ${svmName}: ${clients.length} client(s) allowed${clients.length ? ` (${clients.join(', ')})` : ''}`);
    return clients;
}

/** True when an ONTAP CLI result is a success or an "already there" error. */
function cliOkOrExists(result, ...okPatterns) {
    if (result.code === 0) return true;
    const text = `${result.output || ''} ${result.error || ''}`;
    return okPatterns.some((p) => text.includes(p));
}

/**
 * SMB share ACL: Full_Control for the storage's SMB user only. ONTAP creates
 * a new share with Everyone / Full_Control; that entry is removed once the
 * SMB user's entry is in place.
 */
async function applyShareAcl(managementEndpoint, vsadminPassword, shareName, smbUser) {
    if (!/^[A-Za-z0-9_-]+$/.test(shareName || '') || !/^[A-Za-z0-9_-]+\\[A-Za-z0-9_.-]+$/.test(smbUser || '')) {
        throw new Error('Invalid share name or SMB user');
    }
    const grant = await executeOntapCommand(
        managementEndpoint, 'vsadmin', vsadminPassword,
        `cifs share access-control create -share ${shareName} -user-or-group ${smbUser} -permission Full_Control`
    );
    if (!cliOkOrExists(grant, 'duplicate entry', 'already exists')) {
        throw new Error(`Could not grant ${smbUser} on share ${shareName}: ${grant.output}`);
    }
    const remove = await executeOntapCommand(
        managementEndpoint, 'vsadmin', vsadminPassword,
        `cifs share access-control delete -share ${shareName} -user-or-group Everyone`
    );
    if (!cliOkOrExists(remove, 'There are no entries matching', "entry doesn't exist", 'does not exist')) {
        throw new Error(`Could not remove Everyone from share ${shareName}: ${remove.output}`);
    }
    console.log(`Share ${shareName}: Full_Control for ${smbUser} only`);
}

/**
 * Apply the access rules to one MRM ONTAP storage: the NFS export rule for
 * clientIps and, when SMB is configured, the share ACL for its SMB user.
 */
async function applyAccess(storageId, svmId, clientIps) {
    const svmResponse = await fsx.send(new DescribeStorageVirtualMachinesCommand({ StorageVirtualMachineIds: [svmId] }));
    const svm = svmResponse.StorageVirtualMachines?.[0];
    const managementEndpoint = svm?.Endpoints?.Management?.DNSName;
    if (!svm || !managementEndpoint) throw new Error(`SVM ${svmId} or its management endpoint not found`);
    const secretResponse = await secretsManager.send(new GetSecretValueCommand({
        SecretId: `/${PASCAL_CASE_NAME}/Storage/${storageId}/OntapAdminCredentials`
    }));
    const credentials = JSON.parse(secretResponse.SecretString);
    const clients = await applyNfsExportPolicy(managementEndpoint, credentials.vsadminPassword, svm.Name, clientIps);
    if (credentials.smbUser) {
        await applyShareAcl(managementEndpoint, credentials.vsadminPassword, credentials.shareName || 'vol1', credentials.smbUser);
    }
    return { storageId, clients };
}

async function scanAll(TableName, ProjectionExpression, ExpressionAttributeNames) {
    const items = [];
    let ExclusiveStartKey;
    do {
        const page = await dynamodb.send(new ScanCommand({ TableName, ProjectionExpression, ExpressionAttributeNames, ExclusiveStartKey }));
        items.push(...(page.Items || []));
        ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
}

/**
 * NFS clients allowed on each ONTAP storage: the private IPs of the Linux
 * and macOS workstations it is attached to with Auto mount on (as for
 * Mountpoint for S3 grants), in the storage's Region. A
 * workstation keeps its private IP across stop and start (the console
 * refreshes the recorded IP from EC2). Windows workstations mount over SMB,
 * which the export policy does not govern.
 */
async function assignedClients() {
    const storages = (await scanAll(STORAGE_TABLE_NAME, '#id, #type, #region, #outputs, #svm',
        { '#id': 'storageId', '#type': 'type', '#region': 'region', '#outputs': 'parsedOutputs', '#svm': 'svmId' }))
        .filter((s) => s.type === 'fsx-ontap');
    const workstations = await scanAll(WORKSTATION_TABLE_NAME, '#id, #platform, #region, #ip, #storage',
        { '#id': 'instanceId', '#platform': 'platform', '#region': 'region', '#ip': 'privateIpAddress', '#storage': 'storageConfig' });
    return storages.map((storage) => {
        let parsed = {};
        try { parsed = typeof storage.parsedOutputs === 'string' ? JSON.parse(storage.parsedOutputs) : (storage.parsedOutputs || {}); } catch (e) { parsed = {}; }
        const storageRegion = storage.region || PRIMARY_REGION;
        const clientIps = workstations
            .filter((w) => w.storageConfig?.[storage.storageId]?.autoMount === true)
            .filter((w) => (w.platform || 'windows').toLowerCase() !== 'windows')
            .filter((w) => (w.region || PRIMARY_REGION) === storageRegion)
            .map((w) => w.privateIpAddress)
            .filter((ip) => {
                if (IPV4_PATTERN.test(ip || '')) return true;
                console.warn(`A workstation attached to ${storage.storageId} has no private IP on record; it is left out`);
                return false;
            });
        return { storageId: storage.storageId, region: storageRegion, svmId: storage.svmId || parsed.svmId, clientIps };
    });
}

/**
 * Apply the access rules to every ONTAP storage from the current
 * attachments. Runs on attach, detach and workstation delete, and on deploy.
 * Storage in another Region goes to that Region's hub function.
 */
async function syncAll() {
    const results = [];
    for (const target of await assignedClients()) {
        try {
            if (!target.svmId) throw new Error('No SVM ID');
            if (target.region !== PRIMARY_REGION) {
                const regional = await invokeRegionalLambda(target.region, {
                    action: 'applyAccess', storageId: target.storageId, svmId: target.svmId, clientIps: target.clientIps,
                });
                if (!regional || regional.status !== 'applied') throw new Error(`Regional function in ${target.region} did not apply the rules`);
                results.push({ storageId: target.storageId, status: 'applied', clients: regional.clients });
            } else {
                const applied = await applyAccess(target.storageId, target.svmId, target.clientIps);
                results.push({ ...applied, status: 'applied' });
            }
        } catch (error) {
            console.error(`Access rules for ONTAP storage ${target.storageId} failed:`, error.message);
            results.push({ storageId: target.storageId, status: 'failed', error: error.message });
        }
    }
    return { success: results.every((r) => r.status === 'applied'), results };
}

// Exported for unit tests.
exports.generatePassword = generatePassword;
exports.exportRules = exportRules;
