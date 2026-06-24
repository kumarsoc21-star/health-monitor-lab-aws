from __future__ import print_function

import json
import os

import boto3

from metrics_store import record_metric

print('Loading HealthIotIngestFunction')

ACTIVITIES_TABLE = os.environ['ACTIVITIES_TABLE']
METRIC_SERIES_TABLE = os.environ.get('METRIC_SERIES_TABLE', '')
TIME_SERIES_ENABLED = os.environ.get('TIME_SERIES_ENABLED', 'false') == 'true'
METRICS_QUEUE_URL = os.environ.get('METRICS_QUEUE_URL', '')
ASYNC_ENABLED = os.environ.get('ASYNC_ENABLED', 'false') == 'true'

dynamodb = boto3.resource('dynamodb')
sqs = boto3.client('sqs') if ASYNC_ENABLED else None
activities_table = dynamodb.Table(ACTIVITIES_TABLE)
series_table = dynamodb.Table(METRIC_SERIES_TABLE) if TIME_SERIES_ENABLED else None


def lambda_handler(event, context):
    print(f'IoT event: {json.dumps(event)}')

    user_id = event.get('userId')
    metric_type = event.get('metricType')
    value = event.get('value')

    if not user_id or not metric_type or value is None:
        raise ValueError('Missing required fields: userId, metricType, value')

    if ASYNC_ENABLED:
        message = {
            'userId': user_id,
            'metricType': metric_type,
            'value': value,
            'unit': event.get('unit', ''),
            'deviceId': event.get('deviceId', ''),
            'recordedAt': event.get('recordedAt'),
            'source': 'iot-async',
        }
        response = sqs.send_message(
            QueueUrl=METRICS_QUEUE_URL,
            MessageBody=json.dumps(message),
        )
        return {'status': 'queued', 'messageId': response['MessageId'], 'source': 'iot-async'}

    item = record_metric(
        user_id=user_id,
        metric_type=metric_type,
        value=value,
        unit=event.get('unit', ''),
        device_id=event.get('deviceId', ''),
        recorded_at=event.get('recordedAt'),
        activities_table=activities_table,
        series_table=series_table,
        time_series_enabled=TIME_SERIES_ENABLED,
        source='iot',
    )

    return {'status': 'ok', 'activity': item, 'source': 'iot'}
