/**
 * The few Gmail API calls this server makes.
 * https://developers.google.com/workspace/gmail/api/reference/rest
 */
import { type Fetcher, limitedJson } from '../http';
import { attachmentBytes } from './attachment-stream';
import { GmailError } from './errors';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const PAGE_SIZE = 500;
/** Message text arrives inside this JSON; attachments don't. */
const MAX_MESSAGE_JSON = 10 * 1024 * 1024;

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  /** `data` holds small text parts. Otherwise `attachmentId` says where to get the bytes. */
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate: string;
  payload: GmailPart;
}

interface MessageRef {
  id: string;
  labelIds?: string[];
}

interface LabelChange {
  message: MessageRef;
  labelIds?: string[];
}

interface HistoryPage {
  history?: { messagesAdded?: { message: MessageRef }[]; labelsAdded?: LabelChange[]; labelsRemoved?: LabelChange[] }[];
  nextPageToken?: string;
  historyId: string;
}

export interface TokenSource {
  accessToken(rejected?: string): Promise<string>;
}

const QUOTA_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'quotaExceeded'];

export class GmailClient {
  constructor(
    private readonly tokens: TokenSource,
    private readonly fetcher: Fetcher,
  ) {}

  async historyId(): Promise<string> {
    return (await this.json<{ historyId: string }>('/profile')).historyId;
  }

  async labels(): Promise<{ id: string; name: string }[]> {
    return (await this.json<{ labels?: { id: string; name: string }[] }>('/labels')).labels ?? [];
  }

  async createLabel(name: string): Promise<string> {
    const body = { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' };
    return (await this.json<{ id: string }>('/labels', { method: 'POST', body: JSON.stringify(body) })).id;
  }

  /** Ids of all messages with a label, page by page. Gmail leaves out Spam and Trash. */
  async *messagesWithLabel(labelId: string): AsyncGenerator<string[]> {
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ labelIds: labelId, maxResults: String(PAGE_SIZE), ...(pageToken ? { pageToken } : {}) });
      const page = await this.json<{ messages?: { id: string }[]; nextPageToken?: string }>(`/messages?${query}`);
      yield (page.messages ?? []).map((m) => m.id);
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  /**
   * Messages that arrived with the label, or were given it, since `cursor`, and labelled ones
   * that were taken out of Spam or Trash. Throws "missing" when the cursor has expired.
   */
  async *newSince(cursor: string, labelId: string): AsyncGenerator<{ ids: string[]; rescued: string[]; cursor: string }> {
    let next: string | undefined;
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams([
        ['startHistoryId', cursor],
        ['labelId', labelId],
        ['historyTypes', 'messageAdded'],
        ['historyTypes', 'labelAdded'],
        ['historyTypes', 'labelRemoved'],
        ['maxResults', String(PAGE_SIZE)],
        ...(pageToken ? [['pageToken', pageToken]] : []),
      ]);
      const page = await this.json<HistoryPage>(`/history?${query}`);
      const ids = new Set<string>();
      const rescued = new Set<string>();
      for (const record of page.history ?? []) {
        for (const { message } of record.messagesAdded ?? []) {
          if (!message.labelIds || message.labelIds.includes(labelId)) ids.add(message.id);
        }
        for (const { message, labelIds } of record.labelsAdded ?? []) if (labelIds?.includes(labelId)) ids.add(message.id);
        for (const { message, labelIds } of record.labelsRemoved ?? []) if (labelIds?.some((l) => l === 'SPAM' || l === 'TRASH')) rescued.add(message.id);
      }
      // The first page's position. A later page may name a newer one, and something that
      // arrived between the two would be passed over. Reading a little twice does no harm.
      next ??= page.historyId;
      yield { ids: [...ids], rescued: [...rescued], cursor: next };
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  message(id: string): Promise<GmailMessage> {
    return this.json<GmailMessage>(`/messages/${encodeURIComponent(id)}?format=full`, {}, MAX_MESSAGE_JSON);
  }

  /** Swap one label for another. Doing it twice changes nothing. */
  async moveLabel(messageId: string, fromLabelId: string, toLabelId: string): Promise<void> {
    await this.json(`/messages/${encodeURIComponent(messageId)}/modify`, {
      method: 'POST',
      body: JSON.stringify({ addLabelIds: [toLabelId], removeLabelIds: [fromLabelId] }),
    }, MAX_MESSAGE_JSON);
  }

  /** Attachment bytes, decoded as they arrive, so a large file never sits in memory. */
  async attachment(messageId: string, attachmentId: string): Promise<ReadableStream<Uint8Array>> {
    const path = `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const response = await this.call(path, {}, 120_000);
    if (!response.body) throw new GmailError('busy', 'Gmail sent an empty attachment');
    return attachmentBytes(response.body);
  }

  private async json<T>(path: string, init: RequestInit = {}, max = 2 * 1024 * 1024): Promise<T> {
    const response = await this.call(path, init, 30_000);
    try {
      return await limitedJson<T>(response, max);
    } catch (error) {
      if (error instanceof Error && error.message === 'Response too large') {
        throw new GmailError('refused', 'The text of this message is too large');
      }
      throw new GmailError('busy', 'Gmail sent an unreadable answer');
    }
  }

  private async call(path: string, init: RequestInit, timeout: number): Promise<Response> {
    let token = await this.tokens.accessToken();
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetcher(BASE + path, {
          ...init,
          redirect: 'manual',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
          signal: AbortSignal.timeout(timeout),
        });
      } catch {
        throw new GmailError('busy', 'Gmail did not answer');
      }
      if (response.ok) return response;
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        token = await this.tokens.accessToken(token);
        continue;
      }
      throw await errorFrom(response);
    }
  }
}

async function errorFrom(response: Response): Promise<GmailError> {
  const { status } = response;
  let reason = '';
  try {
    const { error } = await limitedJson<{ error?: { errors?: { reason?: string }[] } }>(response);
    reason = String(error?.errors?.[0]?.reason ?? '').replace(/[^A-Za-z]/g, '').slice(0, 40);
  } catch {
    // The status is enough.
  }
  const detail = `HTTP ${status}${reason ? `, ${reason}` : ''}`;
  if (status === 404) return new GmailError('missing', `Not found in Gmail (${detail})`);
  if (status === 429 || status >= 500 || (status === 403 && QUOTA_REASONS.includes(reason))) return new GmailError('busy', `Gmail is busy (${detail})`);
  return new GmailError('refused', `Gmail refused the request (${detail})`);
}
