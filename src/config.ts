/** Read and check the settings. Every problem is reported by name, never with its value. */
import { fromBase64Url } from './crypto';
import type { Env } from './env';
import { parseList } from './web/allowlist';

/** One entry of ROUTES in wrangler.jsonc. */
interface RouteSetting {
  /** Short name, sent with every delivery. */
  name: string;
  /** Gmail label to watch. "INBOX" watches the whole inbox. */
  label: string;
  /** Where to deliver. */
  url: string;
  /** Name of the secret that signs deliveries on this route. */
  secret: string;
  /** Optional: swap the label for this one after delivery. Needs a wider Gmail permission. */
  moveTo?: string;
}

export interface Route {
  name: string;
  label: string;
  url: string;
  signingSecret: string;
  moveTo: string | null;
}

export interface Config {
  publicUrl: string;
  mailbox: string;
  routes: Route[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** https everywhere, except for an app on this computer during development. */
function webAddress(value: string): URL | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.username || url.password) return null;
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? url : null;
}

/** "whsec_" and 24 to 64 random bytes in base64, as the Standard Webhooks specification asks. */
export function isSigningSecret(value: string): boolean {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value)?.[1];
  if (!encoded || encoded.length % 4 !== 0) return false;
  const bytes = atob(encoded).length;
  return bytes >= 24 && bytes <= 64;
}

function isEncryptionKey(value: string): boolean {
  try {
    return fromBase64Url(value).length === 32;
  } catch {
    return false;
  }
}

export function readConfig(env: Env): { config: Config | null; problems: string[] } {
  const problems: string[] = [];
  const need = (ok: unknown, problem: string) => {
    if (!ok) problems.push(problem);
  };

  const publicUrl = webAddress(text(env.PUBLIC_URL));
  need(publicUrl && publicUrl.pathname === '/' && !publicUrl.search && !publicUrl.hash, 'PUBLIC_URL must be this server\'s https address, without a path');
  const mailbox = text(env.MAILBOX).toLowerCase();
  need(/^[^\s@]+@[^\s@]+$/.test(mailbox), 'MAILBOX must be an email address');
  need(parseList(env.ADMIN_EMAILS).length, 'ADMIN_EMAILS must name at least one Google account');
  need(text(env.GOOGLE_CLIENT_ID), 'GOOGLE_CLIENT_ID is missing');
  need(text(env.GOOGLE_CLIENT_SECRET), 'GOOGLE_CLIENT_SECRET is missing');
  need(isEncryptionKey(text(env.TOKEN_ENCRYPTION_KEY)), 'TOKEN_ENCRYPTION_KEY must be 32 bytes, base64url');

  const routes: Route[] = [];
  const settings = Array.isArray(env.ROUTES) ? env.ROUTES : [];
  need(settings.length, 'ROUTES must list at least one route');
  for (const [index, entry] of settings.entries()) {
    const setting = (isRecord(entry) ? entry : {}) as Partial<RouteSetting>;
    const name = text(setting.name);
    const where = `Route ${index + 1}${/^[a-z0-9-]{1,40}$/.test(name) ? ` (${name})` : ''}`;
    const route: Route = {
      name,
      label: text(setting.label),
      url: webAddress(text(setting.url))?.href ?? '',
      signingSecret: '',
      moveTo: text(setting.moveTo) || null,
    };
    need(/^[a-z0-9-]{1,40}$/.test(name), `${where}: name must be lowercase letters, digits and dashes`);
    need(route.label, `${where}: label is missing`);
    need(route.url, `${where}: url must be an https address`);
    need(!route.moveTo || route.moveTo.toLowerCase() !== route.label.toLowerCase(), `${where}: moveTo must differ from label`);
    need(!routes.some((r) => r.name === name), `${where}: another route has the same name`);
    need(!routes.some((r) => r.label.toLowerCase() === route.label.toLowerCase()), `${where}: another route watches the same label`);
    const secretName = text(setting.secret);
    if (/^[A-Z][A-Z0-9_]*$/.test(secretName)) {
      route.signingSecret = text((env as unknown as Record<string, unknown>)[secretName]);
      need(isSigningSecret(route.signingSecret), `${where}: the secret ${secretName} is missing or not in the form whsec_...`);
    } else {
      problems.push(`${where}: secret must be the NAME of a secret, in capitals`);
    }
    routes.push(route);
  }
  return problems.length ? { config: null, problems } : { config: { publicUrl: publicUrl!.origin, mailbox, routes }, problems };
}
