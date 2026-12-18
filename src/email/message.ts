/** Turn a message from the Gmail API into the neutral shape that receiving apps get. */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { addressParser, decodeWords } from 'postal-mime';
import type { EmailAddress, EmailAttachment, EmailMessage, EmailWarning } from '../../contract/email-intake';
import type { GmailMessage, GmailPart } from '../google/gmail';
import { readAuthentication } from './authentication';
import { htmlToText } from './html-to-text';

const MAX_TEXT = 200_000;

/** Opens the bytes of a part that Gmail keeps separately. */
export type OpenAttachment = (attachmentId: string) => Promise<ReadableStream<Uint8Array>>;
export type AttachmentLink = (partId: string) => Promise<{ url: string; urlExpiresAt: string }>;

export async function readMessage(
  message: GmailMessage,
  open: OpenAttachment,
  link: AttachmentLink,
): Promise<{ message: EmailMessage; warnings: EmailWarning[] }> {
  const warnings: EmailWarning[] = [];
  const { bodies, files } = sortParts(message.payload);
  const texts = { plain: [] as string[], html: [] as string[] };
  for (const part of bodies) texts[isHtml(part) ? 'html' : 'plain'].push(await partText(part, open));

  const html = texts.html.length ? texts.html.join('\n') : null;
  const htmlText = html === null ? null : clean(htmlToText(html));
  const text = texts.plain.length ? clean(texts.plain.join('\n')) : (htmlText ?? '');

  const all = (name: string) => headers(message.payload, name);
  const first = (name: string) => decodeWords(all(name)[0] ?? '').trim();
  const senders = all('from').flatMap(addresses);
  const from = senders.length === 1 && all('from').length === 1 ? senders[0] : null;
  if (!from) warnings.push('sender_unclear');
  if (text.length > MAX_TEXT) warnings.push('text_truncated');
  if (htmlText && htmlText.length > MAX_TEXT) warnings.push('html_text_truncated');

  const attachments: EmailAttachment[] = [];
  for (const part of files) {
    const bytes = await openPart(part, open);
    if (!bytes) {
      if (!warnings.includes('attachment_unavailable')) warnings.push('attachment_unavailable');
      continue;
    }
    const id = partIdOf(part);
    attachments.push({
      id,
      name: fileName(part),
      type: (part.mimeType || 'application/octet-stream').toLowerCase(),
      ...(await measure(bytes)),
      inline: isShownInline(part, html),
      ...(await link(id)),
    });
  }

  const sentAt = new Date(first('date').replace(/\s*\([^)]*\)\s*$/, ''));
  return {
    message: {
      id: message.id,
      threadId: message.threadId,
      internetMessageId: first('message-id') || null,
      from,
      replyTo: all('reply-to').flatMap(addresses),
      to: all('to').flatMap(addresses),
      cc: all('cc').flatMap(addresses),
      subject: clean(first('subject')),
      receivedAt: new Date(Number(message.internalDate)).toISOString(),
      sentAt: Number.isNaN(sentAt.getTime()) ? null : sentAt.toISOString(),
      text: cut(text),
      htmlText: htmlText === null ? null : cut(htmlText),
      attachments,
      authentication: readAuthentication(all('authentication-results'), from?.address ?? null),
    },
    warnings,
  };
}

/** Find an attachment again by the id that was sent to the receiving app. */
export function findAttachment(message: GmailMessage, partId: string): GmailPart | null {
  return sortParts(message.payload).files.find((part) => partIdOf(part) === partId) ?? null;
}

/** The bytes of a part, or null when Gmail gives neither the bytes nor an id to get them with. */
export async function openPart(part: GmailPart, open: OpenAttachment): Promise<ReadableStream<Uint8Array> | null> {
  if (part.body?.attachmentId) return open(part.body.attachmentId);
  if (part.body?.data === undefined && part.body?.size !== 0) return null;
  return new Blob([Buffer.from(part.body.data ?? '', 'base64url')]).stream();
}

/** Who sent it and about what, for the messages page. */
export function summaryOf(message: EmailMessage): { sender: string; subject: string; received: number } {
  return {
    sender: (message.from?.address ?? '(unclear)').slice(0, 200),
    subject: message.subject.slice(0, 200),
    received: Date.parse(message.receivedAt),
  };
}

// Parts

/** A message that is only a file has one part, and Gmail gives that an empty id. */
const partIdOf = (part: GmailPart): string => part.partId || '0';
const isHtml = (part: GmailPart): boolean => part.mimeType?.toLowerCase() === 'text/html';

function sortParts(root: GmailPart): { bodies: GmailPart[]; files: GmailPart[] } {
  const bodies: GmailPart[] = [];
  const files: GmailPart[] = [];
  const visit = (part: GmailPart) => {
    const type = part.mimeType?.toLowerCase() ?? '';
    if (type.startsWith('multipart/')) {
      for (const child of part.parts ?? []) visit(child);
      return;
    }
    const marked = /^\s*attachment\b/i.test(headers(part, 'content-disposition')[0] ?? '');
    const isBody = (type === 'text/plain' || type === 'text/html' || !type) && !part.filename && !marked;
    // A forwarded message (message/rfc822) is one file. Its own parts are not looked into.
    (isBody ? bodies : files).push(part);
  };
  visit(root);
  return { bodies, files };
}

function headers(part: GmailPart, name: string): string[] {
  return (part.headers ?? []).filter((h) => h.name.toLowerCase() === name).map((h) => h.value);
}

async function partText(part: GmailPart, open: OpenAttachment): Promise<string> {
  const stream = await openPart(part, open);
  if (!stream) return '';
  const bytes = await new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8, so use the character set the sender declared.
  }
  const charset = /charset\s*=\s*"?([^\s";]+)/i.exec(headers(part, 'content-type')[0] ?? '')?.[1];
  try {
    return new TextDecoder(charset ?? 'windows-1252').decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

async function measure(stream: ReadableStream<Uint8Array>): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  const reader = stream.getReader();
  let size = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    hash.update(next.value);
    size += next.value.length;
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Shown inside the message: the HTML points at it by Content-ID. The sender's word
 * "inline" is not enough, because some mail programs use it for real attachments.
 */
function isShownInline(part: GmailPart, html: string | null): boolean {
  const contentId = /<([^<>\s]+)>/.exec(headers(part, 'content-id')[0] ?? '')?.[1];
  if (!contentId || !html || !part.mimeType?.toLowerCase().startsWith('image/')) return false;
  return html.includes(`cid:${contentId}`) || html.includes(`cid:${encodeURIComponent(contentId)}`);
}

// Text

function addresses(header: string): EmailAddress[] {
  return addressParser(header)
    .flatMap((entry) => entry.group ?? [entry])
    .filter((entry) => entry.address)
    .map((entry) => ({ name: clean(entry.name), address: entry.address!.trim() }));
}

/** Last part of any path, without control characters. */
function fileName(part: GmailPart): string {
  const name = clean(decodeWords(part.filename ?? '')).split(/[\\/]/).at(-1)!.replace(/[\n\t]/g, ' ').trim();
  return name.slice(0, 255).toWellFormed() || 'unnamed';
}

/** Plain line breaks, and no control characters. */
const clean = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').toWellFormed();

const cut = (text: string): string => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT).toWellFormed() : text);
