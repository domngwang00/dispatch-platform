/**
 * Unsubscribe Lambda — handles RFC 8058 one-click unsubscribe and human landing page.
 *
 * URL structure: /u/{campaignId}/{recipientId}/{hmacToken}
 *
 * POST /u/{...}: one-click, unauthenticated. Verifies HMAC. Writes suppression. Returns 200.
 * GET  /u/{...}: human landing page. Shows confirmation form.
 *                Confirmation POST also writes suppression.
 *
 * HMAC verification is always performed before any DB write.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { verifyToken } from '../shared/unsubscribe-token';
import { query } from '../shared/db';

const UNSUB_SALT_ARN = process.env.UNSUB_SALT_ARN!;
const ROOT_DOMAIN = process.env.ROOT_DOMAIN!;

function htmlPage(title: string, body: string): APIGatewayProxyResultV2 {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body: `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font-family:sans-serif;max-width:480px;margin:80px auto;padding:0 20px;color:#333;}
button{background:#d32f2f;color:#fff;border:none;padding:12px 28px;font-size:1rem;cursor:pointer;border-radius:4px;}
.success{color:#2e7d32;font-weight:bold;}</style></head>
<body>${body}</body></html>`,
  };
}

function badRequest(message: string): APIGatewayProxyResultV2 {
  return { statusCode: 400, body: message };
}

function parseParams(event: APIGatewayProxyEventV2): {
  campaignId: number; recipientId: number; token: string;
} | null {
  // Path: /u/{campaignId}/{recipientId}/{token}
  const path = event.requestContext.http.path;
  const match = path.match(/^\/u\/(\d+)\/(\d+)\/([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  return {
    campaignId: parseInt(match[1], 10),
    recipientId: parseInt(match[2], 10),
    token: match[3],
  };
}

async function writeSuppressionIfNotExists(
  email: string,
  campaignId: number,
  reason: string,
): Promise<void> {
  await query(
    `INSERT INTO suppression (email, reason, source_campaign_id, created_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (email) DO NOTHING`,
    [email.toLowerCase(), reason, campaignId],
  );
}

async function getRecipientEmail(campaignId: number, recipientId: number): Promise<string | null> {
  const { rows } = await query<{ email: string }>(
    'SELECT email FROM recipients_snapshot WHERE campaign_id = $1 AND recipient_id = $2',
    [campaignId, recipientId],
  );
  return rows[0]?.email ?? null;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const method = event.requestContext.http.method.toUpperCase();

  const params = parseParams(event);
  if (!params) {
    return badRequest('Invalid unsubscribe link');
  }

  const { campaignId, recipientId, token } = params;

  // Always verify HMAC before any DB access
  const valid = await verifyToken(UNSUB_SALT_ARN, token, campaignId, recipientId)
    .catch(() => false);

  if (!valid) {
    // Return 200 to avoid leaking whether the token exists (RFC 8058 says 200 on one-click)
    console.warn('Invalid unsubscribe token', { campaignId, recipientId });
    if (method === 'POST') return { statusCode: 200, body: 'ok' };
    return htmlPage('Unsubscribe', '<p>This unsubscribe link is invalid or has expired.</p>');
  }

  if (method === 'POST') {
    // RFC 8058 one-click: accept body "List-Unsubscribe=One-Click" or empty
    const email = await getRecipientEmail(campaignId, recipientId);
    if (email) {
      await writeSuppressionIfNotExists(email, campaignId, 'ONE_CLICK');
    }
    // Always 200 — do not leak whether the email was already suppressed
    return { statusCode: 200, body: 'ok' };
  }

  if (method === 'GET') {
    // Human-readable confirmation page
    const confirmAction = event.requestContext.http.path;
    return htmlPage('Unsubscribe', `
      <h1>Unsubscribe</h1>
      <p>Click the button below to unsubscribe from ${ROOT_DOMAIN} mailings.</p>
      <form method="POST" action="${confirmAction}">
        <input type="hidden" name="List-Unsubscribe" value="One-Click">
        <button type="submit">Unsubscribe me</button>
      </form>
    `);
  }

  return { statusCode: 405, body: 'Method Not Allowed' };
}
