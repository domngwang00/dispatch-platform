/**
 * Test Send Lambda — Step Functions task.
 *
 * Sends the baked campaign HTML to the test_recipients list via SES.
 * Does NOT write to send_log or recipients_snapshot (test sends are not production sends).
 */
import type { Handler } from 'aws-lambda';
import { SESClient, SendRawEmailCommand } from '@aws-sdk/client-ses';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { query } from '../shared/db';

const ses = new SESClient({});
const s3 = new S3Client({});

const MARKETING_CONFIG_SET = process.env.MARKETING_CONFIG_SET!;
const MAIL_DOMAIN = process.env.MAIL_DOMAIN!;
const CONTENT_BUCKET = process.env.CONTENT_BUCKET!;
const UNSUB_SALT_ARN = process.env.UNSUB_SALT_ARN!;

interface TestSendInput {
  campaign_id: number;
}

export const handler: Handler<TestSendInput, void> = async (event) => {
  const { campaign_id } = event;

  const { rows } = await query<{
    content_s3_key: string;
    test_recipients: string;
    subject: string;
    from_address: string;
  }>(
    'SELECT content_s3_key, test_recipients, subject, from_address FROM campaigns WHERE id = $1',
    [campaign_id],
  );

  const campaign = rows[0];
  if (!campaign) throw new Error(`Campaign ${campaign_id} not found`);

  const testRecipients: string[] = JSON.parse(campaign.test_recipients ?? '[]');
  if (testRecipients.length === 0) {
    console.info('No test recipients configured — skipping test send', { campaign_id });
    return;
  }

  const { Body } = await s3.send(new GetObjectCommand({
    Bucket: CONTENT_BUCKET,
    Key: campaign.content_s3_key,
  }));
  const htmlBody = await Body!.transformToString();

  for (const to of testRecipients) {
    const rawEmail = buildTestEmail({
      from: `noreply@${MAIL_DOMAIN}`,
      to,
      subject: `[TEST] ${campaign.subject ?? `Campaign ${campaign_id}`}`,
      html: htmlBody,
      configSet: MARKETING_CONFIG_SET,
    });

    await ses.send(new SendRawEmailCommand({
      RawMessage: { Data: Buffer.from(rawEmail) },
    }));

    console.info('Test email sent', { campaign_id, to });
  }
};

function buildTestEmail(opts: {
  from: string; to: string; subject: string; html: string; configSet: string;
}): string {
  const boundary = `----=_Test_${Date.now()}`;
  return [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    `X-SES-CONFIGURATION-SET: ${opts.configSet}`,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(opts.html).toString('base64'),
    '',
    `--${boundary}--`,
  ].join('\r\n');
}
