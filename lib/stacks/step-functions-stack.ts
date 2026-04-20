import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

interface StepFunctionsStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.Vpc;
  readonly fargateSecurityGroup: ec2.SecurityGroup;
  readonly stateUpdaterFn: lambda.IFunction;
  readonly testSendFn: lambda.IFunction;
  readonly approvalGateFn: lambda.IFunction;
  readonly enqueueFn: lambda.IFunction;
  readonly checkScheduleFn: lambda.IFunction;
  readonly ecsCluster: ecs.Cluster;
  readonly snapshotTaskDef: ecs.FargateTaskDefinition;
  readonly snapshotTaskRole: iam.Role;
}

export class StepFunctionsStack extends cdk.Stack {
  public readonly stateMachine: sfn.StateMachine;

  constructor(scope: Construct, id: string, props: StepFunctionsStackProps) {
    super(scope, id, props);
    const { config, vpc, fargateSecurityGroup, stateUpdaterFn, testSendFn,
            approvalGateFn, enqueueFn, checkScheduleFn,
            ecsCluster, snapshotTaskDef } = props;

    // ── Helpers ────────────────────────────────────────────────────────────────
    const stateUpdater = (toState: string, resultPath: string = sfn.JsonPath.DISCARD) =>
      new tasks.LambdaInvoke(this, `UpdateState-${toState}`, {
        lambdaFunction: stateUpdaterFn,
        payload: sfn.TaskInput.fromObject({
          campaign_id: sfn.JsonPath.numberAt('$.campaign_id'),
          to_state: toState,
          actor: 'step-functions',
        }),
        resultPath,
        retryOnServiceExceptions: true,
      }).addRetry({
        errors: ['Lambda.ServiceException', 'Lambda.AWSLambdaException'],
        interval: cdk.Duration.seconds(3),
        maxAttempts: 3,
        backoffRate: 2,
      });

    // ── FAILED terminal state ──────────────────────────────────────────────────
    const updateFailed = stateUpdater('FAILED')
      .next(new sfn.Fail(this, 'ExecutionFailed', {
        error: 'CampaignFailed',
        cause: 'Campaign transitioned to FAILED state',
      }));

    // ── CANCELLED terminal state ───────────────────────────────────────────────
    const updateCancelled = stateUpdater('CANCELLED')
      .next(new sfn.Fail(this, 'ExecutionCancelled', {
        error: 'ApprovalRejected',
        cause: 'Campaign was rejected at approval gate',
      }));

    // ── 1. Mark SNAPSHOTTING ───────────────────────────────────────────────────
    const markSnapshotting = stateUpdater('SNAPSHOTTING');

    // ── 2. Run snapshot Fargate task (waitForTaskToken) ────────────────────────
    // The task receives CAMPAIGN_ID and TASK_TOKEN; it calls SendTaskSuccess when done.
    const privateSubnetIds = vpc.selectSubnets({
      subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
    }).subnetIds;

    const runSnapshot = new tasks.EcsRunTask(this, 'RunSnapshotTask', {
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      cluster: ecsCluster,
      taskDefinition: snapshotTaskDef,
      launchTarget: new tasks.EcsFargateLaunchTarget({
        platformVersion: ecs.FargatePlatformVersion.LATEST,
      }),
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [fargateSecurityGroup],
      assignPublicIp: false,
      containerOverrides: [
        {
          containerDefinition: snapshotTaskDef.defaultContainer!,
          environment: [
            {
              name: 'TASK_TOKEN',
              value: sfn.JsonPath.taskToken,
            },
            {
              name: 'CAMPAIGN_ID',
              value: sfn.JsonPath.format('{}', sfn.JsonPath.numberAt('$.campaign_id')),
            },
          ],
        },
      ],
      taskTimeout: sfn.Timeout.duration(cdk.Duration.hours(2)),
      heartbeatTimeout: sfn.Timeout.duration(cdk.Duration.minutes(10)),
      resultPath: sfn.JsonPath.DISCARD,
    }).addCatch(updateFailed, { errors: ['States.ALL'], resultPath: '$.error' });

    // ── 3. Mark SNAPSHOT_COMPLETE ──────────────────────────────────────────────
    const markSnapshotComplete = stateUpdater('SNAPSHOT_COMPLETE');

    // ── 4. Mark TESTING ───────────────────────────────────────────────────────
    const markTesting = stateUpdater('TESTING');

    // ── 5. Run test send ──────────────────────────────────────────────────────
    const runTestSend = new tasks.LambdaInvoke(this, 'RunTestSend', {
      lambdaFunction: testSendFn,
      payload: sfn.TaskInput.fromObject({
        campaign_id: sfn.JsonPath.numberAt('$.campaign_id'),
      }),
      resultPath: sfn.JsonPath.DISCARD,
    }).addRetry({
      errors: ['Lambda.ServiceException'],
      interval: cdk.Duration.seconds(5),
      maxAttempts: 2,
    }).addCatch(updateFailed, { errors: ['States.ALL'], resultPath: '$.error' });

    // ── 6. Mark TEST_SENT then wait for human approval (waitForTaskToken) ──────
    // ApprovalGate Lambda stores the task token in campaigns.approval_token.
    // The Approve API endpoint retrieves it and calls SendTaskSuccess.
    // No heartbeat or timeout — approval may take days.
    const markTestSent = stateUpdater('TEST_SENT');

    const waitForApproval = new tasks.LambdaInvoke(this, 'WaitForApproval', {
      lambdaFunction: approvalGateFn,
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      payload: sfn.TaskInput.fromObject({
        campaign_id: sfn.JsonPath.numberAt('$.campaign_id'),
        task_token: sfn.JsonPath.taskToken,
      }),
      resultPath: '$.approval',
    }).addCatch(updateCancelled, {
      errors: ['ApprovalRejected'],
      resultPath: '$.error',
    }).addCatch(updateFailed, {
      errors: ['States.ALL'],
      resultPath: '$.error',
    });

    // ── 7. Mark APPROVED ──────────────────────────────────────────────────────
    const markApproved = stateUpdater('APPROVED');

    // ── 8. Check schedule — may wait until scheduled_at ───────────────────────
    const checkSchedule = new tasks.LambdaInvoke(this, 'CheckSchedule', {
      lambdaFunction: checkScheduleFn,
      payload: sfn.TaskInput.fromObject({
        campaign_id: sfn.JsonPath.numberAt('$.campaign_id'),
      }),
      resultSelector: {
        'should_wait.$': '$.Payload.should_wait',
        'scheduled_at.$': '$.Payload.scheduled_at',
      },
      resultPath: '$.schedule',
    });

    const waitForSchedule = new sfn.Wait(this, 'WaitForSchedule', {
      time: sfn.WaitTime.timestampPath('$.schedule.scheduled_at'),
    });

    const scheduleChoice = new sfn.Choice(this, 'IsScheduled')
      .when(
        sfn.Condition.booleanEquals('$.schedule.should_wait', true),
        waitForSchedule,
      )
      .otherwise(new sfn.Pass(this, 'NoScheduleWait'));

    // ── 9. Mark SENDING, enqueue recipients ───────────────────────────────────
    const markSending = stateUpdater('SENDING');

    const enqueueRecipients = new tasks.LambdaInvoke(this, 'EnqueueRecipients', {
      lambdaFunction: enqueueFn,
      payload: sfn.TaskInput.fromObject({
        campaign_id: sfn.JsonPath.numberAt('$.campaign_id'),
      }),
      resultPath: sfn.JsonPath.DISCARD,
    }).addRetry({
      errors: ['Lambda.ServiceException', 'Lambda.TooManyRequestsException'],
      interval: cdk.Duration.seconds(10),
      maxAttempts: 3,
      backoffRate: 2,
    }).addCatch(updateFailed, { errors: ['States.ALL'], resultPath: '$.error' });

    // ── 10. Mark COMPLETE ──────────────────────────────────────────────────────
    // Note: COMPLETE is written here. The campaign may still have sends in-flight
    // via SQS, but the lifecycle from an orchestration standpoint is done.
    // In-flight send_log rows will be updated by the Send Worker / event processor.
    const markComplete = stateUpdater('COMPLETE').next(new sfn.Succeed(this, 'Done'));

    // ── Chain the states ───────────────────────────────────────────────────────
    // After the schedule choice, both branches converge to markSending
    waitForSchedule.next(markSending);
    // The Pass (no-wait) branch also goes to markSending
    const noSchedulePass = new sfn.Pass(this, 'NoSchedulePass');
    noSchedulePass.next(markSending);

    const scheduleChoiceBuilt = new sfn.Choice(this, 'ScheduleChoice')
      .when(
        sfn.Condition.booleanEquals('$.schedule.should_wait', true),
        waitForSchedule,
      )
      .otherwise(noSchedulePass);

    const definition = markSnapshotting
      .next(runSnapshot)
      .next(markSnapshotComplete)
      .next(markTesting)
      .next(runTestSend)
      .next(markTestSent)
      .next(waitForApproval)
      .next(markApproved)
      .next(checkSchedule)
      .next(scheduleChoiceBuilt);

    markSending.next(enqueueRecipients).next(markComplete);

    // ── State machine ──────────────────────────────────────────────────────────
    const smLogGroup = new logs.LogGroup(this, 'StateMachineLogGroup', {
      logGroupName: `/email/${config.envName}/state-machine`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.stateMachine = new sfn.StateMachine(this, 'CampaignLifecycle', {
      stateMachineName: `email-campaign-lifecycle-${config.envName}`,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      stateMachineType: sfn.StateMachineType.STANDARD,
      logs: {
        destination: smLogGroup,
        level: sfn.LogLevel.ERROR,
        includeExecutionData: config.envName !== 'prod',
      },
      tracingEnabled: true,
    });

    // Allow SFN to launch Fargate tasks
    snapshotTaskDef.grantRun(this.stateMachine.role);
    // Step Functions needs to pass the task role to ECS
    props.snapshotTaskRole.grantPassRole(this.stateMachine.role);

    new cdk.CfnOutput(this, 'StateMachineArn', {
      value: this.stateMachine.stateMachineArn,
      exportName: `${this.stackName}-StateMachineArn`,
    });
  }
}
