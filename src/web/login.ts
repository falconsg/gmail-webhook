/** "Sign in with Google" for the messages page. It asks who you are and nothing else. */
import type { Env } from '../env';
import { limitedJson } from '../http';
import { authorizationUrl, requestTokens } from '../google/oauth';
import type { Services } from '../services';
import { isAdmin } from './allowlist';
import { clearCookie, openFlow, redirect, startFlow } from './cookies';
import { messagePage } from './html';
import { createSession } from './messages';

const again = { href: '/login', label: 'Sign in again' };

export async function handleLogin(request: Request, env: Env, { config, store, fetcher }: Services): Promise<Response> {
  const url = new URL(request.url);
  const redirectUri = `${config.publicUrl}/login/callback`;

  if (url.pathname === '/login') {
    const flow = await startFlow(env, 'login');
    const to = await authorizationUrl(env, { scope: 'openid email', redirectUri, ...flow, extra: { prompt: 'select_account' } });
    return redirect(to, [flow.cookie]);
  }

  const flow = await openFlow(request, env, 'login');
  const code = url.searchParams.get('code');
  if (!flow || !code) return messagePage('Sign-in did not finish', 'It was cancelled or took too long.', 400, again);

  const { accessToken } = await requestTokens(env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: flow.verifier }, fetcher);
  const answer = await fetcher('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`Google userinfo failed (${answer.status})`);
  const user = await limitedJson<{ email?: string; email_verified?: boolean }>(answer);
  if (!user.email || user.email_verified !== true || !isAdmin(user.email, env)) {
    return messagePage('You cannot open this page', `${user.email ?? 'That account'} is not on this server's list.`, 403, again);
  }
  return redirect('/messages', [await createSession(store, user.email), clearCookie()]);
}
