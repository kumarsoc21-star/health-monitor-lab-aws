from __future__ import print_function

import json
import os
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import boto3

from metrics_store import record_metric

print('Loading HealthMetricsFunction')

USERS_TABLE = os.environ['USERS_TABLE']
ACTIVITIES_TABLE = os.environ['ACTIVITIES_TABLE']
METRIC_SERIES_TABLE = os.environ.get('METRIC_SERIES_TABLE', '')
TIME_SERIES_ENABLED = os.environ.get('TIME_SERIES_ENABLED', 'false') == 'true'

ALERTS_TOPIC_ARN = os.environ.get('ALERTS_TOPIC_ARN', '')
SUBSCRIPTIONS_TABLE = os.environ.get('SUBSCRIPTIONS_TABLE', '')
ALERT_LOG_TABLE = os.environ.get('ALERT_LOG_TABLE', '')
METRICS_QUEUE_URL = os.environ.get('METRICS_QUEUE_URL', '')
AGGREGATES_TABLE = os.environ.get('AGGREGATES_TABLE', '')
INSIGHTS_TABLE = os.environ.get('INSIGHTS_TABLE', '')
ANALYTICS_ETL_FUNCTION = os.environ.get('ANALYTICS_ETL_FUNCTION', '')
ALERTS_ENABLED = os.environ.get('ALERTS_ENABLED', 'false') == 'true'
ASYNC_ENABLED = os.environ.get('ASYNC_ENABLED', 'false') == 'true'
ANALYTICS_ENABLED = os.environ.get('ANALYTICS_ENABLED', 'false') == 'true'

dynamodb = boto3.resource('dynamodb')
sns = boto3.client('sns') if ALERTS_ENABLED else None
ses = boto3.client('ses') if ALERTS_ENABLED else None
sqs = boto3.client('sqs') if ASYNC_ENABLED else None
lambda_client = boto3.client('lambda') if ANALYTICS_ENABLED else None
users_table = dynamodb.Table(USERS_TABLE)
activities_table = dynamodb.Table(ACTIVITIES_TABLE)
series_table = dynamodb.Table(METRIC_SERIES_TABLE) if TIME_SERIES_ENABLED else None
subscriptions_table = dynamodb.Table(SUBSCRIPTIONS_TABLE) if ALERTS_ENABLED else None
alert_log_table = dynamodb.Table(ALERT_LOG_TABLE) if ALERTS_ENABLED and ALERT_LOG_TABLE else None
aggregates_table = dynamodb.Table(AGGREGATES_TABLE) if ASYNC_ENABLED and AGGREGATES_TABLE else None
insights_table = dynamodb.Table(INSIGHTS_TABLE) if ANALYTICS_ENABLED and INSIGHTS_TABLE else None

VALID_METRIC_TYPES = {'steps', 'distance', 'calories', 'heart_rate', 'heart_rate_zone'}

PUBLIC_OPERATIONS = {'ping', 'get_showcase_insights'}
AUTHENTICATED_OPERATIONS = {
    'get_user',
    'record_activity',
    'get_daily_summary',
    'get_metric_trends',
    'update_profile',
    'subscribe_alerts',
    'get_alert_preferences',
    'update_alert_preferences',
    'send_test_alert',
    'get_alert_history',
    'get_alert_status',
    'get_daily_aggregate',
    'run_analytics',
    'get_health_insights',
}

TREND_PERIODS = {
    'daily': {'days': 1, 'bin_hours': 1},
    'weekly': {'days': 7, 'bin_hours': 24},
    'monthly': {'days': 30, 'bin_hours': 24},
}


def _json_default(obj):
    if isinstance(obj, Decimal):
        return float(obj)
    return str(obj)


def _response(status_code, body):
    return {
        'statusCode': status_code,
        'headers': {'Content-Type': 'application/json'},
        'body': json.dumps(body, default=_json_default),
    }


def _parse_event(event):
    if 'body' in event and event['body'] is not None:
        return json.loads(event['body'])
    return event


def _is_public_route(event):
    path = event.get('path', '') or event.get('rawPath', '')
    return path.endswith('/public')


def _authenticated_user_id(event):
    claims = event.get('requestContext', {}).get('authorizer', {}).get('claims', {})
    user_id = claims.get('sub')
    if not user_id:
        raise ValueError('Missing authenticated user — provide a valid Cognito JWT')
    return user_id


def _parse_recorded_at(recorded_at):
    return datetime.fromisoformat(recorded_at.replace('Z', '+00:00'))



def _query_series_items(user_id):
    items = []
    response = series_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
    )
    items.extend(response.get('Items', []))

    while 'LastEvaluatedKey' in response:
        response = series_table.query(
            KeyConditionExpression='userId = :uid',
            ExpressionAttributeValues={':uid': user_id},
            ExclusiveStartKey=response['LastEvaluatedKey'],
        )
        items.extend(response.get('Items', []))

    return items


def _bin_timestamp(dt, bin_hours):
    if bin_hours >= 24:
        return dt.replace(hour=0, minute=0, second=0, microsecond=0)
    return dt.replace(minute=0, second=0, microsecond=0)


def get_user(user_id, _payload):
    response = users_table.get_item(Key={'userId': user_id})
    if 'Item' not in response:
        raise ValueError('User profile not found — complete Cognito sign-up first')
    return {'user': response['Item']}


def update_profile(user_id, payload):
    update_parts = []
    names = {}
    values = {}

    if 'displayName' in payload:
        update_parts.append('#dn = :dn')
        names['#dn'] = 'displayName'
        values[':dn'] = payload['displayName']

    if not update_parts:
        raise ValueError('Nothing to update')

    response = users_table.update_item(
        Key={'userId': user_id},
        UpdateExpression='SET ' + ', '.join(update_parts),
        ExpressionAttributeNames=names,
        ExpressionAttributeValues=values,
        ReturnValues='ALL_NEW',
    )
    return {'user': response['Attributes']}


def record_activity(user_id, payload):
    metric_type = payload['metricType']
    unit = payload.get('unit', '')
    device_id = payload.get('deviceId', '')
    value = payload['value']
    recorded_at = payload.get('recordedAt')

    if payload.get('async') and ASYNC_ENABLED:
        message = {
            'userId': user_id,
            'metricType': metric_type,
            'value': value,
            'unit': unit,
            'deviceId': device_id,
            'recordedAt': recorded_at,
            'source': 'api-async',
        }
        response = sqs.send_message(
            QueueUrl=METRICS_QUEUE_URL,
            MessageBody=json.dumps(message),
        )
        return {
            'queued': True,
            'messageId': response['MessageId'],
            'async': True,
            'note': 'Metric queued for processing. Use get_daily_aggregate after a few seconds.',
        }

    item = record_metric(
        user_id=user_id,
        metric_type=metric_type,
        value=value,
        unit=unit,
        device_id=device_id,
        recorded_at=recorded_at,
        activities_table=activities_table,
        series_table=series_table,
        time_series_enabled=TIME_SERIES_ENABLED,
        source='api',
    )

    return {'activity': item, 'timeSeries': TIME_SERIES_ENABLED, 'async': False}


def get_daily_summary(user_id, payload):
    date_prefix = payload.get('date')

    response = activities_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
    )

    items = response.get('Items', [])
    if date_prefix:
        items = [i for i in items if i.get('recordedAt', '').startswith(date_prefix)]

    summary = {}
    for item in items:
        metric = item['metricType']
        summary.setdefault(metric, []).append({
            'value': item['value'],
            'unit': item.get('unit', ''),
            'recordedAt': item.get('recordedAt', ''),
        })

    return {'userId': user_id, 'date': date_prefix, 'summary': summary, 'count': len(items)}


def get_metric_trends(user_id, payload):
    if not TIME_SERIES_ENABLED:
        raise ValueError('Time-series is not enabled — deploy HealthMonitorTimeSeriesStack first')

    period = payload.get('period', 'daily')
    if period not in TREND_PERIODS:
        raise ValueError(f'Invalid period "{period}" — use daily, weekly, or monthly')

    metric_type = payload.get('metricType')
    if metric_type and metric_type not in VALID_METRIC_TYPES:
        raise ValueError(f'Invalid metricType "{metric_type}"')

    config = TREND_PERIODS[period]
    cutoff = datetime.now(timezone.utc) - timedelta(days=config['days'])

    items = _query_series_items(user_id)
    filtered = []
    for item in items:
        if metric_type and item.get('metricType') != metric_type:
            continue
        recorded_at = item.get('recordedAt')
        if not recorded_at:
            continue
        dt = _parse_recorded_at(recorded_at)
        if dt >= cutoff:
            filtered.append(item)

    bins = defaultdict(list)
    for item in filtered:
        dt = _parse_recorded_at(item['recordedAt'])
        bin_start = _bin_timestamp(dt, config['bin_hours'])
        key = (item['metricType'], bin_start.isoformat())
        bins[key].append(float(item['value']))

    trends = []
    for (metric, period_start), values in sorted(bins.items(), key=lambda x: x[0][1], reverse=True):
        trends.append({
            'metricType': metric,
            'period_start': period_start,
            'avg_value': sum(values) / len(values),
            'min_value': min(values),
            'max_value': max(values),
            'total_value': sum(values),
            'sample_count': len(values),
        })

    return {
        'userId': user_id,
        'period': period,
        'metricType': metric_type,
        'backend': 'dynamodb',
        'trends': trends,
        'count': len(trends),
    }


def get_daily_aggregate(user_id, payload):
    if not ASYNC_ENABLED or not aggregates_table:
        raise ValueError('Async aggregates not enabled - deploy HealthMonitorAsyncStack first')

    date = payload.get('date')
    metric_type = payload.get('metricType')

    if date and metric_type:
        aggregate_key = f'{date}#{metric_type}'
        response = aggregates_table.get_item(
            Key={'userId': user_id, 'aggregateKey': aggregate_key},
        )
        if 'Item' not in response:
            return {'userId': user_id, 'date': date, 'metricType': metric_type, 'aggregate': None}
        item = response['Item']
        count = float(item.get('sampleCount', 1))
        item['averageValue'] = float(item.get('totalSum', 0)) / count if count else 0
        return {'userId': user_id, 'aggregate': item}

    response = aggregates_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
        ScanIndexForward=False,
    )
    items = response.get('Items', [])
    if date:
        items = [i for i in items if i.get('date') == date]
    if metric_type:
        items = [i for i in items if i.get('metricType') == metric_type]

    for item in items:
        count = float(item.get('sampleCount', 1))
        item['averageValue'] = float(item.get('totalSum', 0)) / count if count else 0

    return {'userId': user_id, 'date': date, 'metricType': metric_type, 'aggregates': items, 'count': len(items)}


def _require_analytics():
    if not ANALYTICS_ENABLED:
        raise ValueError('Analytics not enabled - deploy HealthMonitorAnalyticsStack first')


def run_analytics(user_id, payload):
    _require_analytics()
    target_date = payload.get('date')

    invoke_payload = {'userId': user_id}
    if target_date:
        invoke_payload['date'] = target_date

    response = lambda_client.invoke(
        FunctionName=ANALYTICS_ETL_FUNCTION,
        InvocationType='RequestResponse',
        Payload=json.dumps(invoke_payload),
    )
    result = json.loads(response['Payload'].read().decode('utf-8'))
    if response.get('FunctionError'):
        raise ValueError(result.get('errorMessage', 'Analytics ETL failed'))

    return {
        'etl': result,
        'note': 'Insights written to health-analytics-insights and exported to S3 for Glue catalog.',
    }


def get_health_insights(user_id, payload):
    _require_analytics()
    if not insights_table:
        raise ValueError('Insights table not configured')

    target_date = payload.get('date')
    insight_type = payload.get('insightType')

    if target_date and insight_type:
        response = insights_table.get_item(
            Key={'userId': user_id, 'insightKey': f'{target_date}#{insight_type}'},
        )
        item = response.get('Item')
        return {'userId': user_id, 'insight': item}

    response = insights_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
        ScanIndexForward=False,
    )
    items = response.get('Items', [])
    if target_date:
        items = [i for i in items if i.get('date') == target_date]
    if insight_type:
        items = [i for i in items if i.get('insightType') == insight_type]

    return {'userId': user_id, 'insights': items, 'count': len(items)}


def get_showcase_insights(_payload):
    _require_analytics()
    if not insights_table:
        return {'insights': [], 'count': 0, 'date': None, 'message': 'Analytics not enabled'}

    showcase_user_id = os.environ.get('SHOWCASE_USER_ID', '')
    if not showcase_user_id:
        return {'insights': [], 'count': 0, 'date': None, 'message': 'Showcase user not configured'}

    response = insights_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': showcase_user_id},
        ScanIndexForward=False,
    )
    items = response.get('Items', [])
    if not items:
        return {
            'insights': [],
            'count': 0,
            'date': None,
            'message': 'No insights yet — record activity and run analytics first.',
        }

    latest_date = max(item.get('date', '') for item in items)
    latest_items = [item for item in items if item.get('date') == latest_date]
    sanitized = []
    for item in latest_items:
        clean = {key: value for key, value in item.items() if key != 'userId'}
        sanitized.append(clean)

    return {'date': latest_date, 'insights': sanitized, 'count': len(sanitized)}


def _sanitize_record(item, exclude=('userId',)):
    return {key: value for key, value in item.items() if key not in exclude}


def get_showcase_dashboard(_payload):
    insights_payload = get_showcase_insights(_payload)
    showcase_user_id = os.environ.get('SHOWCASE_USER_ID', '')
    if not showcase_user_id:
        return {**insights_payload, 'aggregates': [], 'series': [], 'trends': []}

    aggregates = []
    if ASYNC_ENABLED and aggregates_table:
        response = aggregates_table.query(
            KeyConditionExpression='userId = :uid',
            ExpressionAttributeValues={':uid': showcase_user_id},
            ScanIndexForward=True,
        )
        for item in response.get('Items', []):
            count = float(item.get('sampleCount', 1))
            clean = _sanitize_record(item)
            clean['averageValue'] = float(item.get('totalSum', 0)) / count if count else 0
            clean['totalSum'] = float(item.get('totalSum', 0))
            clean['sampleCount'] = int(float(item.get('sampleCount', 0)))
            clean['latestValue'] = float(item.get('latestValue', 0))
            aggregates.append(clean)

    series = []
    if TIME_SERIES_ENABLED and series_table:
        for item in sorted(_query_series_items(showcase_user_id), key=lambda row: row.get('recordedAt', '')):
            series.append({
                'metricType': item.get('metricType'),
                'value': float(item.get('value', 0)),
                'unit': item.get('unit', ''),
                'recordedAt': item.get('recordedAt', ''),
                'source': item.get('source', 'api'),
                'deviceId': item.get('deviceId', ''),
            })

    trends = []
    if TIME_SERIES_ENABLED and series:
        try:
            trend_result = get_metric_trends(showcase_user_id, {'period': 'daily', 'metricType': 'steps'})
            trends = trend_result.get('trends', [])
        except ValueError:
            trends = []

    return {
        **insights_payload,
        'aggregates': aggregates,
        'series': series,
        'trends': trends,
    }


def ping(_payload):
    return 'pong'


def _require_alerts():
    if not ALERTS_ENABLED:
        raise ValueError('Alerts are not enabled — deploy HealthMonitorNotificationsStack first')


def _default_preferences():
    return {'inactivity': True, 'hydration': True, 'sleep': True}


def _subscription_pending(sub_arn):
    normalized = (sub_arn or '').lower().replace(' ', '')
    return normalized in ('pendingconfirmation', '')


def _sns_subscription_status(email):
    response = sns.list_subscriptions_by_topic(TopicArn=ALERTS_TOPIC_ARN)
    for sub in response.get('Subscriptions', []):
        if sub.get('Endpoint') == email:
            arn = sub.get('SubscriptionArn', '')
            if _subscription_pending(arn):
                return 'pending', arn
            return 'confirmed', arn
    return 'missing', ''


def _ses_verification_status(email):
    response = ses.get_identity_verification_attributes(Identities=[email])
    attrs = response.get('VerificationAttributes', {}).get(email, {})
    return attrs.get('VerificationStatus', 'NotStarted')


def subscribe_alerts(user_id, payload):
    _require_alerts()
    email = payload.get('email')
    if not email:
        user = users_table.get_item(Key={'userId': user_id}).get('Item')
        if not user or not user.get('email'):
            raise ValueError('email is required')
        email = user['email']

    sns_status, existing_arn = _sns_subscription_status(email)
    if sns_status == 'confirmed':
        sub_arn = existing_arn
    else:
        response = sns.subscribe(
            TopicArn=ALERTS_TOPIC_ARN,
            Protocol='email',
            Endpoint=email,
            ReturnSubscriptionArn=True,
        )
        sub_arn = response['SubscriptionArn']

    if not _subscription_pending(sub_arn):
        sns.set_subscription_attributes(
            SubscriptionArn=sub_arn,
            AttributeName='FilterPolicy',
            AttributeValue=json.dumps({'userId': [user_id]}),
        )

    try:
        ses.verify_email_identity(EmailAddress=email)
    except Exception as exc:
        print(f'SES verify request failed for {email}: {exc}')

    prefs = payload.get('preferences', _default_preferences())
    item = {
        'userId': user_id,
        'email': email,
        'subscriptionArn': sub_arn,
        'preferences': prefs,
        'inactivityThresholdHours': payload.get('inactivityThresholdHours', 2),
        'subscribedAt': datetime.now(timezone.utc).isoformat(),
    }
    subscriptions_table.put_item(Item=item)

    sns_status, _ = _sns_subscription_status(email)
    ses_status = _ses_verification_status(email)

    return {
        'subscription': item,
        'snsStatus': sns_status,
        'sesStatus': ses_status,
        'note': (
            'SNS confirmation emails often never arrive in Gmail. '
            'Alerts are always logged — use get_alert_history after send_test_alert. '
            'For email delivery, also confirm the separate SES verification email from AWS.'
        ),
    }


def get_alert_status(user_id, _payload):
    _require_alerts()
    sub = subscriptions_table.get_item(Key={'userId': user_id}).get('Item')
    if not sub:
        raise ValueError('No alert subscription — call subscribe_alerts first')

    email = sub.get('email', '')
    sns_status, sub_arn = _sns_subscription_status(email)
    ses_status = _ses_verification_status(email)

    return {
        'email': email,
        'snsStatus': sns_status,
        'snsSubscriptionArn': sub_arn,
        'sesStatus': ses_status,
        'deliveryPaths': {
            'dynamoLog': bool(alert_log_table),
            'snsEmail': sns_status == 'confirmed',
            'sesEmail': ses_status == 'Success',
        },
    }


def get_alert_history(user_id, payload):
    _require_alerts()
    if not alert_log_table:
        raise ValueError('Alert log not enabled — redeploy HealthMonitorNotificationsStack')

    limit = int(payload.get('limit', 20))
    response = alert_log_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
        ScanIndexForward=False,
        Limit=limit,
    )
    return {'alerts': response.get('Items', []), 'count': len(response.get('Items', []))}


def get_alert_preferences(user_id, _payload):
    _require_alerts()
    response = subscriptions_table.get_item(Key={'userId': user_id})
    if 'Item' not in response:
        raise ValueError('No alert subscription — call subscribe_alerts first')
    return {'preferences': response['Item']}


def update_alert_preferences(user_id, payload):
    _require_alerts()
    update_parts = []
    names = {}
    values = {}

    if 'preferences' in payload:
        update_parts.append('preferences = :prefs')
        values[':prefs'] = payload['preferences']
    if 'inactivityThresholdHours' in payload:
        update_parts.append('inactivityThresholdHours = :hours')
        values[':hours'] = payload['inactivityThresholdHours']

    if not update_parts:
        raise ValueError('Nothing to update')

    response = subscriptions_table.update_item(
        Key={'userId': user_id},
        UpdateExpression='SET ' + ', '.join(update_parts),
        ExpressionAttributeValues=values,
        ReturnValues='ALL_NEW',
    )
    return {'preferences': response['Attributes']}


def send_test_alert(user_id, payload):
    _require_alerts()
    sub = subscriptions_table.get_item(Key={'userId': user_id}).get('Item')
    if not sub:
        raise ValueError('No alert subscription — call subscribe_alerts first')

    alert_type = payload.get('alertType', 'test')
    message = payload.get('message', 'This is a test alert from Health Monitor Lab.')

    sns.publish(
        TopicArn=ALERTS_TOPIC_ARN,
        Subject=f'Health Monitor: {alert_type.replace("_", " ").title()}',
        Message=message,
        MessageAttributes={
            'userId': {'DataType': 'String', 'StringValue': user_id},
            'alertType': {'DataType': 'String', 'StringValue': alert_type},
        },
    )
    return {
        'sent': True,
        'alertType': alert_type,
        'email': sub.get('email'),
        'note': 'Check get_alert_history — alerts are logged even if email is not confirmed.',
    }


def lambda_handler(event, context):
    is_public = _is_public_route(event)
    http_method = (
        event.get('httpMethod')
        or event.get('requestContext', {}).get('http', {}).get('method', 'POST')
    )

    if is_public:
        query = event.get('queryStringParameters') or {}
        if http_method == 'GET':
            view = query.get('view', 'dashboard')
            if view == 'insights':
                return _response(200, get_showcase_insights({}))
            if view == 'dashboard':
                return _response(200, get_showcase_dashboard({}))
            return _response(200, ping({}))
        body = _parse_event(event)
        operation = body.get('operation')
        payload = body.get('payload', {})
        if operation not in PUBLIC_OPERATIONS:
            return _response(403, {'error': 'Only ping and get_showcase_insights are allowed on the public endpoint'})
        if operation == 'get_showcase_insights':
            return _response(200, get_showcase_insights(payload))
        return _response(200, ping(payload))

    body = _parse_event(event)
    operation = body.get('operation')
    payload = body.get('payload', {})

    if operation not in AUTHENTICATED_OPERATIONS:
        return _response(400, {'error': f'Unrecognized or unauthorized operation "{operation}"'})

    try:
        user_id = _authenticated_user_id(event)

        if operation == 'get_user':
            result = get_user(user_id, payload)
        elif operation == 'update_profile':
            result = update_profile(user_id, payload)
        elif operation == 'record_activity':
            result = record_activity(user_id, payload)
        elif operation == 'get_daily_summary':
            result = get_daily_summary(user_id, payload)
        elif operation == 'get_metric_trends':
            result = get_metric_trends(user_id, payload)
        elif operation == 'subscribe_alerts':
            result = subscribe_alerts(user_id, payload)
        elif operation == 'get_alert_preferences':
            result = get_alert_preferences(user_id, payload)
        elif operation == 'update_alert_preferences':
            result = update_alert_preferences(user_id, payload)
        elif operation == 'send_test_alert':
            result = send_test_alert(user_id, payload)
        elif operation == 'get_alert_history':
            result = get_alert_history(user_id, payload)
        elif operation == 'get_alert_status':
            result = get_alert_status(user_id, payload)
        elif operation == 'get_daily_aggregate':
            result = get_daily_aggregate(user_id, payload)
        elif operation == 'run_analytics':
            result = run_analytics(user_id, payload)
        elif operation == 'get_health_insights':
            result = get_health_insights(user_id, payload)
        else:
            return _response(400, {'error': f'Unrecognized operation "{operation}"'})

        return _response(200, result)
    except users_table.meta.client.exceptions.ConditionalCheckFailedException:
        return _response(409, {'error': 'User already exists'})
    except ValueError as exc:
        return _response(400, {'error': str(exc)})
    except Exception as exc:
        print(f'Error: {exc}')
        return _response(500, {'error': 'Internal server error'})
