import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as iot from 'aws-cdk-lib/aws-iot';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as path from 'path';

export interface HealthMonitorIotStackProps extends cdk.StackProps {
  activitiesTableName: string;
  metricSeriesTableName: string;
  timeSeriesEnabled: boolean;
  metricsQueueUrl?: string;
  metricsQueueArn?: string;
}

export class HealthMonitorIotStack extends cdk.Stack {
  public readonly mqttTopic = 'health/device/+/metrics';

  constructor(scope: Construct, id: string, props: HealthMonitorIotStackProps) {
    super(scope, id, props);

    const dynamoResources = [
      cdk.Stack.of(this).formatArn({
        service: 'dynamodb',
        resource: 'table',
        resourceName: props.activitiesTableName,
      }),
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

    const ingestRole = new iam.Role(this, 'IotIngestLambdaRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'IoT metrics ingest Lambda execution role',
    });

    ingestRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:GetItem',
        ],
        resources: dynamoResources,
      }),
    );

    ingestRole.addToPolicy(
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

    const asyncEnabled = Boolean(props.metricsQueueUrl);
    if (asyncEnabled && props.metricsQueueArn) {
      ingestRole.addToPolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sqs:SendMessage', 'sqs:GetQueueAttributes'],
          resources: [props.metricsQueueArn],
        }),
      );
    }

    const ingestFn = new lambda.Function(this, 'HealthIotIngestFunction', {
      functionName: 'HealthIotIngestFunction',
      description: 'Ingest wearable metrics from IoT Core MQTT topics',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'iot_ingest.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: ingestRole,
      memorySize: 256,
      timeout: cdk.Duration.seconds(15),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        ACTIVITIES_TABLE: props.activitiesTableName,
        METRIC_SERIES_TABLE: props.metricSeriesTableName,
        TIME_SERIES_ENABLED: props.timeSeriesEnabled ? 'true' : 'false',
        METRICS_QUEUE_URL: props.metricsQueueUrl ?? '',
        ASYNC_ENABLED: asyncEnabled ? 'true' : 'false',
      },
    });

    const ruleName = 'HealthMetricsIngestRule';

    const topicRule = new iot.CfnTopicRule(this, 'HealthMetricsIngestRule', {
      ruleName,
      topicRulePayload: {
        sql: `SELECT topic(3) AS deviceId, userId, metricType, value, unit, recordedAt FROM '${this.mqttTopic}'`,
        awsIotSqlVersion: '2016-03-23',
        actions: [
          {
            lambda: {
              functionArn: ingestFn.functionArn,
            },
          },
        ],
      },
    });

    new lambda.CfnPermission(this, 'IotRuleInvokePermission', {
      action: 'lambda:InvokeFunction',
      functionName: ingestFn.functionName,
      principal: 'iot.amazonaws.com',
      sourceArn: cdk.Stack.of(this).formatArn({
        service: 'iot',
        resource: 'rule',
        resourceName: ruleName,
      }),
    });

    const thing = new iot.CfnThing(this, 'LabWearableThing', {
      thingName: 'lab-wearable-001',
      attributePayload: {
        attributes: {
          deviceType: 'wearable',
          model: 'lab-simulator',
        },
      },
    });

    new cdk.CfnOutput(this, 'IotMqttTopic', {
      description: 'MQTT topic pattern — replace {deviceId} with your device id',
      value: 'health/device/{deviceId}/metrics',
    });

    new cdk.CfnOutput(this, 'IotThingName', {
      description: 'Registered IoT Thing for lab wearable simulator',
      value: thing.thingName!,
    });

    new cdk.CfnOutput(this, 'IotIngestLambdaArn', {
      description: 'IoT ingest Lambda ARN',
      value: ingestFn.functionArn,
    });

    new cdk.CfnOutput(this, 'IotRuleName', {
      description: 'IoT Rule name',
      value: ruleName,
    });

    new cdk.CfnOutput(this, 'IotPublishCommand', {
      description: 'Simulate device publish via CLI (replace USER_ID)',
      value: `aws iot-data publish --topic health/device/lab-wearable-001/metrics --payload '{"userId":"<USER_ID>","metricType":"steps","value":7500,"unit":"count"}'`,
    });
  }
}
