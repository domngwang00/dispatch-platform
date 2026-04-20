/**
 * Dispatch Worker — SQS consumer.
 *
 * Channel-agnostic: talks to a ChannelProvider interface. The SES
 * implementation lives under `lambdas/adapters/ses/`; this handler is the
 * reference dispatch loop and can be reused against any future channel
 * (SMS, push, outbound webhook) by swapping the provider import.
 *
 * Per message:
 *   1. Check per-job pause flag (SSM, 10s cache).
 *   2. Load the frozen delivery target from the materialised snapshot.
 *   3. Skip if the target was cancelled after materialisation.
 *   4. Idempotent INSERT into delivery_attempts (UNIQUE on job+target).
 *      Already-sent rows are acked and skipped.
 *   5. Render the payload artifact (cached per container per job).
 *   6. Hand off to ChannelProvider.send().
 *   7. Update delivery_attempts with provider_message_id and status=SENT.
 *   8. On error, classify: TRANSIENT → nack (SQS retries),
 *      TERMINAL → mark FAILED and ack, HALT → disable event-source mapping.
 *
 * Reserved concurrency is the throughput cap (set in CDK). It also bounds
 * concurrent RDS Proxy connections, preventing Aurora from being overrun.
 */
import type { SQSEvent, SQSBatchResponse } from 'aws-lambda';
import {
  LambdaClient,
  ListEventSourceMappingsCommand,
  UpdateEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

import { query } from '../shared/db';
import {
  ChannelProvider,
  DispatchErrorClass,
  OutboundMessage,
} from '../shared/channel-provider';
import { SesChannelProvider } from '../adapters/ses/provider';

const lambdaClient = new LambdaClient({});
const ssmClient = new SSMClient({});
const cwClient = new CloudWatchClient({});
const s3Client = new S3Client({});

const ENV_NAME = process.env.ENV_NAME!;
const CHANNEL_CONFIG_SET = process.env.CHANNEL_CONFIG_SET ?? process.env.MARKETING_CONFIG_SET!;
const PAUSED_JOBS_PARAM = process.env.PAUSED_JOBS_PARAM ?? process.env.PAUSED_CAMPAIGNS_PARAM!;
const MAIL_DOMAIN = process.env.MAIL_DOMAIN!;
const BOUNCE_DOMAIN = process.env.BOUNCE_DOMAIN!;
const OPT_OUT_BASE_URL = process.env.OPT_OUT_BASE_URL ?? process.env.UNSUB_BASE_URL!;
const WORKER_FUNCTION_NAME =
  process.env.WORKER_FUNCTION_NAME ?? process.env.SEND_WORKER_FUNCTION_NAME!;
const ESM_UUID_PARAM = process.env.ESM_UUID_PARAM!;
const CONTENT_BUCKET = process.env.CONTENT_BUCKET ?? '';

// ── Channel provider (single instance, reused across invocations) ─────────────
// To use a different channel, replace this instantiation.
const provider: ChannelProvider = new SesChannelProvider({
  fromAddress: `noreply@${MAIL_DOMAIN}`,
  bounceAddress: `bounce@${BOUNCE_DOMAIN}`,
  configurationSet: CHANNEL_CONFIG_SET,
});

// ── Paused-jobs cache (SSM, 10s TTL) ──────────────────────────────────────────

let pausedJobCache: Set<number> = new Set();
let pausedCacheExpiresAt = 0;

async function getPausedJobs(): Promise<Set<number>> {
  if (Date.now() < pausedCacheExpiresAt) return pausedJobCache;
  const { Parameter } = await ssmClient.send(
    new GetParameterCommand({ Name: PAUSED_JOBS_PARAM }),
  );
  const ids: number[] = JSON.parse(Parameter?.Value ?? '[]');
  pausedJobCache = new Set(ids);
  pausedCacheExpiresAt = Date.now() + 10_000;
  return pausedJobCache;
}

// ── Event-source mapping kill switch (provider HALT only) ─────────────────────

async function disableOwnEsm(): Promise<void> {
  const { Parameter } = await ssmClient.send(
    new GetParameterCommand({ Name: ESM_UUID_PARAM }),
  );
  const uuid = Parameter?.Value;

  if (!uuid || uuid === 'PENDING_DEPLOY') {
    const { EventSourceMappings } = await lambdaClient.send(
      new ListEventSourceMappingsCommand({ FunctionName: WORKER_FUNCTION_NAME }),
    );
    const sqsEsm = EventSourceMappings?.find((m) => m.EventSourceArn?.includes(':sqs:'));
    if (!sqsEsm?.UUID) throw new Error('Could not find SQS event source mapping');
    await lambdaClient.send(
      new UpdateEventSourceMappingCommand({ UUID: sqsEsm.UUID, Enabled: false }),
    );
    return;
  }

  await lambdaClient.send(
    new UpdateEventSourceMappingCommand({ UUID: uuid, Enabled: false }),
  );
}

async function putMetric(metricName: string, value = 1): Promise<void> {
  await cwClient
    .send(
      new PutMetricDataCommand({
        Namespace: 'DispatchPlatform',
        MetricData: [
          {
            MetricName: metricName,
            Value: value,
            Dimensions: [
              { Name: 'Environment', Value: ENV_NAME },
              { Name: 'Provider', Value: provider.name },
            ],
          },
        ],
      }),
    )
    .catch((e) => console.error('Failed to put metric', metricName, e));
}

// ── Message shape (wire format on SQS) ────────────────────────────────────────

interface DispatchMessage {
  /** Legacy field name — kept for backwards compatibility with the enqueuer. */
  campaign_id?: number;
  /** Preferred generic field. */
  job_id?: number;
  /** Legacy field name. */
  recipient_id?: number;
  /** Preferred generic field. */
  target_id?: number;
}

// ── Handler ───────────────────────────────────────────────────────────────────

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    const msg = JSON.parse(record.body) as DispatchMessage;
    const jobId = msg.job_id ?? msg.campaign_id;
    const targetId = msg.target_id ?? msg.recipient_id;
    if (jobId === undefined || targetId === undefined) {
      console.error('Malformed message — missing job_id/target_id', record.body);
      continue;
    }

    try {
      await processDispatch(jobId, targetId);
    } catch (e: unknown) {
      const errorClass = provider.classifyError(e);

      if (errorClass === DispatchErrorClass.HALT) {
        console.error('Provider HALT — disabling ESM and stopping batch', e);
        await putMetric('ProviderHalt');
        await disableOwnEsm().catch((de) => console.error('Failed to disable ESM', de));
        for (const remaining of event.Records) {
          batchItemFailures.push({ itemIdentifier: remaining.messageId });
        }
        return { batchItemFailures };
      }

      if (errorClass === DispatchErrorClass.TERMINAL) {
        await putMetric('TerminalProviderError');
        await query(
          `UPDATE send_log SET status = 'FAILED', failed_at = now()
           WHERE campaign_id = $1 AND recipient_id = $2 AND status = 'PENDING'`,
          [jobId, targetId],
        ).catch((dbErr) => console.error('Failed to mark attempt FAILED', dbErr));
        console.error('Terminal provider error — acking', { jobId, targetId }, e);
        continue;
      }

      console.warn('Transient provider error — nacking', { jobId, targetId }, e);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}

async function processDispatch(jobId: number, targetId: number): Promise<void> {
  // 1. Per-job pause check.
  const paused = await getPausedJobs();
  if (paused.has(jobId)) {
    throw Object.assign(new Error('Job paused'), { code: 'JOB_PAUSED_TRANSIENT' });
  }

  // 2. Load frozen target from the materialised snapshot.
  //    DB column names are retained for migration simplicity; they are treated
  //    as the generic delivery-target model in code.
  const { rows } = await query<{
    email: string;
    salutation: string | null;
    variant: string;
    unsub_token: string;
    status: string;
    content_s3_key: string;
    subject: string;
  }>(
    `SELECT
       rs.email, rs.salutation, rs.variant, rs.unsub_token, rs.status,
       c.baked_content_s3_key AS content_s3_key, c.subject
     FROM recipients_snapshot rs
     JOIN campaigns c ON c.id = rs.campaign_id
     WHERE rs.campaign_id = $1 AND rs.recipient_id = $2`,
    [jobId, targetId],
  );

  if (!rows[0]) return; // Target removed (e.g. cancel) — ack and skip.
  const target = rows[0];

  // 3. Cancelled after materialisation.
  if (target.status === 'CANCELLED') return;

  // 4. Idempotent claim of this (job, target).
  const { rows: inserted } = await query<{ id: number }>(
    `INSERT INTO send_log (campaign_id, recipient_id, status, provider, attempted_at)
     VALUES ($1, $2, 'PENDING', $3, now())
     ON CONFLICT (campaign_id, recipient_id) DO NOTHING
     RETURNING id`,
    [jobId, targetId, provider.name],
  );

  if (inserted.length === 0) {
    const { rows: existing } = await query<{ status: string; provider_message_id: string | null }>(
      `SELECT status, provider_message_id
         FROM send_log WHERE campaign_id = $1 AND recipient_id = $2`,
      [jobId, targetId],
    );
    const row = existing[0];
    if (!row) return;
    if (row.status === 'SENT' && row.provider_message_id) return; // Already sent.
    // PENDING with no provider message id → previous attempt died post-INSERT; proceed.
  }

  // 5. Build the channel-agnostic outbound message.
  const optOutUrl = `${OPT_OUT_BASE_URL}/${jobId}/${targetId}/${target.unsub_token}`;
  const optOutMailto = `mailto:optout@${MAIL_DOMAIN}?subject=optout-${target.unsub_token}`;

  const body = await loadRenderedPayload(jobId, target.content_s3_key, {
    salutation: target.salutation ?? '',
    optOutUrl,
  });

  const outbound: OutboundMessage = {
    jobId,
    targetId,
    address: target.email,
    payload: {
      subject: target.subject ?? `Message ${jobId}`,
      body,
    },
    headers: { optOutUrl, optOutMailto },
  };

  // 6. Hand to the channel provider.
  const { providerMessageId } = await provider.send(outbound);

  // 7. Record success.
  await query(
    `UPDATE send_log
       SET provider_message_id = $1, provider = $2, status = 'SENT', sent_at = now()
     WHERE campaign_id = $3 AND recipient_id = $4`,
    [providerMessageId, provider.name, jobId, targetId],
  );

  await putMetric('MessageSent');
}

// ── Rendered payload loader (cached per container per job) ────────────────────

const payloadCache = new Map<number, { template: string; expiresAt: number }>();

async function loadRenderedPayload(
  jobId: number,
  s3Key: string,
  vars: { salutation: string; optOutUrl: string },
): Promise<string> {
  const cached = payloadCache.get(jobId);
  if (cached && Date.now() < cached.expiresAt) {
    return interpolate(cached.template, vars);
  }

  const s3Resp = await s3Client.send(
    new GetObjectCommand({ Bucket: CONTENT_BUCKET, Key: s3Key }),
  );
  const template = await s3Resp.Body!.transformToString();

  payloadCache.set(jobId, { template, expiresAt: Date.now() + 15 * 60 * 1000 });
  return interpolate(template, vars);
}

function interpolate(template: string, vars: { salutation: string; optOutUrl: string }): string {
  return template
    .replace(/\{\{SALUTATION\}\}/g, vars.salutation)
    .replace(/\{\{UNSUB_URL\}\}/g, vars.optOutUrl)
    .replace(/\{\{OPT_OUT_URL\}\}/g, vars.optOutUrl);
}
