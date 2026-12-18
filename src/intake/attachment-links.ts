/**
 * Links that let a receiving app fetch an attachment without access to Gmail.
 * A link names one attachment, works for seven days, and is sealed, so it can't be
 * guessed or changed. The bytes stay in Gmail and are streamed through on request.
 */
import { seal, unseal } from '../crypto';
import { findAttachment, openPart } from '../email/message';
import { GmailError } from '../google/errors';
import type { Services } from '../services';

const PURPOSE = 'attachment-link';
const VALID_FOR = 7 * 24 * 3600 * 1000;

interface Link {
  mailbox: string;
  route: string;
  messageId: string;
  partId: string;
  expires: number;
}

export async function attachmentLink(services: Services, route: string, messageId: string, partId: string) {
  const { config, env } = services;
  const link: Link = { mailbox: config.mailbox, route, messageId, partId, expires: Date.now() + VALID_FOR };
  const token = await seal(link, env.TOKEN_ENCRYPTION_KEY, PURPOSE);
  return { url: `${config.publicUrl}/attachments/${token}`, urlExpiresAt: new Date(link.expires).toISOString() };
}

export async function serveAttachment(services: Services, token: string): Promise<Response> {
  const { config, env, gmail } = services;
  let link: Link;
  try {
    link = await unseal<Link>(token, env.TOKEN_ENCRYPTION_KEY, PURPOSE);
  } catch {
    return answer('Not found', 404);
  }
  if (link.expires <= Date.now()) return answer('This link has expired', 410);
  // Removing a route from the settings also ends its links.
  if (link.mailbox !== config.mailbox || !config.routes.some((route) => route.name === link.route)) return answer('Not found', 404);
  try {
    // Gmail does not promise that attachment ids stay the same, so look the part up again.
    const part = findAttachment(await gmail.message(link.messageId), link.partId);
    const bytes = part && (await openPart(part, (id) => gmail.attachment(link.messageId, id)));
    if (!bytes) return answer('Not found', 404);
    return new Response(bytes as BodyInit, {
      headers: {
        // Never the type the sender claims: a browser must not open it as a page on this site.
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (!(error instanceof GmailError)) throw error;
    return error.kind === 'missing' ? answer('The message is no longer in Gmail', 404) : answer('Gmail is not available right now', 503);
  }
}

const answer = (text: string, status: number) => new Response(text, { status, headers: { 'Cache-Control': 'no-store' } });
