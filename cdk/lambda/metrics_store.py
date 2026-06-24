from datetime import datetime, timezone
from decimal import Decimal

VALID_METRIC_TYPES = {'steps', 'distance', 'calories', 'heart_rate', 'heart_rate_zone'}


def _to_decimal(value):
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def record_metric(user_id, metric_type, value, unit='', device_id='', recorded_at=None,
                  activities_table=None, series_table=None, time_series_enabled=False,
                  source='api'):
    if metric_type not in VALID_METRIC_TYPES:
        raise ValueError(f'Invalid metricType "{metric_type}"')

    if recorded_at is None:
        recorded_at = datetime.now(timezone.utc).isoformat()

    record_key = f'{recorded_at}#{metric_type}'
    item = {
        'userId': user_id,
        'recordKey': record_key,
        'metricType': metric_type,
        'value': value,
        'unit': unit,
        'deviceId': device_id,
        'recordedAt': recorded_at,
        'source': source,
    }

    activities_table.put_item(Item=item)

    if time_series_enabled and series_table is not None:
        series_table.put_item(Item={
            'userId': user_id,
            'seriesKey': record_key,
            'metricType': metric_type,
            'value': value,
            'unit': unit,
            'deviceId': device_id,
            'recordedAt': recorded_at,
            'source': source,
        })

    return item


def update_daily_aggregate(user_id, metric_type, value, unit='', recorded_at=None,
                           aggregates_table=None):
    if recorded_at is None:
        recorded_at = datetime.now(timezone.utc).isoformat()

    date = recorded_at[:10]
    aggregate_key = f'{date}#{metric_type}'
    numeric_value = _to_decimal(value)

    response = aggregates_table.update_item(
        Key={'userId': user_id, 'aggregateKey': aggregate_key},
        UpdateExpression=(
            'ADD totalSum :val, sampleCount :one '
            'SET metricType = :metricType, #date = :date, latestValue = :val, '
            '#unit = :unit, lastUpdated = :updated'
        ),
        ExpressionAttributeNames={
            '#date': 'date',
            '#unit': 'unit',
        },
        ExpressionAttributeValues={
            ':val': numeric_value,
            ':one': Decimal('1'),
            ':metricType': metric_type,
            ':date': date,
            ':unit': unit,
            ':updated': recorded_at,
        },
        ReturnValues='ALL_NEW',
    )
    item = response['Attributes']
    count = float(item.get('sampleCount', 1))
    item['averageValue'] = float(item.get('totalSum', 0)) / count if count else float(numeric_value)
    return item
