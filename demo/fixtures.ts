/**
 * `npm run fixtures`: write contract/fixtures, the example deliveries other
 * repositories copy into their tests. The deliveries come from the real code.
 * Only what differs from run to run is replaced: the links, the time and the secret.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { EmailEvent } from '../contract/email-intake';
import { runIntake } from '../src/intake/run';
import { signedHeaders } from '../src/signature';
import { demoEnvironment, newSigningSecret } from './environment';
import type { Mail } from './fake-google';
import { INVOICE_PDF, MAIL } from './mail';

/** Public on purpose: it signs nothing but these examples. */
export const FIXTURE_SECRET = `whsec_${btoa('not-a-secret-only-for-fixtures!!')}`;
const SIGNED_AT = '2026-12-15T12:00:00Z';
const LINKS_END = '2026-12-22T12:00:00.000Z';

export interface Fixture {
  description: string;
  secret: string;
  signedAt: string;
  headers: Record<string, string>;
  /** The exact bytes that were signed, as a string. */
  body: string;
}

const CASES: { file: string; description: string; route: string; label: string; mail: Mail }[] = [
  { file: 'invoice-with-pdf', description: 'An invoice with a PDF from a verified sender', route: 'invoices', label: 'Invoices', mail: MAIL.invoice },
  { file: 'forged-sender', description: 'Claims to come from a known supplier, but DKIM and DMARC failed', route: 'invoices', label: 'Invoices', mail: MAIL.forged },
  { file: 'order-in-html-table', description: 'An order that exists only as an HTML table', route: 'orders', label: 'Orders', mail: MAIL.order },
  { file: 'website-lead', description: 'A contact form message with the customer in Reply-To', route: 'leads', label: 'Leads', mail: MAIL.lead },
];

export async function buildFixtures(): Promise<Record<string, Fixture>> {
  const bodies: string[] = [];
  const routes = CASES.filter((c, i) => CASES.findIndex((other) => other.route === c.route) === i).map(({ route, label }) => ({
    name: route, label, url: `https://${route}.example.com/email`, signingSecret: newSigningSecret(),
  }));
  const { google, services } = await demoEnvironment(routes, {
    outside: async (_, init) => {
      bodies.push(String(init?.body));
      return new Response(null, { status: 204 });
    },
  });
  await runIntake(services);

  const fixtures: Record<string, Fixture> = {};
  for (const { file, description, label, mail } of CASES) {
    google.receive(mail, label);
    await runIntake(services);
    const event = JSON.parse(bodies.pop()!) as EmailEvent;
    for (const attachment of event.message.attachments) {
      attachment.url = `https://intake.example.com/attachments/${attachment.name}`;
      attachment.urlExpiresAt = LINKS_END;
    }
    const body = JSON.stringify(event);
    const headers = { 'content-type': 'application/json', ...(await signedHeaders(event.id, body, FIXTURE_SECRET, Date.parse(SIGNED_AT))) };
    fixtures[file] = { description, secret: FIXTURE_SECRET, signedAt: SIGNED_AT, headers, body };
  }
  return fixtures;
}

export async function run(): Promise<void> {
  const folder = resolve('contract/fixtures');
  await mkdir(`${folder}/files`, { recursive: true });
  for (const [file, fixture] of Object.entries(await buildFixtures())) {
    await writeFile(`${folder}/${file}.json`, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`contract/fixtures/${file}.json`);
  }
  await writeFile(`${folder}/files/invoice-1042.pdf`, INVOICE_PDF);
  console.log('contract/fixtures/files/invoice-1042.pdf');
}
