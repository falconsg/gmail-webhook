/**
 * Receiving end of the email intake contract, version 1.0.
 *
 * Copy this one file into an app that receives email from gmail-webhook. It needs
 * nothing else and runs on Cloudflare Workers, Node 22 and browsers alike.
 * CONTRACT.md explains every field.
 *
 * Copyright Falcon Software Group (falconsg.com). Licensed under Apache 2.0.
 */

export const CONTRACT_VERSION = '1.0';

export interface EmailEvent {
  /** Contract version, "major.minor". Accept any 1.x and ignore fields you don't know. */
  version: string;
  type: 'email.received';
  /** Stable for one message on one route. Process each id once. */
  id: string;
  /** Name of the route that sent this, e.g. "invoices". */
  route: string;
  /** The mailbox being watched. */
  mailbox: string;
  message: EmailMessage;
  /** Things that could not be passed on in full. Usually empty. New values may be added. */
  warnings: (EmailWarning | (string & {}))[];
}

export type EmailWarning =
  | 'sender_unclear' // No single From address, so `from` is null.
  | 'text_truncated' // `text` was cut, usually because it was longer than 200,000 characters.
  | 'html_text_truncated' // The same for `htmlText`.
  | 'attachment_unavailable'; // The mail service listed an attachment without its contents.

export interface EmailMessage {
  /** The mail service's own id for the message. Treat it as opaque. */
  id: string;
  threadId: string;
  /** The Message-ID header, written by the sender. Not guaranteed to be present or unique. */
  internetMessageId: string | null;
  from: EmailAddress | null;
  replyTo: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  /** When the mail service received it, ISO 8601 in UTC. */
  receivedAt: string;
  /** The Date header, written by the sender. Null when missing or unreadable. */
  sentAt: string | null;
  /** The plain-text body. Made from the HTML body when there is no plain one; "" when there is neither. */
  text: string;
  /** The HTML body turned into plain text, one line per table row with " | " between cells. Null without HTML. */
  htmlText: string | null;
  attachments: EmailAttachment[];
  authentication: EmailAuthentication;
}

export interface EmailAddress {
  /** Display name, or "". Anyone can write anything here. */
  name: string;
  address: string;
}

export interface EmailAttachment {
  /** Identifies the attachment within its message. */
  id: string;
  /** File name chosen by the sender. Never use it as a path. */
  name: string;
  /** MIME type claimed by the sender. */
  type: string;
  /** Size in bytes. */
  size: number;
  /** SHA-256 of the bytes, lowercase hex. */
  sha256: string;
  /** True when the HTML body shows it as a picture, such as a logo in a signature. */
  inline: boolean;
  /** GET this for the bytes. The link works without signing in, so treat it as a secret. */
  url: string;
  /** When the link stops working, ISO 8601 in UTC. */
  urlExpiresAt: string;
}

export interface EmailAuthentication {
  /** The server that did the checks, or null when there are no results to trust. */
  checkedBy: string | null;
  /** True only when DMARC passed for the domain in `from.address`, or for the domain it belongs to. */
  senderVerified: boolean;
  spf: EmailCheck | null;
  /** One entry per signature. */
  dkim: EmailCheck[];
  dmarc: EmailCheck | null;
}

export interface EmailCheck {
  /** "pass", "fail", "none", "neutral", "softfail", "temperror", "permerror", ... Only "pass" is a pass. */
  result: string;
  /** The domain the result is about. */
  domain: string | null;
}

export class IntakeError extends Error {
  /** The HTTP status to answer with. */
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
    this.name = 'IntakeError';
  }
}

const TOLERANCE_SECONDS = 5 * 60;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Check a delivery and return what it says. Throws IntakeError when the request
 * is not genuine. A genuine request can still be a repeat: look up `event.id`
 * before acting, and answer 200 if you already have it.
 */
export async function readEmailEvent(request: Request, secret: string, now = Date.now()): Promise<EmailEvent> {
  const id = request.headers.get('webhook-id') ?? '';
  const timestamp = request.headers.get('webhook-timestamp') ?? '';
  const signatures = request.headers.get('webhook-signature') ?? '';
  if (!id || !/^\d{1,12}$/.test(timestamp) || !signatures) throw new IntakeError('Missing signature', 401);
  if (Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) throw new IntakeError('Timestamp too old or too new', 401);

  const body = await readLimited(request.body, MAX_BODY_BYTES, () => new IntakeError('Body too large', 413));
  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);

  const keyBytes = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  let genuine = false;
  for (const signature of signatures.split(' ').slice(0, 5)) {
    // 32 bytes in base64. More than one signature is sent while a secret is being replaced.
    const value = /^v1,([A-Za-z0-9+/]{43}=)$/.exec(signature)?.[1];
    if (value && (await crypto.subtle.verify('HMAC', key, Uint8Array.from(atob(value), (c) => c.charCodeAt(0)), signed))) genuine = true;
  }
  if (!genuine) throw new IntakeError('Wrong signature', 401);

  let event: EmailEvent;
  try {
    event = JSON.parse(new TextDecoder().decode(body)) as EmailEvent;
  } catch {
    throw new IntakeError('Body is not JSON', 400);
  }
  if (event?.type !== 'email.received' || !/^1\.\d+$/.test(event.version)) throw new IntakeError('Unsupported event', 400);
  if (event.id !== id) throw new IntakeError('Ids do not match', 400);
  return event;
}

/** Download an attachment and check that it is complete and unchanged. */
export async function downloadAttachment(
  attachment: EmailAttachment,
  options: { maxBytes?: number; fetcher?: (url: string, init?: RequestInit) => Promise<Response> } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const { maxBytes = 50 * 1024 * 1024, fetcher = (url, init) => fetch(url, init) } = options;
  if (attachment.size > maxBytes) throw new IntakeError('Attachment too large', 413);
  const response = await fetcher(attachment.url, { redirect: 'manual', signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new IntakeError(`Attachment could not be downloaded (HTTP ${response.status})`, 502);
  const changed = () => new IntakeError('Attachment does not match its description', 502);
  const bytes = await readLimited(response.body, attachment.size, changed);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (bytes.length !== attachment.size || hex !== attachment.sha256) throw changed();
  return bytes;
}

/** Read at most `max` bytes, straight into one block, so that a large file is in memory only once. */
async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  max: number,
  tooLarge: () => Error,
): Promise<Uint8Array<ArrayBuffer>> {
  const all = new Uint8Array(max);
  let size = 0;
  if (stream) {
    const reader = stream.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (size + next.value.length > max) {
        await reader.cancel();
        throw tooLarge();
      }
      all.set(next.value, size);
      size += next.value.length;
    }
  }
  return all.subarray(0, size);
}
