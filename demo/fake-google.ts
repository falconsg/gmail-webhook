/**
 * A stand-in for Google's sign-in and the Gmail API, with made-up mail, in memory.
 * Paths, field names, paging and error bodies follow the public reference:
 *   https://developers.google.com/workspace/gmail/api/reference/rest
 *   https://developers.google.com/workspace/gmail/api/guides/handle-errors
 */
import { Buffer } from 'node:buffer';
import type { GmailMessage, GmailPart } from '../src/google/gmail';

const SCOPE_PREFIX = 'https://www.googleapis.com/auth/';

/** A message before it is in the mailbox. Files are kept apart from the parts, as Gmail does. */
export interface Mail {
  payload: GmailPart;
  /** Attachment id to bytes. */
  files?: Record<string, Uint8Array>;
  receivedAt: string;
}

interface Stored extends GmailMessage {
  labelIds: string[];
  files: Record<string, Uint8Array>;
}

interface HistoryRecord {
  id: number;
  kind: 'messageAdded' | 'labelAdded' | 'labelRemoved';
  messageId: string;
  labelIds: string[];
}

export class FakeGoogle {
  readonly messages = new Map<string, Stored>();
  readonly labels = new Map<string, string>([['INBOX', 'INBOX'], ['SPAM', 'SPAM'], ['TRASH', 'TRASH']]); // id to name
  /** Every API call, as "GET /messages". */
  readonly calls: string[] = [];
  /** Answer the next API calls with these instead, first one first. */
  readonly failures: { status: number; reason: string }[] = [];
  grantedScope = 'gmail.modify';
  signedOut = false;
  pageSize = 500;

  private readonly history: HistoryRecord[] = [];
  private oldestHistoryId = 0;
  private clock = 1000;
  private token = 0;
  private counter = 0;

  constructor(readonly mailbox: string) {}

  // What people and other mail servers do

  addLabel(name: string): string {
    const id = `Label_${this.labels.size}`;
    this.labels.set(id, name);
    return id;
  }

  labelId(name: string): string {
    return [...this.labels].find(([, n]) => n === name)![0];
  }

  receive(mail: Mail, ...labelNames: string[]): string {
    const id = `18c2f0a0${(++this.counter).toString(16).padStart(8, '0')}`;
    const labelIds = ['INBOX', ...labelNames.map((name) => this.labelId(name))];
    this.messages.set(id, {
      id,
      threadId: id,
      labelIds,
      internalDate: String(Date.parse(mail.receivedAt)),
      payload: mail.payload,
      files: mail.files ?? {},
    });
    this.record('messageAdded', id, labelIds);
    return id;
  }

  label(messageId: string, name: string): void {
    const labelId = this.labelId(name);
    this.messages.get(messageId)!.labelIds.push(labelId);
    this.record('labelAdded', messageId, [labelId]);
  }

  unlabel(messageId: string, name: string): void {
    const labelId = this.labelId(name);
    const message = this.messages.get(messageId)!;
    message.labelIds = message.labelIds.filter((l) => l !== labelId);
    this.record('labelRemoved', messageId, [labelId]);
  }

  labelsOf(messageId: string): string[] {
    return this.messages.get(messageId)!.labelIds.map((id) => this.labels.get(id)!);
  }

  /** Gmail keeps history for a limited time. Forget all of it. */
  expireHistory(): void {
    this.oldestHistoryId = ++this.clock;
    this.history.length = 0;
  }

  private record(kind: HistoryRecord['kind'], messageId: string, labelIds: string[]) {
    this.history.push({ id: ++this.clock, kind, messageId, labelIds: [...labelIds] });
  }

  // The API

  /** Only answers for Google's addresses. */
  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    if (url.href === 'https://oauth2.googleapis.com/token') return this.tokens(new URLSearchParams(String(init.body)));
    if (url.href === 'https://oauth2.googleapis.com/revoke') return Response.json({});
    const path = url.pathname.replace(/^\/gmail\/v1\/users\/me/, '');
    if (url.origin !== 'https://gmail.googleapis.com' || path === url.pathname) throw new Error(`The simulated Google has no ${url.origin}`);

    this.calls.push(`${method} ${path}`);
    if (new Headers(init.headers).get('authorization') !== `Bearer access-${this.token}`) return failure(401, 'authError', 'Invalid Credentials');
    const planned = this.failures.shift();
    if (planned) return failure(planned.status, planned.reason, planned.reason);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    return this.api(method, path, url.searchParams, body);
  };

  /** Make the current access token stop working, as happens after an hour. */
  expireAccessToken(): void {
    this.token++;
  }

  private tokens(form: URLSearchParams): Response {
    if (form.get('grant_type') === 'refresh_token' && (this.signedOut || form.get('refresh_token') !== 'refresh')) {
      return Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 });
    }
    this.token++;
    return Response.json({
      access_token: `access-${this.token}`,
      expires_in: 3599,
      ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: 'refresh' } : {}),
      scope: SCOPE_PREFIX + this.grantedScope,
      token_type: 'Bearer',
    });
  }

  private api(method: string, path: string, query: URLSearchParams, body: Record<string, any>): Response {
    const [, resource, id, sub, subId] = path.split('/');
    const message = resource === 'messages' && id ? this.messages.get(id) : undefined;
    if (resource === 'messages' && id && !message) return failure(404, 'notFound', 'Requested entity was not found.');

    if (path === '/profile') return json({ emailAddress: this.mailbox, messagesTotal: this.messages.size, historyId: String(this.clock) });
    if (path === '/labels' && method === 'GET') return json({ labels: [...this.labels].map(([labelId, name]) => ({ id: labelId, name })) });
    if (path === '/labels') return this.mayModify() ?? json({ id: this.addLabel(body.name), name: body.name, type: 'user' });
    if (path === '/messages') return this.listMessages(query);
    if (path === '/history') return this.listHistory(query);
    if (message && sub === 'attachments') {
      const bytes = message.files[subId];
      return bytes ? json({ size: bytes.length, data: Buffer.from(bytes).toString('base64url') }) : failure(404, 'notFound', 'Requested entity was not found.');
    }
    if (message && sub === 'modify') {
      const refused = this.mayModify();
      if (refused) return refused;
      for (const labelId of body.addLabelIds ?? []) {
        if (!message.labelIds.includes(labelId)) {
          message.labelIds.push(labelId);
          this.record('labelAdded', message.id, [labelId]);
        }
      }
      for (const labelId of body.removeLabelIds ?? []) if (message.labelIds.includes(labelId)) this.unlabel(message.id, this.labels.get(labelId)!);
      return json({ id: message.id, threadId: message.threadId, labelIds: message.labelIds });
    }
    if (message && !sub) {
      const { files: _, ...resourceBody } = message;
      return json(resourceBody);
    }
    return failure(404, 'notFound', 'Not Found');
  }

  private mayModify(): Response | null {
    return this.grantedScope === 'gmail.modify' ? null : failure(403, 'insufficientPermissions', 'Request had insufficient authentication scopes.');
  }

  private listMessages(query: URLSearchParams): Response {
    const labelIds = query.getAll('labelIds');
    const all = [...this.messages.values()]
      .filter((m) => labelIds.every((l) => m.labelIds.includes(l)) && !m.labelIds.includes('SPAM') && !m.labelIds.includes('TRASH'))
      .reverse();
    const { items, nextPageToken } = this.paged(all, query);
    return json({
      ...(items.length ? { messages: items.map(({ id, threadId }) => ({ id, threadId })) } : {}),
      ...(nextPageToken ? { nextPageToken } : {}),
      resultSizeEstimate: all.length,
    });
  }

  private listHistory(query: URLSearchParams): Response {
    const start = Number(query.get('startHistoryId'));
    if (start < this.oldestHistoryId) return failure(404, 'notFound', 'Requested entity was not found.');
    const labelId = query.get('labelId');
    const types = query.getAll('historyTypes');
    const found = this.history.filter(
      (r) => r.id > start && (!types.length || types.includes(r.kind)) && (!labelId || this.messages.get(r.messageId)?.labelIds.includes(labelId)),
    );
    const { items, nextPageToken } = this.paged(found, query);
    const history = items.map((r) => {
      const ref = { id: r.messageId, threadId: r.messageId, labelIds: this.messages.get(r.messageId)!.labelIds };
      return {
        id: String(r.id),
        messages: [{ id: r.messageId, threadId: r.messageId }],
        ...(r.kind === 'messageAdded' ? { messagesAdded: [{ message: { ...ref, labelIds: r.labelIds } }] } : {}),
        ...(r.kind === 'labelAdded' ? { labelsAdded: [{ message: ref, labelIds: r.labelIds }] } : {}),
        ...(r.kind === 'labelRemoved' ? { labelsRemoved: [{ message: ref, labelIds: r.labelIds }] } : {}),
      };
    });
    return json({ ...(history.length ? { history } : {}), ...(nextPageToken ? { nextPageToken } : {}), historyId: String(this.clock) });
  }

  private paged<T>(all: T[], query: URLSearchParams): { items: T[]; nextPageToken: string | null } {
    const from = Number(query.get('pageToken') ?? 0);
    const size = Math.min(Number(query.get('maxResults') ?? 100), this.pageSize);
    return { items: all.slice(from, from + size), nextPageToken: from + size < all.length ? String(from + size) : null };
  }
}

/** Google's JSON is indented, which matters to code that reads it as a stream. */
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value, null, 2), { status, headers: { 'Content-Type': 'application/json; charset=UTF-8' } });

const failure = (status: number, reason: string, message: string) =>
  json({ error: { errors: [{ domain: status === 403 ? 'usageLimits' : 'global', reason, message }], code: status, message } }, status);
