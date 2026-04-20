import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambda_nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda_events from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3_notifications from 'aws-cdk-lib/aws-s3-notifications';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';
import * as path from 'path';

interface ComputeStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.Vpc;
  readonly lambdaSecurityGroup: ec2.SecurityGroup;
  readonly dbProxy: rds.DatabaseProxy;
  readonly dbSecret: secretsmanager.ISecret;
  readonly contentBucket: s3.Bucket;
  readonly firehoseBufferBucket: s3.Bucket;
  readonly unsubHmacSalt: secretsmanager.Secret;
  readonly pausedCampaignsParam: ssm.StringParameter;
  readonly mainQueue: sqs.Queue;
  readonly dlq: sqs.Queue;
  readonly marketingConfigSetName: string;
  readonly transactionalConfigSetName: string;
}

export class ComputeStack extends cdk.Stack {
  public readonly campaignApiFn: lambda_nodejs.NodejsFunction;
  public readonly sendWorkerFn: lambda_nodejs.NodejsFunction;
  public readonly eventProcessorFn: lambda_nodejs.NodejsFunction;
  public readonly unsubscribeFn: lambda_nodejs.NodejsFunction;
  public readonly adminFn: lambda_nodejs.NodejsFunction;
  // Step Functions task Lambdas
  public readonly stateUpdaterFn: lambda_nodejs.NodejsFunction;
  public readonly testSendFn: lambda_nodejs.NodejsFunction;
  public readonly approvalGateFn: lambda_nodejs.NodejsFunction;
  public readonly enqueueFn: lambda_nodejs.NodejsFunction;
  public readonly checkScheduleFn: lambda_nodejs.NodejsFunction;

  private readonly sendWorkerEsm: lambda.EventSourceMapping;
  private readonly props: ComputeStackProps;

  constructor(scope: Construct, id: string, props: ComputeStackProps) {
    super(scope, id, props);
    this.props = props;
    const { config, vpc, lambdaSecurityGroup, dbProxy, dbSecret, contentBucket,
            firehoseBufferBucket, unsubHmacSalt, pausedCampaignsParam,
            mainQueue, marketingConfigSetName, transactionalConfigSetName } = props;

    const vpcConfig = {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
    };

    const commonEnv = {
      ENV_NAME: config.envName,
      DB_PROXY_ENDPOINT: dbProxy.endpoint,
      DB_NAME: 'emailplatform',
      DB_SECRET_ARN: dbSecret.secretArn,
      AWS_ACCOUNT_ID: this.account,
    };

    const commonBundling = {
      // esbuild bundles TypeScript at synth time; no separate compile step needed
      minify: true,
      sourceMap: false,
      target: 'node20',
      externalModules: [],
    };

    const lambdaDir = path.join(__dirname, '../../lambdas');

    // ── Shared IAM helpers ─────────────────────────────────────────────────────
    const dbConnectStatement = new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [
        // IAM auth to RDS Proxy
        `arn:aws:rds-db:${this.region}:${this.account}:dbuser:*/*`,
      ],
    });

    const cwMetricsStatement = new iam.PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': 'DispatchPlatform' } },
    });

    // ── Campaign API Lambda ────────────────────────────────────────────────────
    this.campaignApiFn = new lambda_nodejs.NodejsFunction(this, 'CampaignApi', {
      functionName: `email-campaign-api-${config.envName}`,
      entry: path.join(lambdaDir, 'campaign-api/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        SEND_QUEUE_URL: mainQueue.queueUrl,
        PAUSED_CAMPAIGNS_PARAM: pausedCampaignsParam.parameterName,
        // STATE_MACHINE_ARN injected after StepFunctionsStack is created
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });

    dbSecret.grantRead(this.campaignApiFn);
    this.campaignApiFn.addToRolePolicy(dbConnectStatement);
    pausedCampaignsParam.grantRead(this.campaignApiFn);
    pausedCampaignsParam.grantWrite(this.campaignApiFn);
    mainQueue.grantSendMessages(this.campaignApiFn);

    // ── Send Worker Lambda ─────────────────────────────────────────────────────
    // Reserved concurrency = throughput cap. Also caps DB connections via Proxy.
    this.sendWorkerFn = new lambda_nodejs.NodejsFunction(this, 'SendWorker', {
      functionName: `email-send-worker-${config.envName}`,
      entry: path.join(lambdaDir, 'send-worker/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(55), // Must be < SQS visibility timeout (60s)
      memorySize: 512,
      reservedConcurrentExecutions: config.sendWorkerConcurrency,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        MARKETING_CONFIG_SET: marketingConfigSetName,
        TRANSACTIONAL_CONFIG_SET: transactionalConfigSetName,
        UNSUB_SALT_ARN: unsubHmacSalt.secretArn,
        PAUSED_CAMPAIGNS_PARAM: pausedCampaignsParam.parameterName,
        MAIL_DOMAIN: `mail.${config.rootDomain}`,
        BOUNCE_DOMAIN: `bounce.mail.${config.rootDomain}`,
        UNSUB_BASE_URL: `https://unsub.${config.rootDomain}`,
        SEND_WORKER_FUNCTION_NAME: `email-send-worker-${config.envName}`,
        ESM_UUID_PARAM: `/email/${config.envName}/send-worker-esm-uuid`,
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });

    dbSecret.grantRead(this.sendWorkerFn);
    this.sendWorkerFn.addToRolePolicy(dbConnectStatement);
    unsubHmacSalt.grantRead(this.sendWorkerFn);
    pausedCampaignsParam.grantRead(this.sendWorkerFn);
    contentBucket.grantRead(this.sendWorkerFn);

    this.sendWorkerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendRawMessage', 'ses:SendEmail'],
      resources: ['*'],
    }));

    // Send Worker may disable its own ESM when AccountSendingPaused is detected
    this.sendWorkerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'lambda:ListEventSourceMappings',
        'lambda:UpdateEventSourceMapping',
      ],
      resources: ['*'],
    }));

    this.sendWorkerFn.addToRolePolicy(cwMetricsStatement);

    // SQS event source mapping — batch size 10, standard queue
    this.sendWorkerEsm = this.sendWorkerFn.addEventSourceMapping('SqsTrigger', {
      eventSourceArn: mainQueue.queueArn,
      batchSize: config.sqsBatchSize, // 10
      maxBatchingWindow: cdk.Duration.seconds(0),
      reportBatchItemFailures: true,
    });
    mainQueue.grantConsumeMessages(this.sendWorkerFn);

    // Persist ESM UUID in SSM so Admin Lambda can reference it without hardcoding
    new ssm.StringParameter(this, 'SendWorkerEsmUuid', {
      parameterName: `/email/${config.envName}/send-worker-esm-uuid`,
      stringValue: this.sendWorkerEsm.eventSourceMappingId,
      description: 'Send Worker SQS ESM UUID — used by emergency-stop / resume-all.',
      tier: ssm.ParameterTier.STANDARD,
    });

    // ── Event Processor Lambda ─────────────────────────────────────────────────
    // Triggered by S3 PUT notifications from Firehose buffer bucket
    this.eventProcessorFn = new lambda_nodejs.NodejsFunction(this, 'EventProcessor', {
      functionName: `email-event-processor-${config.envName}`,
      entry: path.join(lambdaDir, 'event-processor/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(300),
      memorySize: 512,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        FIREHOSE_BUCKET: firehoseBufferBucket.bucketName,
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });

    dbSecret.grantRead(this.eventProcessorFn);
    this.eventProcessorFn.addToRolePolicy(dbConnectStatement);
    firehoseBufferBucket.grantRead(this.eventProcessorFn);
    this.eventProcessorFn.addToRolePolicy(cwMetricsStatement);

    // S3 → Lambda notification for processed Firehose objects
    firehoseBufferBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3_notifications.LambdaDestination(this.eventProcessorFn),
      { prefix: 'ses-events/' },
    );

    // ── Unsubscribe Lambda ─────────────────────────────────────────────────────
    this.unsubscribeFn = new lambda_nodejs.NodejsFunction(this, 'Unsubscribe', {
      functionName: `email-unsubscribe-${config.envName}`,
      entry: path.join(lambdaDir, 'unsubscribe/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        UNSUB_SALT_ARN: unsubHmacSalt.secretArn,
        ROOT_DOMAIN: config.rootDomain,
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });

    dbSecret.grantRead(this.unsubscribeFn);
    this.unsubscribeFn.addToRolePolicy(dbConnectStatement);
    unsubHmacSalt.grantRead(this.unsubscribeFn);

    // ── Admin Lambda ───────────────────────────────────────────────────────────
    // Not in VPC — only calls Lambda API, SSM. Intentionally separated.
    this.adminFn = new lambda_nodejs.NodejsFunction(this, 'Admin', {
      functionName: `email-admin-${config.envName}`,
      entry: path.join(lambdaDir, 'admin/handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      environment: {
        ENV_NAME: config.envName,
        SEND_WORKER_FUNCTION_NAME: `email-send-worker-${config.envName}`,
        ESM_UUID_PARAM: `/email/${config.envName}/send-worker-esm-uuid`,
        DB_SECRET_ARN: dbSecret.secretArn,
        DB_PROXY_ENDPOINT: dbProxy.endpoint,
        DB_NAME: 'emailplatform',
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });

    this.adminFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:ListEventSourceMappings', 'lambda:UpdateEventSourceMapping'],
      resources: ['*'],
    }));
    this.adminFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter/email/${config.envName}/*`,
      ],
    }));
    // Admin writes audit_log, so needs DB access
    dbSecret.grantRead(this.adminFn);

    // ── Step Functions task Lambdas ────────────────────────────────────────────
    this.stateUpdaterFn = new lambda_nodejs.NodejsFunction(this, 'StateUpdater', {
      functionName: `email-state-updater-${config.envName}`,
      entry: path.join(lambdaDir, 'step-functions/state-updater.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      ...vpcConfig,
      environment: commonEnv,
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    dbSecret.grantRead(this.stateUpdaterFn);
    this.stateUpdaterFn.addToRolePolicy(dbConnectStatement);

    this.testSendFn = new lambda_nodejs.NodejsFunction(this, 'TestSend', {
      functionName: `email-test-send-${config.envName}`,
      entry: path.join(lambdaDir, 'step-functions/test-send.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(60),
      memorySize: 256,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        MARKETING_CONFIG_SET: marketingConfigSetName,
        MAIL_DOMAIN: `mail.${config.rootDomain}`,
        CONTENT_BUCKET: contentBucket.bucketName,
        UNSUB_SALT_ARN: unsubHmacSalt.secretArn,
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    dbSecret.grantRead(this.testSendFn);
    this.testSendFn.addToRolePolicy(dbConnectStatement);
    contentBucket.grantRead(this.testSendFn);
    unsubHmacSalt.grantRead(this.testSendFn);
    this.testSendFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendRawMessage', 'ses:SendEmail'],
      resources: ['*'],
    }));

    this.approvalGateFn = new lambda_nodejs.NodejsFunction(this, 'ApprovalGate', {
      functionName: `email-approval-gate-${config.envName}`,
      entry: path.join(lambdaDir, 'step-functions/approval-gate.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      ...vpcConfig,
      environment: commonEnv,
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    dbSecret.grantRead(this.approvalGateFn);
    this.approvalGateFn.addToRolePolicy(dbConnectStatement);

    this.enqueueFn = new lambda_nodejs.NodejsFunction(this, 'Enqueue', {
      functionName: `email-enqueue-${config.envName}`,
      entry: path.join(lambdaDir, 'step-functions/enqueue.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(900), // 15 min — may enqueue 1M rows
      memorySize: 512,
      ...vpcConfig,
      environment: {
        ...commonEnv,
        SEND_QUEUE_URL: mainQueue.queueUrl,
      },
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    dbSecret.grantRead(this.enqueueFn);
    this.enqueueFn.addToRolePolicy(dbConnectStatement);
    mainQueue.grantSendMessages(this.enqueueFn);

    this.checkScheduleFn = new lambda_nodejs.NodejsFunction(this, 'CheckSchedule', {
      functionName: `email-check-schedule-${config.envName}`,
      entry: path.join(lambdaDir, 'step-functions/check-schedule.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      ...vpcConfig,
      environment: commonEnv,
      bundling: commonBundling,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    dbSecret.grantRead(this.checkScheduleFn);
    this.checkScheduleFn.addToRolePolicy(dbConnectStatement);
  }

  /** Called from app.ts after StepFunctionsStack is created to inject the ARN. */
  public injectStateMachineArn(stateMachineArn: string): void {
    this.campaignApiFn.addEnvironment('STATE_MACHINE_ARN', stateMachineArn);
    this.stateUpdaterFn.addEnvironment('STATE_MACHINE_ARN', stateMachineArn);
  }
}
