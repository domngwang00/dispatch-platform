/**
 * Enqueue Lambda — Step Functions task.
 *
 * Reads all PENDING recipients from recipients_snapshot for a campaign and
 * batches them into the SQS send queue (10 messages per SendMessageBatch call).
 *
 * Handles up to 1M rows using paginated queries (cursor-based on recipient_id).
 * Timeout set to 15 minutes in CDK.
 */
import type { Handler } from 'aws-lambda';
import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import { query } from '../shared/db';

const sqsClient = new SQSClient({});
const SEND_QUEUE_URL = process.env.SEND_QUEUE_URL!;
const PAGE_SIZE = 1000;
const SQS_BATCH_SIZE = 10;

interface EnqueueInput {
  campaign_id: number;
}

export const handler: Handler<EnqueueInput, { enqueued: number }> = async (event) => {
  const { campaign_id } = event;

  let lastRecipientId = 0;
  let totalEnqueued = 0;
  let page = 0;

  while (true) {
    const { rows } = await query<{ recipient_id: number }>(
      `SELECT recipient_id FROM recipients_snapshot
       WHERE campaign_id = $1
         AND status = 'PENDING'
         AND recipient_id > $2
       ORDER BY recipient_id ASC
       LIMIT $3`,
      [campaign_id, lastRecipientId, PAGE_SIZE],
    );

    if (rows.length === 0) break;

    // Batch into groups of SQS_BATCH_SIZE for SendMessageBatch
    for (let i = 0; i < rows.length; i += SQS_BATCH_SIZE) {
      const batch = rows.slice(i, i + SQS_BATCH_SIZE);
      const entries = batch.map((r) => ({
        Id: `${r.recipient_id}`,
        MessageBody: JSON.stringify({ campaign_id, recipient_id: r.recipient_id }),
      }));

      const result = await sqsClient.send(new SendMessageBatchCommand({
        QueueUrl: SEND_QUEUE_URL,
        Entries: entries,
      }));

      if (result.Failed && result.Failed.length > 0) {
        // Log failures but continue — SQS batch failures are typically transient
        console.error('SQS batch send partial failure', { campaign_id, failures: result.Failed });
        // Rethrow if the entire batch failed (no successes at all)
        if (!result.Successful || result.Successful.length === 0) {
          throw new Error(`SQS batch send failed: ${JSON.stringify(result.Failed)}`);
        }
      }

      totalEnqueued += (result.Successful ?? []).length;
    }

    lastRecipientId = rows[rows.length - 1].recipient_id;
    page++;

    if (rows.length < PAGE_SIZE) break; // Last page
  }

  console.info('Enqueue complete', { campaign_id, totalEnqueued, pages: page });
  return { enqueued: totalEnqueued };
};
