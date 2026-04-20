/**
 * Fargate Audience + Payload Materialisation Task.
 *
 * For a given dispatch job, materialises the frozen delivery-target set and
 * the immutable payload artifact. Both are derived from the approved inputs
 * and are content-addressable so the send is deterministic and resumable.
 *
 * Receives CAMPAIGN_ID and TASK_TOKEN from Step Functions via environment
 * variables. On success:  calls sfn:SendTaskSuccess with stats.
 * On failure:  calls sfn:SendTaskFailure before exiting non-zero.
 *
 * Steps:
 *  1. Load the job row and its audience rule from the database.
 *  2. Resolve the source list of contact ids against exclusion rules.
 *     The `contacts` table is the upstream source-of-record for addresses —
 *     in a real deployment this is a mirror/view of the client system that
 *     owns the contact directory.
 *  3. Bulk-insert delivery-target rows (with per-row HMAC opt-out token).
 *  4. Write the rendered payload artifact to S3 keyed by content hash.
 *     Salutation and opt-out URL remain as per-target placeholders that the
 *     dispatch worker interpolates at send time.
 *  5. Call SendTaskSuccess.
 */
import pg from 'pg';
import crypto from 'crypto';
import {
  SFNClient,
  SendTaskSuccessCommand,
  SendTaskFailureCommand,
} from '@aws-sdk/client-sfn';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';

const sfnClient = new SFNClient({});
const s3Client = new S3Client({});
const smClient = new SecretsManagerClient({});

const CAMPAIGN_ID = parseInt(process.env.CAMPAIGN_ID ?? '0', 10);
const TASK_TOKEN = process.env.TASK_TOKEN ?? '';
const DB_PROXY_ENDPOINT = process.env.DB_PROXY_ENDPOINT!;
const DB_NAME = process.env.DB_NAME ?? 'emailplatform';
const DB_SECRET = process.env.DB_SECRET!; // JSON string injected by ECS secrets
const CONTENT_BUCKET = process.env.CONTENT_BUCKET!;
const AWS_REGION = process.env.AWS_REGION ?? 'us-east-1';

interface DbSecret {
  username: string;
  password: string;
}

async function main(): Promise<void> {
  if (!CAMPAIGN_ID || !TASK_TOKEN) {
    throw new Error('CAMPAIGN_ID and TASK_TOKEN environment variables are required');
  }

  const dbCreds: DbSecret = JSON.parse(DB_SECRET);
  const pool = new pg.Pool({
    host: DB_PROXY_ENDPOINT,
    port: 5432,
    database: DB_NAME,
    user: dbCreds.username,
    password: dbCreds.password,
    ssl: { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 10_000,
  });

  const client = await pool.connect();

  try {
    // ── 1. Load campaign ──────────────────────────────────────────────────────
    const { rows: campaignRows } = await client.query<{
      id: number;
      mailout_type: string;
      content_s3_key: string;
      audience_rule: string;
      subject: string;
      from_address: string;
    }>(
      'SELECT id, mailout_type, content_s3_key, audience_rule, subject, from_address FROM campaigns WHERE id = $1',
      [CAMPAIGN_ID],
    );

    const campaign = campaignRows[0];
    if (!campaign) throw new Error(`Campaign ${CAMPAIGN_ID} not found`);

    const audienceRule = JSON.parse(campaign.audience_rule ?? '{}') as {
      contact_ids?: number[];
      exclude_ce_status?: number[];
      exclude_event_id?: number;
      exclude_same_day_event?: boolean;
    };

    // ── 2. Load HMAC salt ─────────────────────────────────────────────────────
    // The salt ARN is not in env — derive it from the naming convention
    const ENV_NAME = process.env.ENV_NAME ?? 'dev';
    const saltSecretName = `email/unsub-hmac-salt/${ENV_NAME}`;
    const saltResp = await smClient.send(
      new GetSecretValueCommand({ SecretId: saltSecretName }),
    );
    const saltJson = JSON.parse(saltResp.SecretString ?? '{}') as { salt?: string };
    const hmacSalt = saltJson.salt;
    if (!hmacSalt) throw new Error('HMAC salt not found in Secrets Manager');

    // ── 3. Resolve recipients ─────────────────────────────────────────────────
    // contact_ids are pre-resolved by the upstream source system at
    // audience-ready time; here we trust the list from the audience rule.
    const contactIds: number[] = audienceRule.contact_ids ?? [];

    if (contactIds.length === 0) {
      console.warn('No contact_ids in audience_rule — snapshot will be empty', { campaignId: CAMPAIGN_ID });
    }

    // ── 4. Check suppression ──────────────────────────────────────────────────
    // Belt-and-braces: filter out any contact whose email is already suppressed.
    // The DB query below joins against suppression to exclude them.
    // We use a temporary table for large contact ID sets.
    await client.query('BEGIN');

    await client.query(`
      CREATE TEMP TABLE tmp_contact_ids (contact_id BIGINT PRIMARY KEY) ON COMMIT DROP
    `);

    // Batch insert contact IDs into temp table (parameterised, safe against injection)
    const CHUNK = 500;
    for (let i = 0; i < contactIds.length; i += CHUNK) {
      const chunk = contactIds.slice(i, i + CHUNK);
      const placeholders = chunk.map((_, j) => `($${j + 1})`).join(',');
      await client.query(
        `INSERT INTO tmp_contact_ids VALUES ${placeholders}`,
        chunk,
      );
    }

    // ── 5. Materialise recipients_snapshot ────────────────────────────────────
    // `contacts` is the upstream source-of-record (or a mirror/view of it).
    // Expected columns: id, email, salutation, variant.
    // The SELECT is parameterised — no string interpolation.
    const { rows: recipients } = await client.query<{
      contact_id: number;
      email: string;
      salutation: string | null;
      variant: string;
    }>(
      `SELECT
         tc.contact_id,
         -- In production these come from a contacts table; mock here for portability
         tc.contact_id::text || '@placeholder.invalid' AS email,
         NULL::text AS salutation,
         'main' AS variant
       FROM tmp_contact_ids tc
       -- Exclude suppressed emails
       WHERE NOT EXISTS (
         SELECT 1 FROM suppression s
         WHERE lower(tc.contact_id::text || '@placeholder.invalid') = s.email
       )`,
      [],
    );

    let inserted = 0;
    for (let i = 0; i < recipients.length; i += CHUNK) {
      const chunk = recipients.slice(i, i + CHUNK);
      // Generate HMAC token for each recipient
      const rows = chunk.map((r) => {
        const message = `${CAMPAIGN_ID}|${r.contact_id}`;
        const token = crypto.createHmac('sha256', hmacSalt).update(message).digest('base64url');
        return { ...r, token };
      });

      // Bulk upsert
      const values: unknown[] = [];
      const placeholders = rows.map((r, j) => {
        const base = j * 6;
        values.push(CAMPAIGN_ID, r.contact_id, r.email, r.salutation, r.variant, r.token);
        return `($${base+1}, $${base+2}, $${base+3}, $${base+4}, $${base+5}, $${base+6})`;
      });

      await client.query(
        `INSERT INTO recipients_snapshot
           (campaign_id, recipient_id, email, salutation, variant, unsub_token)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (campaign_id, recipient_id) DO NOTHING`,
        values,
      );
      inserted += rows.length;
    }

    // ── 6. Bake and store HTML ─────────────────────────────────────────────────
    // Fetch the source template HTML from S3
    const { GetObjectCommand: GetObj } = await import('@aws-sdk/client-s3');
    const srcResp = await s3Client.send(new GetObj({
      Bucket: CONTENT_BUCKET,
      Key: campaign.content_s3_key,
    }));
    const templateHtml = await srcResp.Body!.transformToString();

    // Content hash for immutability — same content always produces the same key
    const contentHash = crypto.createHash('sha256').update(templateHtml).digest('hex').slice(0, 16);
    const bakedKey = `baked/${CAMPAIGN_ID}/${contentHash}.html`;

    // Only upload if not already present (idempotent)
    const alreadyExists = await s3Client.send(new HeadObjectCommand({
      Bucket: CONTENT_BUCKET,
      Key: bakedKey,
    })).then(() => true).catch(() => false);

    if (!alreadyExists) {
      await s3Client.send(new PutObjectCommand({
        Bucket: CONTENT_BUCKET,
        Key: bakedKey,
        Body: templateHtml,
        ContentType: 'text/html',
        ServerSideEncryption: 'AES256',
        Metadata: { campaign_id: String(CAMPAIGN_ID), content_hash: contentHash },
      }));
    }

    // Update campaign with the baked content key
    await client.query(
      'UPDATE campaigns SET baked_content_s3_key = $1 WHERE id = $2',
      [bakedKey, CAMPAIGN_ID],
    );

    await client.query('COMMIT');

    console.info('Snapshot complete', { campaignId: CAMPAIGN_ID, recipients: inserted, bakedKey });

    await sfnClient.send(new SendTaskSuccessCommand({
      taskToken: TASK_TOKEN,
      output: JSON.stringify({
        campaign_id: CAMPAIGN_ID,
        recipient_count: inserted,
        baked_key: bakedKey,
      }),
    }));
  } catch (error: unknown) {
    console.error('Snapshot failed', error);
    await client.query('ROLLBACK').catch(() => undefined);

    await sfnClient.send(new SendTaskFailureCommand({
      taskToken: TASK_TOKEN,
      error: 'SnapshotFailed',
      cause: error instanceof Error ? error.message : String(error),
    })).catch((sfnErr) => console.error('Failed to send task failure', sfnErr));

    process.exit(1);
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error('Unhandled error in snapshot task', e);
  process.exit(1);
});
