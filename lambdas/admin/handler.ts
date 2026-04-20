/**
 * Admin Lambda — emergency stop and resume-all.
 *
 * POST /admin/emergency-stop  → disables Send Worker SQS event source mapping
 * POST /admin/resume-all      → re-enables it
 *
 * Both actions write an audit_log row. Requires admin Cognito scope (enforced at API Gateway).
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import {
  LambdaClient,
  ListEventSourceMappingsCommand,
  UpdateEventSourceMappingCommand,
  GetEventSourceMappingCommand,
} from '@aws-sdk/client-lambda';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { query } from '../shared/db';

const lambdaClient = new LambdaClient({});
const ssmClient = new SSMClient({});

const SEND_WORKER_FUNCTION_NAME = process.env.SEND_WORKER_FUNCTION_NAME!;
const ESM_UUID_PARAM = process.env.ESM_UUID_PARAM!;

async function getEsmUuid(): Promise<string> {
  const { Parameter } = await ssmClient.send(
    new GetParameterCommand({ Name: ESM_UUID_PARAM }),
  );
  const uuid = Parameter?.Value;

  if (uuid && uuid !== 'PENDING_DEPLOY') return uuid;

  // Fallback: dynamic lookup
  const { EventSourceMappings } = await lambdaClient.send(
    new ListEventSourceMappingsCommand({ FunctionName: SEND_WORKER_FUNCTION_NAME }),
  );
  const sqsEsm = EventSourceMappings?.find((m) =>
    m.EventSourceArn?.includes(':sqs:'),
  );
  if (!sqsEsm?.UUID) throw new Error('Could not find SQS event source mapping for Send Worker');
  return sqsEsm.UUID;
}

function getActor(event: APIGatewayProxyEventV2): string {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  return (claims?.['email'] as string) ?? (claims?.['sub'] as string) ?? 'unknown';
}

function resp(body: unknown, status = 200): APIGatewayProxyResultV2 {
  return { statusCode: status, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

async function emergencyStop(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const actor = getActor(event);
  const uuid = await getEsmUuid();

  const current = await lambdaClient.send(new GetEventSourceMappingCommand({ UUID: uuid }));
  if (current.State === 'Disabled' || current.State === 'Disabling') {
    return resp({ status: 'already_disabled', esm_uuid: uuid });
  }

  await lambdaClient.send(new UpdateEventSourceMappingCommand({ UUID: uuid, Enabled: false }));

  await query(
    `INSERT INTO audit_log (campaign_id, actor, action, metadata)
     VALUES (NULL, $1, 'EMERGENCY_STOP', $2)`,
    [actor, JSON.stringify({ esm_uuid: uuid, previous_state: current.State })],
  ).catch((e) => console.error('Failed to write audit_log for emergency-stop', e));

  console.info('Emergency stop executed', { actor, uuid });
  return resp({ status: 'disabled', esm_uuid: uuid });
}

async function resumeAll(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const actor = getActor(event);
  const uuid = await getEsmUuid();

  const current = await lambdaClient.send(new GetEventSourceMappingCommand({ UUID: uuid }));
  if (current.State === 'Enabled' || current.State === 'Enabling') {
    return resp({ status: 'already_enabled', esm_uuid: uuid });
  }

  await lambdaClient.send(new UpdateEventSourceMappingCommand({ UUID: uuid, Enabled: true }));

  await query(
    `INSERT INTO audit_log (campaign_id, actor, action, metadata)
     VALUES (NULL, $1, 'RESUME_ALL', $2)`,
    [actor, JSON.stringify({ esm_uuid: uuid, previous_state: current.State })],
  ).catch((e) => console.error('Failed to write audit_log for resume-all', e));

  console.info('Resume-all executed', { actor, uuid });
  return resp({ status: 'enabled', esm_uuid: uuid });
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const path = event.requestContext.http.path;

  try {
    if (path === '/admin/emergency-stop') return await emergencyStop(event);
    if (path === '/admin/resume-all') return await resumeAll(event);
    return { statusCode: 404, body: 'Not Found' };
  } catch (e: unknown) {
    console.error('Admin handler error', e);
    return { statusCode: 500, body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Internal error' } }) };
  }
}
