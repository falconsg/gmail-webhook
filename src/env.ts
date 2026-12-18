/** Settings and bindings. Values come from wrangler.jsonc (vars) and `wrangler secret put` (secrets). */
import type { IntakeStore } from './store/durable-object';

export interface Env {
  /** Durable Object holding the sealed Google tokens, the queue and the sessions. */
  STORE: DurableObjectNamespace<IntakeStore>;

  /** Address of this server, e.g. https://mail-intake.example.com. Used for sign-in and attachment links. */
  PUBLIC_URL: string;
  /** The one mailbox this server reads. */
  MAILBOX: string;
  /** Comma-separated Google accounts that may open the messages page. */
  ADMIN_EMAILS: string;
  /** Which label goes to which app. See RouteSetting in config.ts. */
  ROUTES: unknown;

  /** Secrets. */
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  /** 32 random bytes, base64url. Seals Google tokens, sign-in cookies and attachment links. */
  TOKEN_ENCRYPTION_KEY: string;
  /** Plus one signing secret per route, under the name given in ROUTES. */
}
