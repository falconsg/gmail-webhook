/**
 * Find messages that arrived with a label, or were given it, since the last look.
 *
 * Gmail keeps a history of changes. Each route remembers how far it has read. When
 * Gmail has dropped that part of the history (usually after a week or more), the
 * label is listed from scratch and everything not seen before is queued.
 */
import type { Route } from '../config';
import { GmailError } from '../google/errors';
import type { Services } from '../services';

export type Found = { queued: number; how: 'started' | 'history' | 'listed' };

export async function findNewMessages({ gmail, store }: Services, route: Route, labelId: string): Promise<Found> {
  let how: Found['how'] = 'history';
  const load = async () => (await store.routes()).find((r) => r.name === route.name && r.labelId === labelId);

  let state = await load();
  if (!state?.ready) {
    // First look at this label. Take the history position before listing, so that a
    // message arriving during the listing is found by the history call below.
    await store.startRoute(route.name, labelId, await gmail.historyId(), Date.now());
    for await (const ids of gmail.messagesWithLabel(labelId)) await store.addBefore(route.name, ids, Date.now());
    state = (await load())!;
    how = 'started';
  }

  let queued = 0;
  let cursor = state.cursor;
  try {
    for await (const page of gmail.newSince(state.cursor, labelId)) {
      queued += await store.addNew(route.name, page.ids, Date.now());
      queued += await store.addRescued(route.name, page.rescued, Date.now());
      cursor = page.cursor;
    }
  } catch (error) {
    if (!(error instanceof GmailError) || error.kind !== 'missing') throw error;
    cursor = await gmail.historyId();
    for await (const ids of gmail.messagesWithLabel(labelId)) queued += await store.addUnseen(route.name, ids, Date.now());
    how = 'listed';
  }
  // Only now: if anything above failed, the next run starts from the old position.
  await store.moveCursor(route.name, state.cursor, cursor);
  return { queued, how };
}
