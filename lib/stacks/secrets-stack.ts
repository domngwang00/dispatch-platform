import * as cdk from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

export class SecretsStack extends cdk.Stack {
  /** HMAC-SHA256 salt for unsubscribe token signing (RFC 8058). */
  public readonly unsubHmacSalt: secretsmanager.Secret;
  /**
   * SSM Parameter storing a JSON array of paused campaign IDs.
   * Managed by pause/resume API; cached for 10 s in Send Worker.
   */
  public readonly pausedCampaignsParam: ssm.StringParameter;
  /** SSM Parameter storing the Send Worker event source mapping UUID (set by ComputeStack). */
  public readonly sendWorkerEsmUuidParam: ssm.StringParameter;

  constructor(scope: Construct, id: string, config: EnvironmentConfig, props?: cdk.StackProps) {
    super(scope, id, props);

    this.unsubHmacSalt = new secretsmanager.Secret(this, 'UnsubHmacSalt', {
      secretName: `email/unsub-hmac-salt/${config.envName}`,
      description: 'HMAC-SHA256 salt for one-click unsubscribe token signing (RFC 8058). Rotation breaks in-flight unsub links — see runbook.',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ version: 1 }),
        generateStringKey: 'salt',
        passwordLength: 64,
        excludePunctuation: true,
      },
    });

    // Placeholder for any third-party API keys used by upstream integrations
    // (client systems submitting dispatch jobs). Populate manually before
    // deploying production workloads.
    new secretsmanager.Secret(this, 'ThirdPartyKeys', {
      secretName: `dispatch/third-party-keys/${config.envName}`,
      description: 'Third-party API keys placeholder — populate manually before production use.',
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({ _note: 'REPLACE_BEFORE_PRODUCTION' }),
      ),
    });

    // Paused campaigns list. Empty array by default.
    this.pausedCampaignsParam = new ssm.StringParameter(this, 'PausedCampaigns', {
      parameterName: `/email/${config.envName}/paused-campaigns`,
      stringValue: '[]',
      description: 'JSON array of paused campaign IDs (string). Managed by campaign API.',
      tier: ssm.ParameterTier.STANDARD,
    });

    // Placeholder — ComputeStack will write the real UUID after creating the ESM.
    // The Admin and Send Worker Lambdas read this to locate the event source mapping
    // when performing emergency stop.
    this.sendWorkerEsmUuidParam = new ssm.StringParameter(this, 'SendWorkerEsmUuid', {
      parameterName: `/email/${config.envName}/send-worker-esm-uuid`,
      stringValue: 'PENDING_DEPLOY',
      description: 'Send Worker SQS event source mapping UUID. Written by CDK ComputeStack deploy.',
      tier: ssm.ParameterTier.STANDARD,
    });

    new cdk.CfnOutput(this, 'UnsubHmacSaltArn', {
      value: this.unsubHmacSalt.secretArn,
      exportName: `${this.stackName}-UnsubHmacSaltArn`,
    });
    new cdk.CfnOutput(this, 'PausedCampaignsParamName', {
      value: this.pausedCampaignsParam.parameterName,
      exportName: `${this.stackName}-PausedCampaignsParamName`,
    });
  }
}
