// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

const { EC2Client, RunInstancesCommand, DescribeImagesCommand } = require('@aws-sdk/client-ec2');
const { DynamoDBDocumentClient, PutCommand, QueryCommand, GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');

// Default clients for primary region
const dynamodb = DynamoDBDocumentClient.from(new DynamoDBClient());
const ssm = new SSMClient();

// Helper to create EC2 client for specific region
function getEC2Client(region) {
    if (region && region !== process.env.AWS_REGION) {
        return new EC2Client({ region });
    }
    return new EC2Client();
}

/**
 * Generate a unique hostname using atomic DynamoDB counter
 */
async function generateHostname() {
    const pascalCaseName = process.env.PASCAL_CASE_NAME;
    const hostnameCounterTable = process.env.HOSTNAME_COUNTER_TABLE_NAME;

    // Get hostname configuration from SSM Parameter Store
    let hostnamePrefix = 'vdi-';
    let hostnameDigits = 4;

    try {
        const [prefixResult, digitsResult] = await Promise.all([
            ssm.send(new GetParameterCommand({ 
                Name: `/${pascalCaseName}/Workstation/HostnamePrefix` 
            })).catch(() => null),
            ssm.send(new GetParameterCommand({ 
                Name: `/${pascalCaseName}/Workstation/HostnameDigits` 
            })).catch(() => null)
        ]);

        if (prefixResult?.Parameter?.Value) {
            hostnamePrefix = prefixResult.Parameter.Value;
        }
        if (digitsResult?.Parameter?.Value) {
            hostnameDigits = parseInt(digitsResult.Parameter.Value, 10);
        }
    } catch (error) {
        console.warn('Could not fetch hostname config from SSM, using defaults:', error.message);
    }

    // Atomic increment of the counter using DynamoDB UpdateItem
    const updateResult = await dynamodb.send(new UpdateCommand({
        TableName: hostnameCounterTable,
        Key: { prefix: hostnamePrefix },
        UpdateExpression: 'SET #counter = if_not_exists(#counter, :zero) + :inc, lastUpdated = :now',
        ExpressionAttributeNames: { '#counter': 'counter' },
        ExpressionAttributeValues: {
            ':zero': 0,
            ':inc': 1,
            ':now': new Date().toISOString()
        },
        ReturnValues: 'UPDATED_NEW'
    }));

    const hostnameNumber = updateResult.Attributes.counter;
    const paddedNumber = hostnameNumber.toString().padStart(hostnameDigits, '0');
    const hostname = `${hostnamePrefix}${paddedNumber}`;

    console.log(`Generated hostname: ${hostname} (number: ${hostnameNumber})`);
    return { hostname, hostnameNumber, prefix: hostnamePrefix };
}

/**
 * Give a hostname number back when no workstation got it, so the next create
 * uses it (#5). Only the newest number can go back: if another create has
 * taken a later one since, the counter has moved on and the number is skipped.
 */
async function releaseHostname(reservation) {
    if (!reservation || !reservation.prefix || !reservation.hostnameNumber) return;
    const number = reservation.hostnameNumber;
    try {
        await dynamodb.send(new UpdateCommand({
            TableName: process.env.HOSTNAME_COUNTER_TABLE_NAME,
            Key: { prefix: reservation.prefix },
            UpdateExpression: 'SET #counter = :previous, lastUpdated = :now',
            ConditionExpression: '#counter = :number',
            ExpressionAttributeNames: { '#counter': 'counter' },
            ExpressionAttributeValues: {
                ':number': number,
                ':previous': number - 1,
                ':now': new Date().toISOString()
            }
        }));
        console.log(`Released unused hostname number ${number} (${reservation.hostname})`);
    } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') {
            console.log(`Hostname number ${number} not released: a later number is already in use`);
        } else {
            console.warn(`Could not release hostname number ${number}:`, error.message);
        }
    }
}

exports.handler = async (event) => {
    console.log('Creating EC2 instance:', JSON.stringify(event, null, 2));

    const { amiId, instanceType, assignedUserId, domainId, retrySubnetIndex = 0, rootVolumeSize, pipelineId, acronym, region, regionalConfig } = event;
    
    // Determine target region and configuration
    const targetRegion = region || process.env.AWS_REGION;
    const isRemoteRegion = targetRegion !== process.env.AWS_REGION;
    
    // Get EC2 client for target region
    const ec2 = getEC2Client(targetRegion);
    
    // Use regional config if provided (satellite region), otherwise use environment variables
    let subnetIds, launchTemplateId, effectiveAmiId;
    
    if (isRemoteRegion && regionalConfig) {
        // Support both subnetIds and subnetMappings field names
        subnetIds = regionalConfig.subnetIds || regionalConfig.subnetMappings || [];
        launchTemplateId = regionalConfig.launchTemplateId;
        effectiveAmiId = regionalConfig.regionalAmiId || amiId;
        console.log(`Using regional config for ${targetRegion}: launchTemplate=${launchTemplateId}, subnets=${subnetIds.join(',')}, ami=${effectiveAmiId}`);
    } else {
        subnetIds = process.env.SUBNET_IDS.split(',');
        launchTemplateId = process.env.LAUNCH_TEMPLATE_ID;
        effectiveAmiId = amiId;
    }

    if (retrySubnetIndex >= subnetIds.length) {
        await releaseHostname(event.hostnameReservation);
        throw new Error('All subnets exhausted - insufficient capacity in all availability zones');
    }

    const subnetId = subnetIds[retrySubnetIndex];
    console.log(`Attempting to launch in subnet ${subnetId} (attempt ${retrySubnetIndex + 1}/${subnetIds.length}) in region ${targetRegion}`);

    // Generate unique hostname using atomic counter. A capacity retry in the
    // next subnet passes back the number reserved by the earlier attempt, so
    // a failed attempt doesn't use up a number (#5).
    let hostname = null;
    let hostnameNumber = null;
    let reservation = event.hostnameReservation || null;
    if (reservation && reservation.hostname && reservation.hostnameNumber) {
        ({ hostname, hostnameNumber } = reservation);
        console.log(`Reusing hostname ${hostname} (number: ${hostnameNumber}) from the previous attempt`);
    } else {
        reservation = null;
        try {
            reservation = await generateHostname();
            hostname = reservation.hostname;
            hostnameNumber = reservation.hostnameNumber;
        } catch (error) {
            console.warn('Failed to generate hostname, will use fallback:', error.message);
        }
    }

    // Get pipeline name from image-pipelines table for workstation display name
    let pipelineName = null;
    if (pipelineId && pipelineId !== '') {
        try {
            const pipelineResult = await dynamodb.send(new GetCommand({
                TableName: process.env.IMAGE_PIPELINES_TABLE_NAME,
                Key: { pipelineId }
            }));
            if (pipelineResult.Item) {
                pipelineName = pipelineResult.Item.name;
            }
        } catch (error) {
            console.warn('Failed to get pipeline name:', error);
        }
    }

    // If no pipeline name, try to get AMI name from images table
    if (!pipelineName) {
        try {
            const imageResult = await dynamodb.send(new GetCommand({
                TableName: process.env.IMAGES_TABLE_NAME,
                Key: { amiId }
            }));
            if (imageResult.Item && imageResult.Item.name) {
                pipelineName = imageResult.Item.name;
            }
        } catch (error) {
            console.warn('Failed to get AMI name:', error);
        }
    }

    // Get AMI minimum volume size to ensure we don't create a volume smaller than the snapshot
    let amiMinVolumeSize = 100;
    try {
        const describeResult = await ec2.send(new DescribeImagesCommand({ ImageIds: [effectiveAmiId] }));
        const image = describeResult.Images?.[0];
        if (image) {
            // "(Latest)" AWS AMIs from SSM are in neither table: name them from
            // the AMI, e.g. Windows_Server-2025-English-Full-Base-... (#175)
            const version = !pipelineName && image.Name?.match(/^Windows_Server-(\d{4})-/);
            if (version) {
                pipelineName = `Windows Server ${version[1]}${image.Name.includes('-Base-') ? ' Base' : ''}`;
            }
            const rootDevice = image.BlockDeviceMappings?.find(
                bdm => bdm.DeviceName === image.RootDeviceName || bdm.DeviceName === '/dev/sda1'
            );
            if (rootDevice?.Ebs?.VolumeSize) {
                amiMinVolumeSize = rootDevice.Ebs.VolumeSize;
                console.log(`AMI root volume size: ${amiMinVolumeSize}GB`);
            }
        }
    } catch (e) { console.warn('Failed to get AMI details from EC2:', e.message); }

    // Fallback to Windows Server 2022 Base for default AMI
    if (!pipelineName) {
        pipelineName = 'Windows Server 2022 Base';
    }

    const effectiveVolumeSize = Math.max(rootVolumeSize || 100, amiMinVolumeSize);
    console.log(`Requested: ${rootVolumeSize}GB, AMI minimum: ${amiMinVolumeSize}GB, Using: ${effectiveVolumeSize}GB`);

    // Create workstation name from image/pipeline name + counter number
    // e.g., "windows-server-2022-0001" or "rocky-linux-9-0001"
    const imageBaseName = pipelineName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const paddedNumber = hostnameNumber ? hostnameNumber.toString().padStart(4, '0') : Date.now().toString().slice(-4);
    const workstationName = `${imageBaseName}-${paddedNumber}`;

    const runParams = {
        LaunchTemplate: {
            LaunchTemplateId: launchTemplateId,
            Version: '$Latest'
        },
        MinCount: 1,
        MaxCount: 1,
        InstanceType: instanceType,
        ImageId: effectiveAmiId,
        SubnetId: subnetId,
        BlockDeviceMappings: [{
            DeviceName: '/dev/sda1',
            Ebs: {
                VolumeSize: effectiveVolumeSize,
                VolumeType: 'gp3',
                DeleteOnTermination: true
            }
        }],
        TagSpecifications: [{
            ResourceType: 'instance',
            Tags: [
                { Key: 'Name', Value: workstationName },
                ...(assignedUserId ? [{ Key: 'AssignedUser', Value: assignedUserId }] : []),
                { Key: 'ManagedBy', Value: process.env.PASCAL_CASE_NAME || 'WorkstationManager' },
                { Key: 'Region', Value: targetRegion },
                ...(hostname ? [{ Key: 'Hostname', Value: hostname }] : [])
            ]
        }]
    };

    // Set once RunInstances succeeds: from then on the number belongs to the
    // instance, even if a later step fails.
    let launched = false;
    try {
        const result = await ec2.send(new RunInstancesCommand(runParams));
        launched = true;
        const instanceId = result.Instances[0].InstanceId;

        console.log(`Successfully launched instance ${instanceId} in subnet ${subnetId}`);

        // Store in DynamoDB
        const currentTime = new Date().toISOString();
        const workstationItem = {
            instanceId,
            // Only include assignedUserId if it has a value (DynamoDB GSI doesn't allow empty strings)
            ...(assignedUserId && { assignedUserId }),
            amiId: effectiveAmiId,
            sourceAmiId: amiId, // Keep track of original AMI for reference
            instanceType,
            workstationName,
            hostname,
            hostnameNumber,
            platform: 'Windows',
            status: 'launching',
            dcvStatus: 'launching',
            instanceStatus: 'pending',
            region: targetRegion,
            subnetId: subnetId,
            instanceStartTime: currentTime,
            createdAt: currentTime,
            // Same rule as the creation state machine's branch: only an
            // explicit false takes the standalone path. Read by the FSx SMB
            // mount manager and by start-instance.
            joinDomain: event.joinDomain !== false,
            ...(domainId && { domainId }),
            ...(pipelineId && pipelineId !== '' && { pipelineId })
        };

        await dynamodb.send(new PutCommand({
            TableName: process.env.WORKSTATION_TABLE_NAME,
            Item: workstationItem
        }));

        return {
            instanceId,
            assignedUserId: assignedUserId || null,
            amiId: effectiveAmiId,
            instanceType,
            platform: 'Windows',
            hostname,
            status: 'launching',
            dcvStatus: 'launching',
            instanceStatus: 'pending',
            region: targetRegion,
            subnetId: subnetId,
            joinDomain: event.joinDomain
        };
    } catch (error) {
        // AWS SDK v3 uses error.name for service exceptions
        // Also check error.Code and error.message for compatibility
        const isCapacityError = error.name === 'InsufficientInstanceCapacity' ||
                               error.Code === 'InsufficientInstanceCapacity' ||
                               (error.message && error.message.includes('InsufficientInstanceCapacity'));
        
        // Unsupported error occurs when instance type is not available in the AZ
        const isUnsupportedError = error.name === 'Unsupported' ||
                                   error.Code === 'Unsupported' ||
                                   (error.message && error.message.includes('is not supported in your requested Availability Zone'));
        
        if (isCapacityError || isUnsupportedError) {
            const errorType = isCapacityError ? 'InsufficientInstanceCapacity' : 'Unsupported';
            console.log(`${errorType} error in subnet ${subnetId}: ${error.message}`);
            const shouldRetry = retrySubnetIndex + 1 < subnetIds.length;
            // Keep the number for the next subnet, or give it back after the last one
            if (!shouldRetry) await releaseHostname(reservation);
            return {
                ...event,
                error: errorType,
                errorMessage: error.message,
                retrySubnetIndex: retrySubnetIndex + 1,
                shouldRetry,
                hostnameReservation: shouldRetry ? reservation : null
            };
        }
        if (!launched) await releaseHostname(reservation);
        throw error;
    }
};
