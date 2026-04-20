export type EnvName = 'dev' | 'staging' | 'prod';

export interface EnvironmentConfig {
  readonly envName: EnvName;
  /** Root DNS zone, e.g. "example.com". Mail domain becomes mail.{rootDomain}. */
  readonly rootDomain: string;
  readonly vpcCidr: string;
  readonly auroraMinAcu: number;
  readonly auroraMaxAcu: number;
  /** Reserved concurrency cap on the Send Worker Lambda. Also = max RDS Proxy connections from workers. */
  readonly sendWorkerConcurrency: number;
  readonly sqsBatchSize: number;
  readonly sqsVisibilityTimeoutSeconds: number;
  readonly sqsMaxReceiveCount: number;
  /** Pre-existing Cognito User Pool ID for JWT authorizer. Must be created outside this CDK app. */
  readonly cognitoUserPoolId: string;
  /** Cognito app client ID registered for the dispatch API. */
  readonly cognitoAppClientId: string;
  /**
   * Allowed CORS origin for the dispatch API in prod (e.g. "https://console.example.com").
   * Non-prod environments use a wildcard origin for convenience.
   */
  readonly apiAllowedOrigin?: string;
  readonly account: string;
  readonly region: string;
}

export interface StackEnv {
  readonly account: string;
  readonly region: string;
}
