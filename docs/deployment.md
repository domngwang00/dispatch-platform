# Deployment

The platform deploys as a set of AWS CDK stacks. There is one CDK app with three deployable environments (`dev`, `staging`, `prod`) parameterised by CDK context.

## Prerequisites

- Node.js 20
- An AWS account with administrative credentials configured locally (`aws configure` or SSO)
- AWS CDK v2 (`npm install -g aws-cdk`)
- A registered DNS domain you control (for the reference SES channel)

## Required AWS services

The stack provisions or uses the following:

| Service | Purpose |
|---|---|
| VPC, subnets, security groups | Network isolation for Aurora + Fargate |
| Aurora Serverless v2 (Postgres) + RDS Proxy | Source-of-truth database |
| Amazon S3 | Payload artifact store, raw event archive, Firehose buffer |
| AWS Secrets Manager | HMAC opt-out salt, provider credentials |
| AWS SSM Parameter Store | Paused-job list, event-source-mapping UUID |
| Amazon SQS | Standard queue + DLQ for dispatch work |
| AWS Lambda | Dispatch API, dispatch worker, callback ingest, opt-out, admin, Step Functions helpers |
| AWS Fargate | Audience + payload materialisation task |
| AWS Step Functions (Standard) | Orchestration, approval gate |
| Amazon Kinesis Data Firehose | Provider callback buffering to S3 |
| Amazon API Gateway (HTTP API) | Dispatch API, opt-out endpoint |
| Amazon CloudWatch | Metrics, logs, alarms, dashboards |
| Amazon SES (reference channel) | Email delivery: configuration sets, identities, DKIM |

## Per-environment configuration

Each environment is a block in `lib/config/environment.ts`:

- AWS account id and region
- Domain names (root, mail sending domain, custom MAIL FROM, opt-out endpoint)
- SES configuration-set names (e.g. `bulk`, `priority`)
- Throughput parameters (worker reserved concurrency, SQS batch size, visibility timeout)
- Alarm thresholds (bounce rate, complaint rate)

No business-specific values are hard-coded; environment blocks are the only place configuration lives.

## Deploy

```bash
# install
npm install

# type-check (CDK synth runs this implicitly)
npm run build

# deploy to a given environment (dev | staging | prod)
npm run deploy:dev
# or
cdk deploy --all --context env=staging
```

The stacks deploy in a fixed order enforced by cross-stack dependencies (networking → storage → secrets → messaging → database/SES → compute/Fargate → Step Functions → API → observability). `cdk deploy --all` honours this order.

## Database migrations

SQL migrations live under `migrations/` and are applied forward-only. Apply them using any standard Postgres migration tool (e.g. `psql` via a bastion host, or a one-off Fargate task) against the RDS Proxy endpoint. Migrations are idempotent.

```
migrations/
  001_initial_schema.sql
  002_add_send_log_columns.sql
  003_generalise_provider_columns.sql
```

## Manual steps (SES reference channel)

Amazon SES has setup that cannot be fully automated by CDK and requires human action:

1. **Verify the sending domain.** CDK provisions the `EmailIdentity` and DKIM records; add the emitted CNAME records to DNS.
2. **Verify the custom MAIL FROM subdomain.** Add the MX and TXT records emitted by the `SesStack`.
3. **Request production access.** New SES accounts are in the sandbox (200 messages/day, verified recipients only). Open a support case to move to production and request a sending quota appropriate to your workload.
4. **Publish DMARC.** Start with `p=quarantine` and a mailbox for aggregate reports; move to `p=reject` after a clean reporting window.
5. **Dedicated IP pool (optional but recommended at volume).** Request and assign a dedicated IP pool to the bulk configuration set for reputation isolation.

## Post-deploy verification

1. Create a dispatch job via the API (`POST /campaigns`) and confirm `audit_log` records the transition.
2. Trigger a snapshot and confirm the Fargate task materialises rows into `recipients_snapshot` and writes the payload artifact to the content bucket.
3. Send a preview to a verified address.
4. Approve and send a small job (e.g. 10 targets) to verified addresses.
5. Confirm `send_log` rows show `status = 'SENT'` with populated `provider_message_id`, and that `delivered_at` is set after the callback pipeline runs.
6. Verify the opt-out flow end-to-end: click the one-click header in a delivered message and confirm a `suppression` row is written.

## Channel extension

The reference channel is SES. To add a second channel:

1. Create `lambdas/adapters/<channel>/provider.ts` implementing `ChannelProvider`.
2. If the channel has asynchronous callbacks, add a channel-specific ingest Lambda (modeled on `lambdas/event-processor/`, which is currently the SES ingest).
3. Route the preview-send path ([lambdas/step-functions/test-send.ts](../lambdas/step-functions/test-send.ts)) through the `ChannelProvider` interface — it currently calls SES directly.
4. Swap the provider instantiation in the dispatch worker, or route by channel in a thin factory if multiple channels coexist.
5. Add a channel-specific CDK stack (or extend `SesStack`) for any provider infrastructure: identities, DNS, buffering, event destinations.

No changes are required to Step Functions, SQS, Aurora, the dispatch API, or the opt-out endpoint.
