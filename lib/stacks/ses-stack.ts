import * as cdk from 'aws-cdk-lib';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

interface SesStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly firehoseBufferBucket: s3.Bucket;
}

export class SesStack extends cdk.Stack {
  public readonly marketingConfigSetName: string;
  public readonly transactionalConfigSetName: string;
  public readonly firehoseDeliveryStreamArn: string;

  constructor(scope: Construct, id: string, props: SesStackProps) {
    super(scope, id, props);
    const { config, firehoseBufferBucket } = props;

    this.marketingConfigSetName = `marketing-${config.envName}`;
    this.transactionalConfigSetName = `transactional-${config.envName}`;
    const marketingPoolName = `email-marketing-${config.envName}`;
    const transactionalPoolName = `email-transactional-${config.envName}`;

    // ── Dedicated IP pools ────────────────────────────────────────────────────
    // Pools contain the dedicated IPs leased separately in the SES console.
    // MANAGED mode lets SES automatically warm and assign IPs in the pool.
    new ses.CfnDedicatedIpPool(this, 'MarketingIpPool', {
      poolName: marketingPoolName,
      scalingMode: 'MANAGED',
    });

    new ses.CfnDedicatedIpPool(this, 'TransactionalIpPool', {
      poolName: transactionalPoolName,
      scalingMode: 'MANAGED',
    });

    // ── Firehose delivery stream (SES events → S3) ───────────────────────────
    const firehoseLogGroup = new logs.LogGroup(this, 'FirehoseLogGroup', {
      logGroupName: `/email/${config.envName}/firehose-errors`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const firehoseRole = new iam.Role(this, 'FirehoseRole', {
      roleName: `email-firehose-${config.envName}`,
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    firehoseBufferBucket.grantReadWrite(firehoseRole);
    firehoseRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:PutLogEvents', 'logs:CreateLogStream'],
      resources: [`${firehoseLogGroup.logGroupArn}:*`],
    }));

    const stream = new firehose.CfnDeliveryStream(this, 'SesEventsStream', {
      deliveryStreamName: `email-ses-events-${config.envName}`,
      deliveryStreamType: 'DirectPut',
      extendedS3DestinationConfiguration: {
        bucketArn: firehoseBufferBucket.bucketArn,
        roleArn: firehoseRole.roleArn,
        // Partitioned prefix for Athena / replay queries
        prefix: 'ses-events/year=!{timestamp:yyyy}/month=!{timestamp:MM}/day=!{timestamp:dd}/hour=!{timestamp:HH}/',
        errorOutputPrefix: 'ses-events-errors/!{firehose:error-output-type}/year=!{timestamp:yyyy}/month=!{timestamp:MM}/day=!{timestamp:dd}/',
        bufferingHints: { intervalInSeconds: 60, sizeInMBs: 5 },
        compressionFormat: 'GZIP',
        cloudWatchLoggingOptions: {
          enabled: true,
          logGroupName: firehoseLogGroup.logGroupName,
          logStreamName: 'delivery-errors',
        },
      },
    });

    this.firehoseDeliveryStreamArn = stream.attrArn;

    // IAM role that SES uses to put records into Firehose
    const sesFirehoseRole = new iam.Role(this, 'SesFirehoseRole', {
      roleName: `email-ses-to-firehose-${config.envName}`,
      assumedBy: new iam.ServicePrincipal('ses.amazonaws.com'),
    });
    sesFirehoseRole.addToPolicy(new iam.PolicyStatement({
      actions: ['firehose:PutRecord', 'firehose:PutRecordBatch'],
      resources: [stream.attrArn],
    }));

    // ── Configuration sets ─────────────────────────────────────────────────────
    // Marketing — all event types forwarded to Firehose; uses dedicated IP pool
    new ses.CfnConfigurationSet(this, 'MarketingConfigSet', {
      name: this.marketingConfigSetName,
      deliveryOptions: {
        sendingPoolName: marketingPoolName,
        tlsPolicy: 'REQUIRE',
      },
      sendingOptions: { sendingEnabled: true },
      suppressionOptions: {
        // Both BOUNCE and COMPLAINT feed into the SES account suppression list.
        // Belt-and-braces: suppression also checked at snapshot time (in DB).
        suppressedReasons: ['BOUNCE', 'COMPLAINT'],
      },
      reputationOptions: { reputationMetricsEnabled: true },
    });

    new ses.CfnConfigurationSetEventDestination(this, 'MarketingFirehoseDest', {
      configurationSetName: this.marketingConfigSetName,
      eventDestination: {
        name: 'all-events-to-firehose',
        enabled: true,
        // Capture everything so the raw-events archive is complete for replay
        matchingEventTypes: [
          'send', 'reject', 'bounce', 'complaint', 'delivery',
          'open', 'click', 'renderingFailure', 'deliveryDelay', 'subscription',
        ],
        kinesisFirehoseDestination: {
          deliveryStreamArn: stream.attrArn,
          iamRoleArn: sesFirehoseRole.roleArn,
        },
      },
    });

    // Transactional — bounce + complaint + delivery only; separate IP pool
    new ses.CfnConfigurationSet(this, 'TransactionalConfigSet', {
      name: this.transactionalConfigSetName,
      deliveryOptions: {
        sendingPoolName: transactionalPoolName,
        tlsPolicy: 'REQUIRE',
      },
      sendingOptions: { sendingEnabled: true },
      suppressionOptions: {
        suppressedReasons: ['BOUNCE', 'COMPLAINT'],
      },
      reputationOptions: { reputationMetricsEnabled: true },
    });

    new ses.CfnConfigurationSetEventDestination(this, 'TransactionalFirehoseDest', {
      configurationSetName: this.transactionalConfigSetName,
      eventDestination: {
        name: 'bounce-complaint-to-firehose',
        enabled: true,
        matchingEventTypes: ['bounce', 'complaint', 'delivery'],
        kinesisFirehoseDestination: {
          deliveryStreamArn: stream.attrArn,
          iamRoleArn: sesFirehoseRole.roleArn,
        },
      },
    });

    // ── Domain identities ─────────────────────────────────────────────────────
    // mail.{domain} — marketing sends, custom MAIL FROM for SPF alignment
    const mailIdentity = new ses.CfnEmailIdentity(this, 'MailDomainIdentity', {
      emailIdentity: `mail.${config.rootDomain}`,
      configurationSetAttributes: {
        configurationSetName: this.marketingConfigSetName,
      },
      dkimAttributes: { signingEnabled: true },
      dkimSigningAttributes: {
        // 2048-bit Easy DKIM (AWS-managed keys)
        nextSigningKeyLength: 'RSA_2048_BIT',
      },
      mailFromAttributes: {
        // Custom MAIL FROM gives SPF alignment with the From: domain.
        // bounce.mail.{domain} receives bounce feedback via SES feedback forwarding.
        mailFromDomain: `bounce.mail.${config.rootDomain}`,
        behaviorOnMxFailure: 'REJECT_MESSAGE',
      },
    });

    // notifications.{domain} — transactional sends
    const notificationsIdentity = new ses.CfnEmailIdentity(this, 'NotificationsDomainIdentity', {
      emailIdentity: `notifications.${config.rootDomain}`,
      configurationSetAttributes: {
        configurationSetName: this.transactionalConfigSetName,
      },
      dkimAttributes: { signingEnabled: true },
      dkimSigningAttributes: {
        nextSigningKeyLength: 'RSA_2048_BIT',
      },
    });

    // ── DNS record outputs (add these to your DNS zone after deploying) ────────
    // DKIM CNAMEs for mail.{domain}
    new cdk.CfnOutput(this, 'MarketingDkim1', {
      value: mailIdentity.attrDkimDnsTokenName1,
      description: `CNAME name for DKIM record 1 — mail.${config.rootDomain}`,
    });
    new cdk.CfnOutput(this, 'MarketingDkim1Value', {
      value: mailIdentity.attrDkimDnsTokenValue1,
      description: `CNAME value for DKIM record 1 — mail.${config.rootDomain}`,
    });
    new cdk.CfnOutput(this, 'MarketingDkim2', {
      value: mailIdentity.attrDkimDnsTokenName2,
    });
    new cdk.CfnOutput(this, 'MarketingDkim2Value', {
      value: mailIdentity.attrDkimDnsTokenValue2,
    });
    new cdk.CfnOutput(this, 'MarketingDkim3', {
      value: mailIdentity.attrDkimDnsTokenName3,
    });
    new cdk.CfnOutput(this, 'MarketingDkim3Value', {
      value: mailIdentity.attrDkimDnsTokenValue3,
    });
    // DKIM CNAMEs for notifications.{domain}
    new cdk.CfnOutput(this, 'TransactionalDkim1', {
      value: notificationsIdentity.attrDkimDnsTokenName1,
      description: `CNAME name for DKIM record 1 — notifications.${config.rootDomain}`,
    });
    new cdk.CfnOutput(this, 'TransactionalDkim1Value', {
      value: notificationsIdentity.attrDkimDnsTokenValue1,
    });
    new cdk.CfnOutput(this, 'TransactionalDkim2', {
      value: notificationsIdentity.attrDkimDnsTokenName2,
    });
    new cdk.CfnOutput(this, 'TransactionalDkim2Value', {
      value: notificationsIdentity.attrDkimDnsTokenValue2,
    });
    new cdk.CfnOutput(this, 'TransactionalDkim3', {
      value: notificationsIdentity.attrDkimDnsTokenName3,
    });
    new cdk.CfnOutput(this, 'TransactionalDkim3Value', {
      value: notificationsIdentity.attrDkimDnsTokenValue3,
    });
    // MAIL FROM / SPF / DMARC — static records (not CloudFormation outputs; listed in docs)
    new cdk.CfnOutput(this, 'MailFromMxRecord', {
      value: `10 feedback-smtp.${this.region}.amazonses.com`,
      description: `MX record for bounce.mail.${config.rootDomain}`,
    });
    new cdk.CfnOutput(this, 'MailFromSpfRecord', {
      value: 'v=spf1 include:amazonses.com ~all',
      description: `TXT SPF record for bounce.mail.${config.rootDomain}`,
    });
    new cdk.CfnOutput(this, 'DmarcRecord', {
      value: `v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@${config.rootDomain}; ruf=mailto:dmarc-reports@${config.rootDomain}; pct=100`,
      description: `TXT record for _dmarc.${config.rootDomain} — advance to p=reject after 8 clean weeks`,
    });
    new cdk.CfnOutput(this, 'FirehoseStreamArn', {
      value: stream.attrArn,
      exportName: `${this.stackName}-FirehoseStreamArn`,
    });
  }
}
