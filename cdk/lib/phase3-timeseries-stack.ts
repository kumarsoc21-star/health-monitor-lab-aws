import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

export class HealthMonitorTimeSeriesStack extends cdk.Stack {
  public readonly tableName: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    this.tableName = 'health-metric-series';

    const seriesTable = new dynamodb.Table(this, 'HealthMetricSeriesTable', {
      tableName: this.tableName,
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'seriesKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'MetricSeriesTableName', {
      description: 'DynamoDB time-series table name',
      value: seriesTable.tableName,
    });

    new cdk.CfnOutput(this, 'TimeSeriesBackend', {
      description: 'Backend used for trend queries',
      value: 'dynamodb (Timestream LiveAnalytics unavailable for new accounts)',
    });
  }
}
