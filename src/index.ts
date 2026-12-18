/**
 * Worker entry point.
 *
 *   every minute                     look for new mail and deliver it
 *   /messages, /login, /gmail/*      the page where a person connects Gmail and sees failed deliveries
 *   /attachments/<link>              attachment bytes, for receiving apps
 */
import { readConfig } from './config';
import type { Env } from './env';
import { runIntake } from './intake/run';
import { buildServices } from './services';
import { storeFor } from './store/durable-object';
import { handleRequest } from './web/router';

export { IntakeStore } from './store/durable-object';

export default {
  fetch: (request, env) => handleRequest(request, env, storeFor(env)),

  async scheduled(_controller, env) {
    const { config, problems } = readConfig(env);
    if (!config) {
      console.error(JSON.stringify({ event: 'bad_settings', problems }));
      return;
    }
    for (const { route, found, outcomes, moved, problem } of await runIntake(buildServices(env, config, storeFor(env)))) {
      if (!found?.queued && !outcomes.length && !moved && !problem && found?.how === 'history') continue;
      // Counts and reasons only. Never senders, subjects or text.
      const count = (result: string) => outcomes.filter((o) => o.result === result).length;
      const notes = outcomes.flatMap((o) => (o.result === 'failed' ? [o.note] : []));
      console.log(
        JSON.stringify({ event: 'run', route, found, delivered: count('delivered'), skipped: count('skipped'), failed: count('failed'), moved, notes, problem }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
