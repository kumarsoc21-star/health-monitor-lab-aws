import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as path from 'path';

export interface HealthMonitorCoreStackProps extends cdk.StackProps {
  userPool?: cognito.IUserPool;
  metricSeriesTableName?: string;
  alertsTopicArn?: string;
  alertSubscriptionsTableName?: string;
  alertLogTableName?: string;
  metricsQueueUrl?: string;
  metricsQueueArn?: string;
  aggregatesTableName?: string;
  insightsTableName?: string;
  analyticsEtlFunctionArn?: string;
}

export class HealthMonitorCoreStack extends cdk.Stack {
  public readonly restApiName = 'HealthMonitor';
  public readonly restApiId: string;

  constructor(scope: Construct, id: string, props?: HealthMonitorCoreStackProps) {
    super(scope, id, props);

    const usersTable = new dynamodb.Table(this, 'HealthUsersTable', {
      tableName: 'health-users',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const activitiesTable = new dynamodb.Table(this, 'HealthActivitiesTable', {
      tableName: 'health-activities',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'recordKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const dynamoResources = [usersTable.tableArn, activitiesTable.tableArn];
    if (props?.metricSeriesTableName) {
      const seriesTable = dynamodb.Table.fromTableName(
        this,
        'ImportedMetricSeriesTable',
        props.metricSeriesTableName,
      );
      dynamoResources.push(seriesTable.tableArn);
    }
    if (props?.alertSubscriptionsTableName) {
      const subsTable = dynamodb.Table.fromTableName(
        this,
        'ImportedAlertSubscriptionsTable',
        props.alertSubscriptionsTableName,
      );
      dynamoResources.push(subsTable.tableArn);
    }
    if (props?.alertLogTableName) {
      const logTable = dynamodb.Table.fromTableName(
        this,
        'ImportedAlertLogTable',
        props.alertLogTableName,
      );
      dynamoResources.push(logTable.tableArn);
    }
    if (props?.aggregatesTableName) {
      const aggregatesTable = dynamodb.Table.fromTableName(
        this,
        'ImportedAggregatesTable',
        props.aggregatesTableName,
      );
      dynamoResources.push(aggregatesTable.tableArn);
    }
    if (props?.insightsTableName) {
      const insightsTable = dynamodb.Table.fromTableName(
        this,
        'ImportedInsightsTable',
        props.insightsTableName,
      );
      dynamoResources.push(insightsTable.tableArn);
    }

    const lambdaRole = new iam.Role(this, 'HealthLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Health metrics Lambda execution role',
    });

    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'DynamoDBAccess',
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:DeleteItem',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:Scan',
          'dynamodb:UpdateItem',
        ],
        resources: dynamoResources,
      }),
    );

    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'CloudWatchLogs',
        effect: iam.Effect.ALLOW,
        actions: [
          'logs:CreateLogGroup',
          'logs:CreateLogStream',
          'logs:PutLogEvents',
        ],
        resources: ['*'],
      }),
    );

    if (props?.alertsTopicArn) {
      lambdaRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'SnsAlerts',
          effect: iam.Effect.ALLOW,
          actions: [
            'sns:Publish',
            'sns:Subscribe',
            'sns:Unsubscribe',
            'sns:SetSubscriptionAttributes',
            'sns:GetSubscriptionAttributes',
            'sns:ListSubscriptionsByTopic',
          ],
          resources: [props.alertsTopicArn],
        }),
      );
      lambdaRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'SesAlerts',
          effect: iam.Effect.ALLOW,
          actions: [
            'ses:VerifyEmailIdentity',
            'ses:GetIdentityVerificationAttributes',
          ],
          resources: ['*'],
        }),
      );
    }

    const asyncEnabled = Boolean(props?.metricsQueueUrl);
    if (asyncEnabled && props?.metricsQueueArn) {
      lambdaRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'SqsMetricsIngest',
          effect: iam.Effect.ALLOW,
          actions: ['sqs:SendMessage', 'sqs:GetQueueAttributes'],
          resources: [props.metricsQueueArn],
        }),
      );
    }

    const analyticsEnabled = Boolean(props?.analyticsEtlFunctionArn);
    if (analyticsEnabled && props?.analyticsEtlFunctionArn) {
      lambdaRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'AnalyticsEtlInvoke',
          effect: iam.Effect.ALLOW,
          actions: ['lambda:InvokeFunction'],
          resources: [props.analyticsEtlFunctionArn],
        }),
      );
    }

    const timeSeriesEnabled = Boolean(props?.metricSeriesTableName);
    const alertsEnabled = Boolean(props?.alertsTopicArn);

    const lambdaFn = new lambda.Function(this, 'HealthMetricsFunction', {
      functionName: 'HealthMetricsFunction',
      description: 'Health metrics ingestion and query - Phase 1-7 API',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: lambdaRole,
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        USERS_TABLE: usersTable.tableName,
        ACTIVITIES_TABLE: activitiesTable.tableName,
        METRIC_SERIES_TABLE: props?.metricSeriesTableName ?? '',
        TIME_SERIES_ENABLED: timeSeriesEnabled ? 'true' : 'false',
        ALERTS_TOPIC_ARN: props?.alertsTopicArn ?? '',
        SUBSCRIPTIONS_TABLE: props?.alertSubscriptionsTableName ?? '',
        ALERT_LOG_TABLE: props?.alertLogTableName ?? '',
        METRICS_QUEUE_URL: props?.metricsQueueUrl ?? '',
        AGGREGATES_TABLE: props?.aggregatesTableName ?? '',
        INSIGHTS_TABLE: props?.insightsTableName ?? '',
        ANALYTICS_ETL_FUNCTION: 'HealthAnalyticsEtlFunction',
        ASYNC_ENABLED: asyncEnabled ? 'true' : 'false',
        ANALYTICS_ENABLED: analyticsEnabled ? 'true' : 'false',
        ALERTS_ENABLED: alertsEnabled ? 'true' : 'false',
        SHOWCASE_USER_ID: '94186438-7071-7037-d776-8b0b854db570',
      },
    });

    const apiGatewayLogsRole = new iam.Role(this, 'ApiGatewayCloudWatchRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      description: 'Allows API Gateway to push execution logs to CloudWatch',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonAPIGatewayPushToCloudWatchLogs'),
      ],
    });

    new apigateway.CfnAccount(this, 'ApiGatewayAccount', {
      cloudWatchRoleArn: apiGatewayLogsRole.roleArn,
    });

    const api = new apigateway.RestApi(this, 'HealthMonitorApi', {
      restApiName: this.restApiName,
      description: 'Fitbit-style health monitoring REST API',
      deployOptions: {
        stageName: 'Prod',
        metricsEnabled: true,
        tracingEnabled: true,
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
      },
    });

    this.restApiId = api.restApiId;

    const healthResource = api.root.addResource('health');
    const lambdaIntegration = new apigateway.LambdaIntegration(lambdaFn, { proxy: true });

    const publicResource = healthResource.addResource('public');
    publicResource.addMethod('GET', lambdaIntegration);
    publicResource.addMethod('POST', lambdaIntegration);

    if (props?.userPool) {
      const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'HealthCognitoAuthorizer', {
        cognitoUserPools: [props.userPool],
        authorizerName: 'health-cognito-authorizer',
      });

      healthResource.addMethod('POST', lambdaIntegration, {
        authorizer,
        authorizationType: apigateway.AuthorizationType.COGNITO,
      });
    } else {
      healthResource.addMethod('POST', lambdaIntegration);
    }

    new cdk.CfnOutput(this, 'ApiInvokeUrl', {
      description: 'Authenticated invoke URL for POST /health (requires Cognito JWT)',
      value: `${api.url}health`,
    });

    new cdk.CfnOutput(this, 'PublicApiInvokeUrl', {
      description: 'Public invoke URL for GET or POST /health/public (ping only)',
      value: `${api.url}health/public`,
    });

    new cdk.CfnOutput(this, 'LambdaFunctionArn', {
      description: 'Lambda function ARN',
      value: lambdaFn.functionArn,
    });

    new cdk.CfnOutput(this, 'UsersTableName', {
      description: 'DynamoDB users table name',
      value: usersTable.tableName,
    });

    new cdk.CfnOutput(this, 'ActivitiesTableName', {
      description: 'DynamoDB activities table name',
      value: activitiesTable.tableName,
    });

    new cdk.CfnOutput(this, 'TimeSeriesEnabled', {
      description: 'Whether time-series dual-write is active',
      value: timeSeriesEnabled ? 'true' : 'false',
    });

    new cdk.CfnOutput(this, 'AlertsEnabled', {
      description: 'Whether SNS alert operations are active',
      value: alertsEnabled ? 'true' : 'false',
    });

    new cdk.CfnOutput(this, 'AsyncEnabled', {
      description: 'Whether SQS async metric ingestion is active',
      value: asyncEnabled ? 'true' : 'false',
    });

    new cdk.CfnOutput(this, 'AnalyticsEnabled', {
      description: 'Whether analytics ETL operations are active',
      value: analyticsEnabled ? 'true' : 'false',
    });

    new cdk.CfnOutput(this, 'LambdaRoleArn', {
      description: 'Lambda execution role ARN',
      value: lambdaRole.roleArn,
    });
  }
}
