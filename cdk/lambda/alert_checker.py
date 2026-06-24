from __future__ import print_function

import json
import os
from datetime import datetime, timedelta, timezone

import boto3

print('Loading HealthAlertCheckerFunction')

ALERTS_TOPIC_ARN = os.environ['ALERTS_TOPIC_ARN']
SUBSCRIPTIONS_TABLE = os.environ['SUBSCRIPTIONS_TABLE']
ACTIVITIES_TABLE = os.environ['ACTIVITIES_TABLE']

dynamodb = boto3.resource('dynamodb')
sns = boto3.client('sns')
subscriptions_table = dynamodb.Table(SUBSCRIPTIONS_TABLE)
activities_table = dynamodb.Table(ACTIVITIES_TABLE)

HYDRATION_HOUR_UTC = 12
SLEEP_HOUR_UTC = 22


def _publish_alert(user_id, alert_type, message):
    sns.publish(
        TopicArn=ALERTS_TOPIC_ARN,
        Subject=f'Health Monitor: {alert_type.replace("_", " ").title()}',
        Message=message,
        MessageAttributes={
            'userId': {'DataType': 'String', 'StringValue': user_id},
            'alertType': {'DataType': 'String', 'StringValue': alert_type},
        },
    )


def _latest_activity(user_id):
    response = activities_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
        ScanIndexForward=False,
        Limit=10,
    )
    items = response.get('Items', [])
    if not items:
        return None
    items.sort(key=lambda x: x.get('recordedAt', ''), reverse=True)
    return items[0]


def _hours_since_activity(user_id):
    latest = _latest_activity(user_id)
    if not latest or not latest.get('recordedAt'):
        return None
    recorded_at = latest['recordedAt'].replace('Z', '+00:00')
    dt = datetime.fromisoformat(recorded_at)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - dt).total_seconds() / 3600


def _scan_subscriptions():
    items = []
    response = subscriptions_table.scan()
    items.extend(response.get('Items', []))
    while 'LastEvaluatedKey' in response:
        response = subscriptions_table.scan(ExclusiveStartKey=response['LastEvaluatedKey'])
        items.extend(response.get('Items', []))
    return items


def lambda_handler(event, context):
    now = datetime.now(timezone.utc)
    hour = now.hour
    sent = []

    for sub in _scan_subscriptions():
        user_id = sub['userId']
        prefs = sub.get('preferences', {})
        threshold = float(sub.get('inactivityThresholdHours', 2))

        if prefs.get('inactivity', True):
            hours_idle = _hours_since_activity(user_id)
            if hours_idle is not None and hours_idle >= threshold:
                _publish_alert(
                    user_id,
                    'inactivity',
                    f'No activity recorded in the last {hours_idle:.1f} hours. Time to move!',
                )
                sent.append({'userId': user_id, 'alertType': 'inactivity'})

        if prefs.get('hydration', True) and hour == HYDRATION_HOUR_UTC:
            _publish_alert(user_id, 'hydration', 'Hydration reminder: drink a glass of water.')
            sent.append({'userId': user_id, 'alertType': 'hydration'})

        if prefs.get('sleep', True) and hour == SLEEP_HOUR_UTC:
            _publish_alert(user_id, 'sleep', 'Sleep reminder: wind down and prepare for rest.')
            sent.append({'userId': user_id, 'alertType': 'sleep'})

    print(f'Alerts sent: {json.dumps(sent)}')
    return {'alertsSent': len(sent), 'details': sent}
