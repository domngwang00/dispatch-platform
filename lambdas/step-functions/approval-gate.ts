/**
 * Approval Gate Lambda — Step Functions waitForTaskToken task.
 *
 * Stores the task token in campaigns.approval_token so the Approve API endpoint
 * can call sfn:SendTaskSuccess to resume the workflow.
 * This Lambda returns immediately; Step Functions waits for SendTaskSuccess.
 */
import type { Handler } from 'aws-lambda';
import { query } from '../shared/db';

interface ApprovalGateInput {
  campaign_id: number;
  task_token: string;
}

export const handler: Handler<ApprovalGateInput, void> = async (event) => {
  const { campaign_id, task_token } = event;

  await query(
    `UPDATE campaigns SET approval_token = $1 WHERE id = $2`,
    [task_token, campaign_id],
  );

  // Step Functions waits here until /campaigns/{id}/approve calls SendTaskSuccess.
  // This Lambda returns immediately; the execution stays in WaitForApproval state.
  console.info('Approval token stored', { campaign_id });
};
