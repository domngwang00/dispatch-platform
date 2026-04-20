import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { EnvironmentConfig } from '../config/types';
import * as path from 'path';

interface FargateStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
  readonly vpc: ec2.Vpc;
  readonly fargateSecurityGroup: ec2.SecurityGroup;
  readonly dbProxy: rds.DatabaseProxy;
  readonly dbSecret: secretsmanager.ISecret;
  readonly contentBucket: s3.Bucket;
}

export class FargateStack extends cdk.Stack {
  public readonly ecsCluster: ecs.Cluster;
  public readonly snapshotTaskDef: ecs.FargateTaskDefinition;
  public readonly snapshotTaskRole: iam.Role;

  constructor(scope: Construct, id: string, props: FargateStackProps) {
    super(scope, id, props);
    const { config, vpc, dbProxy, dbSecret, contentBucket } = props;

    this.ecsCluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `email-platform-${config.envName}`,
      vpc,
      containerInsights: true,
    });

    const taskLogGroup = new logs.LogGroup(this, 'SnapshotLogGroup', {
      logGroupName: `/email/${config.envName}/fargate-snapshot`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Execution role — used by ECS agent to pull image and push logs
    const executionRole = new iam.Role(this, 'SnapshotExecutionRole', {
      roleName: `email-snapshot-exec-${config.envName}`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy'),
      ],
    });

    // Task role — what the snapshot application can do at runtime
    this.snapshotTaskRole = new iam.Role(this, 'SnapshotTaskRole', {
      roleName: `email-snapshot-task-${config.envName}`,
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
    });

    // RDS Proxy IAM auth — connect as 'postgres' user
    this.snapshotTaskRole.addToPolicy(new iam.PolicyStatement({
      actions: ['rds-db:connect'],
      resources: [
        `arn:aws:rds-db:${this.region}:${this.account}:dbuser:${dbProxy.dbProxyArn.split(':')[6]}/postgres`,
      ],
    }));

    // Read DB credentials (also needed for initial connection setup)
    dbSecret.grantRead(this.snapshotTaskRole);

    // Write baked HTML to content bucket
    contentBucket.grantWrite(this.snapshotTaskRole);

    // Call StepFunctions SendTaskSuccess/Failure to signal workflow completion
    this.snapshotTaskRole.addToPolicy(new iam.PolicyStatement({
      actions: ['states:SendTaskSuccess', 'states:SendTaskFailure'],
      resources: ['*'], // Task token is opaque; resource must be *
    }));

    // Allow writing CloudWatch metrics
    this.snapshotTaskRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': 'DispatchPlatform' } },
    }));

    const snapshotImage = new ecr_assets.DockerImageAsset(this, 'SnapshotImage', {
      directory: path.join(__dirname, '../../fargate/snapshot'),
      platform: ecr_assets.Platform.LINUX_AMD64,
    });

    this.snapshotTaskDef = new ecs.FargateTaskDefinition(this, 'SnapshotTaskDef', {
      family: `email-snapshot-${config.envName}`,
      cpu: 1024,    // 1 vCPU
      memoryLimitMiB: 2048, // 2 GB — room for 1M-row materialisation
      taskRole: this.snapshotTaskRole,
      executionRole,
      runtimePlatform: {
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
      },
    });

    this.snapshotTaskDef.addContainer('snapshot', {
      image: ecs.ContainerImage.fromDockerImageAsset(snapshotImage),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'snapshot',
        logGroup: taskLogGroup,
      }),
      environment: {
        ENV_NAME: config.envName,
        DB_PROXY_ENDPOINT: dbProxy.endpoint,
        DB_NAME: 'emailplatform',
        CONTENT_BUCKET: contentBucket.bucketName,
        AWS_REGION: this.region,
      },
      secrets: {
        DB_SECRET: ecs.Secret.fromSecretsManager(dbSecret),
      },
      essential: true,
      // No port mappings — task runs to completion and exits
    });

    new cdk.CfnOutput(this, 'ClusterArn', {
      value: this.ecsCluster.clusterArn,
      exportName: `${this.stackName}-ClusterArn`,
    });
    new cdk.CfnOutput(this, 'SnapshotTaskDefArn', {
      value: this.snapshotTaskDef.taskDefinitionArn,
      exportName: `${this.stackName}-SnapshotTaskDefArn`,
    });
  }
}
