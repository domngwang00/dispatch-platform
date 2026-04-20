/**
 * State transition matrix and validation.
 * Matches api-contract.md exactly. Any state not in the allowed set returns false.
 */

export type CampaignState =
  | 'DRAFT'
  | 'CONTENT_READY'
  | 'AUDIENCE_READY'
  | 'SNAPSHOTTING'
  | 'SNAPSHOT_COMPLETE'
  | 'TESTING'
  | 'TEST_SENT'
  | 'APPROVED'
  | 'SCHEDULED'
  | 'SENDING'
  | 'PAUSED'
  | 'COMPLETE'
  | 'CANCELLED'
  | 'FAILED';

const TERMINAL_STATES: ReadonlySet<CampaignState> = new Set([
  'COMPLETE', 'CANCELLED', 'FAILED',
]);

/** Valid → states from each → state. */
const ALLOWED_TRANSITIONS: Record<CampaignState, ReadonlyArray<CampaignState>> = {
  DRAFT: ['CONTENT_READY', 'CANCELLED'],
  CONTENT_READY: ['DRAFT', 'AUDIENCE_READY'],
  AUDIENCE_READY: ['CONTENT_READY', 'SNAPSHOTTING', 'CANCELLED'],
  SNAPSHOTTING: ['SNAPSHOT_COMPLETE', 'FAILED'],
  SNAPSHOT_COMPLETE: ['TESTING', 'CANCELLED'],
  TESTING: ['TEST_SENT', 'FAILED'],
  TEST_SENT: ['APPROVED', 'SNAPSHOT_COMPLETE', 'CANCELLED'],
  APPROVED: ['SCHEDULED', 'SENDING', 'CANCELLED'],
  SCHEDULED: ['SENDING', 'CANCELLED'],
  SENDING: ['PAUSED', 'COMPLETE', 'CANCELLED'],
  PAUSED: ['SENDING', 'CANCELLED'],
  COMPLETE: [],
  CANCELLED: [],
  FAILED: [],
};

export function isTerminal(state: CampaignState): boolean {
  return TERMINAL_STATES.has(state);
}

export function isValidTransition(from: CampaignState, to: CampaignState): boolean {
  return (ALLOWED_TRANSITIONS[from] as CampaignState[]).includes(to);
}

export function allowedTransitions(from: CampaignState): ReadonlyArray<CampaignState> {
  return ALLOWED_TRANSITIONS[from];
}
