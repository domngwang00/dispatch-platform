import { EnvironmentConfig, EnvName } from './types';

/**
 * Per-environment configuration. Cognito pool IDs must be set manually
 * before deploying staging/prod — they cannot be auto-generated here
 * because they are shared with other services.
 *
 * Replace all REPLACE_* values before deploying.
 */
const configs: Record<EnvName, Omit<EnvironmentConfig, 'account' | 'region'>> = {
  dev: {
    envName: 'dev',
    rootDomain: 'dev.example.com',
    vpcCidr: '10.10.0.0/16',
    auroraMinAcu: 0.5,
    auroraMaxAcu: 4,
    sendWorkerConcurrency: 5,
    sqsBatchSize: 10,
    sqsVisibilityTimeoutSeconds: 60,
    sqsMaxReceiveCount: 3,
    cognitoUserPoolId: 'REPLACE_WITH_DEV_COGNITO_POOL_ID',
    cognitoAppClientId: 'REPLACE_WITH_DEV_COGNITO_APP_CLIENT_ID',
  },
  staging: {
    envName: 'staging',
    rootDomain: 'staging.example.com',
    vpcCidr: '10.11.0.0/16',
    auroraMinAcu: 0.5,
    auroraMaxAcu: 8,
    sendWorkerConcurrency: 10,
    sqsBatchSize: 10,
    sqsVisibilityTimeoutSeconds: 60,
    sqsMaxReceiveCount: 3,
    cognitoUserPoolId: 'REPLACE_WITH_STAGING_COGNITO_POOL_ID',
    cognitoAppClientId: 'REPLACE_WITH_STAGING_COGNITO_APP_CLIENT_ID',
  },
  prod: {
    envName: 'prod',
    rootDomain: 'example.com',
    vpcCidr: '10.12.0.0/16',
    auroraMinAcu: 1,
    auroraMaxAcu: 16,
    sendWorkerConcurrency: 30,
    sqsBatchSize: 10,
    sqsVisibilityTimeoutSeconds: 60,
    sqsMaxReceiveCount: 3,
    cognitoUserPoolId: 'REPLACE_WITH_PROD_COGNITO_POOL_ID',
    cognitoAppClientId: 'REPLACE_WITH_PROD_COGNITO_APP_CLIENT_ID',
  },
};

export function getConfig(envName: string): EnvironmentConfig {
  const base = configs[envName as EnvName];
  if (!base) {
    throw new Error(
      `Unknown environment: "${envName}". Valid values: dev, staging, prod.`,
    );
  }
  return {
    ...base,
    account: process.env.CDK_DEFAULT_ACCOUNT ?? '',
    region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
  };
}
