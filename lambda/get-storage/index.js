// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const { requestSummary } = require('../shared/log-redact');
const { getCallerIdentity, assigneeIds, forbidden } = require('../shared/authz');

const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION });
const dynamodb = DynamoDBDocumentClient.from(dynamoClient);

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
  'Access-Control-Allow-Methods': 'GET,OPTIONS'
};

// The fields a non-admin gets for a storage attached to one of their
// workstations: what the workstation details page lists.
const USER_FIELDS = ['storageId', 'name', 'type'];

/**
 * Whether storageId is attached (storageConfig) to a workstation assigned to
 * the caller. Uses the same assignee ids as the workstation details route,
 * so a federated Identity Center user also matches their bare email.
 */
async function isAttachedToCallersWorkstation(event, storageId) {
  for (const userId of assigneeIds(event)) {
    let ExclusiveStartKey;
    do {
      const page = await dynamodb.send(new QueryCommand({
        TableName: process.env.WORKSTATION_TABLE_NAME,
        IndexName: 'user-assignment-index',
        KeyConditionExpression: 'assignedUserId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
        ProjectionExpression: 'instanceId, storageConfig',
        ExclusiveStartKey
      }));
      if ((page.Items || []).some(w => w.storageConfig && Object.prototype.hasOwnProperty.call(w.storageConfig, storageId))) {
        return true;
      }
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
  }
  return false;
}

exports.handler = async (event) => {
  console.log('GetStorage event:', JSON.stringify(requestSummary(event)));
  
  try {
    if (event.httpMethod === 'OPTIONS') {
      return {
        statusCode: 200,
        headers: corsHeaders,
        body: ''
      };
    }

    const storageId = event.pathParameters?.storageId;
    
    if (!storageId) {
      return {
        statusCode: 400,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'Storage ID is required' })
      };
    }

    // Admins read every storage. Other users read only a storage attached to
    // one of their workstations; any other ID, missing or not, gets the same 403.
    const { isAdmin } = getCallerIdentity(event);
    if (!isAdmin && !(await isAttachedToCallersWorkstation(event, storageId))) {
      return forbidden('Access denied.');
    }
    
    const result = await dynamodb.send(new GetCommand({
      TableName: process.env.STORAGE_TABLE_NAME,
      Key: { storageId }
    }));
    
    if (!result.Item) {
      return {
        statusCode: 404,
        headers: corsHeaders,
        body: JSON.stringify({ error: 'Storage resource not found' })
      };
    }

    const item = isAdmin
      ? result.Item
      : Object.fromEntries(USER_FIELDS.filter(f => result.Item[f] !== undefined).map(f => [f, result.Item[f]]));
    
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify(item)
    };
  } catch (error) {
    console.error('Error getting storage resource:', error);
    return {
      statusCode: 500,
      headers: corsHeaders,
      body: JSON.stringify({ error: 'Failed to retrieve storage resource' })
    };
  }
};
