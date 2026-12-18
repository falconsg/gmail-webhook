/**
 * The stored connection to one mailbox. Tokens are sealed (AES-256-GCM) before
 * they reach storage and opened only to call Google.
 */
import { seal, unseal } from '../crypto';
import type { Env } from '../env';
import type { Fetcher } from '../http';
import type { Store } from '../store/store';
import { GmailError } from './errors';
import { GoogleSignInError, requestTokens, revokeToken, SCOPES, type TokenAnswer } from './oauth';

interface SavedTokens {
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
}

const PURPOSE = 'google-tokens';

export class GoogleConnection {
  constructor(
    private readonly env: Env,
    private readonly mailbox: string,
    private readonly store: Store,
    private readonly fetcher: Fetcher,
  ) {}

  /** Finish "Connect Gmail": swap the code for tokens, check the mailbox and the permission, then store. */
  async connect(callback: { code: string; redirectUri: string; verifier: string }): Promise<'connected' | 'wrong_mailbox' | 'no_permission'> {
    const tokens = await requestTokens(
      this.env,
      { grant_type: 'authorization_code', code: callback.code, redirect_uri: callback.redirectUri, code_verifier: callback.verifier },
      this.fetcher,
    );
    // Google lets people untick permissions, so look at what was really granted.
    const canMove = tokens.scopes.includes(SCOPES.modify);
    if (!tokens.refreshToken || (!canMove && !tokens.scopes.includes(SCOPES.read))) return this.refuse(tokens, 'no_permission');
    if ((await this.mailboxOf(tokens.accessToken)) !== this.mailbox) return this.refuse(tokens, 'wrong_mailbox');
    const { revision } = await this.store.connection();
    const saved: SavedTokens = { refreshToken: tokens.refreshToken, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt };
    await this.store.saveConnection(revision, await this.seal(saved), this.mailbox, canMove);
    return 'connected';
  }

  private async refuse<T>(tokens: TokenAnswer, reason: T): Promise<T> {
    await revokeToken(tokens.refreshToken ?? tokens.accessToken, this.fetcher);
    return reason;
  }

  private async mailboxOf(accessToken: string): Promise<string> {
    const response = await this.fetcher('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new GoogleSignInError(`Gmail did not answer (HTTP ${response.status}). Is the Gmail API switched on?`);
    return String(((await response.json()) as { emailAddress?: string }).emailAddress).toLowerCase();
  }

  /** A valid access token. `rejected` is one that Gmail just refused, so it is not handed out again. */
  async accessToken(rejected?: string): Promise<string> {
    const { data, status, mailbox, revision } = await this.store.connection();
    if (status !== 'connected' || !data || mailbox !== this.mailbox) throw new GmailError('signed_out', 'Gmail is not connected');
    const saved = await unseal<SavedTokens>(data, this.env.TOKEN_ENCRYPTION_KEY, PURPOSE);
    if (saved.expiresAt > Date.now() + 60_000 && saved.accessToken !== rejected) return saved.accessToken;
    try {
      // Google keeps the refresh token the same, so two refreshes at once do no harm.
      const tokens = await requestTokens(this.env, { grant_type: 'refresh_token', refresh_token: saved.refreshToken }, this.fetcher);
      const next: SavedTokens = { refreshToken: tokens.refreshToken ?? saved.refreshToken, accessToken: tokens.accessToken, expiresAt: tokens.expiresAt };
      await this.store.refreshConnection(revision, await this.seal(next));
      return tokens.accessToken;
    } catch (error) {
      if (!(error instanceof GoogleSignInError)) throw error;
      if (error.ended) await this.store.endConnection(revision);
      throw new GmailError(error.ended ? 'signed_out' : 'busy', error.message);
    }
  }

  /** Forget the tokens first, then ask Google to revoke them. Returns whether Google confirmed. */
  async disconnect(): Promise<boolean> {
    const data = await this.store.disconnect();
    if (!data) return true;
    const saved = await unseal<SavedTokens>(data, this.env.TOKEN_ENCRYPTION_KEY, PURPOSE);
    return revokeToken(saved.refreshToken, this.fetcher);
  }

  private seal(tokens: SavedTokens): Promise<string> {
    return seal(tokens, this.env.TOKEN_ENCRYPTION_KEY, PURPOSE);
  }
}
