from __future__ import print_function

import os
from datetime import datetime, timezone

import boto3

print('Loading PostConfirmationFunction')

USERS_TABLE = os.environ['USERS_TABLE']
users_table = boto3.resource('dynamodb').Table(USERS_TABLE)


def lambda_handler(event, context):
    attrs = event['request']['userAttributes']
    user_id = attrs['sub']
    email = attrs.get('email', '')

    item = {
        'userId': user_id,
        'email': email,
        'displayName': attrs.get('name', email.split('@')[0] if email else user_id),
        'createdAt': datetime.now(timezone.utc).isoformat(),
        'authProvider': 'cognito',
    }

    users_table.put_item(
        Item=item,
        ConditionExpression='attribute_not_exists(userId)',
    )

    print(f'Created profile for user {user_id}')
    return event
