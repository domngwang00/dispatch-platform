import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatch_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

interface ObservabilityStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly mainQueue: sqs.Queue;
  readonly dlq: sqs.Queue;
  readonly sendWorkerFn: lambda.IFunction;
  readonly eventProcessorFn: lambda.IFunction;
  readonly dbCluster: rds.DatabaseCluster;
}

export class ObservabilityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { config, mainQueue, dlq, sendWorkerFn, eventProcessorFn, dbCluster } = props;

    const alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: `email-platform-alerts-${config.envName}`,
      displayName: `Email Platform Alerts (${config.envName})`,
    });

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: alertTopic.topicArn,
      description: 'Subscribe an email or PagerDuty endpoint to this SNS topic for operational alerts',
    });

    const alarmAction = new cloudwatch_actions.SnsAction(alertTopic);

    // ── DLQ alarm ─────────────────────────────────────────────────────────────
    const dlqDepthAlarm = new cloudwatch.Alarm(this, 'DlqNotEmpty', {
      alarmName: `email-dlq-not-empty-${config.envName}`,
      alarmDescription: 'Messages on DLQ — investigate send failures. See runbook: Drain DLQ.',
      metric: dlq.metricApproximateNumberOfMessagesVisible({
        statistic: 'Maximum',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dlqDepthAlarm.addAlarmAction(alarmAction);

    // ── Send Worker error rate ─────────────────────────────────────────────────
    const sendWorkerErrorAlarm = new cloudwatch.Alarm(this, 'SendWorkerErrors', {
      alarmName: `email-send-worker-errors-${config.envName}`,
      alarmDescription: 'Send Worker Lambda errors elevated. May indicate SES terminal errors.',
      metric: sendWorkerFn.metricErrors({
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    sendWorkerErrorAlarm.addAlarmAction(alarmAction);

    // ── Send Worker throttles (concurrency cap hit) ────────────────────────────
    const sendWorkerThrottleAlarm = new cloudwatch.Alarm(this, 'SendWorkerThrottled', {
      alarmName: `email-send-worker-throttled-${config.envName}`,
      alarmDescription: 'Send Worker hitting reserved concurrency cap. Consider raising concurrency or reducing SQS batch rate.',
      metric: sendWorkerFn.metricThrottles({
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 10,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    sendWorkerThrottleAlarm.addAlarmAction(alarmAction);

    // ── Event Processor errors ────────────────────────────────────────────────
    const eventProcessorErrorAlarm = new cloudwatch.Alarm(this, 'EventProcessorErrors', {
      alarmName: `email-event-processor-errors-${config.envName}`,
      alarmDescription: 'Event Processor errors — suppression updates may be falling behind.',
      metric: eventProcessorFn.metricErrors({
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 3,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    eventProcessorErrorAlarm.addAlarmAction(alarmAction);

    // ── Aurora DB connection count ─────────────────────────────────────────────
    const auroraConnectionsAlarm = new cloudwatch.Alarm(this, 'AuroraConnectionsHigh', {
      alarmName: `aurora-connections-high-${config.envName}`,
      alarmDescription: 'Aurora connection count high. Lower Send Worker concurrency or raise Aurora max ACU. See runbook: Aurora connection exhaustion.',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/RDS',
        metricName: 'DatabaseConnections',
        dimensionsMap: {
          DBClusterIdentifier: dbCluster.clusterIdentifier,
        },
        statistic: 'Maximum',
        period: cdk.Duration.minutes(5),
      }),
      // Aurora Serverless v2 connection limit scales with ACU. Alert at 80% of expected max.
      threshold: config.sendWorkerConcurrency * 2 + 50,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    auroraConnectionsAlarm.addAlarmAction(alarmAction);

    // ── SQS queue depth — detects stalled processing ───────────────────────────
    const queueDepthAlarm = new cloudwatch.Alarm(this, 'QueueDepthHigh', {
      alarmName: `email-queue-depth-high-${config.envName}`,
      alarmDescription: 'Send queue depth unexpectedly high. Check Send Worker is running.',
      metric: mainQueue.metricApproximateNumberOfMessagesVisible({
        statistic: 'Maximum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 500000,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    queueDepthAlarm.addAlarmAction(alarmAction);

    // ── Custom namespace alarms (emitted by the dispatch worker) ──────────────
    const accountPausedAlarm = new cloudwatch.Alarm(this, 'ProviderHaltAlarm', {
      alarmName: `provider-halt-${config.envName}`,
      alarmDescription: 'Channel provider signalled HALT (e.g. SES AccountSendingPaused). Dispatch worker has auto-disabled its SQS event-source mapping.',
      metric: new cloudwatch.Metric({
        namespace: 'DispatchPlatform',
        metricName: 'ProviderHalt',
        dimensionsMap: { Environment: config.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(1),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    accountPausedAlarm.addAlarmAction(alarmAction);

    const terminalProviderErrorAlarm = new cloudwatch.Alarm(this, 'TerminalProviderErrors', {
      alarmName: `terminal-provider-errors-${config.envName}`,
      alarmDescription: 'Terminal channel-provider errors. For the SES adapter this covers MessageRejected, MailFromDomainNotVerified, etc. — check verified identity and DNS.',
      metric: new cloudwatch.Metric({
        namespace: 'DispatchPlatform',
        metricName: 'TerminalProviderError',
        dimensionsMap: { Environment: config.envName },
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 5,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    terminalProviderErrorAlarm.addAlarmAction(alarmAction);

    // ── CloudWatch Dashboard ────────────────────────────────────────────────────
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `dispatch-pipeline-health-${config.envName}`,
    });

    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: `# Dispatch Platform Health — ${config.envName.toUpperCase()}\nSee internal runbook for operational procedures.`,
        width: 24,
        height: 2,
      }),
    );

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Send Queue Depth',
        left: [mainQueue.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' })],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'DLQ Depth',
        left: [dlq.metricApproximateNumberOfMessagesVisible({ statistic: 'Maximum' })],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Send Worker Invocations vs Errors vs Throttles',
        left: [
          sendWorkerFn.metricInvocations({ statistic: 'Sum' }),
          sendWorkerFn.metricErrors({ statistic: 'Sum' }),
        ],
        right: [sendWorkerFn.metricThrottles({ statistic: 'Sum' })],
        width: 8,
        height: 6,
      }),
    );

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Send Worker Duration (p50/p99)',
        left: [
          sendWorkerFn.metricDuration({ statistic: 'p50' }),
          sendWorkerFn.metricDuration({ statistic: 'p99' }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Aurora DB Connections',
        left: [new cloudwatch.Metric({
          namespace: 'AWS/RDS',
          metricName: 'DatabaseConnections',
          dimensionsMap: { DBClusterIdentifier: dbCluster.clusterIdentifier },
          statistic: 'Maximum',
          period: cdk.Duration.minutes(1),
        })],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Event Processor Invocations vs Errors',
        left: [
          eventProcessorFn.metricInvocations({ statistic: 'Sum' }),
          eventProcessorFn.metricErrors({ statistic: 'Sum' }),
        ],
        width: 8,
        height: 6,
      }),
    );

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Custom: Sent / Terminal Errors / Provider Halt',
        left: [
          new cloudwatch.Metric({
            namespace: 'DispatchPlatform',
            metricName: 'MessageSent',
            dimensionsMap: { Environment: config.envName },
            statistic: 'Sum',
          }),
          new cloudwatch.Metric({
            namespace: 'DispatchPlatform',
            metricName: 'TerminalProviderError',
            dimensionsMap: { Environment: config.envName },
            statistic: 'Sum',
          }),
          new cloudwatch.Metric({
            namespace: 'DispatchPlatform',
            metricName: 'ProviderHalt',
            dimensionsMap: { Environment: config.envName },
            statistic: 'Sum',
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.AlarmStatusWidget({
        title: 'Alarm Status',
        alarms: [
          dlqDepthAlarm,
          sendWorkerErrorAlarm,
          sendWorkerThrottleAlarm,
          eventProcessorErrorAlarm,
          auroraConnectionsAlarm,
          accountPausedAlarm,
          terminalSesErrorAlarm,
        ],
        width: 12,
        height: 6,
      }),
    );
  }
}
