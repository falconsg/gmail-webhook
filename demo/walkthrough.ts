/** `npm run demo`: mail arrives, gets delivered, and what happens when things go wrong. */
import { runIntake } from '../src/intake/run';
import { MAX_ATTEMPTS } from '../src/store/store';
import { handleRequest } from '../src/web/router';
import { DEMO_PERSON, demoEnvironment, listen, MAILBOX, newSigningSecret } from './environment';
import { MAIL, note } from './mail';
import { Receiver } from './receiver';

const heading = (text: string) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);
const say = (text: string) => console.log(`  ${text}`);

/** The demo moves its own clock ahead instead of making you wait for retries. */
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const MINUTE = 60_000;

export async function run(): Promise<void> {
  const names = { invoices: 'Invoices', orders: 'Orders', leads: 'Leads' };
  const secrets = Object.fromEntries(Object.keys(names).map((name) => [name, newSigningSecret()]));
  const receiver = new Receiver(secrets, say);
  const app = await listen(receiver.handle);
  const intake = await listen((request) => handleRequest(request, demo.env, demo.services.store, demo.services.fetcher));
  const demo = await demoEnvironment(
    Object.entries(names).map(([name, label]) => ({ name, label, url: `${app.origin}/${name}`, signingSecret: secrets[name], moveTo: 'Processed' })),
    { publicUrl: intake.origin },
  );
  const { google, services } = demo;
  const check = async () => {
    const reports = await runIntake(services);
    const problem = reports.find((r) => r.problem)?.problem;
    if (problem) throw new Error(problem);
    return reports;
  };

  console.log(`Mailbox: ${MAILBOX}. Everything here is made up and runs on this computer.`);

  heading('1. Start watching');
  google.receive(note('An old invoice'), 'Invoices');
  await check();
  say('One message already had the label. It is left alone.');

  heading('2. Four messages arrive. One delivery fails.');
  const invoice = google.receive(MAIL.invoice, 'Invoices');
  google.receive(MAIL.forged, 'Invoices');
  google.receive(MAIL.order, 'Orders');
  google.receive(MAIL.lead, 'Leads');
  receiver.failures.orders = [503];
  const reports = await check();
  say('The forged message also carried a header claiming that all checks passed.');
  say('Only the results from Google\'s own server count.');

  heading('3. One minute later, the order is tried again');
  say(`Why it failed: ${reports.flatMap((r) => r.outcomes).find((o) => o.result === 'failed')?.note}`);
  ahead += MINUTE;
  await check();

  heading('4. The same delivery arrives twice');
  const delivered = (await services.store.list(['delivered'], 10)).find((row) => row.messageId === invoice)!;
  await services.store.resend(delivered.id, Date.now());
  await check();

  heading('5. An app stays down');
  google.receive(note('Order for two filters'), 'Orders');
  receiver.failures.orders = Array(MAX_ATTEMPTS).fill(500);
  const started = Date.now();
  while (!(await services.store.count('parked'))) {
    await check();
    ahead += MINUTE;
  }
  const [parked] = await services.store.list(['parked'], 1);
  say(`Parked after ${parked.attempts} attempts over ${Math.round((Date.now() - started) / 3_600_000)} hours. ${DEMO_PERSON} sees it and presses "Send again":`);
  await services.store.resend(parked.id, Date.now());
  await check();

  heading('6. The server was off for weeks, and Gmail dropped its history');
  google.receive(note('An invoice from while we were away'), 'Invoices');
  google.expireHistory();
  const report = (await check()).find((r) => r.route === 'invoices')!;
  say(`The label was listed from scratch. New: ${report.found?.queued}. Delivered twice: 0.`);

  heading('7. Result');
  say(`The app has ${receiver.seen.size} messages, each one once.`);
  say(`In Gmail the first invoice is now labelled: ${google.labelsOf(invoice).join(', ')}`);
  console.log('\nTo click through the messages page yourself: npm run demo:web');
  app.close();
  intake.close();
}
