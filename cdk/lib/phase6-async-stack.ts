import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as path from 'path';

export interface HealthMonitorAsyncStackProps extends cdk.StackProps {
  activitiesTableName: string;
  metricSeriesTableName: string;
  timeSeriesEnabled: boolean;
}

export class HealthMonitorAsyncStack extends cdk.Stack {
  public readonly metricsQueueUrl: string;
  public readonly metricsQueueArn: string;
  public readonly aggregatesTableName: string;

  constructor(scope: Construct, id: string, props: HealthMonitorAsyncStackProps) {
    super(scope, id, props);

    this.aggregatesTableName = 'health-daily-aggregates';

    const deadLetterQueue = new sqs.Queue(this, 'MetricsIngestDlq', {
      queueName: 'health-metrics-ingest-dlq',
      retentionPeriod: cdk.Duration.days(14),
    });

    const metricsQueue = new sqs.Queue(this, 'MetricsIngestQueue', {
      queueName: 'health-metrics-ingest',
      visibilityTimeout: cdk.Duration.seconds(60),
      deadLetterQueue: {
        queue: deadLetterQueue,
        maxReceiveCount: 3,
      },
    });

    this.metricsQueueUrl = metricsQueue.queueUrl;
    this.metricsQueueArn = metricsQueue.queueArn;

    const aggregatesTable = new dynamodb.Table(this, 'DailyAggregatesTable', {
      tableName: this.aggregatesTableName,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'aggregateKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const dynamoResources = [
      cdk.Stack.of(this).formatArn({
        service: 'dynamodb',
        resource: 'table',
        resourceName: props.activitiesTableName,
      }),
      aggregatesTable.tableArn,
    ];

    if (props.timeSeriesEnabled) {
      dynamoResources.push(
        cdk.Stack.of(this).formatArn({
          service: 'dynamodb',
          resource: 'table',
          resourceName: props.metricSeriesTableName,
        }),
      );
    }

    const processorRole = new iam.Role(this, 'MetricsProcessorRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'SQS metrics processor - persist and aggregate',
    });

    processorRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:GetItem',
          'dynamodb:Query',
        ],
        resources: dynamoResources,
      }),
    );

    metricsQueue.grantConsumeMessages(processorRole);

    processorRole.addToPolicy(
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

    const processorFn = new lambda.Function(this, 'HealthMetricsProcessorFunction', {
      functionName: 'HealthMetricsProcessorFunction',
      description: 'Process SQS metric ingest messages and update daily aggregates',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'metrics_processor.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: processorRole,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        ACTIVITIES_TABLE: props.activitiesTableName,
        METRIC_SERIES_TABLE: props.metricSeriesTableName,
        TIME_SERIES_ENABLED: props.timeSeriesEnabled ? 'true' : 'false',
        AGGREGATES_TABLE: aggregatesTable.tableName,
      },
    });

    processorFn.addEventSource(
      new lambdaEventSources.SqsEventSource(metricsQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
      }),
    );

    new cdk.CfnOutput(this, 'MetricsQueueUrl', {
      description: 'SQS queue URL for async metric ingestion',
      value: metricsQueue.queueUrl,
    });

    new cdk.CfnOutput(this, 'MetricsQueueArn', {
      description: 'SQS queue ARN for async metric ingestion',
      value: metricsQueue.queueArn,
    });

    new cdk.CfnOutput(this, 'DailyAggregatesTableName', {
      description: 'DynamoDB table for pre-computed daily aggregates',
      value: aggregatesTable.tableName,
    });

    new cdk.CfnOutput(this, 'MetricsProcessorLambdaArn', {
      description: 'SQS metrics processor Lambda ARN',
      value: processorFn.functionArn,
    });
  }
}
