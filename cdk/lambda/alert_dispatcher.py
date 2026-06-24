from __future__ import print_function

import json
import os
from datetime import datetime, timezone

import boto3

print('Loading HealthAlertDispatcherFunction')

SUBSCRIPTIONS_TABLE = os.environ['SUBSCRIPTIONS_TABLE']
ALERT_LOG_TABLE = os.environ['ALERT_LOG_TABLE']
SES_FROM_EMAIL = os.environ.get('SES_FROM_EMAIL', '')

dynamodb = boto3.resource('dynamodb')
ses = boto3.client('ses')
subscriptions_table = dynamodb.Table(SUBSCRIPTIONS_TABLE)
alert_log_table = dynamodb.Table(ALERT_LOG_TABLE)


def _ses_verified(email):
    response = ses.get_identity_verification_attributes(Identities=[email])
    attrs = response.get('VerificationAttributes', {}).get(email, {})
    return attrs.get('VerificationStatus') == 'Success'


def _send_via_ses(to_email, subject, message):
    if not SES_FROM_EMAIL:
        return False, 'SES_FROM_EMAIL not configured'
    if not _ses_verified(to_email) or not _ses_verified(SES_FROM_EMAIL):
        return False, 'SES identity not verified'

    ses.send_email(
        Source=SES_FROM_EMAIL,
        Destination={'ToAddresses': [to_email]},
        Message={
            'Subject': {'Data': subject, 'Charset': 'UTF-8'},
            'Body': {'Text': {'Data': message, 'Charset': 'UTF-8'}},
        },
    )
    return True, 'ses'


def _write_log(user_id, alert_type, message, email, delivery):
    sent_at = datetime.now(timezone.utc).isoformat()
    alert_log_table.put_item(
        Item={
            'userId': user_id,
            'sentAt': sent_at,
            'alertType': alert_type,
            'message': message,
            'email': email or '',
            'delivery': delivery,
        }
    )
    return sent_at


def lambda_handler(event, context):
    delivered = []

    for record in event.get('Records', []):
        sns_payload = record.get('Sns', {})
        message = sns_payload.get('Message', '')
        subject = sns_payload.get('Subject', 'Health Monitor Alert')
        attrs = sns_payload.get('MessageAttributes', {})

        user_id = attrs.get('userId', {}).get('Value')
        alert_type = attrs.get('alertType', {}).get('Value', 'unknown')

        if not user_id:
            print(f'Skipping alert without userId: {message[:120]}')
            continue

        sub = subscriptions_table.get_item(Key={'userId': user_id}).get('Item', {})
        email = sub.get('email', '')

        delivery = 'log-only'
        if email:
            sent, result = _send_via_ses(email, subject, message)
            if sent:
                delivery = 'ses'
            else:
                print(f'SES delivery skipped for {email}: {result}')

        sent_at = _write_log(user_id, alert_type, message, email, delivery)
        delivered.append({'userId': user_id, 'alertType': alert_type, 'delivery': delivery, 'sentAt': sent_at})
        print(f'Alert logged for {user_id} via {delivery}: {alert_type}')

    return {'processed': len(delivered), 'details': delivered}
