import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';

interface DatabaseStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.Vpc;
  readonly auroraSecurityGroup: ec2.SecurityGroup;
  readonly rdsProxySecurityGroup: ec2.SecurityGroup;
}

export class DatabaseStack extends cdk.Stack {
  public readonly cluster: rds.DatabaseCluster;
  public readonly proxy: rds.DatabaseProxy;
  public readonly dbSecret: secretsmanager.ISecret;

  constructor(scope: Construct, id: string, props: DatabaseStackProps) {
    super(scope, id, props);
    const { config, vpc, auroraSecurityGroup, rdsProxySecurityGroup } = props;

    const parameterGroup = new rds.ParameterGroup(this, 'ClusterParamGroup', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: rds.AuroraPostgresEngineVersion.VER_15_4,
      }),
      description: `email-platform-${config.envName}`,
      parameters: {
        shared_preload_libraries: 'pg_stat_statements',
        // Log slow queries. More aggressive in non-prod for debugging.
        log_min_duration_statement: config.envName === 'prod' ? '1000' : '200',
        // Disable connection logging to reduce log volume (Proxy makes thousands of connections)
        log_connections: '0',
        log_disconnections: '0',
        // Required for aurora serverless idle pause
        'rds.force_ssl': '1',
      },
    });

    this.cluster = new rds.DatabaseCluster(this, 'Cluster', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({
        version: rds.AuroraPostgresEngineVersion.VER_15_4,
      }),
      clusterIdentifier: `email-platform-${config.envName}`,
      credentials: rds.Credentials.fromGeneratedSecret('postgres', {
        secretName: `email/db-master-${config.envName}`,
      }),
      serverlessV2MinCapacity: config.auroraMinAcu,
      serverlessV2MaxCapacity: config.auroraMaxAcu,
      writer: rds.ClusterInstance.serverlessV2('writer', {
        autoMinorVersionUpgrade: true,
      }),
      readers: config.envName === 'prod'
        ? [rds.ClusterInstance.serverlessV2('reader1', { scaleWithWriter: true })]
        : [],
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [auroraSecurityGroup],
      defaultDatabaseName: 'emailplatform',
      storageEncrypted: true,
      parameterGroup,
      backup: {
        retention: cdk.Duration.days(config.envName === 'prod' ? 35 : 7),
        preferredWindow: '03:00-04:00',
      },
      preferredMaintenanceWindow: 'mon:04:00-mon:05:00',
      deletionProtection: config.envName === 'prod',
      removalPolicy: config.envName === 'prod'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY,
      cloudwatchLogsExports: ['postgresql'],
      cloudwatchLogsRetention: cdk.aws_logs.RetentionDays.ONE_MONTH,
    });

    this.dbSecret = this.cluster.secret!;

    // RDS Proxy provides connection pooling for Lambda fan-out.
    // Lambdas connect to the proxy endpoint, not directly to Aurora.
    this.proxy = new rds.DatabaseProxy(this, 'Proxy', {
      proxyTarget: rds.ProxyTarget.fromCluster(this.cluster),
      secrets: [this.dbSecret],
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [rdsProxySecurityGroup],
      dbProxyName: `email-platform-${config.envName}`,
      iamAuth: true,
      requireTLS: true,
      idleClientTimeout: cdk.Duration.minutes(30),
      maxConnectionsPercent: 90,
      maxIdleConnectionsPercent: 50,
      debugLogging: config.envName !== 'prod',
    });

    new cdk.CfnOutput(this, 'ClusterEndpoint', {
      value: this.cluster.clusterEndpoint.hostname,
      exportName: `${this.stackName}-ClusterEndpoint`,
    });
    new cdk.CfnOutput(this, 'ProxyEndpoint', {
      value: this.proxy.endpoint,
      exportName: `${this.stackName}-ProxyEndpoint`,
    });
    new cdk.CfnOutput(this, 'DbSecretArn', {
      value: this.dbSecret.secretArn,
      exportName: `${this.stackName}-DbSecretArn`,
    });
  }
}
