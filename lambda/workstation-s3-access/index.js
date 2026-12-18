// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Workstation S3 Access Lambda
 *
 * Grants each Mountpoint for S3 storage to the workstations it is attached
 * to with auto mount on, matched by the instance role session name (the
 * instance ID). The grants for every storage are packed into a fixed set of
 * customer managed policies on the workstation instance role
 * (<prefix>1 .. <prefix>POLICY_COUNT), rewritten on every change:
 * - one block of statements per storage: a single statement without a
 *   prefix, a ListBucket statement plus an object statement with one;
 * - a storage keeps the policy it is in while it still fits there, so a
 *   change does not move other storages between policies; storages that
 *   are new or have outgrown their policy go into the first policy with
 *   room;
 * - a storage that fits nowhere gets no grant and is reported in `full`.
 *
 * Invocations:
 * - CloudFormation custom resource (Provider framework): Create and Update
 *   sync every storage, so existing attachments get their grants on
 *   upgrade. Delete detaches and deletes the policies so the role can be
 *   deleted.
 * - Direct: { action: 'sync' } from the S3 mount manager and the
 *   workstation manager. Returns { changed, full: [storageId...] }.
 */

const {
    IAMClient,
    GetPolicyCommand,
    GetPolicyVersionCommand,
    CreatePolicyCommand,
    CreatePolicyVersionCommand,
    ListPolicyVersionsCommand,
    DeletePolicyVersionCommand,
    DeletePolicyCommand,
    ListPoliciesCommand,
    AttachRolePolicyCommand,
    DetachRolePolicyCommand,
    ListAttachedRolePoliciesCommand,
} = require('@aws-sdk/client-iam');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand } = require('@aws-sdk/lib-dynamodb');

const iam = new IAMClient({});
const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const STORAGE_TABLE_NAME = process.env.STORAGE_TABLE_NAME;
const WORKSTATION_TABLE_NAME = process.env.WORKSTATION_TABLE_NAME;
const ROLE_NAME = process.env.WORKSTATION_ROLE_NAME;
// Path such as /MediaResourceManager/workstation-s3/ (starts and ends with /)
const POLICY_PATH = process.env.POLICY_PATH;
// Name prefix such as MediaResourceManager-WorkstationS3-; policies are <prefix>1..N
const POLICY_NAME_PREFIX = process.env.POLICY_NAME_PREFIX;
// arn:<partition>:iam::<account>:policy
const POLICY_ARN_BASE = process.env.POLICY_ARN_BASE;
const S3_ARN_BASE = process.env.S3_ARN_BASE || 'arn:aws:s3:::';
const POLICY_COUNT = Number(process.env.POLICY_COUNT || 4);
// IAM allows 6,144 characters per managed policy (whitespace not counted).
// Documents are written without whitespace, and the limit keeps headroom.
const POLICY_CHAR_LIMIT = Number(process.env.POLICY_CHAR_LIMIT || 6100);

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const INSTANCE_ID_RE = /^i-[0-9a-f]{8,17}$/;
const STORAGE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const RETRYABLE = new Set([
    'EntityAlreadyExistsException',
    'NoSuchEntityException',
    'ConcurrentModificationException',
    'DeleteConflictException',
    'LimitExceededException',
]);
// {"Version":"2012-10-17","Statement":[]}
const DOCUMENT_OVERHEAD = JSON.stringify({ Version: '2012-10-17', Statement: [] }).length;

exports.handler = async (event) => {
    if (event.RequestType) {
        console.log(`Custom resource ${event.RequestType}`);
        if (event.RequestType === 'Delete') {
            // Best effort: a failure here must not block a stack delete or
            // rollback. A policy left attached makes the role delete fail
            // with a message that names it.
            try {
                await removeAll();
            } catch (error) {
                console.error('Failed to remove workstation S3 policies:', error);
            }
            return { PhysicalResourceId: 'workstation-s3-access' };
        }
        const result = await syncWithRetry();
        if (result.full.length > 0) {
            const message = fullMessage(result.full);
            console.error(message);
            // Fail the first deploy (its rollback restores the previous role
            // policies). A failed Update would also fail its own rollback.
            if (event.RequestType === 'Create') throw new Error(message);
        }
        return { PhysicalResourceId: 'workstation-s3-access' };
    }

    if (event.action !== 'sync') {
        throw new Error(`Unknown action: ${event.action}`);
    }
    const result = await syncWithRetry();
    if (result.full.length > 0) {
        result.message = fullMessage(result.full);
        console.error(result.message);
    }
    return result;
};

function fullMessage(storageIds) {
    return `Mountpoint for S3 access is full: storage ${storageIds.join(', ')} has no grant. ` +
        `The ${POLICY_COUNT} workstation S3 policies hold at most about ${POLICY_COUNT * POLICY_CHAR_LIMIT} characters of grants. ` +
        'Switch Auto mount off for storage that workstations do not need to free space.';
}

/**
 * Instance IDs whose storageConfig has the storage with auto mount on. The
 * console's "Auto mount" switch is how a storage is attached to and detached
 * from a workstation.
 */
function attachedInstanceIds(workstations, storageId) {
    return workstations
        .filter((w) => w.storageConfig?.[storageId]?.autoMount === true)
        .map((w) => w.instanceId)
        .filter((id) => INSTANCE_ID_RE.test(id || ''))
        .sort();
}

/**
 * The storage fields that reach the policy, or null when they can't be used
 * safely in an IAM resource ARN.
 */
function validStorage(storage) {
    if (!storage || storage.type !== 'mountpoint-s3' || !STORAGE_ID_RE.test(storage.storageId || '')) return null;
    const bucketName = storage.bucketName;
    const prefix = storage.prefix || '';
    if (!BUCKET_RE.test(bucketName || '')) return null;
    // IAM treats * and ? as wildcards and ${...} as a policy variable.
    if (typeof prefix !== 'string' || prefix.length > 1024 || /[*?$\u0000-\u001f]/.test(prefix)) return null;
    return { storageId: storage.storageId, bucketName, prefix, accessMode: storage.accessMode, allowDelete: storage.allowDelete };
}

const sidFor = (storageId) => `S${storageId.replace(/[^A-Za-z0-9]/g, '')}`;

/**
 * Statements for one storage and a set of instances. Object actions follow
 * the storage's access mode, as the mount options do in s3-mount-manager.
 * The first statement's Sid names the storage, so the next sync can keep it
 * in the same policy.
 */
function storageStatements(storage, instanceIds) {
    const bucketArn = `${S3_ARN_BASE}${storage.bucketName}`;
    const userIds = { 'aws:userid': instanceIds.map((id) => `*:${id}`) };
    const objectActions = ['s3:GetObject'];
    if (storage.accessMode !== 'read-only') objectActions.push('s3:PutObject');
    if (storage.accessMode === 'read-write' && storage.allowDelete) objectActions.push('s3:DeleteObject');

    if (!storage.prefix) {
        return [{
            Sid: sidFor(storage.storageId),
            Effect: 'Allow',
            Action: ['s3:ListBucket', ...objectActions],
            Resource: [bucketArn, `${bucketArn}/*`],
            Condition: { StringLike: userIds },
        }];
    }
    // ListBucket is limited to the prefix, which needs its own statement:
    // s3:prefix is absent on object requests.
    return [
        {
            Sid: sidFor(storage.storageId),
            Effect: 'Allow',
            Action: 's3:ListBucket',
            Resource: bucketArn,
            Condition: { StringLike: { ...userIds, 's3:prefix': `${storage.prefix}*` } },
        },
        {
            Effect: 'Allow',
            Action: objectActions.length === 1 ? objectActions[0] : objectActions,
            Resource: `${bucketArn}/${storage.prefix}*`,
            Condition: { StringLike: userIds },
        },
    ];
}

/** Characters a list of statements adds to a policy document. */
const blockSize = (statements) => JSON.stringify(statements).length - 2 + 1;

/**
 * Pack the grants into POLICY_COUNT policies.
 * @param grants [{ storage, instanceIds }]
 * @param previous Map of Sid -> policy index from the current documents
 * @returns { policies: [statements[]], full: [storageId] }
 */
function packGrants(grants, previous = new Map()) {
    const policies = Array.from({ length: POLICY_COUNT }, () => []);
    const used = Array(POLICY_COUNT).fill(DOCUMENT_OVERHEAD - 1);
    const full = [];
    const blocks = grants
        .map((g) => ({ storageId: g.storage.storageId, statements: storageStatements(g.storage, g.instanceIds) }))
        .map((b) => ({ ...b, size: blockSize(b.statements), previous: previous.get(b.statements[0].Sid) }))
        .sort((a, b) => (a.storageId < b.storageId ? -1 : a.storageId > b.storageId ? 1 : 0));

    const fits = (i, block) => used[i] + block.size <= POLICY_CHAR_LIMIT;
    const place = (i, block) => {
        policies[i].push(...block.statements);
        used[i] += block.size;
    };

    const unplaced = [];
    for (const block of blocks) {
        if (block.previous !== undefined && block.previous < POLICY_COUNT && fits(block.previous, block)) {
            place(block.previous, block);
        } else {
            unplaced.push(block);
        }
    }
    // Storages that already had a grant go first, so a new storage can't
    // take the room of one that is in use.
    unplaced.sort((a, b) => (a.previous === undefined) - (b.previous === undefined));
    for (const block of unplaced) {
        const i = policies.findIndex((_, index) => fits(index, block));
        if (i >= 0) place(i, block);
        else full.push(block.storageId);
    }
    return { policies, full };
}

async function scanAll(params) {
    const items = [];
    let ExclusiveStartKey;
    do {
        const page = await dynamodb.send(new ScanCommand({ ...params, ExclusiveStartKey }));
        items.push(...(page.Items || []));
        ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return items;
}

async function listOwnPolicies() {
    const policies = [];
    let Marker;
    do {
        const page = await iam.send(new ListPoliciesCommand({ Scope: 'Local', PathPrefix: POLICY_PATH, Marker }));
        policies.push(...(page.Policies || []));
        Marker = page.IsTruncated ? page.Marker : undefined;
    } while (Marker);
    return policies.filter((p) => p.PolicyName.startsWith(POLICY_NAME_PREFIX));
}

async function listAttachedArns() {
    const arns = new Set();
    let Marker;
    do {
        const page = await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: ROLE_NAME, PathPrefix: POLICY_PATH, Marker }));
        for (const p of page.AttachedPolicies || []) arns.add(p.PolicyArn);
        Marker = page.IsTruncated ? page.Marker : undefined;
    } while (Marker);
    return arns;
}

const policyName = (index) => `${POLICY_NAME_PREFIX}${index + 1}`;
const policyArn = (index) => `${POLICY_ARN_BASE}${POLICY_PATH}${policyName(index)}`;

/** The default version document of a policy, or undefined when it does not exist. */
async function currentDocument(arn) {
    try {
        const { Policy } = await iam.send(new GetPolicyCommand({ PolicyArn: arn }));
        const { PolicyVersion } = await iam.send(new GetPolicyVersionCommand({ PolicyArn: arn, VersionId: Policy.DefaultVersionId }));
        return decodeURIComponent(PolicyVersion.Document);
    } catch (error) {
        if (error.name === 'NoSuchEntityException') return undefined;
        throw error;
    }
}

async function syncWithRetry() {
    // The workstation manager and the mount manager can start a sync at the
    // same time; a conflict is retried from fresh reads.
    for (let attempt = 1; ; attempt++) {
        try {
            return await syncAll();
        } catch (error) {
            if (attempt >= 3 || !RETRYABLE.has(error.name)) throw error;
            console.warn(`Retrying sync after ${error.name}: ${error.message}`);
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
        }
    }
}

async function syncAll() {
    const [workstations, storages] = await Promise.all([
        scanAll({ TableName: WORKSTATION_TABLE_NAME, ProjectionExpression: 'instanceId, storageConfig' }),
        scanAll({
            TableName: STORAGE_TABLE_NAME,
            ProjectionExpression: 'storageId, #type, bucketName, prefix, accessMode, allowDelete',
            FilterExpression: '#type = :type',
            ExpressionAttributeNames: { '#type': 'type' },
            ExpressionAttributeValues: { ':type': 'mountpoint-s3' },
        }),
    ]);

    const grants = [];
    for (const item of storages) {
        const storage = validStorage(item);
        if (!storage) {
            console.warn(`Storage ${item.storageId} has a bucket name or prefix that can't be granted`);
            continue;
        }
        const instanceIds = attachedInstanceIds(workstations, storage.storageId);
        if (instanceIds.length > 0) grants.push({ storage, instanceIds });
    }

    const documents = [];
    const previous = new Map();
    for (let i = 0; i < POLICY_COUNT; i++) {
        const text = await currentDocument(policyArn(i));
        documents.push(text);
        for (const statement of text ? JSON.parse(text).Statement || [] : []) {
            if (statement.Sid) previous.set(statement.Sid, i);
        }
    }

    const { policies, full } = packGrants(grants, previous);
    const attached = await listAttachedArns();
    let changed = false;
    for (let i = 0; i < POLICY_COUNT; i++) {
        if (policies[i].length === 0) {
            changed = (await removePolicy(policyArn(i), attached, documents[i] !== undefined)) || changed;
            continue;
        }
        const document = JSON.stringify({ Version: '2012-10-17', Statement: policies[i] });
        changed = (await putPolicy(i, document, documents[i])) || changed;
        if (!attached.has(policyArn(i))) {
            await attach(policyArn(i));
            attached.add(policyArn(i));
            changed = true;
        }
    }

    // Policies under the path that are not one of the fixed set
    for (const policy of await listOwnPolicies()) {
        const index = Number(policy.PolicyName.slice(POLICY_NAME_PREFIX.length)) - 1;
        if (!(Number.isInteger(index) && index >= 0 && index < POLICY_COUNT)) {
            changed = (await removePolicy(policy.Arn, attached, true)) || changed;
        }
    }

    const granted = grants.length - full.length;
    console.log(`Workstation S3 access: ${granted} storage grant(s) in ${policies.filter((p) => p.length).length} polic(ies), full: ${full.length}, changed: ${changed}`);
    return { changed, full };
}

async function attach(arn) {
    try {
        await iam.send(new AttachRolePolicyCommand({ RoleName: ROLE_NAME, PolicyArn: arn }));
    } catch (error) {
        if (error.name === 'LimitExceededException') {
            throw new Error(`Can't attach ${arn} to ${ROLE_NAME}: the role has reached the IAM quota "Managed policies per role". Detach a managed policy that was added to the role outside the product.`);
        }
        throw error;
    }
}

/** Create the policy or add a default version when the document differs. */
async function putPolicy(index, document, current) {
    if (current === undefined) {
        await iam.send(new CreatePolicyCommand({
            PolicyName: policyName(index),
            Path: POLICY_PATH,
            PolicyDocument: document,
            Description: 'Mountpoint for S3 storage access for the workstations it is attached to',
        }));
        return true;
    }
    if (JSON.stringify(JSON.parse(current)) === document) return false;

    // A policy keeps at most 5 versions; only the default one is needed.
    await deleteOldVersions(policyArn(index));
    await iam.send(new CreatePolicyVersionCommand({ PolicyArn: policyArn(index), PolicyDocument: document, SetAsDefault: true }));
    return true;
}

async function deleteOldVersions(arn) {
    const { Versions } = await iam.send(new ListPolicyVersionsCommand({ PolicyArn: arn }));
    for (const version of Versions || []) {
        if (version.IsDefaultVersion) continue;
        try {
            await iam.send(new DeletePolicyVersionCommand({ PolicyArn: arn, VersionId: version.VersionId }));
        } catch (error) {
            if (error.name !== 'NoSuchEntityException') throw error;
        }
    }
}

/** Detach and delete a policy. Returns whether anything was removed. */
async function removePolicy(arn, attached, exists) {
    let changed = false;
    if (attached.has(arn)) {
        try {
            await iam.send(new DetachRolePolicyCommand({ RoleName: ROLE_NAME, PolicyArn: arn }));
        } catch (error) {
            if (error.name !== 'NoSuchEntityException') throw error;
        }
        attached.delete(arn);
        changed = true;
    }
    if (!exists) return changed;
    try {
        await deleteOldVersions(arn);
        await iam.send(new DeletePolicyCommand({ PolicyArn: arn }));
        changed = true;
    } catch (error) {
        if (error.name !== 'NoSuchEntityException') throw error;
    }
    return changed;
}

async function removeAll() {
    const attached = await listAttachedArns();
    for (const policy of await listOwnPolicies()) {
        await removePolicy(policy.Arn, attached, true);
    }
}

exports._test = { attachedInstanceIds, validStorage, storageStatements, packGrants, blockSize, DOCUMENT_OVERHEAD };
