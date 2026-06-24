import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as path from 'path';

export interface HealthMonitorNotificationsStackProps extends cdk.StackProps {
  activitiesTableName: string;
}

export class HealthMonitorNotificationsStack extends cdk.Stack {
  public readonly alertsTopic: sns.Topic;
  public readonly subscriptionsTableName: string;
  public readonly alertLogTableName: string;

  constructor(scope: Construct, id: string, props: HealthMonitorNotificationsStackProps) {
    super(scope, id, props);

    this.subscriptionsTableName = 'health-alert-subscriptions';
    this.alertLogTableName = 'health-alert-log';

    this.alertsTopic = new sns.Topic(this, 'HealthAlertsTopic', {
      topicName: 'health-monitor-alerts',
      displayName: 'Health Monitor Alerts',
    });

    const subscriptionsTable = new dynamodb.Table(this, 'AlertSubscriptionsTable', {
      tableName: this.subscriptionsTableName,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const alertLogTable = new dynamodb.Table(this, 'AlertLogTable', {
      tableName: this.alertLogTableName,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sentAt', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const activitiesTableArn = cdk.Stack.of(this).formatArn({
      service: 'dynamodb',
      resource: 'table',
      resourceName: props.activitiesTableName,
    });

    const checkerRole = new iam.Role(this, 'AlertCheckerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Scheduled health alert checker',
    });

    subscriptionsTable.grantReadData(checkerRole);
    checkerRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['dynamodb:Query'],
        resources: [activitiesTableArn],
      }),
    );
    this.alertsTopic.grantPublish(checkerRole);
    checkerRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'logs:CreateLogGroup',
          'logs:CreateLogStream',
          'logs:PutLogEvents',
        ],
        resources: ['*'],
      }),
    );

    const checkerFn = new lambda.Function(this, 'HealthAlertCheckerFunction', {
      functionName: 'HealthAlertCheckerFunction',
      description: 'Scheduled checker - inactivity, hydration, sleep reminders via SNS',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'alert_checker.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: checkerRole,
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        ALERTS_TOPIC_ARN: this.alertsTopic.topicArn,
        SUBSCRIPTIONS_TABLE: subscriptionsTable.tableName,
        ACTIVITIES_TABLE: props.activitiesTableName,
      },
    });

    const portfolioPaused = this.node.tryGetContext('portfolioPaused') === true;
    if (!portfolioPaused) {
      new events.Rule(this, 'HealthAlertScheduleRule', {
        ruleName: 'health-alert-checker-hourly',
        description: 'Run health alert checks every hour',
        schedule: events.Schedule.rate(cdk.Duration.hours(1)),
        targets: [new targets.LambdaFunction(checkerFn)],
      });
    }

    const dispatcherRole = new iam.Role(this, 'AlertDispatcherRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'SNS alert dispatcher - SES fallback and DynamoDB log',
    });

    subscriptionsTable.grantReadData(dispatcherRole);
    alertLogTable.grantWriteData(dispatcherRole);
    dispatcherRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'ses:SendEmail',
          'ses:GetIdentityVerificationAttributes',
        ],
        resources: ['*'],
      }),
    );
    dispatcherRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'logs:CreateLogGroup',
          'logs:CreateLogStream',
          'logs:PutLogEvents',
        ],
        resources: ['*'],
      }),
    );

    const dispatcherFn = new lambda.Function(this, 'HealthAlertDispatcherFunction', {
      functionName: 'HealthAlertDispatcherFunction',
      description: 'Delivers SNS alerts via SES (when verified) and always logs to DynamoDB',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'alert_dispatcher.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: dispatcherRole,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        SUBSCRIPTIONS_TABLE: subscriptionsTable.tableName,
        ALERT_LOG_TABLE: alertLogTable.tableName,
        SES_FROM_EMAIL: '',
      },
    });

    this.alertsTopic.addSubscription(new snsSubscriptions.LambdaSubscription(dispatcherFn));

    new cdk.CfnOutput(this, 'AlertsTopicArn', {
      description: 'SNS topic ARN for health alerts',
      value: this.alertsTopic.topicArn,
    });

    new cdk.CfnOutput(this, 'AlertSubscriptionsTableName', {
      description: 'DynamoDB table for alert subscriptions',
      value: subscriptionsTable.tableName,
    });

    new cdk.CfnOutput(this, 'AlertLogTableName', {
      description: 'DynamoDB table for delivered alert history',
      value: alertLogTable.tableName,
    });
  }
}
