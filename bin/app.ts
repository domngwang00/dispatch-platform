#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { getConfig } from '../lib/config/environment';
import { NetworkingStack } from '../lib/stacks/networking-stack';
import { DatabaseStack } from '../lib/stacks/database-stack';
import { StorageStack } from '../lib/stacks/storage-stack';
import { SecretsStack } from '../lib/stacks/secrets-stack';
import { SesStack } from '../lib/stacks/ses-stack';
import { MessagingStack } from '../lib/stacks/messaging-stack';
import { ComputeStack } from '../lib/stacks/compute-stack';
import { FargateStack } from '../lib/stacks/fargate-stack';
import { StepFunctionsStack } from '../lib/stacks/step-functions-stack';
import { ApiStack } from '../lib/stacks/api-stack';
import { ObservabilityStack } from '../lib/stacks/observability-stack';

const app = new cdk.App();

const envName = app.node.tryGetContext('env') as string | undefined;
if (!envName) {
  throw new Error('CDK context "env" is required. Pass --context env=dev|staging|prod');
}

const config = getConfig(envName);
const env = { account: config.account, region: config.region };
const prefix = `DispatchPlatform-${config.envName}`;

// ── Tier 0: foundational ─────────────────────────────────────────────────────
const networking = new NetworkingStack(app, `${prefix}-Networking`, config, { env });
const storage = new StorageStack(app, `${prefix}-Storage`, config, { env });
const secrets = new SecretsStack(app, `${prefix}-Secrets`, config, { env });
const messaging = new MessagingStack(app, `${prefix}-Messaging`, config, { env });

// ── Tier 1: data / SES ───────────────────────────────────────────────────────
const database = new DatabaseStack(app, `${prefix}-Database`, {
  config,
  vpc: networking.vpc,
  auroraSecurityGroup: networking.auroraSecurityGroup,
  rdsProxySecurityGroup: networking.rdsProxySecurityGroup,
  env,
});

const ses = new SesStack(app, `${prefix}-SES`, {
  config,
  firehoseBufferBucket: storage.firehoseBufferBucket,
  env,
});

// ── Tier 2: compute ───────────────────────────────────────────────────────────
const fargate = new FargateStack(app, `${prefix}-Fargate`, {
  config,
  vpc: networking.vpc,
  fargateSecurityGroup: networking.fargateSecurityGroup,
  dbProxy: database.proxy,
  dbSecret: database.dbSecret,
  contentBucket: storage.contentBucket,
  env,
});

const compute = new ComputeStack(app, `${prefix}-Compute`, {
  config,
  vpc: networking.vpc,
  lambdaSecurityGroup: networking.lambdaSecurityGroup,
  dbProxy: database.proxy,
  dbSecret: database.dbSecret,
  contentBucket: storage.contentBucket,
  firehoseBufferBucket: storage.firehoseBufferBucket,
  unsubHmacSalt: secrets.unsubHmacSalt,
  pausedCampaignsParam: secrets.pausedCampaignsParam,
  mainQueue: messaging.mainQueue,
  dlq: messaging.dlq,
  marketingConfigSetName: ses.marketingConfigSetName,
  transactionalConfigSetName: ses.transactionalConfigSetName,
  env,
});

// ── Tier 3: orchestration ─────────────────────────────────────────────────────
const stepFunctions = new StepFunctionsStack(app, `${prefix}-StepFunctions`, {
  config,
  vpc: networking.vpc,
  fargateSecurityGroup: networking.fargateSecurityGroup,
  stateUpdaterFn: compute.stateUpdaterFn,
  testSendFn: compute.testSendFn,
  approvalGateFn: compute.approvalGateFn,
  enqueueFn: compute.enqueueFn,
  checkScheduleFn: compute.checkScheduleFn,
  ecsCluster: fargate.ecsCluster,
  snapshotTaskDef: fargate.snapshotTaskDef,
  snapshotTaskRole: fargate.snapshotTaskRole,
  env,
});

// Inject state machine ARN into campaign API lambda after step-functions stack is defined
compute.injectStateMachineArn(stepFunctions.stateMachine.stateMachineArn);
stepFunctions.stateMachine.grantStartExecution(compute.campaignApiFn);

// ── Tier 4: API layer ─────────────────────────────────────────────────────────
new ApiStack(app, `${prefix}-API`, {
  config,
  campaignApiFn: compute.campaignApiFn,
  adminFn: compute.adminFn,
  unsubscribeFn: compute.unsubscribeFn,
  env,
});

// ── Tier 5: observability ─────────────────────────────────────────────────────
new ObservabilityStack(app, `${prefix}-Observability`, {
  config,
  mainQueue: messaging.mainQueue,
  dlq: messaging.dlq,
  sendWorkerFn: compute.sendWorkerFn,
  eventProcessorFn: compute.eventProcessorFn,
  dbCluster: database.cluster,
  env,
});

app.synth();
