/** What happens every minute: find new messages, deliver what is due, and swap labels on what was delivered. */
import type { Route } from '../config';
import { GmailError } from '../google/errors';
import type { Services } from '../services';
import { deliver, type Outcome } from './deliver';
import { findNewMessages, type Found } from './find';

/** Stop starting new deliveries after this long. The next run carries on. */
const START_WITHIN = 45_000;
const MOVES_PER_RUN = 50;

export interface RouteReport {
  route: string;
  found?: Found;
  outcomes: (Outcome & { messageId: string })[];
  moved: number;
  problem?: string;
}

export async function runIntake(services: Services): Promise<RouteReport[]> {
  const { store } = services;
  await store.tidy(Date.now());
  await store.parkOthers(services.config.routes.map((route) => route.name), Date.now());
  if ((await store.connection()).status !== 'connected') return [];
  const reports = await runRoutes(services);
  for (const { route, problem } of reports) await store.setHealth(route, Date.now(), problem ?? null);
  return reports;
}

async function runRoutes(services: Services): Promise<RouteReport[]> {
  const { config, gmail } = services;
  let labels: Map<string, string>;
  try {
    labels = new Map((await gmail.labels()).map((label) => [label.name.toLowerCase(), label.id]));
  } catch (error) {
    return config.routes.map((route) => ({ route: route.name, outcomes: [], moved: 0, problem: problemOf(error) }));
  }
  // Side by side, so an app that is slow or down doesn't hold up the others.
  return Promise.all(config.routes.map((route) => runRoute(services, route, labels)));
}

async function runRoute(services: Services, route: Route, labels: Map<string, string>): Promise<RouteReport> {
  const { store } = services;
  const report: RouteReport = { route: route.name, outcomes: [], moved: 0 };
  const labelId = labels.get(route.label.toLowerCase());
  if (!labelId) return { ...report, problem: `Gmail has no label "${route.label}"` };
  try {
    report.found = await findNewMessages(services, route, labelId);
    const stopAt = Date.now() + START_WITHIN;
    while (Date.now() < stopAt) {
      const row = await store.claim(route.name, Date.now());
      if (!row) break;
      const outcome = await deliver(services, route, labelId, row);
      report.outcomes.push({ ...outcome, messageId: row.messageId });
      // The app or Gmail is unavailable, so leave the rest for the next run. When only this
      // message failed, carry on: one bad message must not hold up the good ones.
      if (outcome.unavailable) break;
    }
    if (route.moveTo) report.moved = await moveDelivered(services, route, route.moveTo, labelId, labels);
  } catch (error) {
    report.problem = problemOf(error);
  }
  return report;
}

async function moveDelivered({ gmail, store }: Services, route: Route, moveTo: string, labelId: string, labels: Map<string, string>): Promise<number> {
  if (!(await store.connection()).canMove) return 0; // the messages page asks to connect again
  const waiting = await store.toMove(route.name, MOVES_PER_RUN);
  if (!waiting.length) return 0;
  const target = labels.get(moveTo.toLowerCase()) ?? (await gmail.createLabel(moveTo));
  let moved = 0;
  for (const { id, messageId } of waiting) {
    try {
      await gmail.moveLabel(messageId, labelId, target);
      await store.moved(id, null);
      moved++;
    } catch (error) {
      // Busy or signed out: try again in the next run. Anything else will not get better.
      if (!(error instanceof GmailError) || error.kind === 'busy' || error.kind === 'signed_out') throw error;
      await store.moved(id, 'Delivered, but the label could not be changed');
    }
  }
  return moved;
}

function problemOf(error: unknown): string {
  if (error instanceof GmailError) return error.message;
  console.error(JSON.stringify({ event: 'run_error', message: error instanceof Error ? error.message : 'unknown' }));
  return 'Something went wrong. The server log has details.';
}
