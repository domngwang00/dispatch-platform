import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

export class StorageStack extends cdk.Stack {
  /** Versioned store for baked campaign HTML snapshots. */
  public readonly contentBucket: s3.Bucket;
  /** Archive bucket for raw SES events (partitioned year/month/day/hour). Replay-safe. */
  public readonly rawEventsBucket: s3.Bucket;
  /** Firehose landing zone; event processor Lambda reads from here. */
  public readonly firehoseBufferBucket: s3.Bucket;

  constructor(scope: Construct, id: string, config: EnvironmentConfig, props?: cdk.StackProps) {
    super(scope, id, props);

    const isProd = config.envName === 'prod';

    this.contentBucket = new s3.Bucket(this, 'ContentBucket', {
      bucketName: `email-platform-content-${config.envName}-${this.account}`,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [
        {
          id: 'expire-old-versions',
          noncurrentVersionExpiration: cdk.Duration.days(90),
          enabled: true,
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.rawEventsBucket = new s3.Bucket(this, 'RawEventsBucket', {
      bucketName: `email-platform-raw-events-${config.envName}-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Tiered storage for cost — events are infrequently accessed after initial processing
      lifecycleRules: [
        {
          id: 'cold-storage',
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(30),
            },
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(180),
            },
          ],
          enabled: true,
        },
      ],
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // Firehose writes here with a 60s/5MB buffer. Event processor Lambda is
    // triggered by S3 notifications on this bucket; it reads, processes, and
    // copies processed events to rawEventsBucket for long-term storage.
    this.firehoseBufferBucket = new s3.Bucket(this, 'FirehoseBufferBucket', {
      bucketName: `email-platform-fh-buffer-${config.envName}-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [
        {
          // Remove after 7 days — processed events live in rawEventsBucket
          id: 'expire-buffer',
          expiration: cdk.Duration.days(7),
          enabled: true,
        },
      ],
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      eventBridgeEnabled: false,
    });

    new cdk.CfnOutput(this, 'ContentBucketName', {
      value: this.contentBucket.bucketName,
      exportName: `${this.stackName}-ContentBucketName`,
    });
    new cdk.CfnOutput(this, 'RawEventsBucketName', {
      value: this.rawEventsBucket.bucketName,
      exportName: `${this.stackName}-RawEventsBucketName`,
    });
    new cdk.CfnOutput(this, 'FirehoseBufferBucketName', {
      value: this.firehoseBufferBucket.bucketName,
      exportName: `${this.stackName}-FirehoseBufferBucketName`,
    });
  }
}
