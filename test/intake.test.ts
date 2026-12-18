/** Finding, delivering, retrying and parking, against the simulated Gmail. */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadAttachment } from '../contract/email-intake';
import { connectDemo } from '../demo/environment';
import { filePart, INVOICE_PDF, MAIL, mail, note, textPart } from '../demo/mail';
import { GmailClient } from '../src/google/gmail';
import { MAX_ATTEMPTS, RETRY_AFTER } from '../src/store/store';
import { handleRequest } from '../src/web/router';
import { type Harness, harness } from './helpers';

const MINUTE = 60_000;
beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-15T12:00:00Z') }));
afterEach(() => vi.useRealTimers());
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

const status = async (h: Harness, messageId: string) =>
  (await h.services.store.list(['before', 'queued', 'delivered', 'parked', 'dismissed', 'skipped'], 100)).find((m) => m.messageId === messageId);

describe('finding messages', () => {
  it('leaves messages alone that had the label before, and delivers new ones once', async () => {
    const h = await harness();
    const old = h.google.receive(note('old'), 'Invoices');
    await h.run();
    h.google.receive(note('new'), 'Invoices');
    h.google.receive(note('unlabelled'));
    await h.run();
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual(['new']);
    expect((await status(h, old))?.status).toBe('before');
  });

  it('delivers an older message when a person gives it the label', async () => {
    const h = await harness();
    const id = h.google.receive(note('from the inbox'));
    await h.run();
    h.google.label(id, 'Invoices');
    await h.run();
    expect(h.received).toHaveLength(1);
  });

  it('does not miss a message that arrives while the first look is failing', async () => {
    const h = await harness();
    // The label listing fails once, after the history position was taken.
    let failOnce = true;
    h.services.gmail.messagesWithLabel = async function* (this: typeof h.services.gmail, label: string) {
      if (failOnce) {
        failOnce = false;
        throw new Error('connection lost');
      }
      yield* Object.getPrototypeOf(this).messagesWithLabel.call(this, label);
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await h.run())[0].problem).toBeTruthy();
    h.google.receive(note('just then'), 'Invoices');
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual(['just then']);
  });

  it('reads many pages', async () => {
    const h = await harness();
    h.google.pageSize = 2;
    for (let i = 0; i < 5; i++) h.google.receive(note(`old ${i}`), 'Invoices');
    await h.run();
    for (let i = 0; i < 5; i++) h.google.receive(note(`new ${i}`), 'Invoices');
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual([0, 1, 2, 3, 4].map((i) => `new ${i}`));
  });

  it('lists the label again when Gmail has dropped the history, without repeats', async () => {
    const h = await harness();
    h.google.receive(note('old'), 'Invoices');
    await h.run();
    h.google.receive(note('first'), 'Invoices');
    await h.run();
    h.google.receive(note('missed'), 'Invoices');
    h.google.expireHistory();
    expect((await h.run())[0].found).toEqual({ queued: 1, how: 'listed' });
    expect((await h.run())[0].found).toEqual({ queued: 0, how: 'history' });
    expect(h.received.map((e) => e.message.subject)).toEqual(['first', 'missed']);
  });

  it('skips messages in Spam, deleted, or no longer labelled, and takes them when labelled again', async () => {
    const h = await harness();
    await h.run();
    const spam = h.google.receive(note('spam'), 'Invoices', 'SPAM');
    const gone = h.google.receive(note('gone'), 'Invoices');
    const find = h.services.gmail.message.bind(h.services.gmail);
    h.services.gmail.message = async (id) => {
      if (id === gone) h.google.messages.delete(gone);
      return find(id);
    };
    await h.run();
    expect(h.received).toHaveLength(0);
    expect([(await status(h, spam))?.status, (await status(h, gone))?.status]).toEqual(['skipped', 'skipped']);
    const message = h.google.messages.get(spam)!;
    message.labelIds = ['INBOX'];
    h.google.label(spam, 'Invoices');
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual(['spam']);
  });

  it('takes a message that is rescued from Spam, but not an old one that gets a star', async () => {
    const h = await harness();
    const old = h.google.receive(note('old'), 'Invoices');
    const early = h.google.receive(note('in Spam from the start'), 'Invoices', 'SPAM');
    await h.run();
    const id = h.google.receive(note('rescued'), 'Invoices', 'SPAM');
    await h.run();
    expect((await status(h, id))?.status).toBe('skipped');
    h.google.unlabel(id, 'SPAM');
    h.google.unlabel(early, 'SPAM');
    h.google.labels.set('STARRED', 'STARRED');
    h.google.label(old, 'STARRED');
    await h.run();
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual(['rescued', 'in Spam from the start']);
  });

  it('keeps the position of the first page, so nothing is missed that arrives between two pages', async () => {
    const pages = [{ historyId: '10', nextPageToken: 'p2' }, { historyId: '12' }];
    const gmail = new GmailClient({ accessToken: async () => 'token' }, async () => Response.json(pages.shift()));
    const cursors: string[] = [];
    for await (const page of gmail.newSince('5', 'Label_1')) cursors.push(page.cursor);
    expect(cursors).toEqual(['10', '10']);
  });

  it('shows a person what was still queued when a route is renamed or gets another label', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(note('in between'), 'Invoices');
    h.answers.push(500);
    await h.run();
    const [route] = h.services.config.routes;
    h.google.addLabel('Bills');
    h.services.config.routes = [{ ...route, label: 'Bills' }];
    await h.run();
    expect(await status(h, id)).toMatchObject({ status: 'parked', note: 'The label of this route was changed before delivery' });
    await h.services.store.resend((await status(h, id))!.id, Date.now());
    h.services.config.routes = [{ ...route, name: 'bills', label: 'Bills' }];
    await h.run();
    expect(await status(h, id)).toMatchObject({ status: 'parked', note: 'This route is no longer in the settings' });
  });

  it('reports a label that does not exist', async () => {
    const h = await harness();
    h.google.labels.delete(h.google.labelId('Invoices'));
    expect((await h.run())[0].problem).toBe('Gmail has no label "Invoices"');
    expect((await h.services.store.health())[0].problem).toContain('no label');
  });
});

describe('delivering', () => {
  it('tries again with the same id after growing pauses, then parks, then sends on request', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(MAIL.invoice, 'Invoices');
    h.answers.push(...Array(MAX_ATTEMPTS - 1).fill(500), 'drop');
    for (const pause of RETRY_AFTER) {
      await h.run();
      const seen = h.received.length;
      wait(pause - 1);
      await h.run();
      expect(h.received).toHaveLength(seen); // not a moment too early
      wait(1);
    }
    await h.run();
    expect(h.received).toHaveLength(MAX_ATTEMPTS);
    expect(await status(h, id)).toMatchObject({ status: 'parked', note: 'The app could not be reached', sender: 'billing@supply.example' });
    wait(30 * 24 * 60 * MINUTE);
    await h.run();
    expect(h.received).toHaveLength(MAX_ATTEMPTS);

    await h.services.store.resend((await status(h, id))!.id, Date.now());
    await h.run();
    expect((await status(h, id))?.status).toBe('delivered');
    expect(new Set(h.received.map((e) => e.id)).size).toBe(1);
  });

  it('holds back the rest of a route while the app is down, but not behind one bad message', async () => {
    for (const [answer, first] of [['drop', ['one']], [503, ['one']], [429, ['one']], [400, ['one', 'two']], [500, ['one', 'two']]] as const) {
      const h = await harness();
      await h.run();
      h.google.receive(note('one'), 'Invoices');
      h.google.receive(note('two'), 'Invoices');
      h.answers.push(answer);
      await h.run();
      expect(h.received.map((e) => e.message.subject), String(answer)).toEqual(first);
      await h.run();
      expect(h.received.map((e) => e.message.subject), String(answer)).toEqual(['one', 'two']);
    }
  });

  it('does not follow redirects', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(note('one'), 'Invoices');
    h.answers.push(302);
    await h.run();
    expect(h.received).toHaveLength(1);
    expect((await status(h, id))?.note).toBe('The app answered with HTTP 302');
  });

  it('parks a message that crashes the server every time', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(note('poison'), 'Invoices');
    await h.run();
    const { store } = h.services;
    await store.resend((await status(h, id))!.id, Date.now());
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      expect((await store.claim('invoices', Date.now()))?.attempts).toBe(i + 1); // claimed, then the Worker dies
      expect(await store.claim('invoices', Date.now())).toBeNull();
      wait(15 * MINUTE);
    }
    expect(await store.claim('invoices', Date.now())).toBeNull();
    expect((await status(h, id))?.status).toBe('parked');
  });

  it('records a delivery that finishes after the route was taken out of the settings', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(note('slow'), 'Invoices');
    const { store } = h.services;
    await store.addNew('invoices', [id], Date.now());
    const row = (await store.claim('invoices', Date.now()))!;
    await store.parkOthers(['other'], Date.now());
    expect((await status(h, id))?.status).toBe('parked');
    await store.finish(row.id, row.attempts, 'delivered', null, false, Date.now());
    expect((await status(h, id))?.status).toBe('delivered');
  });

  it('ignores the result of an attempt that was given up on', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(note('slow'), 'Invoices');
    h.answers.push(500);
    await h.run();
    const row = (await status(h, id))!;
    await h.services.store.finish(row.id, 99, 'delivered', null, false, Date.now());
    expect((await status(h, id))?.status).toBe('queued');
  });

  it('sends nothing for a message over the size limit that it promised', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(mail({ from: 'a@x.example', to: 'b@x.example', subject: 'x'.repeat(2.1e6), receivedAt: '2026-12-15T09:00:00Z', parts: [textPart('0', 'text/plain', '')] }), 'Invoices');
    await h.run();
    expect(h.received).toHaveLength(0);
    expect((await status(h, id))?.note).toBe('The message is too large to deliver');
  });

  it('forgets senders and subjects after 30 days, but not what was delivered', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(MAIL.lead, 'Invoices');
    await h.run();
    expect((await status(h, id))?.subject).toBe('New request from your website');
    wait(31 * 24 * 60 * MINUTE);
    await h.run();
    expect(await status(h, id)).toMatchObject({ status: 'delivered', subject: null, sender: null });
  });
});

describe('Gmail labels', () => {
  it('swaps the label after delivery, creating the new one if needed', async () => {
    const h = await harness({ moveTo: 'Invoices/Delivered' });
    await h.run();
    const id = h.google.receive(MAIL.invoice, 'Invoices');
    await h.run();
    expect(h.google.labelsOf(id)).toEqual(['INBOX', 'Invoices/Delivered']);
  });

  it('tries the swap again when Gmail is busy, without delivering again', async () => {
    const h = await harness({ moveTo: 'Done' });
    await h.run();
    const id = h.google.receive(note('one'), 'Invoices');
    const move = h.services.gmail.moveLabel.bind(h.services.gmail);
    h.services.gmail.moveLabel = (...args) => {
      h.google.failures.push({ status: 503, reason: 'backendError' });
      h.services.gmail.moveLabel = move;
      return move(...args);
    };
    expect((await h.run())[0].problem).toContain('HTTP 503');
    await h.run();
    expect(h.google.labelsOf(id)).toEqual(['INBOX', 'Done']);
    expect(h.received).toHaveLength(1);
  });

  it('delivers without changing anything when only reading was granted', async () => {
    const h = await harness({ moveTo: 'Done' }, { connect: false });
    h.google.grantedScope = 'gmail.readonly';
    expect(await connectDemo(h.services)).toBe('connected');
    await h.run();
    const id = h.google.receive(note('one'), 'Invoices');
    await h.run();
    expect(h.received).toHaveLength(1);
    expect(h.google.labelsOf(id)).toEqual(['INBOX', 'Invoices']);
    expect(h.google.calls.some((c) => c.startsWith('POST'))).toBe(false);
  });
});

describe('Google trouble', () => {
  it('backs off on quota errors and carries on', async () => {
    const h = await harness();
    await h.run();
    h.google.receive(note('one'), 'Invoices');
    h.google.failures.push({ status: 403, reason: 'rateLimitExceeded' });
    expect((await h.run())[0].problem).toBe('Gmail is busy (HTTP 403, rateLimitExceeded)');
    await h.run();
    expect(h.received).toHaveLength(1);
  });

  it('renews an access token that stopped working', async () => {
    const h = await harness();
    await h.run();
    h.google.expireAccessToken();
    h.google.receive(note('one'), 'Invoices');
    await h.run();
    wait(2 * 60 * MINUTE);
    h.google.receive(note('two'), 'Invoices');
    await h.run();
    expect(h.received).toHaveLength(2);
  });

  it('stops when Google ends the access, and catches up after connecting again', async () => {
    const h = await harness();
    await h.run();
    h.google.signedOut = true;
    h.google.expireAccessToken();
    h.google.receive(note('meanwhile'), 'Invoices');
    await h.run();
    expect(await h.services.store.connection()).toMatchObject({ status: 'needs_reconnect', data: null });
    expect(await h.run()).toEqual([]);
    h.google.signedOut = false;
    await connectDemo(h.services);
    await h.run();
    expect(h.received.map((e) => e.message.subject)).toEqual(['meanwhile']);
  });

  it('refuses the wrong mailbox and a missing permission, and stores nothing', async () => {
    const h = await harness({}, { connect: false });
    h.google.grantedScope = 'userinfo.email';
    expect(await connectDemo(h.services)).toBe('no_permission');
    h.google.grantedScope = 'gmail.readonly';
    Object.assign(h.google, { mailbox: 'someone@hvac.example' });
    expect(await connectDemo(h.services)).toBe('wrong_mailbox');
    expect(await h.services.store.connection()).toMatchObject({ status: 'disconnected', data: null });
  });

  it('stores tokens only in sealed form', async () => {
    const h = await harness();
    const { data } = await h.services.store.connection();
    expect(data).toMatch(/^v1\./);
    expect(data).not.toContain('refresh');
    expect(await h.services.google.disconnect()).toBe(true);
    expect((await h.services.store.connection()).data).toBeNull();
  });
});

describe('attachment links', () => {
  const get = (h: Harness, url: string, init?: RequestInit) => handleRequest(new Request(url, init), h.env, h.services.store, h.services.fetcher);

  it('serve the exact bytes, for seven days, and nothing else', async () => {
    const big = new Uint8Array(3_000_000).map((_, i) => (i * 31) % 251);
    const h = await harness();
    await h.run();
    h.google.receive(
      mail({
        from: 'a@x.example', to: 'b@x.example', subject: 's', receivedAt: '2026-12-15T09:00:00Z', mimeType: 'multipart/mixed',
        parts: [filePart('0', 'a.html', 'text/html', 'html', INVOICE_PDF.length), filePart('1', 'b.bin', 'application/zip', 'big', big.length)],
        files: { html: INVOICE_PDF, big },
      }),
      'Invoices',
    );
    await h.run();
    const [first, second] = h.received[0].message.attachments;
    const fetcher = (url: string) => get(h, url);
    expect(await downloadAttachment(first, { fetcher })).toEqual(INVOICE_PDF);
    expect(createHash('sha256').update(await downloadAttachment(second, { fetcher })).digest('hex')).toBe(second.sha256);
    const response = await get(h, first.url);
    expect([response.headers.get('content-type'), response.headers.get('content-disposition')]).toEqual(['application/octet-stream', 'attachment']);

    const changed = first.url.slice(0, -2) + (first.url.endsWith('AA') ? 'BB' : 'AA');
    expect((await get(h, changed)).status).toBe(404);
    expect((await get(h, `${h.services.config.publicUrl}/attachments/x`)).status).toBe(404);
    expect((await get(h, first.url, { method: 'POST' })).status).toBe(405);
    const otherRoutes = { ...h.env, ROUTES: [{ ...(h.env.ROUTES as object[])[0], name: 'other' }] };
    expect((await handleRequest(new Request(first.url), otherRoutes, h.services.store, h.services.fetcher)).status).toBe(404);
    wait(7 * 24 * 60 * MINUTE);
    expect((await get(h, first.url)).status).toBe(410);
  });

  it('say so when Gmail is disconnected or the message is gone', async () => {
    const h = await harness();
    await h.run();
    const id = h.google.receive(MAIL.invoice, 'Invoices');
    await h.run();
    const { url } = h.received[0].message.attachments[0];
    h.google.messages.delete(id);
    expect((await get(h, url)).status).toBe(404);
    await h.services.google.disconnect();
    expect((await get(h, url)).status).toBe(503);
  });
});
