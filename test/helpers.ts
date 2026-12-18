import { type EmailEvent, readEmailEvent } from '../contract/email-intake';
import { type DemoEnvironment, demoEnvironment, type DemoRoute, newSigningSecret } from '../demo/environment';
import { runIntake } from '../src/intake/run';

export interface Harness extends DemoEnvironment {
  /** Every delivery attempt whose signature was valid. */
  received: EmailEvent[];
  /** Status for the next deliveries, or 'drop' for a lost connection. Then 204. */
  answers: (number | 'drop')[];
  run: () => ReturnType<typeof runIntake>;
}

export async function harness(route: Partial<DemoRoute> = {}, options: Parameters<typeof demoEnvironment>[1] = {}): Promise<Harness> {
  const signingSecret = newSigningSecret();
  const received: EmailEvent[] = [];
  const answers: Harness['answers'] = [];
  const demo = await demoEnvironment([{ name: 'invoices', label: 'Invoices', url: 'https://app.example.com/email', signingSecret, ...route }], {
    outside: async (url, init) => {
      received.push(await readEmailEvent(new Request(url, init), signingSecret));
      const answer = answers.shift() ?? 204;
      if (answer === 'drop') throw new TypeError('connection lost');
      return new Response(null, { status: answer });
    },
    ...options,
  });
  return { ...demo, received, answers, run: () => runIntake(demo.services) };
}
