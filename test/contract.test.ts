/** The promises made to receiving apps: the verifier, the download helper and the fixtures. */
import { readFile } from 'node:fs/promises';
import { Webhook } from 'standardwebhooks';
import { describe, expect, it } from 'vitest';
import { downloadAttachment, type EmailEvent, IntakeError, readEmailEvent } from '../contract/email-intake';
import { buildFixtures, type Fixture } from '../demo/fixtures';
import { INVOICE_PDF } from '../demo/mail';
import { signedHeaders } from '../src/signature';

const load = async (name: string): Promise<Fixture> => JSON.parse(await readFile(`contract/fixtures/${name}.json`, 'utf8'));
const names = ['invoice-with-pdf', 'forged-sender', 'order-in-html-table', 'website-lead'];
const request = (f: Fixture, change: { headers?: Record<string, string>; body?: string } = {}) =>
  new Request('https://app.example.com/email', { method: 'POST', headers: { ...f.headers, ...change.headers }, body: change.body ?? f.body });
const at = (f: Fixture, seconds = 0) => Date.parse(f.signedAt) + seconds * 1000;

describe('fixtures', () => {
  it('are what the code produces today', async () => {
    const built = await buildFixtures();
    expect(Object.keys(built)).toEqual(names);
    for (const name of names) expect(built[name]).toEqual(await load(name));
    expect(new Uint8Array(await readFile('contract/fixtures/files/invoice-1042.pdf'))).toEqual(INVOICE_PDF);
  });

  it('match the example in CONTRACT.md', async () => {
    const example = /```json\n([\s\S]+?)```/.exec(await readFile('CONTRACT.md', 'utf8'))![1];
    expect(JSON.parse(example)).toEqual(JSON.parse((await load('invoice-with-pdf')).body));
  });

  it('pass the verifier and the Standard Webhooks check', async () => {
    for (const name of names) {
      const f = await load(name);
      const event = await readEmailEvent(request(f), f.secret, at(f));
      expect(event).toEqual(JSON.parse(f.body));
      // The public library checks the same string and key, at the current time.
      const headers = await signedHeaders(event.id, f.body, f.secret);
      expect(new Webhook(f.secret).verify(f.body, headers)).toEqual(event);
    }
  });

  it('cover a verified and a forged sender', async () => {
    const auth = async (name: string) => (JSON.parse((await load(name)).body) as EmailEvent).message.authentication;
    expect((await auth('invoice-with-pdf')).senderVerified).toBe(true);
    expect(await auth('forged-sender')).toMatchObject({ senderVerified: false, dkim: [{ result: 'fail' }], dmarc: { result: 'fail' } });
  });
});

describe('readEmailEvent', () => {
  const refusal = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => null, (e) => e);
    expect(error).toBeInstanceOf(IntakeError);
    return (error as IntakeError).status;
  };

  it('refuses changed, unsigned, old and future deliveries', async () => {
    const f = await load('invoice-with-pdf');
    const read = (change = {}, seconds = 0, secret = f.secret) => refusal(readEmailEvent(request(f, change), secret, at(f, seconds)));
    expect(await read({ body: f.body.replace('412.50', '912.50') })).toBe(401);
    expect(await read({ headers: { 'webhook-id': 'em_other' } })).toBe(401);
    expect(await read({ headers: { 'webhook-signature': '' } })).toBe(401);
    expect(await read({ headers: { 'webhook-signature': 'v1,AAAA' } })).toBe(401);
    expect(await read({}, 301)).toBe(401);
    expect(await read({}, -301)).toBe(401);
    expect(await read({}, 0, `whsec_${btoa('another secret, 32 bytes long!!!')}`)).toBe(401);
    expect(await read({ body: 'x'.repeat(2 * 1024 * 1024 + 1) })).toBe(413);
  });

  it('accepts one good signature among several, for changing secrets', async () => {
    const f = await load('website-lead');
    const signature = `v1,${btoa('x'.repeat(32))} ${f.headers['webhook-signature']}`;
    await expect(readEmailEvent(request(f, { headers: { 'webhook-signature': signature } }), f.secret, at(f, 299))).resolves.toBeTruthy();
  });

  it('accepts later 1.x versions and refuses 2.0', async () => {
    const f = await load('website-lead');
    const withVersion = async (version: string) => {
      const body = JSON.stringify({ ...JSON.parse(f.body), version, added: 'later' });
      const headers = await signedHeaders(f.headers['webhook-id'], body, f.secret, at(f));
      return readEmailEvent(request(f, { headers, body }), f.secret, at(f));
    };
    expect((await withVersion('1.7')).version).toBe('1.7');
    expect(await refusal(withVersion('2.0'))).toBe(400);
  });
});

describe('downloadAttachment', () => {
  it('returns the bytes only when they match', async () => {
    const event = JSON.parse((await load('invoice-with-pdf')).body) as EmailEvent;
    const [attachment] = event.message.attachments;
    const serve = (bytes: Uint8Array, status = 200) => ({ fetcher: async () => new Response(bytes as Uint8Array<ArrayBuffer>, { status }) });
    expect(await downloadAttachment(attachment, serve(INVOICE_PDF))).toEqual(INVOICE_PDF);
    await expect(downloadAttachment(attachment, serve(INVOICE_PDF.slice(1)))).rejects.toThrow('does not match');
    await expect(downloadAttachment(attachment, serve(new Uint8Array(INVOICE_PDF.length)))).rejects.toThrow('does not match');
    await expect(downloadAttachment(attachment, serve(new Uint8Array(INVOICE_PDF.length + 1)))).rejects.toThrow('does not match');
    await expect(downloadAttachment(attachment, serve(INVOICE_PDF, 410))).rejects.toThrow('HTTP 410');
    await expect(downloadAttachment(attachment, { maxBytes: 100 })).rejects.toThrow('too large');
  });
});
