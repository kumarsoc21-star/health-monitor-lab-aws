#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { HealthMonitorCoreStack } from '../lib/phase1-core-stack';
import { HealthMonitorAuthStack } from '../lib/phase2-auth-stack';
import { HealthMonitorTimeSeriesStack } from '../lib/phase3-timeseries-stack';
import { HealthMonitorIotStack } from '../lib/phase4-iot-stack';
import { HealthMonitorNotificationsStack } from '../lib/phase5-notifications-stack';
import { HealthMonitorAsyncStack } from '../lib/phase6-async-stack';
import { HealthMonitorAnalyticsStack } from '../lib/phase7-analytics-stack';
import { HealthMonitorObservabilityStack } from '../lib/phase8-observability-stack';
import { HealthMonitorSecurityStack } from '../lib/phase9-security-stack';

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

const USERS_TABLE_NAME = 'health-users';
const ACTIVITIES_TABLE_NAME = 'health-activities';
const METRIC_SERIES_TABLE_NAME = 'health-metric-series';

const authStack = new HealthMonitorAuthStack(app, 'HealthMonitorAuthStack', {
  env,
  description: 'Phase 2 - Cognito User Pool + post-confirmation profile sync',
  usersTableName: USERS_TABLE_NAME,
});

const timeSeriesStack = new HealthMonitorTimeSeriesStack(app, 'HealthMonitorTimeSeriesStack', {
  env,
  description: 'Phase 3 - DynamoDB time-series store (Timestream alternative for lab)',
});

const notificationsStack = new HealthMonitorNotificationsStack(app, 'HealthMonitorNotificationsStack', {
  env,
  description: 'Phase 5 - SNS alerts (inactivity, hydration, sleep)',
  activitiesTableName: ACTIVITIES_TABLE_NAME,
});

const asyncStack = new HealthMonitorAsyncStack(app, 'HealthMonitorAsyncStack', {
  env,
  description: 'Phase 6 - SQS async metric processing and daily aggregates',
  activitiesTableName: ACTIVITIES_TABLE_NAME,
  metricSeriesTableName: METRIC_SERIES_TABLE_NAME,
  timeSeriesEnabled: true,
});

const analyticsStack = new HealthMonitorAnalyticsStack(app, 'HealthMonitorAnalyticsStack', {
  env,
  description: 'Phase 7 - Lambda ETL analytics and Glue catalog (no SageMaker)',
  usersTableName: USERS_TABLE_NAME,
  aggregatesTableName: asyncStack.aggregatesTableName,
  metricSeriesTableName: METRIC_SERIES_TABLE_NAME,
});
analyticsStack.addDependency(asyncStack);

const coreStack = new HealthMonitorCoreStack(app, 'HealthMonitorCoreStack', {
  env,
  description: 'Phase 1-7 - Health Monitor core API',
  userPool: authStack.userPool,
  metricSeriesTableName: timeSeriesStack.tableName,
  alertsTopicArn: notificationsStack.alertsTopic.topicArn,
  alertSubscriptionsTableName: notificationsStack.subscriptionsTableName,
  alertLogTableName: notificationsStack.alertLogTableName,
  metricsQueueUrl: asyncStack.metricsQueueUrl,
  metricsQueueArn: asyncStack.metricsQueueArn,
  aggregatesTableName: asyncStack.aggregatesTableName,
  insightsTableName: analyticsStack.insightsTableName,
  analyticsEtlFunctionArn: analyticsStack.analyticsEtlFunctionArn,
});
coreStack.addDependency(authStack);
coreStack.addDependency(timeSeriesStack);
coreStack.addDependency(notificationsStack);
coreStack.addDependency(asyncStack);
coreStack.addDependency(analyticsStack);

const iotStack = new HealthMonitorIotStack(app, 'HealthMonitorIotStack', {
  env,
  description: 'Phase 4 - IoT Core MQTT ingestion for wearable devices',
  activitiesTableName: ACTIVITIES_TABLE_NAME,
  metricSeriesTableName: METRIC_SERIES_TABLE_NAME,
  timeSeriesEnabled: true,
  metricsQueueUrl: asyncStack.metricsQueueUrl,
  metricsQueueArn: asyncStack.metricsQueueArn,
});
iotStack.addDependency(timeSeriesStack);
iotStack.addDependency(asyncStack);

const observabilityStack = new HealthMonitorObservabilityStack(app, 'HealthMonitorObservabilityStack', {
  env,
  description: 'Phase 8 - CloudWatch dashboard, alarms, and X-Ray tracing',
  restApiName: coreStack.restApiName,
  alertsTopicArn: notificationsStack.alertsTopic.topicArn,
});
observabilityStack.addDependency(coreStack);
observabilityStack.addDependency(notificationsStack);
observabilityStack.addDependency(asyncStack);

const securityStack = new HealthMonitorSecurityStack(app, 'HealthMonitorSecurityStack', {
  env,
  description: 'Phase 9 - WAF and KMS (no Macie - cost conscious lab)',
  restApiId: coreStack.restApiId,
});
securityStack.addDependency(coreStack);
