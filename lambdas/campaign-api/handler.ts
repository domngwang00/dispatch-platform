/**
 * Campaign API Lambda — handles all campaign lifecycle endpoints.
 *
 * All write endpoints require an Idempotency-Key header.
 * State transitions are validated against the matrix in transitions.ts.
 * Every state change writes an audit_log row.
 */
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from 'aws-lambda';
import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import { query, withTransaction } from '../shared/db';
import {
  CampaignState,
  isValidTransition,
  isTerminal,
} from './transitions';

const sfn = new SFNClient({});
const ssm = new SSMClient({});

const STATE_MACHINE_ARN = process.env.STATE_MACHINE_ARN!;
const PAUSED_CAMPAIGNS_PARAM = process.env.PAUSED_CAMPAIGNS_PARAM!;

// ── Response helpers ─────────────────────────────────────────────────────────

function ok(body: unknown, status = 200): APIGatewayProxyResultV2 {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function err(code: string, message: string, status: number): APIGatewayProxyResultV2 {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ error: { code, message } }) };
}

function missingIdempotencyKey(): APIGatewayProxyResultV2 {
  return err('MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required for write operations', 400);
}

function conflictTransition(from: string, to: string): APIGatewayProxyResultV2 {
  return err('INVALID_TRANSITION', `Cannot transition from ${from} to ${to}`, 409);
}

// ── DB helpers ────────────────────────────────────────────────────────────────

interface Campaign {
  id: number;
  event_id: number;
  mailout_type: string;
  state: CampaignState;
  scheduled_at: string | null;
  approval_token: string | null;
  created_by: string;
  approved_by: string | null;
  approved_at: string | null;
  snapshot_completed_at: string | null;
  send_started_at: string | null;
  send_completed_at: string | null;
}

async function getCampaign(id: number): Promise<Campaign | null> {
  const { rows } = await query<Campaign>(
    'SELECT * FROM campaigns WHERE id = $1',
    [id],
  );
  return rows[0] ?? null;
}

async function transitionState(
  client: import('pg').PoolClient,
  campaignId: number,
  fromState: CampaignState,
  toState: CampaignState,
  actor: string,
  metadata: Record<string, unknown>,
  extraSet?: string,
  extraValues?: unknown[],
): Promise<void> {
  if (!isValidTransition(fromState, toState)) {
    throw Object.assign(new Error(`Invalid transition: ${fromState} → ${toState}`), {
      code: 'INVALID_TRANSITION',
    });
  }

  const setClause = extraSet ? `, ${extraSet}` : '';
  const baseValues = [toState, campaignId, fromState];
  const allValues = extraValues ? [...baseValues, ...extraValues] : baseValues;

  const result = await client.query(
    `UPDATE campaigns SET state = $1 ${setClause}
     WHERE id = $2 AND state = $3
     RETURNING id`,
    allValues,
  );

  if (result.rowCount === 0) {
    throw Object.assign(new Error('State changed by concurrent request'), {
      code: 'CONCURRENT_TRANSITION',
    });
  }

  await client.query(
    `INSERT INTO audit_log (campaign_id, actor, action, from_state, to_state, metadata)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [campaignId, actor, `TRANSITION:${fromState}->${toState}`, fromState, toState, JSON.stringify(metadata)],
  );
}

async function getPausedCampaigns(): Promise<Set<number>> {
  const { Parameter } = await ssm.send(new GetParameterCommand({ Name: PAUSED_CAMPAIGNS_PARAM }));
  const ids: number[] = JSON.parse(Parameter?.Value ?? '[]');
  return new Set(ids);
}

async function setPausedCampaigns(ids: Set<number>): Promise<void> {
  await ssm.send(new PutParameterCommand({
    Name: PAUSED_CAMPAIGNS_PARAM,
    Value: JSON.stringify([...ids]),
    Type: 'String',
    Overwrite: true,
  }));
}

// ── Route handlers ────────────────────────────────────────────────────────────

async function createCampaign(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idempotencyKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idempotencyKey) return missingIdempotencyKey();

  const body = JSON.parse(event.body ?? '{}') as {
    event_id: number;
    mailout_type: string;
    variant?: string;
    scheduled_at?: string;
    audience_rule?: Record<string, unknown>;
    content_s3_key?: string;
    test_recipients?: string[];
    created_by: string;
  };

  const { rows } = await query<{ id: number; state: CampaignState }>(
    `INSERT INTO campaigns
       (event_id, mailout_type, state, scheduled_at, content_s3_key,
        test_recipients, audience_rule, created_by, idempotency_key)
     VALUES ($1, $2, 'DRAFT', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
     RETURNING id, state`,
    [
      body.event_id,
      body.mailout_type,
      body.scheduled_at ?? null,
      body.content_s3_key ?? null,
      JSON.stringify(body.test_recipients ?? []),
      JSON.stringify(body.audience_rule ?? {}),
      body.created_by,
      idempotencyKey,
    ],
  );

  await query(
    `INSERT INTO audit_log (campaign_id, actor, action, to_state, metadata)
     VALUES ($1, $2, 'CREATE', 'DRAFT', $3)`,
    [rows[0].id, body.created_by, JSON.stringify({ idempotency_key: idempotencyKey })],
  );

  return ok({ campaign_id: rows[0].id, state: rows[0].state }, 201);
}

async function getCampaignHandler(id: number): Promise<APIGatewayProxyResultV2> {
  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  const { rows: counts } = await query<{
    total: number; sent: number; bounced: number; complained: number;
  }>(
    `SELECT
       COUNT(*) AS total,
       COUNT(*) FILTER (WHERE sl.status = 'SENT') AS sent,
       COUNT(*) FILTER (WHERE sl.status = 'BOUNCED') AS bounced,
       COUNT(*) FILTER (WHERE sl.status = 'COMPLAINED') AS complained
     FROM recipients_snapshot rs
     LEFT JOIN send_log sl USING (campaign_id, recipient_id)
     WHERE rs.campaign_id = $1`,
    [id],
  );

  return ok({ ...campaign, counts: counts[0] });
}

async function listCampaigns(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const qs = event.queryStringParameters ?? {};
  const limit = Math.min(parseInt(qs.limit ?? '50', 10), 200);
  const cursor = qs.cursor ? parseInt(qs.cursor, 10) : null;

  const conditions: string[] = [];
  const values: unknown[] = [];
  let i = 1;

  if (qs.state) { conditions.push(`state = $${i++}`); values.push(qs.state); }
  if (qs.event_id) { conditions.push(`event_id = $${i++}`); values.push(parseInt(qs.event_id, 10)); }
  if (cursor) { conditions.push(`id < $${i++}`); values.push(cursor); }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  values.push(limit);

  const { rows } = await query(
    `SELECT id, event_id, mailout_type, state, scheduled_at, created_by, created_at
     FROM campaigns ${where} ORDER BY id DESC LIMIT $${i}`,
    values,
  );

  const nextCursor = rows.length === limit ? rows[rows.length - 1].id : null;
  return ok({ campaigns: rows, next_cursor: nextCursor });
}

async function markContentReady(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!event.headers['idempotency-key'] && !event.headers['Idempotency-Key']) return missingIdempotencyKey();
  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);
  const actor = getActor(event);

  try {
    await withTransaction(async (client) => {
      await transitionState(client, id, campaign.state, 'CONTENT_READY', actor,
        { idempotency_key: event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'] });
    });
  } catch (e: unknown) {
    return handleTransitionError(e, campaign.state, 'CONTENT_READY');
  }

  return ok({ campaign_id: id, state: 'CONTENT_READY' });
}

async function markAudienceReady(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  if (!event.headers['idempotency-key'] && !event.headers['Idempotency-Key']) return missingIdempotencyKey();
  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);
  const actor = getActor(event);

  try {
    await withTransaction(async (client) => {
      await transitionState(client, id, campaign.state, 'AUDIENCE_READY', actor,
        { idempotency_key: event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'] });
    });
  } catch (e: unknown) {
    return handleTransitionError(e, campaign.state, 'AUDIENCE_READY');
  }

  return ok({ campaign_id: id, state: 'AUDIENCE_READY' });
}

async function triggerSnapshot(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idKey) return missingIdempotencyKey();

  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  if (campaign.state !== 'AUDIENCE_READY') {
    return conflictTransition(campaign.state, 'SNAPSHOTTING');
  }

  const actor = getActor(event);

  // Start Step Functions execution before updating state, so the state machine
  // handles the SNAPSHOTTING transition internally on its first step.
  const execName = `campaign-${id}-${Date.now()}`;
  const execResult = await sfn.send(new StartExecutionCommand({
    stateMachineArn: STATE_MACHINE_ARN,
    name: execName,
    input: JSON.stringify({ campaign_id: id }),
  }));

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE campaigns SET sfn_execution_arn = $1 WHERE id = $2`,
      [execResult.executionArn, id],
    );
    await client.query(
      `INSERT INTO audit_log (campaign_id, actor, action, from_state, to_state, metadata)
       VALUES ($1, $2, 'SNAPSHOT_TRIGGERED', $3, 'SNAPSHOTTING', $4)`,
      [id, actor, campaign.state, JSON.stringify({ execution_arn: execResult.executionArn, idempotency_key: idKey })],
    );
  });

  return ok({ campaign_id: id, execution_arn: execResult.executionArn });
}

async function approveCampaign(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idKey) return missingIdempotencyKey();

  const body = JSON.parse(event.body ?? '{}') as { approved_by: string; comment?: string };
  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  if (campaign.state !== 'TEST_SENT') {
    return conflictTransition(campaign.state, 'APPROVED');
  }

  if (!body.approved_by) return err('VALIDATION_ERROR', 'approved_by is required', 400);

  // Approver must differ from creator (four-eyes principle)
  if (body.approved_by === campaign.created_by) {
    return err('SELF_APPROVAL_FORBIDDEN', 'Approver must be a different person from the campaign creator', 403);
  }

  if (!campaign.approval_token) {
    return err('NO_APPROVAL_TOKEN', 'Campaign does not have a pending approval token. Ensure the snapshot lifecycle has completed.', 409);
  }

  const { SFNClient: SFNClientClass, SendTaskSuccessCommand } = await import('@aws-sdk/client-sfn');
  const sfnLocal = new SFNClientClass({});

  await withTransaction(async (client) => {
    await transitionState(
      client, id, 'TEST_SENT', 'APPROVED', body.approved_by,
      { approved_by: body.approved_by, comment: body.comment, idempotency_key: idKey },
      'approved_by = $4, approved_at = now()',
      [body.approved_by],
    );
    // Clear the approval token
    await client.query('UPDATE campaigns SET approval_token = NULL WHERE id = $1', [id]);
  });

  // Resume the Step Functions execution
  await sfnLocal.send(new SendTaskSuccessCommand({
    taskToken: campaign.approval_token,
    output: JSON.stringify({ approved_by: body.approved_by, approved_at: new Date().toISOString() }),
  }));

  return ok({ campaign_id: id, state: 'APPROVED', scheduled_at: campaign.scheduled_at });
}

async function pauseCampaign(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idKey) return missingIdempotencyKey();

  const body = JSON.parse(event.body ?? '{}') as { actor: string; reason: string };
  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  if (campaign.state !== 'SENDING') return conflictTransition(campaign.state, 'PAUSED');

  await withTransaction(async (client) => {
    await transitionState(client, id, 'SENDING', 'PAUSED', body.actor,
      { reason: body.reason, idempotency_key: idKey });
  });

  const pausedIds = await getPausedCampaigns();
  pausedIds.add(id);
  await setPausedCampaigns(pausedIds);

  return ok({ campaign_id: id, state: 'PAUSED' });
}

async function resumeCampaign(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idKey) return missingIdempotencyKey();

  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  if (campaign.state !== 'PAUSED') return conflictTransition(campaign.state, 'SENDING');

  const actor = getActor(event);

  await withTransaction(async (client) => {
    await transitionState(client, id, 'PAUSED', 'SENDING', actor,
      { idempotency_key: idKey });
  });

  const pausedIds = await getPausedCampaigns();
  pausedIds.delete(id);
  await setPausedCampaigns(pausedIds);

  return ok({ campaign_id: id, state: 'SENDING' });
}

async function cancelCampaign(id: number, event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const idKey = event.headers['idempotency-key'] ?? event.headers['Idempotency-Key'];
  if (!idKey) return missingIdempotencyKey();

  const campaign = await getCampaign(id);
  if (!campaign) return err('NOT_FOUND', 'Campaign not found', 404);

  if (isTerminal(campaign.state)) {
    return err('ALREADY_TERMINAL', `Campaign is already in terminal state ${campaign.state}`, 409);
  }

  const actor = getActor(event);

  await withTransaction(async (client) => {
    await transitionState(client, id, campaign.state, 'CANCELLED', actor,
      { idempotency_key: idKey });
    // Mark all pending snapshot rows as CANCELLED
    await client.query(
      `UPDATE recipients_snapshot SET status = 'CANCELLED'
       WHERE campaign_id = $1 AND status = 'PENDING'`,
      [id],
    );
  });

  // Remove from paused set if present
  const pausedIds = await getPausedCampaigns();
  if (pausedIds.has(id)) {
    pausedIds.delete(id);
    await setPausedCampaigns(pausedIds);
  }

  return ok({ campaign_id: id, state: 'CANCELLED' });
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function getActor(event: APIGatewayProxyEventV2): string {
  // Extract from JWT claims passed through by API Gateway
  const claims = event.requestContext.authorizer?.jwt?.claims;
  return (claims?.['email'] as string) ?? (claims?.['sub'] as string) ?? 'unknown';
}

function handleTransitionError(e: unknown, from: string, to: string): APIGatewayProxyResultV2 {
  const error = e as { code?: string };
  if (error.code === 'INVALID_TRANSITION' || error.code === 'CONCURRENT_TRANSITION') {
    return conflictTransition(from, to);
  }
  throw e;
}

// ── Main handler ───────────────────────────────────────────────────────────────

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const method = event.requestContext.http.method.toUpperCase();
  const path = event.requestContext.http.path;

  try {
    // POST /campaigns
    if (method === 'POST' && path === '/campaigns') {
      return await createCampaign(event);
    }

    // GET /campaigns
    if (method === 'GET' && path === '/campaigns') {
      return await listCampaigns(event);
    }

    // GET /campaigns/{id}
    const singleMatch = path.match(/^\/campaigns\/(\d+)$/);
    if (method === 'GET' && singleMatch) {
      return await getCampaignHandler(parseInt(singleMatch[1], 10));
    }

    // POST /campaigns/{id}/action
    const actionMatch = path.match(/^\/campaigns\/(\d+)\/([a-z-]+)$/);
    if (method === 'POST' && actionMatch) {
      const id = parseInt(actionMatch[1], 10);
      switch (actionMatch[2]) {
        case 'content-ready': return await markContentReady(id, event);
        case 'audience-ready': return await markAudienceReady(id, event);
        case 'snapshot': return await triggerSnapshot(id, event);
        case 'test-send': return err('NOT_IMPLEMENTED', 'test-send is triggered via Step Functions', 501);
        case 'approve': return await approveCampaign(id, event);
        case 'pause': return await pauseCampaign(id, event);
        case 'resume': return await resumeCampaign(id, event);
        case 'cancel': return await cancelCampaign(id, event);
        default: return err('NOT_FOUND', 'Unknown action', 404);
      }
    }

    return err('NOT_FOUND', 'Route not found', 404);
  } catch (e: unknown) {
    console.error('Campaign API error', e);
    return err('INTERNAL_ERROR', 'Internal server error', 500);
  }
}
