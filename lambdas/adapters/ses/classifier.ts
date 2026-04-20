/**
 * SES error classifier.
 *
 * Maps SES-specific errors onto the channel-agnostic DispatchErrorClass enum
 * the dispatch worker understands. This is SES adapter code; the worker never
 * sees SES error names directly.
 */
import { DispatchErrorClass } from '../../shared/channel-provider';

const TERMINAL_ERROR_NAMES = new Set([
  'MessageRejected',
  'MailFromDomainNotVerified',
  'ConfigurationSetDoesNotExist',
  'ConfigurationSetSendingPausedException',
  'InvalidParameterValue',
  'MissingRequiredParameterException',
]);

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

export function classifySesError(error: unknown): DispatchErrorClass {
  if (!error || typeof error !== 'object') return DispatchErrorClass.TRANSIENT;

  const err = error as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
    message?: string;
  };

  const name = err.name ?? err.Code ?? '';

  // Account-level pause: halt the worker's event-source mapping.
  if (name === 'AccountSendingPausedException' || name === 'AccountSendingPaused') {
    return DispatchErrorClass.HALT;
  }

  if (TERMINAL_ERROR_NAMES.has(name)) {
    return DispatchErrorClass.TERMINAL;
  }

  if (name === 'Throttling' || name === 'ThrottlingException') {
    return DispatchErrorClass.TRANSIENT;
  }

  if (name === 'ServiceUnavailable' || name === 'ServiceUnavailableException') {
    return DispatchErrorClass.TRANSIENT;
  }

  const httpStatus = err.$metadata?.httpStatusCode;
  if (httpStatus !== undefined && TRANSIENT_HTTP_STATUSES.has(httpStatus)) {
    return DispatchErrorClass.TRANSIENT;
  }

  if (name === 'NetworkingError' || name === 'TimeoutError') {
    return DispatchErrorClass.TRANSIENT;
  }

  // Unknown 4xx → terminal (retrying won't help).
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
    return DispatchErrorClass.TERMINAL;
  }

  return DispatchErrorClass.TRANSIENT;
}
