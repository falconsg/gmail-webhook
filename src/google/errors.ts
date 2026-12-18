/**
 * signed_out  a person has to connect Gmail again
 * missing     the message, label or history is not there (HTTP 404)
 * busy        worth trying again: a quota, a server error, or no answer
 * refused     Gmail said no, and will say no again until something changes
 */
export type GmailErrorKind = 'signed_out' | 'missing' | 'busy' | 'refused';

export class GmailError extends Error {
  /** `message` is shown on the messages page, so it must never contain mail or tokens. */
  constructor(readonly kind: GmailErrorKind, message: string) {
    super(message);
  }
}
