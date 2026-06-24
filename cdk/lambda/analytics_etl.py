from __future__ import print_function

import json
import os
from datetime import datetime, timedelta, timezone

import boto3

from decimal import Decimal

from analytics_engine import build_insights

print('Loading HealthAnalyticsEtlFunction')

AGGREGATES_TABLE = os.environ['AGGREGATES_TABLE']
METRIC_SERIES_TABLE = os.environ.get('METRIC_SERIES_TABLE', '')
USERS_TABLE = os.environ['USERS_TABLE']
INSIGHTS_TABLE = os.environ['INSIGHTS_TABLE']
ANALYTICS_BUCKET = os.environ['ANALYTICS_BUCKET']

dynamodb = boto3.resource('dynamodb')
s3 = boto3.client('s3')
aggregates_table = dynamodb.Table(AGGREGATES_TABLE)
series_table = dynamodb.Table(METRIC_SERIES_TABLE) if METRIC_SERIES_TABLE else None
users_table = dynamodb.Table(USERS_TABLE)
insights_table = dynamodb.Table(INSIGHTS_TABLE)


def _parse_recorded_at(recorded_at):
    return datetime.fromisoformat(recorded_at.replace('Z', '+00:00'))


def _query_aggregates(user_id):
    response = aggregates_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
    )
    items = response.get('Items', [])
    while 'LastEvaluatedKey' in response:
        response = aggregates_table.query(
            KeyConditionExpression='userId = :uid',
            ExpressionAttributeValues={':uid': user_id},
            ExclusiveStartKey=response['LastEvaluatedKey'],
        )
        items.extend(response.get('Items', []))
    return items


def _heart_rate_samples(user_id, days=7):
    if not series_table:
        return []

    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    response = series_table.query(
        KeyConditionExpression='userId = :uid',
        ExpressionAttributeValues={':uid': user_id},
    )
    samples = []
    for item in response.get('Items', []):
        if item.get('metricType') != 'heart_rate':
            continue
        recorded_at = item.get('recordedAt')
        if not recorded_at:
            continue
        if _parse_recorded_at(recorded_at) >= cutoff:
            samples.append(item)

    samples.sort(key=lambda x: x.get('recordedAt', ''))
    return samples


def _serialize_item(item):
    def convert(obj):
        if isinstance(obj, dict):
            return {k: convert(v) for k, v in obj.items()}
        if isinstance(obj, list):
            return [convert(v) for v in obj]
        if hasattr(obj, '__float__'):
            return float(obj)
        return obj

    return convert(item)


def _to_dynamo(obj):
    if isinstance(obj, float):
        return Decimal(str(obj))
    if isinstance(obj, dict):
        return {k: _to_dynamo(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_to_dynamo(v) for v in obj]
    return obj


def _write_insights(insights):
    for insight in insights:
        insights_table.put_item(Item=_to_dynamo(insight))


def _export_to_s3(user_id, target_date, insights):
    key = f'exports/userId={user_id}/date={target_date}/insights.json'
    body = json.dumps({'userId': user_id, 'date': target_date, 'insights': _serialize_item(insights)}, indent=2)
    s3.put_object(
        Bucket=ANALYTICS_BUCKET,
        Key=key,
        Body=body.encode('utf-8'),
        ContentType='application/json',
    )
    return key


def process_user(user_id, target_date=None):
    target_date = target_date or datetime.now(timezone.utc).date().isoformat()
    aggregates = _query_aggregates(user_id)
    heart_rate_samples = _heart_rate_samples(user_id)
    insights = build_insights(user_id, target_date, aggregates, heart_rate_samples)
    _write_insights(insights)
    s3_key = _export_to_s3(user_id, target_date, insights)
    return {'userId': user_id, 'date': target_date, 'insightsWritten': len(insights), 's3Key': s3_key}


def _list_user_ids():
    user_ids = []
    response = users_table.scan(ProjectionExpression='userId')
    user_ids.extend(item['userId'] for item in response.get('Items', []))
    while 'LastEvaluatedKey' in response:
        response = users_table.scan(
            ProjectionExpression='userId',
            ExclusiveStartKey=response['LastEvaluatedKey'],
        )
        user_ids.extend(item['userId'] for item in response.get('Items', []))
    return user_ids


def lambda_handler(event, context):
    user_id = event.get('userId')
    target_date = event.get('date')

    if user_id:
        result = process_user(user_id, target_date)
        return {'processedUsers': 1, 'results': [result]}

    results = []
    for uid in _list_user_ids():
        try:
            results.append(process_user(uid, target_date))
        except Exception as exc:
            print(f'ETL failed for {uid}: {exc}')
            results.append({'userId': uid, 'error': str(exc)})

    return {'processedUsers': len(results), 'results': results}
