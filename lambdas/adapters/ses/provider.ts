/**
 * SES implementation of ChannelProvider.
 *
 * Responsible for everything SES-specific:
 *   - MIME message construction (multipart/alternative)
 *   - RFC 8058 List-Unsubscribe headers (one-click opt-out)
 *   - SES configuration-set routing (bulk vs priority reputation pools)
 *   - SES error classification
 *
 * The dispatch worker imports only this provider and the ChannelProvider
 * interface. Nothing SES-specific leaks upward.
 */
import { SESClient, SendRawEmailCommand } from '@aws-sdk/client-ses';
import {
  ChannelProvider,
  DispatchErrorClass,
  OutboundMessage,
  SendResult,
} from '../../shared/channel-provider';
import { classifySesError } from './classifier';

export interface SesProviderConfig {
  /** Verified "From" address, e.g. `noreply@mail.example.com`. */
  fromAddress: string;
  /** Custom MAIL FROM / Return-Path for SPF alignment. */
  bounceAddress: string;
  /** SES configuration set: maps to an IP pool + event destination. */
  configurationSet: string;
}

export class SesChannelProvider implements ChannelProvider {
  readonly name = 'ses';

  private readonly client: SESClient;

  constructor(private readonly config: SesProviderConfig, client?: SESClient) {
    this.client = client ?? new SESClient({});
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const raw = buildRawEmail({
      from: this.config.fromAddress,
      to: message.address,
      subject: message.payload.subject ?? `Message ${message.jobId}`,
      htmlBody: message.payload.body,
      optOutUrl: message.headers?.optOutUrl,
      optOutMailto: message.headers?.optOutMailto,
      configurationSet: this.config.configurationSet,
      bounceAddress: this.config.bounceAddress,
    });

    const resp = await this.client.send(
      new SendRawEmailCommand({
        RawMessage: { Data: Buffer.from(raw) },
        ConfigurationSetName: this.config.configurationSet,
      }),
    );

    if (!resp.MessageId) {
      throw new Error('SES returned no MessageId');
    }

    return { providerMessageId: resp.MessageId };
  }

  classifyError(error: unknown): DispatchErrorClass {
    return classifySesError(error);
  }
}

/**
 * Build a multipart/alternative MIME message with RFC 8058 one-click
 * unsubscribe headers. Kept inside the adapter — the dispatch worker never
 * constructs MIME directly.
 */
function buildRawEmail(opts: {
  from: string;
  to: string;
  subject: string;
  htmlBody: string;
  optOutUrl?: string;
  optOutMailto?: string;
  configurationSet: string;
  bounceAddress: string;
}): string {
  const boundary = `----=_Part_${Date.now()}`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(opts.subject).toString('base64')}?=`;

  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${encodedSubject}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    `Return-Path: ${opts.bounceAddress}`,
  ];

  // RFC 8058 one-click opt-out. Only emitted when the caller provides URLs;
  // this keeps the provider honest about where opt-out state comes from.
  if (opts.optOutUrl || opts.optOutMailto) {
    const parts: string[] = [];
    if (opts.optOutMailto) parts.push(`<${opts.optOutMailto}>`);
    if (opts.optOutUrl) parts.push(`<${opts.optOutUrl}>`);
    headers.push(`List-Unsubscribe: ${parts.join(', ')}`);
    headers.push(`List-Unsubscribe-Post: List-Unsubscribe=One-Click`);
  }

  headers.push(`X-SES-CONFIGURATION-SET: ${opts.configurationSet}`);

  return [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(opts.htmlBody).toString('base64'),
    '',
    `--${boundary}--`,
  ].join('\r\n');
}
