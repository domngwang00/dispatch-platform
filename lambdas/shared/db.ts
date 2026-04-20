/**
 * Shared database client for Lambda functions.
 *
 * Connections go through RDS Proxy using IAM authentication.
 * The Pool is cached in module scope across warm invocations — one connection
 * per warm container is held open by the Proxy, which itself pools toward Aurora.
 *
 * IAM auth tokens expire after 15 minutes. We refresh them proactively by
 * creating a new pool when the token approaches expiry.
 */
import { Pool, PoolClient, QueryResult } from 'pg';
import { Signer } from '@aws-sdk/rds-signer';

const DB_HOST = process.env.DB_PROXY_ENDPOINT!;
const DB_NAME = process.env.DB_NAME ?? 'emailplatform';
const DB_USER = 'postgres';
const DB_PORT = 5432;
const AWS_REGION = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';

let pool: Pool | null = null;
let tokenExpiresAt = 0;

async function getIamToken(): Promise<string> {
  const signer = new Signer({
    hostname: DB_HOST,
    port: DB_PORT,
    region: AWS_REGION,
    username: DB_USER,
  });
  return signer.getAuthToken();
}

async function getPool(): Promise<Pool> {
  const now = Date.now();
  // Refresh pool when IAM token has less than 2 minutes left
  if (pool && now < tokenExpiresAt - 120_000) {
    return pool;
  }

  if (pool) {
    await pool.end().catch(() => undefined);
  }

  const password = await getIamToken();
  tokenExpiresAt = now + 14 * 60 * 1000; // 14 min (token TTL is 15 min)

  pool = new Pool({
    host: DB_HOST,
    port: DB_PORT,
    database: DB_NAME,
    user: DB_USER,
    password,
    ssl: { rejectUnauthorized: false }, // RDS Proxy uses self-signed cert in some regions
    max: 1,          // One connection per Lambda container; Proxy handles pooling
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  pool.on('error', (err) => {
    console.error('Unexpected DB pool error', err);
    pool = null; // Force reconnect on next invocation
  });

  return pool;
}

export async function query<T extends object = Record<string, unknown>>(
  sql: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  const p = await getPool();
  return p.query<T>(sql, values);
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const p = await getPool();
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
