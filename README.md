# Dispatch Platform

An event-driven notification dispatch platform on AWS. Approval-gated, auditable, idempotent bulk delivery with per-job and global backpressure controls. Audiences and payloads are materialised and content-hashed at approval time for deterministic, replay-safe execution. Channel delivery is pluggable via a small `ChannelProvider` interface; the reference implementation targets Amazon SES (with DKIM, DMARC, RFC 8058 one-click opt-out, and separate reputation pools for bulk vs priority traffic).

## Key features

- **Channel abstraction at the hot path** - `ChannelProvider` interface; the production dispatch worker depends only on this interface. SES is the reference adapter. (See *Honest limits* below.)
- **Approval-gated orchestration** - AWS Step Functions Standard with `.waitForTaskToken` for human approval between preview and send.
- **Deterministic snapshots** - audience and rendered payload materialised to Aurora + S3 (content-hashed) at approval time.
- **Idempotent dispatch** - per (job, target) uniqueness enforced in the database; retries are safe.
- **Layered backpressure** - per-job pause flag via SSM + 10s cache; global halt by toggling the SQS event-source mapping.
- **Raw event archive** - provider callbacks land via Firehose → S3 → Lambda, giving a replayable audit log of every delivery event.
- **Two-person rule** - approver must differ from creator; enforced server-side.
- **Audit log** - every state transition and admin action is appended to an immutable log.

## Architecture overview

```
Client ──► Dispatch API ──► Step Functions (Standard)
                                │
                                ├─► Materialise audience + payload (Fargate) ──► Aurora + S3
                                ├─► Preview send (Lambda) ──► SES (direct; see Honest limits)
                                ├─► [waitForTaskToken: human approval]
                                └─► Enqueue ──► SQS ──► Dispatch Worker (Lambda) ──► ChannelProvider
                                                                                          │
                                                Provider callbacks ──► Firehose ──► S3 ──► Ingest Lambda
                                                                                          │
                                                                                          ├─► opt-out registry
                                                                                          ├─► delivery_attempts
                                                                                          └─► metrics

Opt-out: API Gateway ──► Lambda ──► opt-out registry (HMAC-verified signed token)
```

- **Control plane** - Dispatch API, Step Functions state machine, audit log, opt-out registry.
- **Data plane** - audience materialisation (Fargate), payload artifact store (S3, content-hashed), dispatch queue + worker (SQS + Lambda), provider-callback ingest (Firehose → S3 → Lambda).
- **Channel adapters** - one module per delivery channel. The SES adapter under [lambdas/adapters/ses](lambdas/adapters/ses) is the reference implementation.

See [docs/architecture.md](docs/architecture.md) for the full design.

## Tech stack

- **Language:** TypeScript on Node.js 20 (Lambdas and Fargate task)
- **Infrastructure:** AWS CDK (TypeScript)
- **Compute:** AWS Lambda (API, dispatch worker, callback ingest, opt-out), AWS Fargate (audience materialisation)
- **Orchestration:** AWS Step Functions (Standard)
- **Data:** Aurora Serverless v2 (Postgres) behind RDS Proxy; Amazon S3 (payload artifacts, raw event archive); AWS Secrets Manager; AWS SSM Parameter Store
- **Messaging:** Amazon SQS (standard queue + DLQ)
- **Event ingest:** Amazon Kinesis Data Firehose → S3 → Lambda
- **Reference channel:** Amazon SES (DKIM 2048-bit, custom MAIL FROM for SPF alignment, DMARC, RFC 8058 one-click opt-out)
- **Observability:** Amazon CloudWatch metrics, structured logs, Step Functions execution history

## Why this design

- **SQS standard + reserved Lambda concurrency as the throttle.** The concurrency cap is the real backpressure - no token buckets, no external rate limiter. It also bounds RDS Proxy connections, so Aurora cannot be overrun by a fan-out spike.
- **Idempotency via a DB unique constraint.** `INSERT ... ON CONFLICT DO NOTHING RETURNING id` atomically claims a (job, target) pair. SQS can retry without risk; FIFO queues buy nothing here and cost throughput.
- **Snapshot at approval.** The approved audience and rendered payload are immutable and content-hashed. What ships is exactly what was approved, and a paused send can resume without re-evaluating audience rules against a moving source of truth.
- **Step Functions Standard over Express.** Full execution history is required for audit and compliance; `.waitForTaskToken` models the human approval gate natively.
- **Firehose → S3 → Lambda over direct SNS → Lambda.** Provider events land in a replayable S3 archive before any DB write, and batched invocations are cheaper at volume.
- **Layered pause model.** Per-job pause is a small flag in SSM with a 10-second cache - cheap, fast, normal-ops. Global halt toggles the worker's SQS event-source mapping - real backpressure, for emergencies.
- **One datastore.** No DynamoDB, no Redis. Postgres is the single source of truth; a second store would be complexity without a payoff at this volume.

## SES is the reference channel

SES is implemented end-to-end so the abstraction is exercised rather than theoretical: DKIM, SPF-aligned MAIL FROM, DMARC, RFC 8058 one-click opt-out, separate configuration sets for bulk and priority pools, and full error-classification coverage. Everything SES-specific on the production send path lives under [lambdas/adapters/ses](lambdas/adapters/ses); the production dispatch worker talks only to the `ChannelProvider` interface.

### Honest limits of the current abstraction

The channel seam is clean where it matters most (the main dispatch loop). It is not yet total:

- The **preview-send Lambda** ([lambdas/step-functions/test-send.ts](lambdas/step-functions/test-send.ts)) still calls SES directly. It was left untouched to keep this refactor small; routing it through `ChannelProvider` is straightforward.
- The **provider-callback ingest** ([lambdas/event-processor/handler.ts](lambdas/event-processor/handler.ts)) parses SES-shaped event records directly. A second channel would ship its own ingest Lambda alongside this one.
- **Infrastructure** (the SES CDK stack, DKIM/DMARC DNS setup, configuration sets) is SES-specific by nature. Channel-specific infra is expected to live in channel-specific stacks.

In short: adding a second channel is *most* of a new adapter module plus a small fix-up of the preview-send path - not a full rewrite of the core.

## Repository layout

```
bin/               CDK app entrypoint
lib/
  stacks/          One CDK stack per concern (networking, database, storage,
                   secrets, SES domain setup, messaging, compute, Fargate,
                   Step Functions, API, observability)
  config/          Per-environment configuration
lambdas/
  campaign-api/    Dispatch-job REST API + state-transition enforcement
  send-worker/     Channel-agnostic dispatch worker (the SQS consumer)
  event-processor/ SES adapter's provider-callback ingest
  unsubscribe/     Signed-token opt-out endpoint
  admin/           Global halt / resume-all endpoints
  step-functions/  Lambda-invoked orchestration helpers
  shared/
    channel-provider.ts   ChannelProvider interface + DispatchErrorClass
    db.ts                 RDS Proxy connection helper
    unsubscribe-token.ts  HMAC-SHA256 signed-token helpers
  adapters/
    ses/                  Reference channel implementation (SES)
      provider.ts         ChannelProvider implementation
      classifier.ts       SES error → DispatchErrorClass mapping
fargate/
  snapshot/        Audience + payload materialisation task
migrations/        Forward-only SQL migrations
docs/              Public architecture and deployment docs
```

## Deployment

See [docs/deployment.md](docs/deployment.md).

## Status

Reference/portfolio project. Not affiliated with any specific business domain.
