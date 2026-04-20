/**
 * Check Schedule Lambda — Step Functions task.
 *
 * Checks whether the campaign has a scheduled_at in the future.
 * If yes, transitions to SCHEDULED and returns { should_wait: true, scheduled_at }.
 * If no, returns { should_wait: false }.
 * Step Functions uses a Wait state to pause until scheduled_at when should_wait=true.
 */
import type { Handler } from 'aws-lambda';
import { query, withTransaction } from '../shared/db';
import { isValidTransition } from '../campaign-api/transitions';

interface CheckScheduleInput {
  campaign_id: number;
}

interface CheckScheduleOutput {
  should_wait: boolean;
  scheduled_at: string | null;
}

export const handler: Handler<CheckScheduleInput, CheckScheduleOutput> = async (event) => {
  const { campaign_id } = event;

  const { rows } = await query<{ state: string; scheduled_at: string | null }>(
    'SELECT state, scheduled_at FROM campaigns WHERE id = $1',
    [campaign_id],
  );

  const campaign = rows[0];
  if (!campaign) throw new Error(`Campaign ${campaign_id} not found`);

  if (!campaign.scheduled_at) {
    return { should_wait: false, scheduled_at: null };
  }

  const scheduledAt = new Date(campaign.scheduled_at);
  const now = new Date();

  if (scheduledAt <= now) {
    // Scheduled time is in the past — proceed immediately
    return { should_wait: false, scheduled_at: null };
  }

  // Transition to SCHEDULED state
  if (isValidTransition(campaign.state as 'APPROVED', 'SCHEDULED')) {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE campaigns SET state = 'SCHEDULED' WHERE id = $1 AND state = 'APPROVED' RETURNING id`,
        [campaign_id],
      );
      await client.query(
        `INSERT INTO audit_log (campaign_id, actor, action, from_state, to_state, metadata)
         VALUES ($1, 'step-functions', 'TRANSITION:APPROVED->SCHEDULED', 'APPROVED', 'SCHEDULED', $2)`,
        [campaign_id, JSON.stringify({ scheduled_at: campaign.scheduled_at })],
      );
    });
  }

  return {
    should_wait: true,
    // Step Functions Wait state requires ISO 8601 timestamp
    scheduled_at: scheduledAt.toISOString(),
  };
};
