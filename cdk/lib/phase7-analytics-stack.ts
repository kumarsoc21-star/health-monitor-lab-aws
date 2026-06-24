import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as path from 'path';

export interface HealthMonitorAnalyticsStackProps extends cdk.StackProps {
  usersTableName: string;
  aggregatesTableName: string;
  metricSeriesTableName: string;
}

export class HealthMonitorAnalyticsStack extends cdk.Stack {
  public readonly insightsTableName: string;
  public readonly analyticsBucketName: string;
  public readonly analyticsEtlFunctionArn: string;
  public readonly glueDatabaseName: string;

  constructor(scope: Construct, id: string, props: HealthMonitorAnalyticsStackProps) {
    super(scope, id, props);

    this.insightsTableName = 'health-analytics-insights';
    this.glueDatabaseName = 'health_monitor_analytics';

    const analyticsBucket = new s3.Bucket(this, 'AnalyticsDataLakeBucket', {
      bucketName: `health-monitor-analytics-${cdk.Stack.of(this).account}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
    });
    this.analyticsBucketName = analyticsBucket.bucketName;

    const insightsTable = new dynamodb.Table(this, 'AnalyticsInsightsTable', {
      tableName: this.insightsTableName,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'insightKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const aggregatesTableArn = cdk.Stack.of(this).formatArn({
      service: 'dynamodb',
      resource: 'table',
      resourceName: props.aggregatesTableName,
    });
    const usersTableArn = cdk.Stack.of(this).formatArn({
      service: 'dynamodb',
      resource: 'table',
      resourceName: props.usersTableName,
    });
    const seriesTableArn = cdk.Stack.of(this).formatArn({
      service: 'dynamodb',
      resource: 'table',
      resourceName: props.metricSeriesTableName,
    });

    const etlRole = new iam.Role(this, 'AnalyticsEtlRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Lambda ETL for health analytics exports and insights',
    });

    etlRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:Scan',
        ],
        resources: [aggregatesTableArn, usersTableArn, seriesTableArn, insightsTable.tableArn],
      }),
    );
    analyticsBucket.grantReadWrite(etlRole);
    etlRole.addToPolicy(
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

    const etlFn = new lambda.Function(this, 'HealthAnalyticsEtlFunction', {
      functionName: 'HealthAnalyticsEtlFunction',
      description: 'ETL - aggregates and time-series to insights plus S3 exports',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'analytics_etl.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: etlRole,
      memorySize: 512,
      timeout: cdk.Duration.minutes(5),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        AGGREGATES_TABLE: props.aggregatesTableName,
        METRIC_SERIES_TABLE: props.metricSeriesTableName,
        USERS_TABLE: props.usersTableName,
        INSIGHTS_TABLE: insightsTable.tableName,
        ANALYTICS_BUCKET: analyticsBucket.bucketName,
      },
    });
    this.analyticsEtlFunctionArn = etlFn.functionArn;

    const portfolioPaused = this.node.tryGetContext('portfolioPaused') === true;
    if (!portfolioPaused) {
      new events.Rule(this, 'AnalyticsEtlDailyRule', {
        ruleName: 'health-analytics-etl-daily',
        description: 'Run analytics ETL once per day',
        schedule: events.Schedule.cron({ minute: '0', hour: '2' }),
        targets: [new targets.LambdaFunction(etlFn)],
      });
    }

    const crawlerRole = new iam.Role(this, 'AnalyticsGlueCrawlerRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
      description: 'Glue crawler role for analytics S3 exports',
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSGlueServiceRole'),
      ],
    });
    analyticsBucket.grantRead(crawlerRole);

    new glue.CfnDatabase(this, 'AnalyticsGlueDatabase', {
      catalogId: cdk.Stack.of(this).account,
      databaseInput: {
        name: this.glueDatabaseName,
        description: 'Health monitor analytics exports from Lambda ETL',
      },
    });

    new glue.CfnCrawler(this, 'AnalyticsExportsCrawler', {
      name: 'health-analytics-exports-crawler',
      role: crawlerRole.roleArn,
      databaseName: this.glueDatabaseName,
      targets: {
        s3Targets: [{ path: `s3://${analyticsBucket.bucketName}/exports/` }],
      },
      schemaChangePolicy: {
        updateBehavior: 'UPDATE_IN_DATABASE',
        deleteBehavior: 'LOG',
      },
    });

    new cdk.CfnOutput(this, 'AnalyticsInsightsTableName', {
      description: 'DynamoDB table for generated health insights',
      value: insightsTable.tableName,
    });

    new cdk.CfnOutput(this, 'AnalyticsBucketName', {
      description: 'S3 data lake bucket for ETL exports',
      value: analyticsBucket.bucketName,
    });

    new cdk.CfnOutput(this, 'AnalyticsEtlFunctionArn', {
      description: 'Analytics ETL Lambda ARN',
      value: etlFn.functionArn,
    });

    new cdk.CfnOutput(this, 'GlueDatabaseName', {
      description: 'Glue catalog database for analytics exports',
      value: this.glueDatabaseName,
    });

    new cdk.CfnOutput(this, 'GlueCrawlerName', {
      description: 'Glue crawler for S3 analytics exports',
      value: 'health-analytics-exports-crawler',
    });
  }
}
