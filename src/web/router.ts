/** Every HTTP request comes through here. */
import { readConfig } from '../config';
import type { Env } from '../env';
import { defaultFetcher } from '../http';
import { serveAttachment } from '../intake/attachment-links';
import { buildServices } from '../services';
import type { Store } from '../store/store';
import { redirect } from './cookies';
import { messagePage } from './html';
import { handleLogin } from './login';
import { handleMessages, MESSAGE_PATHS } from './messages';

const ATTACHMENTS = '/attachments/';

export async function handleRequest(request: Request, env: Env, store: Store, fetcher = defaultFetcher): Promise<Response> {
  const { pathname } = new URL(request.url);
  try {
    const { config, problems } = readConfig(env);
    if (!config) return messagePage('Setup is not finished', problems, 503);
    const services = buildServices(env, config, store, fetcher);

    if (pathname.startsWith(ATTACHMENTS)) {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
      return await serveAttachment(services, pathname.slice(ATTACHMENTS.length));
    }
    if (pathname === '/' && request.method === 'GET') return redirect('/messages');
    if ((pathname === '/login' || pathname === '/login/callback') && request.method === 'GET') return await handleLogin(request, env, services);
    if (MESSAGE_PATHS.includes(pathname)) return await handleMessages(request, services);
    return new Response('Not found', { status: 404 });
  } catch (error) {
    // The path of an attachment link is a secret, so log only its first part.
    const path = `/${pathname.split('/')[1]}`;
    console.error(JSON.stringify({ event: 'page_error', path, message: error instanceof Error ? error.message : 'unknown' }));
    return messagePage('Something went wrong', 'The page could not be loaded. The server log has details.', 500, { href: '/messages', label: 'Back to messages' });
  }
}
