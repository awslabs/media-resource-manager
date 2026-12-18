# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

"""
Rotate the DCV Session Manager broker API client of one Region.

MRM's functions call the broker API with the client in the Region's
/<ProductName>/DCV/SessionManager/ClientId and ClientPassword parameters,
which they read on every call. A rotation:

1. Finds the broker: the one InService instance of the Session Manager Auto
   Scaling group (BROKER_ASG_NAME).
2. Runs one script on it with Run Command (AWS-RunShellScript): list the API
   clients, register a new one, check that it gets a token from the broker
   itself, then write ClientPassword, ClientId and ClientName. The password
   stays on the broker: the script prints only the new client's ID and name.
3. Reads the parameters back and gets a token through the broker endpoint,
   the same way the other functions do.
4. Only then unregisters every other active client.

A failure before step 4 leaves the old clients registered. When the broker
isn't reachable, or its setup hasn't finished, the rotation is skipped and the
result says why. Each Region keeps its last result (no secrets) in
/<ProductName>/DCV/BrokerClientRotation/LastResult.

The primary copy also runs as the deploy custom resource (its own Region),
and behind the admin-only /dcv/broker-credentials route, where it rotates the
primary and every available regional hub (each hub has its own copy, invoked
in its Region). A hub's copy runs as a custom resource of the hub stack, so a
hub Update rotates that hub's client.

Automatic rotation expects one broker per Region (the Session Manager Auto
Scaling groups have a maximum of 1). With more than one broker in service it
skips and says so.
"""

import base64
import json
import os
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import boto3

RUN_SHELL_DOCUMENT = 'AWS-RunShellScript'
BROKER_CLI = 'dcv-session-manager-broker'
# Written by user-data/session-manager-install.sh while setup runs and
# removed when it ends.
SETUP_PENDING_FILE = '/var/lib/cloud/scripts/per-boot/mrm-session-manager-setup.sh'
COMMAND_TIMEOUT_SECONDS = 180
# A rotation that started this long ago and never finished counts as stopped.
RUNNING_STALE_SECONDS = 900
MESSAGE_LIMIT = 300

CLIENT_ID_PATTERN = re.compile(r'^[A-Za-z0-9-]{8,64}$')
CLIENT_NAME_PATTERN = re.compile(r'^[A-Za-z0-9._-]{1,128}$')
NAME_PATTERN = re.compile(r'^[A-Za-z0-9]{1,64}$')
REGION_PATTERN = re.compile(r'^[a-z]{2}(-[a-z]+)+-\d$')

SKIPPED = 'skipped'
ROTATED = 'rotated'
FAILED = 'failed'
RUNNING = 'running'


def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _parse_iso(value):
    try:
        return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _short(message):
    message = str(message)
    return message if len(message) <= MESSAGE_LIMIT else message[:MESSAGE_LIMIT - 3] + '...'


def product_name():
    name = os.environ.get('PASCAL_CASE_NAME', 'MediaResourceManager')
    if not NAME_PATTERN.match(name):
        raise ValueError('PASCAL_CASE_NAME must be letters and digits')
    return name


def client_parameter_prefix():
    return f'/{product_name()}/DCV/SessionManager'


def result_parameter_name():
    return f'/{product_name()}/DCV/BrokerClientRotation/LastResult'


def parse_clients(output):
    """API clients from `describe-api-clients` output: [{'id', 'name', 'active'}].

    The command prints a header line ("Api clients") and then a JSON list.
    Returns None when the output holds no list.
    """
    if not output:
        return None
    start, end = output.find('['), output.rfind(']')
    if start < 0 or end < start:
        return None
    try:
        items = json.loads(output[start:end + 1])
    except ValueError:
        return None
    if not isinstance(items, list):
        return None
    clients = []
    for item in items:
        if not isinstance(item, dict):
            continue
        client_id = str(item.get('id') or '')
        if not CLIENT_ID_PATTERN.match(client_id):
            continue
        active = item.get('active')
        clients.append({
            'id': client_id,
            'name': str(item.get('name') or ''),
            'active': active is True or str(active).lower() == 'true',
        })
    return clients


def _between(output, begin, end):
    if begin not in output or end not in output:
        return ''
    return output.split(begin, 1)[1].split(end, 1)[0]


def register_script(region):
    """Shell script for the broker: list clients, register, check, store.

    The new password is kept in a shell variable and never printed. The script
    prints the client list, then one MRM_RESULT line.
    """
    if not REGION_PATTERN.match(region):
        raise ValueError(f'Unexpected Region name: {region}')
    prefix = client_parameter_prefix()
    return '\n'.join([
        'set -u',
        f"B={BROKER_CLI}; P='{prefix}'; R='{region}'",
        f"if [ -e '{SETUP_PENDING_FILE}' ]; then echo 'MRM_RESULT=SETUP_PENDING'; exit 0; fi",
        'if ! systemctl is-active --quiet "$B"; then echo \'MRM_RESULT=BROKER_STOPPED\'; exit 0; fi',
        'echo MRM_CLIENTS_BEGIN',
        '"$B" describe-api-clients 2>/dev/null',
        'echo MRM_CLIENTS_END',
        'N="client-$(hostname)-$(date +%s)-rotated"',
        'O=$("$B" register-api-client --client-name "$N" 2>&1)',
        "I=$(printf '%s\\n' \"$O\" | sed -n 's/^[[:space:]]*client-id:[[:space:]]*//p' | tr -d ' \\r')",
        "W=$(printf '%s\\n' \"$O\" | sed -n 's/^[[:space:]]*client-password:[[:space:]]*//p' | tr -d ' \\r')",
        'unset O',
        "if [ -z \"$I\" ] || [ -z \"$W\" ]; then echo 'MRM_RESULT=REGISTER_FAILED'; exit 1; fi",
        # The credentials go to curl on stdin, not on its command line.
        "C=$(printf 'user = \"%s:%s\"\\n' \"$I\" \"$W\" | curl -sk -o /dev/null -w '%{http_code}' --max-time 15 -K - -X POST 'https://localhost:8443/oauth2/token?grant_type=client_credentials')",
        'if [ "$C" != 200 ]; then "$B" unregister-api-client --client-id "$I" >/dev/null 2>&1; echo "MRM_RESULT=LOCAL_TOKEN_FAILED $C"; exit 1; fi',
        # Same writes as the install script. A failed first write leaves the old
        # parameters as they were, so the new client is unregistered again.
        'if ! aws ssm put-parameter --region "$R" --name "$P/ClientPassword" --value "$W" --type SecureString --overwrite >/dev/null; then "$B" unregister-api-client --client-id "$I" >/dev/null 2>&1; echo \'MRM_RESULT=STORE_FAILED\'; exit 1; fi',
        'unset W',
        # The password parameter now names the new client: retry the ID write.
        'S=0; for T in 1 2 3; do if aws ssm put-parameter --region "$R" --name "$P/ClientId" --value "$I" --type String --overwrite >/dev/null; then S=1; break; fi; sleep 5; done',
        'if [ "$S" != 1 ]; then echo "MRM_RESULT=STORE_ID_FAILED $I"; exit 1; fi',
        'aws ssm put-parameter --region "$R" --name "$P/ClientName" --value "$N" --type String --overwrite >/dev/null || echo \'MRM_NAME_NOT_STORED\'',
        'echo "MRM_RESULT=STORED $I $N"',
    ])


def unregister_script(client_ids):
    for client_id in client_ids:
        if not CLIENT_ID_PATTERN.match(client_id):
            raise ValueError('Unexpected client ID')
    lines = [f'B={BROKER_CLI}']
    for client_id in client_ids:
        lines.append(
            f'if "$B" unregister-api-client --client-id {client_id} >/dev/null 2>&1; '
            f'then echo "MRM_UNREGISTERED {client_id}"; else echo "MRM_UNREGISTER_FAILED {client_id}"; fi'
        )
    lines += ['echo MRM_CLIENTS_BEGIN', '"$B" describe-api-clients 2>/dev/null', 'echo MRM_CLIENTS_END']
    return '\n'.join(lines)


def parse_register_result(output):
    """(code, details) from the MRM_RESULT line of the register script."""
    for line in (output or '').splitlines():
        if line.startswith('MRM_RESULT='):
            parts = line[len('MRM_RESULT='):].split()
            return (parts[0] if parts else ''), parts[1:]
    return '', []


class Rotation:
    """One Region's rotation. AWS clients are passed in so tests can stub them."""

    def __init__(self, region, ssm, autoscaling, asg_name, token_fetcher=None, sleep=time.sleep,
                 clock=time.monotonic, deadline_seconds=270):
        self.region = region
        self.ssm = ssm
        self.autoscaling = autoscaling
        self.asg_name = asg_name
        self.fetch_token = token_fetcher or fetch_token
        self.sleep = sleep
        self.clock = clock
        self.deadline = clock() + deadline_seconds

    # -- broker -----------------------------------------------------------

    def broker_instances(self):
        groups = self.autoscaling.describe_auto_scaling_groups(
            AutoScalingGroupNames=[self.asg_name]).get('AutoScalingGroups') or []
        if not groups:
            return []
        return [i['InstanceId'] for i in groups[0].get('Instances') or []
                if i.get('LifecycleState') == 'InService' and i.get('HealthStatus', 'Healthy') == 'Healthy']

    def run(self, instance_id, script, comment):
        """Run a script on the broker and return (status, stdout)."""
        command_id = self.ssm.send_command(
            InstanceIds=[instance_id],
            DocumentName=RUN_SHELL_DOCUMENT,
            Parameters={'commands': [script], 'executionTimeout': [str(COMMAND_TIMEOUT_SECONDS)]},
            TimeoutSeconds=60,
            Comment=comment,
        )['Command']['CommandId']
        while True:
            self.sleep(3)
            try:
                inv = self.ssm.get_command_invocation(CommandId=command_id, InstanceId=instance_id)
            except Exception as e:  # InvocationDoesNotExist right after send_command
                if 'InvocationDoesNotExist' not in type(e).__name__ + str(e):
                    raise
                inv = {'Status': 'Pending'}
            status = inv.get('Status')
            if status in ('Success', 'Failed', 'TimedOut', 'Cancelled', 'Cancelling', 'Undeliverable', 'Terminated'):
                return status, inv.get('StandardOutputContent') or ''
            if self.clock() > self.deadline:
                return 'Waiting', ''

    # -- parameters and token ------------------------------------------------

    def parameter(self, name, decrypt=False):
        return self.ssm.get_parameter(Name=name, WithDecryption=decrypt)['Parameter']['Value']

    def verify(self, client_id):
        """Error message, or None when the stored client gets a token."""
        prefix = client_parameter_prefix()
        last_error = 'not checked'
        for attempt in range(3):
            if attempt:
                self.sleep(3)
            try:
                stored_id = self.parameter(f'{prefix}/ClientId')
                if stored_id != client_id:
                    return 'the ClientId parameter changed during the rotation'
                password = self.parameter(f'{prefix}/ClientPassword', decrypt=True)
                endpoint = self.parameter(f'{prefix}/Endpoint')
                self.fetch_token(endpoint, stored_id, password)
                return None
            except Exception as e:
                last_error = f'{type(e).__name__}: {e}'
        return f'no token with the new client ({_short(last_error)})'

    # -- rotation ---------------------------------------------------------------

    def rotate(self):
        result = {'region': self.region}
        prefix = client_parameter_prefix()
        try:
            self.parameter(f'{prefix}/ClientId')
        except Exception as e:
            if 'ParameterNotFound' in type(e).__name__ + str(e):
                return {**result, 'status': SKIPPED,
                        'message': 'The broker has not stored an API client yet (setup not finished).'}
            raise

        instances = self.broker_instances()
        if not instances:
            return {**result, 'status': SKIPPED, 'message': 'No broker instance is in service.'}
        if len(instances) > 1:
            return {**result, 'status': SKIPPED,
                    'message': f'{len(instances)} brokers are in service; automatic rotation supports one. Rotate by hand.'}
        instance_id = instances[0]
        result['brokerInstanceId'] = instance_id

        try:
            status, output = self.run(instance_id, register_script(self.region), 'MRM broker API client rotation: register')
        except Exception as e:
            name = type(e).__name__ + str(e)
            if 'InvalidInstanceId' in name or 'InvalidInstanceInformationFilterValue' in name:
                return {**result, 'status': SKIPPED,
                        'message': 'The broker is not reachable through Systems Manager.'}
            raise
        code, details = parse_register_result(output)
        if code == 'SETUP_PENDING':
            return {**result, 'status': SKIPPED, 'message': 'Broker setup is still running.'}
        if code == 'BROKER_STOPPED':
            return {**result, 'status': SKIPPED, 'message': 'The broker service is not running.'}
        if code != 'STORED' or len(details) < 2:
            if code == 'STORE_ID_FAILED':
                message = ('The new password was stored but its client ID was not, so broker calls fail. '
                           'Old clients are kept. Run the rotation again.')
            elif code:
                message = f'Registering a new client failed ({code}); old clients are kept.'
            else:
                message = f'The register command ended with status {status}; old clients are kept.'
            return {**result, 'status': FAILED, 'message': message}

        new_id, new_name = details[0], details[1]
        if not CLIENT_ID_PATTERN.match(new_id) or not CLIENT_NAME_PATTERN.match(new_name):
            return {**result, 'status': FAILED, 'message': 'The broker returned an unexpected client ID; old clients are kept.'}
        result.update({'clientId': new_id, 'clientName': new_name})

        error = self.verify(new_id)
        if error:
            return {**result, 'status': FAILED, 'message': f'Stored a new client, but {error}. Old clients are kept.'}

        before = parse_clients(_between(output, 'MRM_CLIENTS_BEGIN', 'MRM_CLIENTS_END'))
        if before is None:
            return {**result, 'status': ROTATED, 'unregistered': [],
                    'message': 'New client works. Could not list the old clients; unregister them by hand.'}
        # Never unregister the client the parameters name now.
        current_id = self.parameter(f'{prefix}/ClientId')
        old_ids = [c['id'] for c in before if c['active'] and c['id'] not in (new_id, current_id)]
        if not old_ids:
            return {**result, 'status': ROTATED, 'unregistered': [], 'message': 'New client works. No other active client.'}

        status, output = self.run(instance_id, unregister_script(old_ids), 'MRM broker API client rotation: unregister')
        after = parse_clients(_between(output, 'MRM_CLIENTS_BEGIN', 'MRM_CLIENTS_END')) or []
        still_active = {c['id'] for c in after if c['active']}
        done = [i for i in old_ids if f'MRM_UNREGISTERED {i}' in output and i not in still_active]
        left = [i for i in old_ids if i not in done]
        result['unregistered'] = done
        if left:
            return {**result, 'status': ROTATED, 'stillActive': left,
                    'message': f'New client works. {len(left)} old client(s) are still active; unregister them by hand.'}
        return {**result, 'status': ROTATED, 'message': f'New client works. Unregistered {len(done)} old client(s).'}


def fetch_token(endpoint, client_id, password):
    """OAuth client-credentials token from the broker, as the other functions get it."""
    if not re.match(r'^[A-Za-z0-9.-]+$', endpoint or ''):
        raise ValueError('Unexpected broker endpoint')
    url = f'https://{endpoint}:8443/oauth2/token?grant_type=client_credentials'
    if urllib.parse.urlparse(url).scheme != 'https':
        raise ValueError('Unsafe URL scheme')
    # The broker uses a self-signed certificate, like for the other callers.
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    credentials = base64.b64encode(f'{client_id}:{password}'.encode()).decode()
    request = urllib.request.Request(url, method='POST', headers={'Authorization': f'Basic {credentials}'})
    with urllib.request.urlopen(request, context=context, timeout=10) as response:  # nosec B310 # nosemgrep: dynamic-urllib-use-detected
        if 'access_token' not in json.loads(response.read().decode()):
            raise ValueError('no access_token in the response')


# -- last result -------------------------------------------------------------

def read_result(ssm):
    try:
        return json.loads(ssm.get_parameter(Name=result_parameter_name())['Parameter']['Value'])
    except Exception:
        return None


def write_result(ssm, result):
    value = json.dumps(result, separators=(',', ':'))
    if len(value) > 4000:  # Standard parameters hold 4 KB.
        result = {k: v for k, v in result.items() if k not in ('unregistered', 'stillActive')}
        value = json.dumps(result, separators=(',', ':'))
    try:
        ssm.put_parameter(Name=result_parameter_name(), Value=value, Type='String', Overwrite=True,
                          Description='Last DCV Session Manager broker API client rotation (no secrets)')
    except Exception as e:
        print(f'Could not save the rotation result: {type(e).__name__}')


def is_running(result, now=None):
    if not result or result.get('status') != RUNNING:
        return False
    started = _parse_iso(result.get('startedAt'))
    now = now or datetime.now(timezone.utc)
    return bool(started) and (now - started).total_seconds() < RUNNING_STALE_SECONDS


def rotate_this_region(trigger, context=None):
    """Rotate the client of the Region this function runs in and save the result."""
    region = os.environ['AWS_REGION']
    ssm = boto3.client('ssm', region_name=region)
    previous = read_result(ssm)
    if is_running(previous):
        return {'region': region, 'status': SKIPPED, 'trigger': trigger, 'finishedAt': now_iso(),
                'message': 'Another rotation is running in this Region.'}
    started = now_iso()
    write_result(ssm, {'region': region, 'status': RUNNING, 'trigger': trigger, 'startedAt': started})
    deadline = 270
    if context is not None and hasattr(context, 'get_remaining_time_in_millis'):
        deadline = max(30, context.get_remaining_time_in_millis() / 1000 - 30)
    rotation = Rotation(region, ssm, boto3.client('autoscaling', region_name=region),
                        os.environ.get('BROKER_ASG_NAME', ''), deadline_seconds=deadline)
    try:
        result = rotation.rotate()
    except Exception as e:
        result = {'region': region, 'status': FAILED,
                  'message': _short(f'Rotation stopped: {type(e).__name__}: {e}')}
    result.update({'trigger': trigger, 'startedAt': started, 'finishedAt': now_iso()})
    if 'message' in result:
        result['message'] = _short(result['message'])
    write_result(ssm, result)
    print(json.dumps({k: v for k, v in result.items() if k != 'unregistered'}))
    return result


# -- primary: all Regions ------------------------------------------------------

def hub_regions():
    table_name = os.environ.get('REGIONAL_HUBS_TABLE_NAME')
    if not table_name:
        return []
    table = boto3.resource('dynamodb').Table(table_name)
    items, kwargs = [], {'ProjectionExpression': '#r, #s', 'ExpressionAttributeNames': {'#r': 'region', '#s': 'status'}}
    while True:
        page = table.scan(**kwargs)
        items += page.get('Items', [])
        if 'LastEvaluatedKey' not in page:
            break
        kwargs['ExclusiveStartKey'] = page['LastEvaluatedKey']
    return sorted(i['region'] for i in items
                  if i.get('status') == 'available' and REGION_PATTERN.match(str(i.get('region') or '')))


def hub_function_name(region):
    acronym = os.environ.get('ACRONYM', 'MRM').lower()
    return f"arn:aws:lambda:{region}:{os.environ.get('AWS_ACCOUNT_ID')}:function:{acronym}-regional-broker-client-rotation"


def rotate_hub(region, trigger):
    try:
        response = boto3.client('lambda', region_name=region).invoke(
            FunctionName=hub_function_name(region), InvocationType='RequestResponse',
            Payload=json.dumps({'action': 'rotate', 'trigger': trigger}))
        payload = json.loads(response['Payload'].read().decode() or '{}')
        if response.get('FunctionError'):
            raise RuntimeError(payload.get('errorMessage') or 'function error')
        return payload
    except Exception as e:
        missing = 'ResourceNotFound' in type(e).__name__ + str(e)
        result = {'region': region, 'trigger': trigger, 'finishedAt': now_iso(),
                  'status': SKIPPED if missing else FAILED,
                  'message': ('This hub has no rotation function yet. Update the hub on the Regions page.'
                              if missing else _short(f'Could not run the hub rotation: {type(e).__name__}: {e}'))}
        write_result(boto3.client('ssm', region_name=region), result)
        return result


def rotate_all(trigger, context=None):
    regions = hub_regions()
    with ThreadPoolExecutor(max_workers=max(1, min(8, len(regions)))) as pool:
        hubs = [pool.submit(rotate_hub, region, trigger) for region in regions]
        primary = rotate_this_region(trigger, context)
        return [primary] + [f.result() for f in hubs]


def status_all():
    primary_region = os.environ['AWS_REGION']
    rows = []
    for region in [primary_region] + [r for r in hub_regions() if r != primary_region]:
        result = read_result(boto3.client('ssm', region_name=region)) or {'region': region, 'status': 'none'}
        result['region'] = region
        result['primary'] = region == primary_region
        rows.append(result)
    return rows


# -- entry points ----------------------------------------------------------------

CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
}


def _response(status, body):
    return {'statusCode': status, 'headers': {'Content-Type': 'application/json', **CORS_HEADERS},
            'body': json.dumps(body)}


def api_handler(event, context):
    """GET /dcv/broker-credentials: last result per Region. POST: start a rotation."""
    method = event.get('httpMethod')
    if method == 'OPTIONS':
        return {'statusCode': 200, 'headers': CORS_HEADERS, 'body': ''}
    authorizer = (event.get('requestContext') or {}).get('authorizer') or {}
    if authorizer.get('isAdmin') not in ('true', True):
        return _response(403, {'error': 'Access denied. Administrator privileges required.'})
    try:
        rows = status_all()
        if method == 'GET':
            return _response(200, {'regions': rows})
        if method != 'POST':
            return _response(405, {'error': 'Method not allowed'})
        if any(is_running(row) for row in rows):
            return _response(409, {'error': 'A rotation is already running.', 'regions': rows})
        requested_at = now_iso()
        boto3.client('lambda').invoke(
            FunctionName=context.function_name if context else os.environ['AWS_LAMBDA_FUNCTION_NAME'],
            InvocationType='Event',
            Payload=json.dumps({'action': 'rotate-all', 'trigger': 'console'}))
        print(f"Broker credential rotation requested by {authorizer.get('username', 'unknown')}")
        return _response(202, {'requestedAt': requested_at, 'regions': [r['region'] for r in rows]})
    except Exception as e:
        print(f'Broker credentials API error: {type(e).__name__}: {e}')
        return _response(500, {'error': 'Could not read or start the broker credential rotation.'})


def send_cfn_response(event, status, data, reason=''):
    """Answer a CloudFormation custom resource request (hub template)."""
    body = json.dumps({
        'Status': status,
        'Reason': reason or 'See the function log',
        'PhysicalResourceId': event.get('PhysicalResourceId') or 'broker-client-rotation',
        'StackId': event['StackId'],
        'RequestId': event['RequestId'],
        'LogicalResourceId': event['LogicalResourceId'],
        'Data': data,
    }).encode()
    url = event['ResponseURL']
    if urllib.parse.urlparse(url).scheme != 'https':
        raise ValueError('Unsafe URL scheme')
    request = urllib.request.Request(url, data=body, method='PUT',
                                     headers={'Content-Type': '', 'Content-Length': str(len(body))})
    with urllib.request.urlopen(request, timeout=30) as response:  # nosec B310 # nosemgrep: dynamic-urllib-use-detected
        response.read()


def custom_resource(event, context):
    """Rotate on Create and Update; never fail the stack (the result says what happened)."""
    data = {'Status': SKIPPED, 'Message': 'Nothing to do on delete'}
    if event.get('RequestType') in ('Create', 'Update'):
        trigger = 'hub-update' if os.environ.get('HUB') == 'true' else 'deploy'
        result = rotate_this_region(trigger, context)
        data = {'Status': result.get('status', ''), 'Message': result.get('message', '')}
    return {'PhysicalResourceId': event.get('PhysicalResourceId') or 'broker-client-rotation', 'Data': data}


def lambda_handler(event, context):
    if 'RequestType' in event:
        if os.environ.get('HUB') == 'true':
            # The hub template invokes this function directly, so it answers
            # CloudFormation itself, always with SUCCESS.
            try:
                response = custom_resource(event, context)
            except Exception as e:
                response = {'Data': {'Status': FAILED, 'Message': _short(f'{type(e).__name__}: {e}')}}
            send_cfn_response(event, 'SUCCESS', response['Data'])
            return response
        try:
            return custom_resource(event, context)
        except Exception as e:
            return {'PhysicalResourceId': event.get('PhysicalResourceId') or 'broker-client-rotation',
                    'Data': {'Status': FAILED, 'Message': _short(f'{type(e).__name__}: {e}')}}
    if 'httpMethod' in event:
        return api_handler(event, context)
    action = event.get('action')
    trigger = event.get('trigger') if event.get('trigger') in ('console', 'deploy', 'hub-update', 'manual') else 'manual'
    if action == 'rotate-all' and os.environ.get('HUB') != 'true':
        return {'regions': rotate_all(trigger, context)}
    if action == 'rotate':
        return rotate_this_region(trigger, context)
    return {'status': FAILED, 'message': 'Unknown action'}
