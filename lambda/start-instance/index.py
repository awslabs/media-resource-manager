# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

import json
import os
import boto3
from datetime import datetime


def resolve_join_domain(workstation, platform):
    """Whether the start flow treats the workstation as domain-joined.

    Only Windows workstations join the domain. New records store joinDomain;
    a record without it but with a domainId is domain-joined. Records with
    neither predate the field: use the Join Domain default the console uses
    for this deployment (DEFAULT_WINDOWS_JOIN_DOMAIN: 'false' with Cognito
    sign-in, 'true' with AD sign-in).
    """
    if str(platform).lower() != 'windows':
        return False
    join_domain = workstation.get('joinDomain')
    if isinstance(join_domain, bool):
        return join_domain
    if workstation.get('domainId'):
        return True
    return os.environ.get('DEFAULT_WINDOWS_JOIN_DOMAIN', 'false') == 'true'


def request_pending_logon_script(workstation, instance_id, workstation_region):
    """A regional hub workstation whose SMB mount secret was rewritten while
    it was stopped (smbScriptPending) gets its current logon script at this
    start: the SMB mount manager waits for the SSM agent, sends the script and
    clears the flag. In the primary Region ec2-state-handler does this when
    the instance reaches running; EC2 events of hub Regions don't reach it.
    """
    function_name = os.environ.get('SMB_MOUNT_MANAGER_FUNCTION')
    if not function_name or workstation.get('smbScriptPending') is not True:
        return
    if workstation_region == os.environ.get('AWS_REGION'):
        return
    try:
        boto3.client('lambda').invoke(
            FunctionName=function_name,
            InvocationType='Event',
            Payload=json.dumps({'action': 'refreshPending', 'instanceId': instance_id}),
        )
        print(f"Pending logon script requested for {instance_id}")
    except Exception as e:
        # The start goes on; the flag stays set for the next start.
        print(f"Could not request the pending logon script for {instance_id}: {type(e).__name__}")


def handler(event, context):
    instance_id = event['instanceId']
    
    # Get DynamoDB client (always in primary region)
    dynamodb = boto3.resource('dynamodb')
    table = dynamodb.Table(os.environ['WORKSTATION_TABLE_NAME'])
    
    try:
        # Get workstation details from DynamoDB to determine platform and region
        workstation = table.get_item(Key={'instanceId': instance_id}).get('Item', {})
        platform = workstation.get('platform', 'windows')  # Default to windows for backward compatibility
        join_domain = resolve_join_domain(workstation, platform)
        workstation_region = workstation.get('region', os.environ.get('AWS_REGION'))
        
        print(f"Starting instance {instance_id}, platform: {platform}, joinDomain: {join_domain}, region: {workstation_region}")
        
        # Create EC2 client for the workstation's region
        ec2 = boto3.client('ec2', region_name=workstation_region)
        
        # Start the instance
        ec2.start_instances(InstanceIds=[instance_id])
        print(f"Started instance {instance_id} in region {workstation_region}")
        
        # Update DynamoDB to set dcvStatus to starting and instanceStartTime
        current_time = datetime.utcnow().isoformat() + 'Z'
        table.update_item(
            Key={'instanceId': instance_id},
            UpdateExpression='SET dcvStatus = :status, instanceStartTime = :startTime, updatedAt = :updatedAt',
            ExpressionAttributeValues={
                ':status': 'starting',
                ':startTime': current_time,
                ':updatedAt': current_time
            }
        )

        request_pending_logon_script(workstation, instance_id, workstation_region)
        
        return {
            **event,
            'instanceStarted': True,
            'platform': platform,
            'joinDomain': join_domain,
            'region': workstation_region
        }
    except Exception as e:
        print(f"Error starting instance {instance_id}: {str(e)}")
        return {
            **event,
            'instanceStarted': False,
            'error': str(e)
        }