import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

interface ApiStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly campaignApiFn: lambda.IFunction;
  readonly adminFn: lambda.IFunction;
  readonly unsubscribeFn: lambda.IFunction;
}

export class ApiStack extends cdk.Stack {
  public readonly campaignApiEndpoint: string;
  public readonly unsubEndpoint: string;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);
    const { config, campaignApiFn, adminFn, unsubscribeFn } = props;

    // ── HTTP API ───────────────────────────────────────────────────────────────
    const api = new apigwv2.HttpApi(this, 'Api', {
      apiName: `dispatch-platform-${config.envName}`,
      description: 'Dispatch API + opt-out endpoint',
      corsPreflight: {
        // Configure `config.apiAllowedOrigin` to the origin of the client
        // application that will call this API. Wildcard is used for non-prod.
        allowOrigins: config.envName === 'prod'
          ? [config.apiAllowedOrigin ?? `https://app.${config.rootDomain}`]
          : ['*'],
        allowMethods: [apigwv2.CorsHttpMethod.ANY],
        allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
        maxAge: cdk.Duration.days(1),
      },
      disableExecuteApiEndpoint: false, // set to true once custom domain is configured
    });

    // Cognito JWT authorizer for authenticated campaign endpoints
    const jwtAuthorizer = new authorizers.HttpJwtAuthorizer('CognitoAuthorizer', {
      jwtAudience: [config.cognitoAppClientId],
      jwtIssuer: `https://cognito-idp.${this.region}.amazonaws.com/${config.cognitoUserPoolId}`,
      authorizerName: `cognito-${config.envName}`,
      identitySource: ['$request.header.Authorization'],
    });

    // Lambda integrations
    const campaignApiInt = new integrations.HttpLambdaIntegration(
      'CampaignApiInt', campaignApiFn,
    );
    const adminInt = new integrations.HttpLambdaIntegration('AdminInt', adminFn);
    const unsubInt = new integrations.HttpLambdaIntegration('UnsubInt', unsubscribeFn);

    // ── Authenticated campaign routes ──────────────────────────────────────────
    const authRouteOpts = {
      authorizer: jwtAuthorizer,
      authorizationScopes: ['openid'],
    };

    api.addRoutes({
      path: '/campaigns',
      methods: [apigwv2.HttpMethod.POST, apigwv2.HttpMethod.GET],
      integration: campaignApiInt,
      ...authRouteOpts,
    });

    api.addRoutes({
      path: '/campaigns/{id}',
      methods: [apigwv2.HttpMethod.GET],
      integration: campaignApiInt,
      ...authRouteOpts,
    });

    // All lifecycle action routes share the same Lambda — routing done in handler
    const lifecycleActions = [
      'content-ready', 'audience-ready', 'snapshot',
      'test-send', 'approve', 'pause', 'resume', 'cancel',
    ];
    for (const action of lifecycleActions) {
      api.addRoutes({
        path: `/campaigns/{id}/${action}`,
        methods: [apigwv2.HttpMethod.POST],
        integration: campaignApiInt,
        ...authRouteOpts,
      });
    }

    // Admin routes — require admin Cognito scope
    const adminRouteOpts = {
      authorizer: jwtAuthorizer,
      authorizationScopes: ['openid', 'email-platform/admin'],
    };

    api.addRoutes({
      path: '/admin/emergency-stop',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminInt,
      ...adminRouteOpts,
    });

    api.addRoutes({
      path: '/admin/resume-all',
      methods: [apigwv2.HttpMethod.POST],
      integration: adminInt,
      ...adminRouteOpts,
    });

    // ── Unauthenticated opt-out routes (RFC 8058 one-click) ───────────────────
    // Path: /u/{jobId}/{targetId}/{token}
    // POST is one-click (no auth, HMAC-verified by Lambda).
    // GET is the human confirmation landing page.
    // The Lambda parses the three path segments directly from the raw path.
    api.addRoutes({
      path: '/u/{jobId}/{targetId}/{token}',
      methods: [apigwv2.HttpMethod.POST, apigwv2.HttpMethod.GET],
      integration: unsubInt,
      // No authorizer — HMAC verification is in the Lambda
    });

    // ── Throttling ─────────────────────────────────────────────────────────────
    const stage = api.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = {
      throttlingBurstLimit: 100,
      throttlingRateLimit: 50,
    };

    this.campaignApiEndpoint = api.apiEndpoint;
    this.unsubEndpoint = `${api.apiEndpoint}/u`;

    new cdk.CfnOutput(this, 'ApiEndpoint', {
      value: api.apiEndpoint,
      description: 'HTTP API base URL — configure Cognito and custom domain before production use',
    });
    new cdk.CfnOutput(this, 'UnsubEndpoint', {
      value: `${api.apiEndpoint}/u/{jobId}/{targetId}/{token}`,
      description: 'One-click opt-out endpoint (unauthenticated POST/GET, HMAC-verified)',
    });
  }
}
