/** Wire the pieces together from the server's settings. */
import type { Config } from './config';
import type { Env } from './env';
import { GoogleConnection } from './google/connection';
import { GmailClient } from './google/gmail';
import { defaultFetcher, type Fetcher } from './http';
import type { Store } from './store/store';

export interface Services {
  env: Env;
  config: Config;
  store: Store;
  fetcher: Fetcher;
  google: GoogleConnection;
  gmail: GmailClient;
}

export function buildServices(env: Env, config: Config, store: Store, fetcher: Fetcher = defaultFetcher): Services {
  const google = new GoogleConnection(env, config.mailbox, store, fetcher);
  return { env, config, store, fetcher, google, gmail: new GmailClient(google, fetcher) };
}
