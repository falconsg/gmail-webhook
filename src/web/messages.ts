/**
 * Routes behind sign-in. Every request needs a session whose email is on the list
 * right now; every change also needs the session's form token and must come from
 * this site.
 */
import { randomToken, sameSecret, sha256 } from '../crypto';
import type { Env } from '../env';
import { authorizationUrl, GoogleSignInError, SCOPES } from '../google/oauth';
import type { Services } from '../services';
import type { Store } from '../store/store';
import { isAdmin } from './allowlist';
import { clearCookie, openFlow, readCookie, redirect, setCookie, startFlow } from './cookies';
import { htmlResponse, messagePage } from './html';
import { messagesPage } from './messages-page';

const SESSION_COOKIE = '__Host-session';
const SESSION_SECONDS = 8 * 3600;
const MAX_FORM_BYTES = 4096;

const NOTICES: Record<string, string> = {
  queued: 'It will be sent within a minute.',
  dismissed: 'It will not be delivered.',
  gone: 'That message is already being handled.',
  connected: 'Gmail is connected. New mail is picked up within a minute.',
  disconnected: 'Gmail is disconnected. No mail is read until you connect again.',
  revoke_unconfirmed:
    'The connection was removed here, but Google did not confirm. Also remove this app in the mailbox\'s Google Account, under third-party connections.',
  connect_failed: 'Gmail could not be connected. Please try again.',
  wrong_mailbox: 'That is not the mailbox this server is set up for. Choose the right Google account and try again.',
  no_permission: 'Google did not grant the Gmail permission. Connect again and leave the box ticked.',
};

/** Start a browser session. Only the hash of the session id is stored. */
export async function createSession(store: Store, email: string, now = Date.now()): Promise<string> {
  const id = randomToken();
  await store.createSession(await sha256(id), email.toLowerCase(), randomToken(), now + SESSION_SECONDS * 1000, now);
  return setCookie(SESSION_COOKIE, id, SESSION_SECONDS);
}

interface Session {
  idHash: string;
  email: string;
  csrf: string;
}

async function currentSession(request: Request, env: Env, store: Store): Promise<Session | null> {
  const id = readCookie(request, SESSION_COOKIE);
  if (!id) return null;
  const idHash = await sha256(id);
  const session = await store.session(idHash, Date.now());
  return session && isAdmin(session.email, env) ? { ...session, idHash } : null;
}

async function checkedForm(request: Request, session: Session): Promise<FormData | null> {
  if (request.headers.get('Origin') !== new URL(request.url).origin) return null;
  // Written so that a missing length is refused too.
  if (!(Number(request.headers.get('Content-Length') ?? Number.NaN) <= MAX_FORM_BYTES)) return null;
  const form = await request.formData();
  return (await sameSecret(String(form.get('csrf') ?? ''), session.csrf)) ? form : null;
}

const back = (notice?: string) => redirect(`/messages${notice ? `?m=${notice}` : ''}`);

export const MESSAGE_PATHS = ['/messages', '/messages/resend', '/messages/dismiss', '/gmail/connect', '/gmail/callback', '/gmail/disconnect', '/logout'];

export async function handleMessages(request: Request, services: Services): Promise<Response> {
  const { env, config, store, google } = services;
  const url = new URL(request.url);
  const session = await currentSession(request, env, store);
  if (!session) return redirect('/login');

  if (request.method === 'GET') {
    if (url.pathname === '/messages') return show(services, session, NOTICES[url.searchParams.get('m') ?? '']);
    if (url.pathname === '/gmail/callback') return gmailCallback(request, services, session);
    return back();
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const form = await checkedForm(request, session);
  if (!form) {
    return messagePage('Please try again', 'This form has expired. Nothing was changed.', 403, { href: '/messages', label: 'Back to messages' });
  }
  const id = Number(form.get('id'));
  // Who did what goes to the server log, with the message's number and never its subject.
  const log = (action: string) => console.log(JSON.stringify({ event: action, by: session.email, ...(id ? { message: id } : {}) }));

  switch (url.pathname) {
    case '/messages/resend':
      if (!(await store.resend(id, Date.now()))) return back('gone');
      log('resend');
      return back('queued');
    case '/messages/dismiss':
      if (!(await store.dismiss(id, Date.now()))) return back('gone');
      log('dismiss');
      return back('dismissed');
    case '/gmail/connect': {
      const flow = await startFlow(env, `gmail:${session.idHash}`);
      const to = await authorizationUrl(env, {
        scope: config.routes.some((route) => route.moveTo) ? SCOPES.modify : SCOPES.read,
        redirectUri: `${config.publicUrl}/gmail/callback`,
        ...flow,
        // offline and consent: without both, Google gives no refresh token the second time.
        extra: { access_type: 'offline', prompt: 'consent', login_hint: config.mailbox },
      });
      return redirect(to, [flow.cookie]);
    }
    case '/gmail/disconnect': {
      const revoked = await google.disconnect();
      log('gmail_disconnected');
      return back(revoked ? 'disconnected' : 'revoke_unconfirmed');
    }
    case '/logout':
      await store.endSession(session.idHash);
      return redirect('/', [clearCookie(SESSION_COOKIE)]);
    default:
      return back();
  }
}

async function show({ config, store }: Services, session: Session, notice?: string): Promise<Response> {
  const [connection, health, parked, parkedCount, waiting, waitingCount, recent] = await Promise.all([
    store.connection(),
    store.health(),
    store.list(['parked'], 100),
    store.count('parked'),
    store.list(['queued'], 20),
    store.count('queued'),
    store.list(['delivered', 'skipped', 'dismissed'], 20),
  ]);
  return htmlResponse(
    messagesPage({ email: session.email, csrf: session.csrf, config, connection, health, parked, parkedCount, waiting, waitingCount, recent, notice, now: Date.now() }),
  );
}

async function gmailCallback(request: Request, { env, config, google }: Services, session: Session): Promise<Response> {
  const flow = await openFlow(request, env, `gmail:${session.idHash}`);
  const code = new URL(request.url).searchParams.get('code');
  // Always leave this address at once: it carries a one-time code.
  const leave = (notice: string) => redirect(`/messages?m=${notice}`, [clearCookie()]);
  if (!flow || !code) return leave('connect_failed');
  try {
    const result = await google.connect({ code, redirectUri: `${config.publicUrl}/gmail/callback`, verifier: flow.verifier });
    console.log(JSON.stringify({ event: 'gmail_connect', by: session.email, result }));
    return leave(result);
  } catch (error) {
    console.error(JSON.stringify({ event: 'gmail_connect_failed', message: error instanceof GoogleSignInError ? error.message : 'unknown' }));
    return leave('connect_failed');
  }
}
