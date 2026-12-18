/** Google OAuth 2.0: authorization URL, code exchange, refresh and revoke. */
import { sha256 } from '../crypto';
import { type Fetcher, limitedJson } from '../http';

export interface GoogleClient {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

export const SCOPES = {
  read: 'https://www.googleapis.com/auth/gmail.readonly',
  /** Needed to change a message's labels. It also allows sending mail, so it is asked for only when a route uses moveTo. */
  modify: 'https://www.googleapis.com/auth/gmail.modify',
} as const;

export class GoogleSignInError extends Error {
  /** `ended` means Google has withdrawn the access and a person has to connect again. */
  constructor(message: string, readonly ended = false) {
    super(message);
  }
}

export async function authorizationUrl(
  client: GoogleClient,
  options: { scope: string; redirectUri: string; state: string; verifier: string; extra: Record<string, string> },
): Promise<string> {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: client.GOOGLE_CLIENT_ID,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: options.scope,
    state: options.state,
    code_challenge: await sha256(options.verifier),
    code_challenge_method: 'S256',
    ...options.extra,
  }).toString();
  return url.href;
}

export interface TokenAnswer {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scopes: string[];
}

type Grant =
  | { grant_type: 'authorization_code'; code: string; redirect_uri: string; code_verifier: string }
  | { grant_type: 'refresh_token'; refresh_token: string };

export async function requestTokens(client: GoogleClient, grant: Grant, fetcher: Fetcher): Promise<TokenAnswer> {
  let status: number;
  let data: Record<string, unknown>;
  try {
    const response = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.GOOGLE_CLIENT_ID, client_secret: client.GOOGLE_CLIENT_SECRET, ...grant }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    status = response.status;
    data = await limitedJson(response);
  } catch {
    throw new GoogleSignInError('Google sign-in did not answer');
  }
  if (status !== 200) {
    const known = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'admin_policy_enforced'].includes(String(data.error));
    const reason = known ? String(data.error) : `HTTP ${status}`;
    throw new GoogleSignInError(`Google sign-in failed: ${reason}`, known && reason !== 'invalid_client');
  }
  if (typeof data.access_token !== 'string' || typeof data.expires_in !== 'number') {
    throw new GoogleSignInError('Google sign-in gave an unexpected answer');
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
    expiresAt: Date.now() + data.expires_in * 1000,
    scopes: String(data.scope ?? '').split(' ').filter(Boolean),
  };
}

export async function revokeToken(token: string, fetcher: Fetcher): Promise<boolean> {
  try {
    const response = await fetcher('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
