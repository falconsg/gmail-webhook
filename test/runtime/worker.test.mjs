/**
 * The built Worker in Cloudflare's own runtime (workerd, through Miniflare), with
 * a real Durable Object. Only Google and the receiving app are replaced.
 *
 *   sign in -> connect Gmail -> cron run -> signed delivery -> attachment download
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const ORIGIN = 'https://intake.example.com';
const OWNER = 'owner@example.com';
const MAILBOX = 'mail@example.com';
const SECRET_BYTES = randomBytes(32);
const FILE = randomBytes(30 * 1024 * 1024);
const LABEL = 'Label_1';
const deliveries = [];
let historyId = 100;
let mail = [];
let labels = [{ id: LABEL, name: 'Invoices' }];
let mf;

const b64 = (text) => Buffer.from(text).toString('base64url');
const invoice = {
  id: 'm1',
  threadId: 't1',
  labelIds: ['INBOX', LABEL],
  internalDate: '1797325920000',
  payload: {
    partId: '',
    mimeType: 'multipart/mixed',
    filename: '',
    headers: [
      { name: 'Authentication-Results', value: 'mx.google.com; spf=pass smtp.mailfrom=a@supply.example; dmarc=pass (p=NONE) header.from=supply.example' },
      { name: 'From', value: 'Supply <a@supply.example>' },
      { name: 'Subject', value: 'Invoice' },
    ],
    body: { size: 0 },
    parts: [
      { partId: '0', mimeType: 'text/html', filename: '', headers: [], body: { size: 12, data: b64('<p>Hello</p>') } },
      { partId: '1', mimeType: 'application/pdf', filename: 'big.pdf', headers: [], body: { attachmentId: 'A1', size: FILE.length } },
    ],
  },
};

async function outside(request) {
  const url = new URL(request.url);
  if (url.href === 'https://oauth2.googleapis.com/token') {
    return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3599, scope: 'https://www.googleapis.com/auth/gmail.modify' });
  }
  if (url.href === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({ sub: '1', email: OWNER, email_verified: true });
  if (url.origin === 'https://app.example.com') {
    deliveries.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
    return new Response(null, { status: 204 });
  }
  if (url.origin === 'https://gmail.googleapis.com') {
    const path = url.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/profile') return Response.json({ emailAddress: MAILBOX, historyId: String(historyId) });
    if (path === '/labels' && request.method === 'POST') {
      labels.push({ id: 'Label_2', name: (await request.json()).name });
      return Response.json(labels.at(-1));
    }
    if (path === '/labels') return Response.json({ labels });
    if (path === '/messages') return Response.json({ resultSizeEstimate: 0 });
    if (path === '/history') {
      const isNew = mail.length && Number(url.searchParams.get('startHistoryId')) < historyId;
      return Response.json({ ...(isNew ? { history: [{ id: '101', messagesAdded: [{ message: mail[0] }] }] } : {}), historyId: String(historyId) });
    }
    if (path === '/messages/m1') return Response.json(invoice);
    if (path === '/messages/m1/modify') {
      const { addLabelIds, removeLabelIds } = await request.json();
      invoice.labelIds = [...invoice.labelIds, ...addLabelIds].filter((l) => !removeLabelIds.includes(l));
      return Response.json(invoice);
    }
    if (path === '/messages/m1/attachments/A1') {
      return new Response(JSON.stringify({ size: FILE.length, data: FILE.toString('base64url') }, null, 2));
    }
  }
  return new Response('unexpected request in test', { status: 500 });
}

before(() => {
  assert.ok(readdirSync('dist').includes('index.js'), 'run npm run build:check first');
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      scriptPath: 'dist/index.js',
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      durableObjects: { STORE: { className: 'IntakeStore', useSQLite: true } },
      bindings: {
        PUBLIC_URL: ORIGIN,
        MAILBOX,
        ADMIN_EMAILS: OWNER,
        ROUTES: [{ name: 'invoices', label: 'Invoices', url: 'https://app.example.com/email', secret: 'INVOICES_SIGNING_SECRET', moveTo: 'Done' }],
        GOOGLE_CLIENT_ID: 'g',
        GOOGLE_CLIENT_SECRET: 'g',
        TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
        INVOICES_SIGNING_SECRET: `whsec_${SECRET_BYTES.toString('base64')}`,
      },
      outboundService: outside,
    }),
  );
});
after(() => mf.dispose());

const jar = new Map();
async function browse(path, form) {
  const response = await mf.dispatchFetch(ORIGIN + path, {
    redirect: 'manual',
    headers: {
      Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
      ...(form ? { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    ...(form ? { method: 'POST', body: new URLSearchParams(form).toString() } : {}),
  });
  for (const cookie of response.headers.getSetCookie()) {
    const [name, value] = cookie.split(';')[0].split(/=(.*)/s);
    if (value) jar.set(name, value);
    else jar.delete(name);
  }
  return response;
}
const stateOf = (response) => new URL(response.headers.get('Location')).searchParams.get('state');
const csrf = async () => /name="csrf" value="([^"]+)"/.exec(await (await browse('/messages')).text())[1];
const runCron = async () => (await mf.getWorker()).scheduled({ cron: '* * * * *' });

test('a labelled message reaches the app, and its attachment can be fetched', async () => {
  // The owner signs in and connects Gmail.
  assert.equal((await browse('/messages')).headers.get('Location'), '/login');
  const login = await browse('/login');
  assert.equal((await browse(`/login/callback?code=c&state=${stateOf(login)}`)).headers.get('Location'), '/messages');
  const connect = await browse('/gmail/connect', { csrf: await csrf() });
  assert.equal((await browse(`/gmail/callback?code=c&state=${stateOf(connect)}`)).headers.get('Location'), '/messages?m=connected');

  await runCron();
  mail = [invoice];
  historyId = 101;
  await runCron();
  assert.equal(deliveries.length, 1);
  assert.deepEqual(invoice.labelIds, ['INBOX', 'Label_2']);

  // The owner asks for it again: the same id, signed anew.
  const html = await (await browse('/messages')).text();
  assert.match(html, /Delivered/);
  const id = /name="id" value="(\d+)"/.exec(html)[1];
  assert.equal((await browse('/messages/resend', { id, csrf: await csrf() })).headers.get('Location'), '/messages?m=queued');
  await runCron();
  assert.equal(deliveries.length, 2);

  const { headers, body } = deliveries[1];
  const expected = createHmac('sha256', SECRET_BYTES).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64');
  assert.equal(headers['webhook-signature'], `v1,${expected}`);
  assert.equal(headers['webhook-id'], deliveries[0].headers['webhook-id']);
  const { message } = JSON.parse(body);
  assert.equal(message.text, 'Hello');
  assert.equal(message.authentication.senderVerified, true);
  const [file] = message.attachments;
  assert.deepEqual([file.size, file.sha256], [FILE.length, createHash('sha256').update(FILE).digest('hex')]);

  const bytes = Buffer.from(await (await mf.dispatchFetch(file.url)).arrayBuffer());
  assert.ok(bytes.equals(FILE));
});
