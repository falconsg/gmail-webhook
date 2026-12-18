/** Run the real server code on a laptop: SQLite in memory, the simulated Google, no accounts and no keys. */
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { readConfig } from '../src/config';
import { randomToken } from '../src/crypto';
import type { Env } from '../src/env';
import type { Fetcher } from '../src/http';
import { buildServices, type Services } from '../src/services';
import { IntakeTables, type Sql, type Store } from '../src/store/store';
import { FakeGoogle } from './fake-google';

export const MAILBOX = 'mail@hvac.example';
export const DEMO_PERSON = 'owner@hvac.example';
export const newSigningSecret = () => `whsec_${randomBytes(32).toString('base64')}`;

/** Node's SQLite behind the small interface IntakeTables needs. */
function nodeSql(): Sql {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...values) {
      if (/^\s*CREATE TABLE/.test(query)) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...values) as Record<string, any>[];
      return { toArray: () => rows };
    },
  };
}

/** In production these calls cross into a Durable Object, so here they return promises too. */
export function memoryStore(): Store {
  const tables = new IntakeTables(nodeSql());
  return new Proxy({} as Store, {
    get: (_, method: keyof IntakeTables) =>
      method in tables ? async (...args: unknown[]) => (tables[method] as (...a: unknown[]) => unknown)(...args) : undefined,
  });
}

export interface DemoEnvironment {
  env: Env;
  google: FakeGoogle;
  services: Services;
}

export interface DemoRoute {
  name: string;
  label: string;
  url: string;
  signingSecret: string;
  moveTo?: string;
}

/** `outside` gets every request that isn't for Google: the deliveries. */
export async function demoEnvironment(
  routes: DemoRoute[],
  options: { publicUrl?: string; outside?: Fetcher; env?: Partial<Env>; connect?: boolean } = {},
): Promise<DemoEnvironment> {
  const store = memoryStore();
  const google = new FakeGoogle(MAILBOX);
  for (const route of routes) google.addLabel(route.label);
  const secrets = Object.fromEntries(routes.map((route) => [secretName(route.name), route.signingSecret]));
  const env = {
    STORE: { getByName: () => store } as unknown as Env['STORE'],
    PUBLIC_URL: options.publicUrl ?? 'https://intake.example.com',
    MAILBOX,
    ADMIN_EMAILS: DEMO_PERSON,
    ROUTES: routes.map(({ signingSecret: _, ...route }) => ({ ...route, secret: secretName(route.name) })),
    GOOGLE_CLIENT_ID: 'not-used',
    GOOGLE_CLIENT_SECRET: 'not-used',
    TOKEN_ENCRYPTION_KEY: randomToken(),
    ...secrets,
    ...options.env,
  } satisfies Env;
  const { config, problems } = readConfig(env);
  if (!config) throw new Error(problems.join('\n'));
  const outside = options.outside ?? ((input, init) => fetch(input, init));
  const services = buildServices(env, config, store, (input, init) =>
    /^https:\/\/([a-z0-9]+\.)?googleapis\.com\//.test(input) ? google.fetch(input, init) : outside(input, init),
  );
  if (options.connect !== false) await connectDemo(services);
  return { env, google, services };
}

const secretName = (route: string) => `${route.toUpperCase().replaceAll('-', '_')}_SIGNING_SECRET`;

export const connectDemo = (services: Services) =>
  services.google.connect({ code: 'demo', redirectUri: `${services.config.publicUrl}/gmail/callback`, verifier: 'demo' });

/** Serve a Request-to-Response function on this computer. */
export async function listen(handler: (request: Request) => Promise<Response>, port = 0): Promise<{ origin: string; close: () => void }> {
  const server = createServer(async (message, reply) => {
    try {
      const response = await handler(await toRequest(message));
      for (const [name, value] of response.headers) if (name !== 'set-cookie') reply.setHeader(name, value);
      if (response.headers.getSetCookie().length) reply.setHeader('set-cookie', response.headers.getSetCookie());
      reply.writeHead(response.status).end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(error);
      reply.writeHead(500).end('Demo error');
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return { origin: `http://localhost:${(server.address() as AddressInfo).port}`, close: () => void server.close() };
}

async function toRequest(message: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) if (value) headers.set(name, String(value));
  const hasBody = message.method !== 'GET' && message.method !== 'HEAD';
  return new Request(`http://${message.headers.host}${message.url}`, {
    method: message.method,
    headers,
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  });
}
