import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';

export interface HealthMonitorObservabilityStackProps extends cdk.StackProps {
  restApiName: string;
  alertsTopicArn?: string;
}

const MONITORED_LAMBDAS = [
  'HealthMetricsFunction',
  'HealthMetricsProcessorFunction',
  'HealthAnalyticsEtlFunction',
  'HealthAlertCheckerFunction',
  'HealthAlertDispatcherFunction',
  'HealthIotIngestFunction',
];

export class HealthMonitorObservabilityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: HealthMonitorObservabilityStackProps) {
    super(scope, id, props);

    const alertTopic = props.alertsTopicArn
      ? sns.Topic.fromTopicArn(this, 'ImportedAlertsTopic', props.alertsTopicArn)
      : undefined;

    const lambdaErrorMetrics = MONITORED_LAMBDAS.map((name) =>
      new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'Errors',
        dimensionsMap: { FunctionName: name },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
        label: name,
      }),
    );

    const lambdaDurationMetrics = MONITORED_LAMBDAS.map((name) =>
      new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'Duration',
        dimensionsMap: { FunctionName: name },
        statistic: 'p95',
        period: cdk.Duration.minutes(5),
        label: name,
      }),
    );

    const sqsBacklog = new cloudwatch.Metric({
      namespace: 'AWS/SQS',
      metricName: 'ApproximateNumberOfMessagesVisible',
      dimensionsMap: { QueueName: 'health-metrics-ingest' },
      statistic: 'Maximum',
      period: cdk.Duration.minutes(1),
    });

    const dlqDepth = new cloudwatch.Metric({
      namespace: 'AWS/SQS',
      metricName: 'ApproximateNumberOfMessagesVisible',
      dimensionsMap: { QueueName: 'health-metrics-ingest-dlq' },
      statistic: 'Maximum',
      period: cdk.Duration.minutes(1),
    });

    const api5xx = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: '5XXError',
      dimensionsMap: { ApiName: props.restApiName, Stage: 'Prod' },
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });

    const apiLatency = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: 'Latency',
      dimensionsMap: { ApiName: props.restApiName, Stage: 'Prod' },
      statistic: 'p95',
      period: cdk.Duration.minutes(5),
    });

    const dashboard = new cloudwatch.Dashboard(this, 'HealthMonitorDashboard', {
      dashboardName: 'HealthMonitor-Operations',
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'Lambda Errors (5 min)',
            width: 12,
            left: lambdaErrorMetrics,
          }),
          new cloudwatch.GraphWidget({
            title: 'Lambda Duration p95 (ms)',
            width: 12,
            left: lambdaDurationMetrics,
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'SQS Ingest Backlog',
            width: 8,
            left: [sqsBacklog],
          }),
          new cloudwatch.GraphWidget({
            title: 'SQS DLQ Depth',
            width: 8,
            left: [dlqDepth],
          }),
          new cloudwatch.GraphWidget({
            title: 'API Gateway 5XX',
            width: 8,
            left: [api5xx],
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'API Gateway Latency p95 (ms)',
            width: 24,
            left: [apiLatency],
          }),
        ],
      ],
    });

    const apiErrorAlarm = new cloudwatch.Alarm(this, 'ApiLambdaErrorsAlarm', {
      alarmName: 'health-monitor-api-lambda-errors',
      alarmDescription: 'HealthMetricsFunction reported errors',
      metric: lambdaErrorMetrics[0],
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const dlqAlarm = new cloudwatch.Alarm(this, 'MetricsDlqAlarm', {
      alarmName: 'health-monitor-metrics-dlq-messages',
      alarmDescription: 'Messages landed in health-metrics-ingest-dlq',
      metric: dlqDepth,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    const processorErrorAlarm = new cloudwatch.Alarm(this, 'ProcessorLambdaErrorsAlarm', {
      alarmName: 'health-monitor-processor-lambda-errors',
      alarmDescription: 'HealthMetricsProcessorFunction reported errors',
      metric: lambdaErrorMetrics[1],
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    if (alertTopic) {
      apiErrorAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));
      dlqAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));
      processorErrorAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));
    }

    new cdk.CfnOutput(this, 'DashboardName', {
      description: 'CloudWatch dashboard for health monitor operations',
      value: dashboard.dashboardName,
    });

    new cdk.CfnOutput(this, 'DashboardUrl', {
      description: 'CloudWatch dashboard console URL',
      value: `https://${cdk.Stack.of(this).region}.console.aws.amazon.com/cloudwatch/home?region=${cdk.Stack.of(this).region}#dashboards/dashboard/${dashboard.dashboardName}`,
    });

    new cdk.CfnOutput(this, 'XRayServiceMapHint', {
      description: 'Open X-Ray service map for distributed traces',
      value: `https://${cdk.Stack.of(this).region}.console.aws.amazon.com/cloudwatch/home?region=${cdk.Stack.of(this).region}#xray:service-map`,
    });
  }
}
