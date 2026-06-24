from __future__ import print_function

import json
import os

import boto3

from metrics_store import record_metric, update_daily_aggregate

print('Loading HealthMetricsProcessorFunction')

ACTIVITIES_TABLE = os.environ['ACTIVITIES_TABLE']
METRIC_SERIES_TABLE = os.environ.get('METRIC_SERIES_TABLE', '')
TIME_SERIES_ENABLED = os.environ.get('TIME_SERIES_ENABLED', 'false') == 'true'
AGGREGATES_TABLE = os.environ['AGGREGATES_TABLE']

dynamodb = boto3.resource('dynamodb')
activities_table = dynamodb.Table(ACTIVITIES_TABLE)
series_table = dynamodb.Table(METRIC_SERIES_TABLE) if TIME_SERIES_ENABLED else None
aggregates_table = dynamodb.Table(AGGREGATES_TABLE)


def _process_message(body):
    user_id = body['userId']
    metric_type = body['metricType']
    value = body['value']

    item = record_metric(
        user_id=user_id,
        metric_type=metric_type,
        value=value,
        unit=body.get('unit', ''),
        device_id=body.get('deviceId', ''),
        recorded_at=body.get('recordedAt'),
        activities_table=activities_table,
        series_table=series_table,
        time_series_enabled=TIME_SERIES_ENABLED,
        source=body.get('source', 'async'),
    )

    aggregate = update_daily_aggregate(
        user_id=user_id,
        metric_type=metric_type,
        value=value,
        unit=body.get('unit', ''),
        recorded_at=item['recordedAt'],
        aggregates_table=aggregates_table,
    )

    return {'activity': item, 'aggregate': aggregate}


def lambda_handler(event, context):
    failures = []
    processed = []

    for record in event.get('Records', []):
        message_id = record['messageId']
        try:
            body = json.loads(record['body'])
            result = _process_message(body)
            processed.append({'messageId': message_id, 'metricType': body.get('metricType')})
            print(f'Processed {message_id}: {json.dumps(result, default=str)}')
        except Exception as exc:
            print(f'Failed {message_id}: {exc}')
            failures.append({'itemIdentifier': message_id})

    return {
        'batchItemFailures': failures,
        'processedCount': len(processed),
        'failedCount': len(failures),
    }
