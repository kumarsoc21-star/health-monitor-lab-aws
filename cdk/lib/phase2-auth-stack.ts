import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as path from 'path';

export interface HealthMonitorAuthStackProps extends cdk.StackProps {
  usersTableName: string;
}

export class HealthMonitorAuthStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;

  constructor(scope: Construct, id: string, props: HealthMonitorAuthStackProps) {
    super(scope, id, props);

    const usersTable = dynamodb.Table.fromTableName(
      this,
      'ImportedUsersTable',
      props.usersTableName,
    );

    const postConfirmRole = new iam.Role(this, 'PostConfirmLambdaRole', {
      roleName: 'health-post-confirm-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    usersTable.grantWriteData(postConfirmRole);

    const preSignUpFn = new lambda.Function(this, 'PreSignUpFunction', {
      functionName: 'HealthPreSignUp',
      description: 'Auto-confirm users for lab/dev environment',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'pre_signup.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      timeout: cdk.Duration.seconds(5),
    });

    const postConfirmFn = new lambda.Function(this, 'PostConfirmationFunction', {
      functionName: 'HealthPostConfirmation',
      description: 'Cognito post-confirmation — creates DynamoDB user profile',
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'post_confirmation.lambda_handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda')),
      role: postConfirmRole,
      timeout: cdk.Duration.seconds(10),
      environment: {
        USERS_TABLE: props.usersTableName,
      },
    });

    this.userPool = new cognito.UserPool(this, 'HealthMonitorUserPool', {
      userPoolName: 'health-monitor-users',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: true },
        fullname: { required: false, mutable: true },
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      lambdaTriggers: {
        preSignUp: preSignUpFn,
        postConfirmation: postConfirmFn,
      },
    });

    this.userPoolClient = this.userPool.addClient('HealthMonitorAppClient', {
      userPoolClientName: 'health-monitor-app',
      generateSecret: false,
      authFlows: {
        userPassword: true,
        userSrp: true,
      },
      preventUserExistenceErrors: true,
    });

    new cdk.CfnOutput(this, 'UserPoolId', {
      description: 'Cognito User Pool ID',
      value: this.userPool.userPoolId,
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      description: 'Cognito App Client ID',
      value: this.userPoolClient.userPoolClientId,
    });

    new cdk.CfnOutput(this, 'SignUpCommand', {
      description: 'Example sign-up command',
      value: `aws cognito-idp sign-up --client-id ${this.userPoolClient.userPoolClientId} --username alice@example.com --password 'TempPass123!' --user-attributes Name=email,Value=alice@example.com Name=name,Value=Alice`,
    });
  }
}
