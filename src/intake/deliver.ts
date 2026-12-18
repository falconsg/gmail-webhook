/**
 * Deliver one message: read it from Gmail, sign it, and POST it to the route's app.
 *
 * Mail is fetched again for every attempt, so no message text has to be stored.
 * The event id is the same every time, which lets the app ignore repeats.
 */
import { CONTRACT_VERSION, type EmailEvent } from '../../contract/email-intake';
import type { Route } from '../config';
import { sha256 } from '../crypto';
import { readMessage, summaryOf } from '../email/message';
import { GmailError } from '../google/errors';
import type { GmailMessage } from '../google/gmail';
import type { Services } from '../services';
import { signedHeaders } from '../signature';
import type { MessageRow } from '../store/store';
import { attachmentLink } from './attachment-links';

const ANSWER_TIMEOUT = 30_000;
/** CONTRACT.md promises receiving apps that a body is never larger. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** `unavailable`: the app or Gmail can't be used right now, so other messages would fail too. */
export type Outcome = { result: 'delivered' | 'skipped' | 'failed' | 'signed_out'; note: string | null; unavailable?: boolean };

/** Too many requests, and what proxies answer when the app behind them is down. */
const UNAVAILABLE = [429, 502, 503, 504];

class DeliveryError extends Error {
  constructor(message: string, readonly unavailable = false) {
    super(message);
  }
}

export const eventId = async (mailbox: string, route: string, messageId: string): Promise<string> =>
  `em_${await sha256([mailbox, route, messageId].join('\n'))}`;

export async function deliver(services: Services, route: Route, labelId: string, row: MessageRow): Promise<Outcome> {
  const { store } = services;
  const outcome = await attempt(services, route, labelId, row);
  const { result, note } = outcome;
  const now = Date.now();
  if (result === 'failed') await store.fail(row.id, row.attempts, note ?? 'Failed', now);
  else if (result === 'signed_out') await store.release(row.id, row.attempts, now);
  else await store.finish(row.id, row.attempts, result, note, result === 'delivered' && route.moveTo !== null, now);
  return outcome;
}

async function attempt(services: Services, route: Route, labelId: string, row: MessageRow): Promise<Outcome> {
  const { gmail, store, config } = services;
  try {
    let found: GmailMessage;
    try {
      found = await gmail.message(row.messageId);
    } catch (error) {
      if (error instanceof GmailError && error.kind === 'missing') return { result: 'skipped', note: 'It was deleted from Gmail' };
      throw error;
    }
    const labels = found.labelIds ?? [];
    if (labels.includes('TRASH') || labels.includes('SPAM')) return { result: 'skipped', note: 'It is in Spam or Trash' };
    if (!row.byHand && !labels.includes(labelId)) return { result: 'skipped', note: 'The label was removed before delivery' };

    const { message, warnings } = await readMessage(
      found,
      (attachmentId) => gmail.attachment(row.messageId, attachmentId),
      (partId) => attachmentLink(services, route.name, row.messageId, partId),
    );
    const { sender, subject, received } = summaryOf(message);
    await store.describe(row.id, sender, subject, received);

    const event: EmailEvent = {
      version: CONTRACT_VERSION,
      type: 'email.received',
      id: await eventId(config.mailbox, route.name, row.messageId),
      route: route.name,
      mailbox: config.mailbox,
      message,
      warnings,
    };
    await post(services, route, event);
    return { result: 'delivered', note: null };
  } catch (error) {
    if (error instanceof GmailError) {
      if (error.kind === 'signed_out') return { result: 'signed_out', note: error.message, unavailable: true };
      return { result: 'failed', note: error.message, unavailable: error.kind === 'busy' };
    }
    if (error instanceof DeliveryError) return { result: 'failed', note: error.message, unavailable: error.unavailable };
    console.error(JSON.stringify({ event: 'message_error', route: route.name, message: error instanceof Error ? error.message : 'unknown' }));
    return { result: 'failed', note: 'This server could not process the message. The server log has details.' };
  }
}

async function post({ fetcher }: Services, route: Route, event: EmailEvent): Promise<void> {
  const body = JSON.stringify(event);
  if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) throw new DeliveryError('The message is too large to deliver');
  let response: Response;
  try {
    response = await fetcher(route.url, {
      method: 'POST',
      redirect: 'manual', // a signed message goes to the configured address and nowhere else
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'gmail-webhook', ...(await signedHeaders(event.id, body, route.signingSecret)) },
      body,
      signal: AbortSignal.timeout(ANSWER_TIMEOUT),
    });
  } catch (error) {
    const late = error instanceof Error && error.name === 'TimeoutError';
    throw new DeliveryError(late ? 'The app did not answer within 30 seconds' : 'The app could not be reached', true);
  }
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw new DeliveryError(`The app answered with HTTP ${response.status}`, UNAVAILABLE.includes(response.status));
}
