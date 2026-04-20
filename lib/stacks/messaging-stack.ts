import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

export class MessagingStack extends cdk.Stack {
  /** Main send queue — Standard (not FIFO). Idempotency lives in send_log unique constraint. */
  public readonly mainQueue: sqs.Queue;
  /** DLQ receives messages after maxReceiveCount=3 failures. */
  public readonly dlq: sqs.Queue;

  constructor(scope: Construct, id: string, config: EnvironmentConfig, props?: cdk.StackProps) {
    super(scope, id, props);

    this.dlq = new sqs.Queue(this, 'SendDlq', {
      queueName: `email-send-dlq-${config.envName}`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });

    this.mainQueue = new sqs.Queue(this, 'SendQueue', {
      queueName: `email-send-queue-${config.envName}`,
      // Visibility timeout must be >= Lambda timeout (kept at 55 s to leave headroom)
      visibilityTimeout: cdk.Duration.seconds(config.sqsVisibilityTimeoutSeconds),
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: {
        queue: this.dlq,
        maxReceiveCount: config.sqsMaxReceiveCount, // 3
      },
    });

    new cdk.CfnOutput(this, 'MainQueueUrl', {
      value: this.mainQueue.queueUrl,
      exportName: `${this.stackName}-MainQueueUrl`,
    });
    new cdk.CfnOutput(this, 'MainQueueArn', {
      value: this.mainQueue.queueArn,
      exportName: `${this.stackName}-MainQueueArn`,
    });
    new cdk.CfnOutput(this, 'DlqUrl', {
      value: this.dlq.queueUrl,
      exportName: `${this.stackName}-DlqUrl`,
    });
  }
}
