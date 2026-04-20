/**
 * State Updater Lambda — invoked by Step Functions to transition campaign state.
 * Validates the transition, updates the DB, and writes audit_log.
 */
import type { Handler } from 'aws-lambda';
import { query, withTransaction } from '../shared/db';
import { CampaignState, isValidTransition } from '../campaign-api/transitions';

interface StateUpdateInput {
  campaign_id: number;
  to_state: CampaignState;
  actor?: string;
  error?: unknown;
}

export const handler: Handler<StateUpdateInput, void> = async (event) => {
  const { campaign_id, to_state, actor = 'step-functions', error } = event;

  const { rows } = await query<{ state: CampaignState }>(
    'SELECT state FROM campaigns WHERE id = $1',
    [campaign_id],
  );

  const campaign = rows[0];
  if (!campaign) {
    throw new Error(`Campaign ${campaign_id} not found`);
  }

  const from_state = campaign.state;

  if (!isValidTransition(from_state, to_state)) {
    throw new Error(`Invalid transition ${from_state} → ${to_state} for campaign ${campaign_id}`);
  }

  const extraFields: string[] = [];
  const extraValues: unknown[] = [];
  let paramIdx = 4; // $1=state, $2=id, $3=from_state, then extras start

  if (to_state === 'SNAPSHOT_COMPLETE') {
    extraFields.push(`snapshot_completed_at = $${paramIdx++}`);
    extraValues.push(new Date().toISOString());
  } else if (to_state === 'SENDING') {
    extraFields.push(`send_started_at = COALESCE(send_started_at, $${paramIdx++})`);
    extraValues.push(new Date().toISOString());
  } else if (to_state === 'COMPLETE') {
    extraFields.push(`send_completed_at = $${paramIdx++}`);
    extraValues.push(new Date().toISOString());
  }

  const setClause = extraFields.length
    ? `, ${extraFields.join(', ')}`
    : '';

  await withTransaction(async (client) => {
    const result = await client.query(
      `UPDATE campaigns SET state = $1 ${setClause}
       WHERE id = $2 AND state = $3
       RETURNING id`,
      [to_state, campaign_id, from_state, ...extraValues],
    );

    if (result.rowCount === 0) {
      throw new Error(`Concurrent state change on campaign ${campaign_id}; expected ${from_state}`);
    }

    await client.query(
      `INSERT INTO audit_log (campaign_id, actor, action, from_state, to_state, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        campaign_id,
        actor,
        `TRANSITION:${from_state}->${to_state}`,
        from_state,
        to_state,
        JSON.stringify({ source: 'step-functions', error: error ?? null }),
      ],
    );
  });
};
