import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';

export interface HealthMonitorSecurityStackProps extends cdk.StackProps {
  restApiId: string;
}

export class HealthMonitorSecurityStack extends cdk.Stack {
  public readonly kmsKeyArn: string;
  public readonly kmsKeyAlias: string;
  public readonly webAclArn: string;

  constructor(scope: Construct, id: string, props: HealthMonitorSecurityStackProps) {
    super(scope, id, props);

    const encryptionKey = new kms.Key(this, 'HealthMonitorEncryptionKey', {
      alias: 'alias/health-monitor',
      description: 'Customer managed key for health monitor lab encryption',
      enableKeyRotation: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.kmsKeyArn = encryptionKey.keyArn;
    this.kmsKeyAlias = 'alias/health-monitor';

    encryptionKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSnsToUseKey',
        principals: [new iam.ServicePrincipal('sns.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': cdk.Stack.of(this).account,
          },
        },
      }),
    );

    encryptionKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSqsToUseKey',
        principals: [new iam.ServicePrincipal('sqs.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': cdk.Stack.of(this).account,
          },
        },
      }),
    );

    const webAcl = new wafv2.CfnWebACL(this, 'HealthMonitorWebAcl', {
      name: 'health-monitor-api-waf',
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: 'health-monitor-api-waf',
        sampledRequestsEnabled: true,
      },
      rules: [
        {
          name: 'RateLimitPerIp',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: 2000,
              aggregateKeyType: 'IP',
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'health-monitor-rate-limit',
            sampledRequestsEnabled: true,
          },
        },
        {
          name: 'AWSManagedRulesCommonRuleSet',
          priority: 1,
          overrideAction: { none: {} },
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesCommonRuleSet',
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'health-monitor-common-rules',
            sampledRequestsEnabled: true,
          },
        },
      ],
    });
    this.webAclArn = webAcl.attrArn;

    const stageArn = `arn:aws:apigateway:${cdk.Stack.of(this).region}::/restapis/${props.restApiId}/stages/Prod`;

    new wafv2.CfnWebACLAssociation(this, 'HealthMonitorApiWafAssociation', {
      resourceArn: stageArn,
      webAclArn: webAcl.attrArn,
    });

    new cdk.CfnOutput(this, 'KmsKeyArn', {
      description: 'Customer managed KMS key for health monitor encryption',
      value: encryptionKey.keyArn,
    });

    new cdk.CfnOutput(this, 'KmsKeyAlias', {
      description: 'KMS key alias',
      value: this.kmsKeyAlias,
    });

    new cdk.CfnOutput(this, 'WebAclArn', {
      description: 'WAF Web ACL protecting the Health Monitor API',
      value: webAcl.attrArn,
    });

    new cdk.CfnOutput(this, 'MacieNote', {
      description: 'Macie is intentionally omitted from this lab stack due to ongoing cost',
      value: 'Use WAF + KMS here; enable Macie separately only if you accept S3 scanning charges',
    });
  }
}
