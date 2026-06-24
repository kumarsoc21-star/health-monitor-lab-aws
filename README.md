# Health Monitor Lab — AWS CDK

A phased, serverless health-monitoring platform inspired by the **Fitbit System Design** reference. Built with **AWS CDK (TypeScript)** and **Python Lambdas**, it incrementally adds API Gateway, Cognito, DynamoDB, IoT Core, SQS, SNS, EventBridge, Glue, CloudWatch, WAF, and KMS.

**Live showcase:** [devscraft.click/projects/health-monitor](https://devscraft.click/projects/health-monitor) — Chart.js dashboard backed by the public API (hosted in `my-portfolio-lab`, which proxies `/health/*` to this stack's API Gateway).

---

## Architecture Diagram

![Health Monitor AWS architecture](aws_architecture_diagram.png)

[Open full-size diagram](aws_architecture_diagram.png)

Phases 8–9 (WAF, KMS, CloudWatch dashboard) are **parked** in AWS — they appear in the diagram as designed but are not deployed while cost-optimized.

---

## Phased Roadmap

| Phase | Stack | Code | AWS (current) | AWS Services |
| :--- | :--- | :---: | :---: | :--- |
| **1** | `HealthMonitorCoreStack` | Yes | Deployed | API Gateway, Lambda, DynamoDB |
| **2** | `HealthMonitorAuthStack` | Yes | Deployed | Amazon Cognito |
| **3** | `HealthMonitorTimeSeriesStack` | Yes | Deployed | DynamoDB time-series |
| **4** | `HealthMonitorIotStack` | Yes | Deployed | IoT Core, IoT Rules |
| **5** | `HealthMonitorNotificationsStack` | Yes | Deployed | SNS, EventBridge |
| **6** | `HealthMonitorAsyncStack` | Yes | Deployed | SQS, Lambda (processor) |
| **7** | `HealthMonitorAnalyticsStack` | Yes | Deployed | Lambda ETL, S3, Glue |
| **8** | `HealthMonitorObservabilityStack` | Yes | Parked | CloudWatch dashboard, alarms, X-Ray |
| **9** | `HealthMonitorSecurityStack` | Yes | Parked | WAF, KMS (no Macie) |

> **Parked stacks** (phases 8–9) are not deployed in AWS — infrastructure code is kept in the repo and can be redeployed anytime. Same pattern as `portfolioPaused` for scheduled Lambdas.

> **Phase 10 (Route 53 / CloudFront / CodePipeline)** was removed from this repo. The public showcase lives under `my-portfolio-lab/website/projects/health-monitor/` instead of a dedicated subdomain.

> **Why not Timestream?** AWS closed [Timestream for LiveAnalytics to new customers](https://docs.aws.amazon.com/timestream/latest/developerguide/AmazonTimestreamForLiveAnalytics-availability-change.html) on 2025-06-20. Phase 3 uses a DynamoDB time-series table with the same API surface.

---

## Project Structure

```
health-monitor-lab/
+-- README.md
+-- aws_architecture_diagram.png     # AWS architecture (shown above)
+-- cdk/
    +-- bin/cdk.ts                     # App entry — registers stacks 1–9
    +-- lib/
    |   +-- phase1-core-stack.ts       # API Gateway + core Lambda + DynamoDB
    |   +-- phase2-auth-stack.ts       # Cognito User Pool
    |   +-- phase3-timeseries-stack.ts # DynamoDB time-series
    |   +-- phase4-iot-stack.ts        # IoT Core MQTT ingestion
    |   +-- phase5-notifications-stack.ts
    |   +-- phase6-async-stack.ts      # SQS + daily aggregates
    |   +-- phase7-analytics-stack.ts  # ETL, S3 data lake, Glue, insights
    |   +-- phase8-observability-stack.ts
    |   +-- phase9-security-stack.ts   # WAF + KMS
    +-- lambda/
    |   +-- index.py                   # Main API handler
    |   +-- post_confirmation.py       # Cognito post-confirmation trigger
    |   +-- pre_signup.py              # Auto-confirm users (lab/dev)
    |   +-- iot_ingest.py              # IoT Rule handler
    |   +-- metrics_store.py           # Shared DynamoDB write logic
    |   +-- metrics_processor.py       # SQS consumer + aggregates
    |   +-- alert_checker.py           # Scheduled alert logic
    |   +-- alert_dispatcher.py        # SNS / SES dispatch + alert log
    |   +-- analytics_etl.py           # Daily ETL pipeline
    |   +-- analytics_engine.py        # Rule-based health insights
    +-- cdk.json                       # CDK config (portfolioPaused flag)
    +-- package.json
    +-- tsconfig.json
    +-- jest.config.js
    +-- .gitignore                     # Ignores compiled *.js / *.d.ts (except jest.config.js)
```

CDK runs TypeScript directly via `ts-node` (`cdk.json`). Do not commit `tsc` output — run `npm run build` locally only if needed.

---

## Stack Details

### Phase 1 — HealthMonitorCoreStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **DynamoDB** | `health-users` | User profiles — PK `userId` |
| **DynamoDB** | `health-activities` | Activity metrics — PK `userId`, SK `recordKey` |
| **Lambda** | `HealthMetricsFunction` | Python 3.12 API handler |
| **API Gateway** | `HealthMonitor` | `POST /health` (auth), `GET` + `POST /health/public` |

Integrates with stacks 2–7 via imported table names, SQS queue, SNS topic, and analytics ETL ARN.

### Phase 2 — HealthMonitorAuthStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **Cognito User Pool** | `health-monitor-users` | Email sign-in, self sign-up |
| **App Client** | `health-monitor-app` | `USER_PASSWORD_AUTH` for lab testing |
| **Lambda** | `HealthPreSignUp` | Auto-confirms users (skips email verification) |
| **Lambda** | `HealthPostConfirmation` | Creates DynamoDB profile on sign-up |

### Phase 3 — HealthMonitorTimeSeriesStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **DynamoDB** | `health-metric-series` | Time-series — PK `userId`, SK `seriesKey` |

`record_activity` dual-writes to `health-activities` (latest) and `health-metric-series` (trends).

### Phase 4 — HealthMonitorIotStack

| Resource | Description |
| :--- | :--- |
| **IoT Thing** | `lab-wearable-001` — simulated wearable |
| **IoT Rule** | MQTT topic `health/device/+/metrics` -> `HealthIotIngestFunction` |
| **Lambda** | Enqueues to SQS when async is enabled; sync dual-write to DynamoDB when async is disabled |

### Phase 5 — HealthMonitorNotificationsStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **SNS Topic** | `health-monitor-alerts` | Email alerts with per-user filter policy |
| **DynamoDB** | `health-alert-subscriptions` | User alert preferences |
| **DynamoDB** | `health-alert-log` | Sent alert history |
| **Lambda** | `HealthAlertCheckerFunction` | Inactivity / hydration / sleep checks |
| **Lambda** | `HealthAlertDispatcherFunction` | SNS dispatch + SES fallback |
| **EventBridge** | `health-alert-checker-hourly` | Hourly schedule (skipped when paused) |

### Phase 6 — HealthMonitorAsyncStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **SQS** | `health-metrics-ingest` | Async metric ingestion queue |
| **SQS** | `health-metrics-ingest-dlq` | Dead-letter queue |
| **DynamoDB** | `health-daily-aggregates` | Pre-computed daily totals |
| **Lambda** | `HealthMetricsProcessorFunction` | SQS consumer — persist + aggregate |

API `record_activity` writes synchronously by default, or enqueues to SQS when `"async": true`. IoT ingest enqueues when async is enabled.

### Phase 7 — HealthMonitorAnalyticsStack

| Resource | Name | Description |
| :--- | :--- | :--- |
| **S3** | `health-monitor-analytics-{account}` | ETL exports data lake |
| **DynamoDB** | `health-analytics-insights` | Generated insights — PK `userId`, SK `insightKey` |
| **Lambda** | `HealthAnalyticsEtlFunction` | Rule-based ETL (no SageMaker) |
| **Glue** | `health_monitor_analytics` | Catalog + crawler on S3 exports |
| **EventBridge** | `health-analytics-etl-daily` | Daily 02:00 UTC (skipped when paused) |

### Phase 8 — HealthMonitorObservabilityStack

CloudWatch dashboard (Lambda errors/duration, API Gateway, SQS), alarms wired to the SNS alerts topic, and X-Ray service map links. **Currently parked** (not deployed) to reduce cost. Unpark with:

```bash
cdk deploy HealthMonitorObservabilityStack
```

### Phase 9 — HealthMonitorSecurityStack

| Resource | Description |
| :--- | :--- |
| **KMS** | `alias/health-monitor` — customer-managed key |
| **WAFv2** | Rate limiting + AWS managed rule groups on API Gateway stage |

**Currently parked** (not deployed — WAF has a fixed monthly cost). Unpark with:

```bash
cdk deploy HealthMonitorSecurityStack
```

---

## Prerequisites

- **Node.js** 18+
- **AWS CDK CLI** 2.x (`npm install -g aws-cdk` or use `npx cdk`)
- **AWS CLI** configured with credentials

---

## Deployment

```bash
cd cdk
npm install
cdk bootstrap          # once per account/region
cdk deploy --all
```

CDK resolves stack dependencies automatically. Core stack depends on auth, time-series, notifications, async, and analytics.

After deploy, note the stack outputs:

- `HealthMonitorCoreStack` -> `ApiInvokeUrl`, `PublicApiInvokeUrl`
- `HealthMonitorAuthStack` -> `UserPoolId`, `UserPoolClientId`

### Cost optimization (portfolio paused)

`cdk.json` sets `"portfolioPaused": true`, which **skips EventBridge rules** for the hourly alert checker and daily analytics ETL. Set to `false` and redeploy notifications + analytics stacks to re-enable schedules:

```bash
cdk deploy HealthMonitorNotificationsStack HealthMonitorAnalyticsStack
```

With zero traffic and paused schedules, expect roughly **$0.55–1/mo** (DynamoDB on-demand storage, minimal Lambda/S3).

---

## Authentication Flow

### 1. Sign up

```bash
aws cognito-idp sign-up \
  --client-id <UserPoolClientId> \
  --username <EMAIL> \
  --password '<PASSWORD>' \
  --user-attributes Name=email,Value=<EMAIL> Name=name,Value=<DISPLAY_NAME>
```

Users are auto-confirmed in this lab (no email verification step).

### 2. Sign in and get JWT

```bash
aws cognito-idp initiate-auth \
  --client-id <UserPoolClientId> \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters USERNAME=<EMAIL>,PASSWORD='<PASSWORD>'
```

Copy the `IdToken` from the response.

### 3. Call authenticated API

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{
    "operation": "record_activity",
    "payload": {
      "metricType": "<METRIC_TYPE>",
      "value": <VALUE>,
      "unit": "<UNIT>",
      "deviceId": "<DEVICE_ID>"
    }
  }'
```

`userId` is derived from the JWT — do not pass it in the payload.

---

## API Operations

### Authenticated — `POST /health` (Cognito JWT)

| Operation | Description |
| :--- | :--- |
| `get_user` | Retrieve authenticated user's profile |
| `update_profile` | Update display name |
| `record_activity` | Ingest a health metric; sync by default, or async via SQS when `"async": true` |
| `get_daily_summary` | Point-in-time metrics from `health-activities`; optional `date` in `YYYY-MM-DD` |
| `get_metric_trends` | Aggregated trends from `health-metric-series` |
| `get_daily_aggregate` | Pre-computed totals from `health-daily-aggregates`; optional `date` in `YYYY-MM-DD` |
| `subscribe_alerts` | Register email for SNS health alerts |
| `get_alert_preferences` | Get alert subscription and preferences |
| `update_alert_preferences` | Toggle inactivity / hydration / sleep alerts |
| `send_test_alert` | Send a test SNS alert |
| `get_alert_history` | List sent alerts from `health-alert-log` |
| `get_alert_status` | Subscription confirmation status |
| `run_analytics` | Invoke analytics ETL on demand; optional `date` in `YYYY-MM-DD` |
| `get_health_insights` | Read generated insights for the user; optional `date` in `YYYY-MM-DD` |

### Public — `GET` or `POST /health/public` (no auth)

| Method | Usage |
| :--- | :--- |
| `GET ?view=insights` | Showcase insights JSON (portfolio dashboard) |
| `GET ?view=dashboard` | Full dashboard payload (charts + timeline) |
| `POST` `ping` | Smoke test — returns `"pong"` |
| `POST` `get_showcase_insights` | Same insights as GET (demo user baked in) |

```bash
curl "<PublicApiInvokeUrl>?view=dashboard"
```

Valid **metric types:** `steps`, `distance`, `calories`, `heart_rate`, `heart_rate_zone`

Valid **trend periods:** `daily` (hourly bins), `weekly` (daily bins), `monthly` (30-day daily bins)

---

## Usage Examples

### Record activity

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{
    "operation": "record_activity",
    "payload": {
      "metricType": "<METRIC_TYPE>",
      "value": <VALUE>,
      "unit": "<UNIT>",
      "deviceId": "<DEVICE_ID>"
    }
  }'
```

### Daily summary

Optional `date` in the payload uses `YYYY-MM-DD` format (UTC calendar date).

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{"operation": "get_daily_summary", "payload": {"date": "<YYYY-MM-DD>"}}'
```

### Metric trends

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{"operation": "get_metric_trends", "payload": {"period": "<PERIOD>", "metricType": "<METRIC_TYPE>"}}'
```

### Health insights

Optional `date` in the payload uses `YYYY-MM-DD` format (UTC calendar date).

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{"operation": "get_health_insights", "payload": {"date": "<YYYY-MM-DD>"}}'
```

---

## IoT Device Ingestion

Wearables publish metrics over MQTT. An IoT Rule invokes `HealthIotIngestFunction`, which enqueues to SQS when async is enabled (current default), or dual-writes to DynamoDB when async is disabled.

```
Wearable --MQTT--> IoT Core --Rule--> HealthIotIngestFunction --> SQS (async) or DynamoDB (sync)
Topic: health/device/{deviceId}/metrics
```

```bash
aws iot-data publish \
  --topic health/device/<DEVICE_ID>/metrics \
  --cli-binary-format raw-in-base64-out \
  --payload '{"userId":"<USER_ID>","metricType":"<METRIC_TYPE>","value":<VALUE>,"unit":"<UNIT>"}'
```

Replace `<USER_ID>` with your Cognito `sub`.

---

## SNS Notifications

Alerts for **inactivity**, **hydration** (12:00 UTC), and **sleep** (22:00 UTC). Per-user SNS filter policies ensure each subscriber only receives their own alerts.

### Subscribe to alerts

```bash
curl -X POST <API_URL>/health \
  -H "Content-Type: application/json" \
  -H "Authorization: <IdToken>" \
  -d '{
    "operation": "subscribe_alerts",
    "payload": {
      "email": "<EMAIL>",
      "preferences": {"inactivity": true, "hydration": true, "sleep": true},
      "inactivityThresholdHours": <HOURS>
    }
  }'
```

Confirm the subscription via the **AWS SNS confirmation email**, then call `subscribe_alerts` again to set the filter policy.

---

## Portfolio Integration

The live demo at [devscraft.click/projects/health-monitor](https://devscraft.click/projects/health-monitor) is served from `my-portfolio-lab`. CloudFront proxies `/health/*` to this project's API Gateway and rewrites `/projects/health-monitor` to the static dashboard HTML.

To update the showcase UI, edit `my-portfolio-lab/website/projects/health-monitor/index.html` and redeploy `PortfolioStack`.

---

## Cleanup

```bash
cd cdk
cdk destroy --all
```

Parked stacks (8–9) are already absent from AWS; `cdk destroy --all` only targets deployed stacks.
