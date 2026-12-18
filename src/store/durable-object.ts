import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { IntakeTables, type Store } from './store';

type Args<K extends keyof IntakeTables> = Parameters<IntakeTables[K]>;

/** One instance holds everything. Each method hands over to IntakeTables; "implements" makes a forgotten one a type error. */
export class IntakeStore extends DurableObject<Env> implements Record<keyof IntakeTables, unknown> {
  private readonly tables: IntakeTables;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.tables = new IntakeTables(ctx.storage.sql as never);
  }

  connection() { return this.tables.connection(); }
  saveConnection(...a: Args<'saveConnection'>) { return this.tables.saveConnection(...a); }
  refreshConnection(...a: Args<'refreshConnection'>) { return this.tables.refreshConnection(...a); }
  endConnection(...a: Args<'endConnection'>) { return this.tables.endConnection(...a); }
  disconnect() { return this.tables.disconnect(); }
  createSession(...a: Args<'createSession'>) { return this.tables.createSession(...a); }
  session(...a: Args<'session'>) { return this.tables.session(...a); }
  endSession(...a: Args<'endSession'>) { return this.tables.endSession(...a); }
  routes() { return this.tables.routes(); }
  startRoute(...a: Args<'startRoute'>) { return this.tables.startRoute(...a); }
  moveCursor(...a: Args<'moveCursor'>) { return this.tables.moveCursor(...a); }
  health() { return this.tables.health(); }
  setHealth(...a: Args<'setHealth'>) { return this.tables.setHealth(...a); }
  addBefore(...a: Args<'addBefore'>) { return this.tables.addBefore(...a); }
  addNew(...a: Args<'addNew'>) { return this.tables.addNew(...a); }
  addRescued(...a: Args<'addRescued'>) { return this.tables.addRescued(...a); }
  addUnseen(...a: Args<'addUnseen'>) { return this.tables.addUnseen(...a); }
  parkOthers(...a: Args<'parkOthers'>) { return this.tables.parkOthers(...a); }
  claim(...a: Args<'claim'>) { return this.tables.claim(...a); }
  describe(...a: Args<'describe'>) { return this.tables.describe(...a); }
  finish(...a: Args<'finish'>) { return this.tables.finish(...a); }
  fail(...a: Args<'fail'>) { return this.tables.fail(...a); }
  release(...a: Args<'release'>) { return this.tables.release(...a); }
  toMove(...a: Args<'toMove'>) { return this.tables.toMove(...a); }
  moved(...a: Args<'moved'>) { return this.tables.moved(...a); }
  list(...a: Args<'list'>) { return this.tables.list(...a); }
  count(...a: Args<'count'>) { return this.tables.count(...a); }
  resend(...a: Args<'resend'>) { return this.tables.resend(...a); }
  dismiss(...a: Args<'dismiss'>) { return this.tables.dismiss(...a); }
  tidy(...a: Args<'tidy'>) { return this.tables.tidy(...a); }
}

export const storeFor = (env: Env): Store => env.STORE.getByName('main') as unknown as Store;
