// Orca's host error codes, which a request of the panel rejects with (ADR 0022): the page's
// runtime makes its rejections with them, `conductor panel` answers a handler's error with
// one, and the tests' stand-in host fails with them. A code Orca does not know is
// `action_failed`, as Orca treats it.
import type { HostErrorCode as OrcaHostErrorCode } from 'orca/host';

export const HOST_ERROR_CODES = [
  'invalid_request',
  'invalid_params',
  'unknown_method',
  'capability_denied',
  'consent_required',
  'not_permitted',
  'rate_limited',
  'unavailable',
  'action_failed',
  'cancelled',
  'timeout',
  'conflict',
  'too_large',
] as const;

export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

// The list is Orca's, no more and no less: `tsc` fails here when the two part.
const sameAsOrca: [HostErrorCode, OrcaHostErrorCode] extends [OrcaHostErrorCode, HostErrorCode]
  ? true
  : never = true;
void sameAsOrca;

const KNOWN: ReadonlySet<string> = new Set(HOST_ERROR_CODES);

/** `code` when it is one of Orca's, else `action_failed`. */
export const hostErrorCode = (code: unknown): HostErrorCode =>
  typeof code === 'string' && KNOWN.has(code) ? (code as HostErrorCode) : 'action_failed';

/** Whether a request that failed with `code` may be sent again as it is. */
export const isRetryable = (code: HostErrorCode): boolean =>
  code === 'timeout' || code === 'unavailable';
