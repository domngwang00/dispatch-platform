/**
 * HMAC-SHA256 unsubscribe token generation and verification (RFC 8058).
 *
 * Token = base64url(HMAC-SHA256(salt, "{campaign_id}|{recipient_id}"))
 *
 * The salt is fetched from Secrets Manager and cached in module scope.
 * It is a 64-byte random string stored in the secret's "salt" field.
 */
import * as crypto from 'crypto';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

const smClient = new SecretsManagerClient({});

let cachedSalt: string | null = null;
let saltFetchedAt = 0;
const SALT_TTL_MS = 5 * 60 * 1000; // 5 min cache — salt rarely changes

async function getSalt(saltArn: string): Promise<string> {
  const now = Date.now();
  if (cachedSalt && now - saltFetchedAt < SALT_TTL_MS) {
    return cachedSalt;
  }
  const resp = await smClient.send(
    new GetSecretValueCommand({ SecretId: saltArn }),
  );
  const secret = JSON.parse(resp.SecretString ?? '{}') as { salt?: string; version?: number };
  if (!secret.salt) throw new Error('HMAC salt not found in secret');
  cachedSalt = secret.salt;
  saltFetchedAt = now;
  return cachedSalt;
}

function computeToken(salt: string, campaignId: string | number, recipientId: string | number): string {
  const message = `${campaignId}|${recipientId}`;
  const hmac = crypto.createHmac('sha256', salt).update(message).digest();
  // base64url — no padding, safe for URLs and email headers
  return hmac.toString('base64url');
}

export async function generateToken(
  saltArn: string,
  campaignId: number,
  recipientId: number,
): Promise<string> {
  const salt = await getSalt(saltArn);
  return computeToken(salt, campaignId, recipientId);
}

export async function verifyToken(
  saltArn: string,
  token: string,
  campaignId: number,
  recipientId: number,
): Promise<boolean> {
  const salt = await getSalt(saltArn);
  const expected = computeToken(salt, campaignId, recipientId);
  // Constant-time comparison to prevent timing attacks
  if (expected.length !== token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(token));
}

/** Parse a token from the URL path and extract campaign/recipient IDs. */
export function parseTokenPayload(
  token: string,
): { campaignId: number; recipientId: number } | null {
  // Token itself is opaque (just the HMAC). Campaign and recipient IDs
  // are embedded in the URL path as separate segments by the Send Worker:
  //   /u/{campaignId}/{recipientId}/{hmacToken}
  // This function handles the structured URL variant; see unsubscribe handler.
  void token;
  // Payload is parsed from URL path parameters in the Lambda handler, not from the token.
  return null;
}
