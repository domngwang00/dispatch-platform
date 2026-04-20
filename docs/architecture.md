# Architecture

Dispatch Platform is an event-driven notification dispatch platform. This document covers system layout, orchestration flow, the dispatch lifecycle, the idempotency model, the provider-callback ingest pipeline, and the channel-adapter concept.

## System overview

The platform is split into three layers:

```
┌─────────────────────────────────────────────────────┐
│  Control plane                                      │
│  - Dispatch API (REST, state-machine enforcement)   │
│  - Step Functions orchestration                     │
│  - Audit log                                        │
│  - Opt-out registry + signed-token endpoint         │
├─────────────────────────────────────────────────────┤
│  Data plane                                         │
│  - Audience + payload materialisation (Fargate)     │
│  - Payload artifact store (S3, content-hashed)      │
│  - Dispatch queue + worker (SQS + Lambda)           │
│  - Provider-callback ingest (Firehose → S3 → λ)     │
├─────────────────────────────────────────────────────┤
│  Channel adapters (one module per channel)          │
│  - adapters/ses — reference implementation          │
└─────────────────────────────────────────────────────┘
```

The control plane handles intent (what to send, to whom, when, approved by whom). The data plane handles execution (materialise audience, enqueue, dispatch, ingest callbacks). Channel adapters handle the provider-specific wire protocol.

Aurora Serverless v2 (Postgres) behind RDS Proxy is the single source of truth. S3 holds immutable payload artifacts and the raw event archive. SSM Parameter Store holds small, frequently-read operational flags (paused-job list, event-source-mapping UUID). Secrets Manager holds the HMAC salt and provider credentials where applicable.

No secondary datastore. No in-memory cache outside Lambda module scope.

## Orchestration flow

Each dispatch job is a Step Functions Standard execution. Standard (not Express) is chosen for full execution history — required for audit — and for native `.waitForTaskToken` support on the approval gate.

```
┌──────────────────────────────────────────────────────────────┐
│ Materialise        → Fargate task: frozen target set + S3    │
│                      payload artifact (content-hashed)       │
│ Preview send       → Lambda: deliver to preview targets      │
│                      (currently calls SES directly — see     │
│                      "Honest scope" in channel-adapter notes)│
│ Await approval     → .waitForTaskToken; resumed by API call  │
│ Enqueue            → Lambda: fan out messages to SQS         │
│ Await completion   → Wait state; metrics-driven exit         │
└──────────────────────────────────────────────────────────────┘
```

The execution ARN is stored on the job row. The approval task token is stored on the job row too — the two-person-rule API endpoint reads it and calls `SendTaskSuccess`. Per-job pause, resume, and cancel are all API operations; they do not interrupt the running execution (which is mostly waiting anyway).

## Dispatch lifecycle

```
DRAFT
  → CONTENT_READY
  → AUDIENCE_READY
  → SNAPSHOTTING        (audience + payload materialisation running)
  → SNAPSHOT_COMPLETE
  → PREVIEWING          (preview sent)
  → PREVIEW_SENT
  → APPROVED            (two-person rule: approver ≠ creator)
  → SCHEDULED
  → SENDING
  → COMPLETE

Side states (reachable from any non-terminal state):
  PAUSED, CANCELLED, FAILED
```

The API enforces the transition matrix; any transition not in the matrix returns `409`. Every transition writes one `audit_log` row with the actor, from/to states, idempotency key, and request metadata.

## Idempotency model

Idempotency lives in the database, not the queue.

`delivery_attempts` (physical table: `send_log`) has a unique constraint on `(campaign_id, recipient_id)` — the (job, target) pair. The dispatch worker's first action is:

```sql
INSERT INTO send_log (campaign_id, recipient_id, status, provider, attempted_at)
VALUES ($1, $2, 'PENDING', $3, now())
ON CONFLICT (campaign_id, recipient_id) DO NOTHING
RETURNING id;
```

- **No row returned** → the pair is already claimed. Read the existing row; if `status = 'SENT'` with a provider message id, ack and skip. Otherwise treat as an in-flight retry.
- **Row returned** → call the channel provider, then UPDATE with the returned `provider_message_id` and `status = 'SENT'`.

The provider message id is separately unique-indexed per provider, so callback rows can be joined back by `(provider, provider_message_id)` even across redeliveries.

There is one acknowledged edge: if the provider call succeeds but the worker dies before the UPDATE, the next retry sees a `PENDING` row with no message id and re-sends. Duplicates from this window are rare and documented.

SQS standard (not FIFO) is used because the database unique constraint provides idempotency; FIFO would add cost and cut throughput without buying anything.

## Dispatch pipeline

```
Step Functions ──► SQS standard queue ──► Dispatch Worker (Lambda)
                                              │
                                              ├─ per-job pause check (SSM, 10s cache)
                                              ├─ target lookup (Aurora)
                                              ├─ idempotent claim (send_log)
                                              ├─ payload render (S3, cached in module scope)
                                              └─ ChannelProvider.send()
```

The dispatch worker is channel-agnostic. It depends only on `ChannelProvider`. Reserved concurrency on the worker Lambda is the throughput cap — the real backpressure — and also bounds concurrent RDS Proxy connections.

Errors are classified through `ChannelProvider.classifyError()` into three generic categories:

| Class | Worker action |
|---|---|
| `TRANSIENT` | Do not ack; SQS visibility timeout causes retry |
| `TERMINAL`  | Mark attempt `FAILED`, ack, emit metric |
| `HALT`      | Disable the worker's SQS event-source mapping; page on-call |

The SES adapter's [classifier](../lambdas/adapters/ses/classifier.ts) is the only code that reads SES-specific error names.

## Pause, resume, cancel, halt

Two layers:

- **Per-job pause** — adding the job id to a JSON list in SSM Parameter Store. The worker caches the list for 10 seconds. A paused message is nack'd and returns to the queue after its visibility timeout. Cheap, fast, normal-ops.
- **Global halt** — an admin endpoint calls `UpdateEventSourceMapping(Enabled=false)` on the worker's SQS trigger. In-flight batches finish (≤10 messages each), no new batches start. Real backpressure, for emergencies.

Cancel = pause + mark remaining target rows `CANCELLED` for the job. The worker checks target status on dequeue and skips cancelled rows.

## Provider-callback ingest pipeline

Every channel provider that produces asynchronous delivery events (bounce, complaint, delivery-receipt, webhook-style callbacks) writes into the same ingest pipeline:

```
Provider events ──► Firehose ──► S3 (partitioned, GZIP NDJSON)
                                  │
                                  └─► S3 PUT → Ingest Lambda
                                              │
                                              ├─► opt-out registry (hard-fail / complaint)
                                              ├─► delivery_attempts (status updates)
                                              └─► CloudWatch metrics
```

Firehose → S3 before Lambda is chosen over direct SNS → Lambda for two reasons: the raw event stream is archived in S3 (replayable on demand) and batched Lambda invocations are cheaper at volume.

The [event-processor Lambda](../lambdas/event-processor/handler.ts) is currently SES-specific — it parses SES-shaped event records. A second channel would ship its own ingest Lambda alongside; the generic concept is "parse provider events, update the generic tables".

## Opt-out model

Opt-out is a signed-token flow, channel-agnostic at the token layer:

- Token = `base64url(HMAC-SHA256(salt, "{job_id}|{target_id}"))`.
- Salt stored in Secrets Manager, cached in Lambda module scope.
- HMAC verification (constant-time) always runs before any DB write.

The SES adapter adds this token to the RFC 8058 `List-Unsubscribe` and `List-Unsubscribe-Post` headers. The opt-out endpoint:

- `POST /u/{jobId}/{targetId}/{token}` — one-click. Writes to the opt-out registry, returns 200 regardless of whether the email was already suppressed (no information leak).
- `GET /u/{jobId}/{targetId}/{token}` — human landing page with a confirm button for clients that do not implement one-click.

## Channel adapter concept

A `ChannelProvider` is a small TypeScript interface:

```ts
interface ChannelProvider {
  readonly name: string;
  send(message: OutboundMessage): Promise<SendResult>;
  classifyError(error: unknown): DispatchErrorClass;
}
```

The dispatch worker imports its provider directly. Swapping providers is a code change, not a config change — by design. No plugin registry, no dynamic loading.

Everything channel-specific lives in the adapter module:

- Wire-format construction (for SES: MIME `multipart/alternative`, RFC 8058 headers).
- Provider error classification.
- Provider-callback ingest (a separate Lambda per adapter).

The reference adapter is [lambdas/adapters/ses](../lambdas/adapters/ses). On the production send path the worker, the orchestration layer, and the API do not reference SES types.

**Honest scope.** The abstraction is scoped to the hot path:

- The **preview-send Lambda** ([lambdas/step-functions/test-send.ts](../lambdas/step-functions/test-send.ts)) still calls SES directly. It was left untouched in the most recent refactor to keep changes minimal. Routing it through `ChannelProvider` is a small, mechanical change.
- The **provider-callback ingest** ([lambdas/event-processor/handler.ts](../lambdas/event-processor/handler.ts)) parses SES-shaped event records. A second channel would ship its own ingest Lambda.
- Channel-specific **infrastructure** (SES domain identities, configuration sets, Firehose subscription to SES events) lives in channel-specific CDK stacks by design.

Adding a second channel is a new adapter module, a new ingest Lambda, and routing the preview-send through the interface — not a rewrite of the core.

## Data model (current column names)

Physical names are preserved from the original schema; the conceptual model is below.

| Concept | Physical table / column |
|---|---|
| Dispatch job | `campaigns` |
| Delivery target (frozen snapshot) | `recipients_snapshot` |
| Delivery attempt | `send_log` |
| Opt-out registry | `suppression` |
| Audit log | `audit_log` |
| Provider id on an attempt | `send_log.provider` |
| Provider message id | `send_log.provider_message_id` |

Renaming physical tables would be invasive without changing behaviour; the column-level generalisation (provider + provider_message_id) is the only rename migration applied. See [migrations/003_generalise_provider_columns.sql](../migrations/003_generalise_provider_columns.sql).

## What is intentionally out of scope

- Engagement tracking beyond raw event capture (opens, clicks).
- Multi-variant / A/B testing (data model supports it; orchestration does not).
- Soft-fail promotion policy (events are captured; policy deferred).
- Multi-tenancy (the model is single-tenant; the cleanest extension is a `tenant_id` on `campaigns` and `suppression`).
