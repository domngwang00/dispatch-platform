/**
 * ChannelProvider — the port the dispatch worker depends on.
 *
 * One implementation per delivery channel. The reference implementation is
 * `adapters/ses` (email via Amazon SES). A second channel (SMS, push, webhook)
 * would be a second module implementing the same interface — no change to the
 * dispatch worker or the orchestration layer.
 *
 * The interface is intentionally small:
 *   - `send()` takes a fully-prepared, channel-agnostic message and returns a
 *     provider message id on success, or throws.
 *   - `classifyError()` maps provider-specific errors into three generic
 *     categories that the worker understands (TRANSIENT / TERMINAL / HALT).
 *
 * No plugin registry, no dynamic loading. The worker imports its provider
 * directly; swapping providers is a code change, not a config change.
 */

export const enum DispatchErrorClass {
  /** Retry via the queue's visibility timeout. */
  TRANSIENT = 'TRANSIENT',
  /** Permanent failure for this message — ack and mark the attempt FAILED. */
  TERMINAL = 'TERMINAL',
  /** Provider-wide fault. Halt the worker's event-source mapping; page on-call. */
  HALT = 'HALT',
}

/**
 * A channel-agnostic outbound message.
 *
 * `address` is the channel-specific destination (email address, phone number,
 * device token, webhook URL). The adapter interprets it.
 *
 * `payload.body` is the rendered artifact for the channel (HTML for email,
 * plain text for SMS, JSON envelope for push). The core system does not
 * inspect it.
 *
 * `headers` are channel-agnostic hints (e.g. an opt-out URL). The adapter
 * translates them into channel-native headers where relevant (for SES this
 * becomes the RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` pair).
 */
export interface OutboundMessage {
  jobId: number;
  targetId: number;
  address: string;
  payload: {
    subject?: string;
    body: string;
  };
  headers?: {
    optOutUrl?: string;
    optOutMailto?: string;
  };
}

export interface SendResult {
  providerMessageId: string;
}

export interface ChannelProvider {
  /** Stable identifier for this provider, stored on each delivery attempt. */
  readonly name: string;

  send(message: OutboundMessage): Promise<SendResult>;

  classifyError(error: unknown): DispatchErrorClass;
}
