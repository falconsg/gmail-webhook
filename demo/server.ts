/**
 * `npm run demo:web`: the real messages page on this computer, with made-up mail
 * and a receiving app that is sometimes down. Google sign-in is skipped here, in
 * the demo only.
 */
import { runIntake } from '../src/intake/run';
import { MAX_ATTEMPTS } from '../src/store/store';
import { redirect } from '../src/web/cookies';
import { createSession } from '../src/web/messages';
import { handleRequest } from '../src/web/router';
import { connectDemo, DEMO_PERSON, type DemoEnvironment, demoEnvironment, listen, newSigningSecret } from './environment';
import { MAIL, note } from './mail';
import { Receiver } from './receiver';

const PORT = Number(process.env.PORT ?? 8788);

export async function run(): Promise<void> {
  const names = { invoices: 'Invoices', orders: 'Orders', leads: 'Leads' };
  const secrets = Object.fromEntries(Object.keys(names).map((name) => [name, newSigningSecret()]));
  const receiver = new Receiver(secrets, (line) => console.log(`  ${line}`));
  const app = await listen(receiver.handle);
  let demo: DemoEnvironment;

  const { origin } = await listen(async (request) => {
    const { pathname, host } = new URL(request.url);
    if (host !== `localhost:${PORT}` && host !== `127.0.0.1:${PORT}`) return new Response('This demo only answers on localhost', { status: 421 });
    const { env, services } = demo;
    if (pathname === '/login') return redirect('/messages', [await createSession(services.store, DEMO_PERSON)]);
    if (pathname === '/gmail/connect') {
      await connectDemo(services);
      return redirect('/messages?m=connected');
    }
    return handleRequest(request, env, services.store, services.fetcher);
  }, PORT);

  demo = await demoEnvironment(
    Object.entries(names).map(([name, label]) => ({ name, label, url: `${app.origin}/${name}`, signingSecret: secrets[name], moveTo: 'Processed' })),
    { publicUrl: origin },
  );
  await seed(demo, receiver);
  setInterval(() => void runIntake(demo.services).catch(console.error), 5_000); // every minute in production

  console.log(`\nMessages page:  ${origin}/messages`);
  console.log('Everything is made up and forgotten when you stop it (Ctrl+C).');
}

async function seed({ google, services }: DemoEnvironment, receiver: Receiver): Promise<void> {
  const realNow = Date.now;
  const today = (minutesAgo: number) => new Date(realNow() - minutesAgo * 60_000).toISOString();
  await runIntake(services);

  // One order that fails until it is parked. The clock is turned back a day for it.
  receiver.failures.orders = [...Array(MAX_ATTEMPTS).fill(500), 503];
  google.receive({ ...MAIL.order, receivedAt: today(22 * 60) }, 'Orders');
  let behind = 22 * 3_600_000;
  Date.now = () => realNow() - behind;
  while (!(await services.store.count('parked'))) {
    await runIntake(services);
    behind -= 60_000;
  }
  Date.now = realNow;

  google.receive({ ...MAIL.invoice, receivedAt: today(9) }, 'Invoices');
  google.receive({ ...MAIL.forged, receivedAt: today(6) }, 'Invoices');
  google.receive({ ...MAIL.lead, receivedAt: today(3) }, 'Leads');
  google.receive(note('Order for two filters', today(1)), 'Orders'); // fails once, and is tried again a minute later
  await runIntake(services);
  await runIntake(services);
}
