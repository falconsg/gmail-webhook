/** Settings, sign-in and the messages page. */
import { describe, expect, it, vi } from 'vitest';
import { DEMO_PERSON } from '../demo/environment';
import { mail, textPart } from '../demo/mail';
import { readConfig } from '../src/config';
import type { Env } from '../src/env';
import { eventId } from '../src/intake/deliver';
import { createSession } from '../src/web/messages';
import { handleRequest } from '../src/web/router';
import { type Harness, harness } from './helpers';

const ORIGIN = 'https://intake.example.com';

async function browser(h: Harness, options: { person?: string; env?: Env } = {}) {
  const env = options.env ?? h.env;
  const cookie = options.person === '' ? '' : (await createSession(h.services.store, options.person ?? DEMO_PERSON)).split(';')[0];
  const open = (path: string) => handleRequest(new Request(ORIGIN + path, { headers: { Cookie: cookie } }), env, h.services.store, h.services.fetcher);
  const csrf = async () => /name="csrf" value="([^"]+)"/.exec(await (await open('/messages')).text())?.[1] ?? '';
  const post = async (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => {
    const body = new URLSearchParams(form).toString();
    return handleRequest(
      new Request(ORIGIN + path, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(body.length), ...headers },
        body,
      }),
      env,
      h.services.store,
      h.services.fetcher,
    );
  };
  return { open, csrf, post };
}

async function withParked(subject = 'stuck'): Promise<Harness & { id: string }> {
  const h = await harness();
  await h.run();
  h.google.receive(mail({ from: '<b>x</b> <evil@x.example>', to: 'b@x.example', subject, receivedAt: '2026-12-15T09:00:00Z', parts: [textPart('0', 'text/plain', '')] }), 'Invoices');
  h.answers.push(500);
  await h.run();
  const [row] = await h.services.store.list(['queued'], 1);
  for (let attempt = row.attempts; (await h.services.store.count('parked')) === 0; attempt++) {
    await h.services.store.fail(row.id, attempt, 'The app answered with HTTP 500', 0);
    await h.services.store.claim('invoices', Date.now());
  }
  return { ...h, id: String(row.id) };
}

describe('the messages page', () => {
  it('opens only for people on the list', async () => {
    const h = await harness();
    for (const person of ['', 'stranger@hvac.example']) {
      const { open, post } = await browser(h, { person });
      expect((await open('/messages')).headers.get('location')).toBe('/login');
      expect((await post('/messages/resend', { id: '1' })).headers.get('location')).toBe('/login');
      expect((await post('/gmail/disconnect', {})).headers.get('location')).toBe('/login');
    }
    expect((await h.services.store.connection()).status).toBe('connected');
    // Taken off the list while signed in.
    const { open } = await browser(h, { env: { ...h.env, ADMIN_EMAILS: 'other@hvac.example' } });
    expect((await open('/messages')).headers.get('location')).toBe('/login');
  });

  it('shows a parked message as text, and sends or dismisses it', async () => {
    const h = await withParked('<script>alert(1)</script>');
    const { open, csrf, post } = await browser(h);
    const response = await open('/messages');
    const html = await response.text();
    expect(html).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
    expect(html).not.toContain('<script');
    expect(html).toContain('The app answered with HTTP 500');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");

    const before = h.received.length;
    expect((await post('/messages/resend', { id: h.id, csrf: await csrf() })).headers.get('location')).toBe('/messages?m=queued');
    expect((await post('/messages/resend', { id: h.id, csrf: await csrf() })).headers.get('location')).toBe('/messages?m=gone');
    await h.run();
    expect(h.received.length).toBe(before + 1);
    expect((await post('/messages/dismiss', { id: h.id, csrf: await csrf() })).headers.get('location')).toBe('/messages?m=gone');

    const other = await withParked();
    const page = await browser(other);
    expect((await page.post('/messages/dismiss', { id: other.id, csrf: await page.csrf() })).headers.get('location')).toBe('/messages?m=dismissed');
    expect(await other.services.store.count('parked')).toBe(0);
  });

  it('refuses forms from elsewhere or without the form token', async () => {
    const h = await withParked();
    const { csrf, post } = await browser(h);
    const token = await csrf();
    expect((await post('/messages/resend', { id: h.id, csrf: 'wrong' })).status).toBe(403);
    expect((await post('/messages/resend', { id: h.id, csrf: token }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post('/messages/resend', { id: h.id, csrf: token, junk: 'x'.repeat(5000) })).status).toBe(403);
    expect(await h.services.store.count('parked')).toBe(1);
  });

  it('asks Google for the narrowest permission that the routes need', async () => {
    const scopeFor = async (moveTo?: string) => {
      const { csrf, post } = await browser(await harness({ moveTo }));
      const to = new URL((await post('/gmail/connect', { csrf: await csrf() })).headers.get('location')!);
      expect(Object.fromEntries(to.searchParams)).toMatchObject({ access_type: 'offline', prompt: 'consent', code_challenge_method: 'S256' });
      return to.searchParams.get('scope');
    };
    expect(await scopeFor()).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(await scopeFor('Done')).toBe('https://www.googleapis.com/auth/gmail.modify');
  });

  it('connects only in the browser that started it', async () => {
    const h = await harness({}, { connect: false });
    const { open } = await browser(h);
    const response = await open('/gmail/callback?code=stolen&state=x');
    expect(response.headers.get('location')).toBe('/messages?m=connect_failed');
    expect((await h.services.store.connection()).status).toBe('disconnected');
  });
});

describe('settings', () => {
  it('names every problem without showing values', async () => {
    const h = await harness();
    const problems = (change: Record<string, unknown>) => readConfig({ ...h.env, ...change } as Env).problems.join('\n');
    const [route] = h.env.ROUTES as Record<string, string>[];
    expect(problems({})).toBe('');
    expect(problems({ PUBLIC_URL: 'http://intake.example.com' })).toContain('PUBLIC_URL');
    expect(problems({ TOKEN_ENCRYPTION_KEY: 'short' })).toBe('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64url');
    expect(problems({ ADMIN_EMAILS: '' })).toContain('ADMIN_EMAILS');
    expect(problems({ ROUTES: [] })).toContain('at least one route');
    expect(problems({ ROUTES: [{ ...route, url: 'http://app.example.com' }] })).toContain('url must be an https address');
    expect(problems({ ROUTES: [route, { ...route, name: 'two' }] })).toContain('same label');
    expect(problems({ ROUTES: [{ ...route, moveTo: 'invoices' }] })).toContain('moveTo must differ');
    const leaked = problems({ INVOICES_SIGNING_SECRET: 'whsec_tooshort' });
    expect(leaked).toContain('INVOICES_SIGNING_SECRET is missing or not in the form');
    expect(leaked).not.toContain('tooshort');
    const pasted = problems({ ROUTES: [{ ...route, secret: 'whsec_pastedbymistake' }] });
    expect(pasted).toContain('must be the NAME');
    expect(pasted).not.toContain('pastedbymistake');
  });

  it('shows the problems instead of the page', async () => {
    const h = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { open } = await browser(h, { env: { ...h.env, GOOGLE_CLIENT_ID: '' } });
    const response = await open('/');
    expect([response.status, (await response.text()).includes('GOOGLE_CLIENT_ID is missing')]).toEqual([503, true]);
  });

  it('two routes deliver the same message under different ids', async () => {
    expect(await eventId('a@x.example', 'one', '1')).not.toBe(await eventId('a@x.example', 'two', '1'));
  });
});
