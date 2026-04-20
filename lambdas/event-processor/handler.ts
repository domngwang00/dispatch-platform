/**
 * Provider Callback Ingest — triggered by S3 PUT notifications from the
 * Firehose buffer that captures the channel provider's asynchronous events.
 *
 * This file is the SES adapter's callback processor. It parses SES-shaped
 * event records and maps them onto the generic delivery_attempts +
 * opt_out_registry (legacy DB names: send_log + suppression) tables. A future
 * channel adapter would ship its own callback processor alongside this one.
 *
 * Per event:
 *   - Permanent Bounce → opt-out entry (HARD_BOUNCE) + attempt status=BOUNCED
 *   - Complaint        → opt-out entry (COMPLAINT)   + attempt status=COMPLAINED
 *   - Delivery         → attempt delivered_at set
 *   - Others           → counted as a metric; raw file retained in S3 for replay
 *
 * Idempotent: INSERT ... ON CONFLICT DO NOTHING on the opt-out registry.
 */
import type { S3Event } from 'aws-lambda';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { createGunzip } from 'zlib';
import { Readable } from 'stream';
import { query } from '../shared/db';

const s3Client = new S3Client({});
const cwClient = new CloudWatchClient({});
const ENV_NAME = process.env.ENV_NAME!;

// ── SES event types (subset we care about) ─────────────────────────────────────

interface SesEventRecord {
  eventType: 'Bounce' | 'Complaint' | 'Delivery' | 'Send' | 'Reject'
    | 'Open' | 'Click' | 'RenderingFailure' | 'DeliveryDelay' | 'Subscription';
  mail: {
    messageId: string;
    timestamp: string;
    destination: string[];
    tags?: Record<string, string[]>;
  };
  bounce?: {
    bounceType: 'Permanent' | 'Transient' | 'Undetermined';
    bounceSubType: string;
    bouncedRecipients: Array<{ emailAddress: string; status?: string }>;
    timestamp: string;
  };
  complaint?: {
    complainedRecipients: Array<{ emailAddress: string }>;
    complaintFeedbackType?: string;
    timestamp: string;
  };
  delivery?: {
    recipients: string[];
    timestamp: string;
  };
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function readGzippedNdjson(bucket: string, key: string): Promise<SesEventRecord[]> {
  const { Body } = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!Body) return [];

  const gunzip = createGunzip();
  (Body as Readable).pipe(gunzip);
  const raw = await streamToBuffer(gunzip);

  return raw
    .toString('utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as SesEventRecord;
      } catch {
        console.warn('Skipping malformed event line', line.slice(0, 200));
        return null;
      }
    })
    .filter((e): e is SesEventRecord => e !== null);
}

async function handleBounce(event: SesEventRecord): Promise<void> {
  const bounce = event.bounce!;
  if (bounce.bounceType !== 'Permanent') {
    // Transient bounces: capture for future soft-bounce promotion (v2). Skip suppression.
    await putMetric('TransientBounce');
    return;
  }

  const providerMessageId = event.mail.messageId;

  for (const recipient of bounce.bouncedRecipients) {
    const email = recipient.emailAddress.toLowerCase();

    await query(
      `INSERT INTO suppression (email, reason, created_at)
       VALUES ($1, 'HARD_BOUNCE', now())
       ON CONFLICT (email) DO NOTHING`,
      [email],
    );

    await query(
      `UPDATE send_log SET status = 'BOUNCED', bounced_at = $1
       WHERE provider_message_id = $2 AND status IN ('SENT', 'PENDING')`,
      [bounce.timestamp, providerMessageId],
    );
  }

  await putMetric('HardBounce', bounce.bouncedRecipients.length);
}

async function handleComplaint(event: SesEventRecord): Promise<void> {
  const complaint = event.complaint!;
  const providerMessageId = event.mail.messageId;

  for (const recipient of complaint.complainedRecipients) {
    const email = recipient.emailAddress.toLowerCase();

    await query(
      `INSERT INTO suppression (email, reason, created_at)
       VALUES ($1, 'COMPLAINT', now())
       ON CONFLICT (email) DO NOTHING`,
      [email],
    );
  }

  await query(
    `UPDATE send_log SET status = 'COMPLAINED', complained_at = $1
     WHERE provider_message_id = $2 AND status IN ('SENT', 'PENDING')`,
    [complaint.timestamp, providerMessageId],
  );

  await putMetric('Complaint', complaint.complainedRecipients.length);
}

async function handleDelivery(event: SesEventRecord): Promise<void> {
  const providerMessageId = event.mail.messageId;
  const delivery = event.delivery!;

  await query(
    `UPDATE send_log SET delivered_at = $1
     WHERE provider_message_id = $2 AND status = 'SENT'`,
    [delivery.timestamp, providerMessageId],
  );
}

async function putMetric(name: string, value = 1): Promise<void> {
  await cwClient.send(new PutMetricDataCommand({
    Namespace: 'DispatchPlatform',
    MetricData: [
      {
        MetricName: name,
        Value: value,
        Dimensions: [{ Name: 'Environment', Value: ENV_NAME }],
      },
    ],
  })).catch((e) => console.error('Failed to put metric', name, e));
}

export async function handler(event: S3Event): Promise<void> {
  for (const s3Record of event.Records) {
    const bucket = s3Record.s3.bucket.name;
    const key = decodeURIComponent(s3Record.s3.object.key.replace(/\+/g, ' '));

    console.info('Processing Firehose object', { bucket, key });

    let events: SesEventRecord[];
    try {
      events = await readGzippedNdjson(bucket, key);
    } catch (e) {
      console.error('Failed to read/decompress event file', { bucket, key }, e);
      // Rethrow to trigger Lambda retry — the S3 object should be accessible
      throw e;
    }

    for (const sesEvent of events) {
      try {
        switch (sesEvent.eventType) {
          case 'Bounce':    await handleBounce(sesEvent); break;
          case 'Complaint': await handleComplaint(sesEvent); break;
          case 'Delivery':  await handleDelivery(sesEvent); break;
          default:
            // Capture event type count for monitoring; no DB action needed in v1
            await putMetric(`SesEvent_${sesEvent.eventType}`);
        }
      } catch (e) {
        // Log and continue — one bad event should not block processing the rest.
        // The raw event file remains in S3 for manual replay.
        console.error('Error processing individual SES event', {
          eventType: sesEvent.eventType,
          messageId: sesEvent.mail.messageId,
        }, e);
      }
    }
  }
}
