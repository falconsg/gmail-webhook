/**
 * Everything the server remembers, in SQLite inside one Durable Object.
 *
 * Every method is synchronous SQL with no outside calls in between, so each one
 * is atomic. No message text or attachment is ever stored: only ids, the state of
 * the delivery, and the sender and subject that a person needs to recognize a message.
 */

/** The part of Durable Object SQL storage we use. Lets tests run it on Node's SQLite. */
export interface Sql {
  exec(query: string, ...values: (string | number | null)[]): { toArray(): Record<string, any>[] };
}

export interface Connection {
  data: string | null;
  status: 'disconnected' | 'connected' | 'needs_reconnect';
  mailbox: string | null;
  /** Whether Google granted the permission to change labels. */
  canMove: number;
  revision: number;
}

export interface RouteState {
  name: string;
  labelId: string;
  /** Gmail history id: everything up to here has been looked at. */
  cursor: string;
  /** 0 until the messages that already had the label have been listed. */
  ready: number;
}

/** How the latest run went for one route. */
export interface RouteHealth {
  route: string;
  checked: number;
  problem: string | null;
}

/**
 * before     had the label before this server started watching; not delivered
 * queued     to be delivered, or tried again, at `nextAttempt`
 * delivered  the receiving app accepted it
 * parked     given up after the last attempt; a person has to look
 * dismissed  a person decided not to deliver it
 * skipped    deleted, in Spam or Trash, or no longer labelled when its turn came
 */
export type MessageStatus = 'before' | 'queued' | 'delivered' | 'parked' | 'dismissed' | 'skipped';

export interface MessageRow {
  id: number;
  route: string;
  messageId: string;
  status: MessageStatus;
  attempts: number;
  nextAttempt: number;
  updated: number;
  /** 1 when a person asked for it, so it is sent even if the label is gone. */
  byHand: number;
  note: string | null;
  sender: string | null;
  subject: string | null;
  received: number | null;
}

/** How long after each failed attempt to try again. After the last one, the message is parked. */
const MINUTE = 60_000;
export const RETRY_AFTER = [1, 5, 30, 120, 360, 720].map((minutes) => minutes * MINUTE);
export const MAX_ATTEMPTS = RETRY_AFTER.length + 1;
/** An attempt that has not reported back after this long is taken to have crashed. */
const ATTEMPT_TIMEOUT = 15 * MINUTE;
const KEEP_DETAILS = 30 * 24 * 60 * MINUTE;

const COLUMNS = `id, route, message_id AS messageId, status, attempts, next_attempt AS nextAttempt, updated,
  by_hand AS byHand, note, sender, subject, received`;

export class IntakeTables {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS connection(
        id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT, status TEXT NOT NULL, mailbox TEXT,
        can_move INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO connection(id, status, revision) VALUES(1, 'disconnected', 0);
      CREATE TABLE IF NOT EXISTS sessions(
        id TEXT PRIMARY KEY, email TEXT NOT NULL, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS routes(
        name TEXT PRIMARY KEY, label_id TEXT NOT NULL, cursor TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS health(route TEXT PRIMARY KEY, checked INTEGER NOT NULL, problem TEXT);
      CREATE TABLE IF NOT EXISTS messages(
        id INTEGER PRIMARY KEY AUTOINCREMENT, route TEXT NOT NULL, message_id TEXT NOT NULL, status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL, updated INTEGER NOT NULL,
        by_hand INTEGER NOT NULL DEFAULT 0, to_move INTEGER NOT NULL DEFAULT 0, note TEXT,
        sender TEXT, subject TEXT, received INTEGER, UNIQUE(route, message_id));
      CREATE INDEX IF NOT EXISTS messages_due ON messages(route, next_attempt) WHERE status = 'queued';
      CREATE INDEX IF NOT EXISTS messages_to_move ON messages(route) WHERE to_move = 1;
      CREATE INDEX IF NOT EXISTS messages_recent ON messages(status, updated);
      CREATE INDEX IF NOT EXISTS messages_details ON messages(updated) WHERE sender IS NOT NULL;`);
  }

  private rows<T>(query: string, ...values: (string | number | null)[]): T[] {
    return this.sql.exec(query, ...values).toArray() as T[];
  }

  // Gmail connection

  connection(): Connection {
    return this.rows<Connection>('SELECT data, status, mailbox, can_move AS canMove, revision FROM connection WHERE id = 1')[0];
  }

  /** Store a new connection. A different mailbox has different message ids, so what is known about the old one is dropped. */
  saveConnection(revision: number, data: string, mailbox: string, canMove: boolean): boolean {
    const before = this.connection();
    if (before.revision !== revision) return false;
    if (before.mailbox && before.mailbox !== mailbox) {
      this.sql.exec('DELETE FROM routes');
      this.sql.exec('DELETE FROM messages');
    }
    this.sql.exec(
      "UPDATE connection SET data = ?, status = 'connected', mailbox = ?, can_move = ?, revision = revision + 1 WHERE id = 1",
      data,
      mailbox,
      canMove ? 1 : 0,
    );
    return true;
  }

  /** Store a refreshed access token, unless someone reconnected or disconnected meanwhile. */
  refreshConnection(revision: number, data: string): void {
    this.sql.exec("UPDATE connection SET data = ? WHERE id = 1 AND revision = ? AND status = 'connected'", data, revision);
  }

  /** Google no longer accepts the tokens. */
  endConnection(revision: number): void {
    this.sql.exec(
      "UPDATE connection SET data = NULL, status = 'needs_reconnect', revision = revision + 1 WHERE id = 1 AND revision = ?",
      revision,
    );
  }

  /** Forget the tokens and return what was stored. What was delivered stays known. */
  disconnect(): string | null {
    const { data } = this.connection();
    this.sql.exec("UPDATE connection SET data = NULL, status = 'disconnected', revision = revision + 1 WHERE id = 1");
    return data;
  }

  // Browser sessions (ids are stored as hashes)

  createSession(idHash: string, email: string, csrf: string, expires: number, now: number): void {
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', now);
    this.sql.exec('INSERT INTO sessions(id, email, csrf, expires) VALUES(?, ?, ?, ?)', idHash, email, csrf, expires);
  }

  session(idHash: string, now: number): { email: string; csrf: string } | null {
    return this.rows<{ email: string; csrf: string }>('SELECT email, csrf FROM sessions WHERE id = ? AND expires > ?', idHash, now)[0] ?? null;
  }

  endSession(idHash: string): void {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', idHash);
  }

  // Finding new messages

  routes(): RouteState[] {
    return this.rows<RouteState>('SELECT name, label_id AS labelId, cursor, ready FROM routes');
  }

  /**
   * Start watching a label from `cursor`. If an earlier start did not finish, its
   * older cursor is kept, so nothing that arrived in between is missed. When the route
   * had another label before, a person decides about what was still queued from it.
   */
  startRoute(name: string, labelId: string, cursor: string, now: number): void {
    this.sql.exec(
      `UPDATE messages SET status = 'parked', updated = ?, note = 'The label of this route was changed before delivery'
       WHERE route = ? AND status = 'queued' AND by_hand = 0 AND EXISTS(SELECT 1 FROM routes WHERE name = ? AND label_id <> ?)`,
      now,
      name,
      name,
      labelId,
    );
    this.sql.exec(
      `INSERT INTO routes(name, label_id, cursor) VALUES(?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET label_id = excluded.label_id, cursor = excluded.cursor, ready = 0
       WHERE label_id <> excluded.label_id`,
      name,
      labelId,
      cursor,
    );
  }

  /** Move the cursor forward, unless another run already did. */
  moveCursor(name: string, from: string, to: string): void {
    this.sql.exec('UPDATE routes SET cursor = ?, ready = 1 WHERE name = ? AND cursor = ?', to, name, from);
  }

  health(): RouteHealth[] {
    return this.rows<RouteHealth>('SELECT route, checked, problem FROM health');
  }

  setHealth(route: string, checked: number, problem: string | null): void {
    this.sql.exec('INSERT OR REPLACE INTO health(route, checked, problem) VALUES(?, ?, ?)', route, checked, problem);
  }

  /** Note messages that had the label before we started. */
  addBefore(route: string, messageIds: string[], now: number): void {
    for (const id of messageIds) {
      this.sql.exec(
        "INSERT OR IGNORE INTO messages(route, message_id, status, next_attempt, updated) VALUES(?, ?, 'before', ?, ?)",
        route,
        id,
        now,
        now,
      );
    }
  }

  /**
   * Queue messages that just arrived or were just labelled. One that was delivered
   * before is left alone; one that was passed over gets its chance now.
   */
  addNew(route: string, messageIds: string[], now: number): number {
    return messageIds.reduce(
      (count, id) =>
        count +
        this.rows(
          `INSERT INTO messages(route, message_id, status, next_attempt, updated) VALUES(?, ?, 'queued', ?, ?)
           ON CONFLICT(route, message_id) DO UPDATE SET status = 'queued', attempts = 0, next_attempt = excluded.next_attempt,
             updated = excluded.updated, note = NULL WHERE status IN ('before', 'skipped') RETURNING id`,
          route,
          id,
          now,
          now,
        ).length,
      0,
    );
  }

  /** Queue messages that were taken out of Spam or Trash, unless they were dealt with before. */
  addRescued(route: string, messageIds: string[], now: number): number {
    return messageIds.reduce(
      (count, id) =>
        count +
        this.rows(
          `INSERT INTO messages(route, message_id, status, next_attempt, updated) VALUES(?, ?, 'queued', ?, ?)
           ON CONFLICT(route, message_id) DO UPDATE SET status = 'queued', attempts = 0, next_attempt = excluded.next_attempt,
             updated = excluded.updated, note = NULL WHERE status = 'skipped' RETURNING id`,
          route,
          id,
          now,
          now,
        ).length,
      0,
    );
  }

  /** Queue only messages never seen before. Used when the label had to be listed from scratch. */
  addUnseen(route: string, messageIds: string[], now: number): number {
    return messageIds.reduce(
      (count, id) =>
        count +
        this.rows(
          `INSERT OR IGNORE INTO messages(route, message_id, status, next_attempt, updated)
           VALUES(?, ?, 'queued', ?, ?) RETURNING id`,
          route,
          id,
          now,
          now,
        ).length,
      0,
    );
  }

  // Delivering

  /** Park what is queued for routes that are no longer in the settings, so a person sees it. */
  parkOthers(routes: string[], now: number): void {
    this.sql.exec(
      `UPDATE messages SET status = 'parked', updated = ?, note = 'This route is no longer in the settings'
       WHERE status = 'queued' AND route NOT IN (${routes.map(() => '?').join(', ')})`,
      now,
      ...routes,
    );
  }

  /**
   * Take the next message that is due. The attempt is counted before the work
   * starts, so a message that crashes the server can't do so forever.
   */
  claim(route: string, now: number): MessageRow | null {
    this.sql.exec(
      `UPDATE messages SET status = 'parked', updated = ?, note = coalesce(note, 'The last attempt stopped without a result')
       WHERE route = ? AND status = 'queued' AND next_attempt <= ? AND attempts >= ?`,
      now,
      route,
      now,
      MAX_ATTEMPTS,
    );
    return (
      this.rows<MessageRow>(
        `UPDATE messages SET attempts = attempts + 1, next_attempt = ?, updated = ?
         WHERE id = (SELECT id FROM messages WHERE route = ? AND status = 'queued' AND next_attempt <= ? ORDER BY next_attempt, id LIMIT 1)
         RETURNING ${COLUMNS}`,
        now + ATTEMPT_TIMEOUT,
        now,
        route,
        now,
      )[0] ?? null
    );
  }

  describe(id: number, sender: string, subject: string, received: number): void {
    this.sql.exec('UPDATE messages SET sender = ?, subject = ?, received = ? WHERE id = ?', sender, subject, received, id);
  }

  /**
   * Record a finished attempt. `attempt` guards against a slow run overwriting a newer one.
   * A message may have been parked meanwhile, because it took long or the settings changed.
   */
  finish(id: number, attempt: number, status: 'delivered' | 'skipped', note: string | null, toMove: boolean, now: number): void {
    this.sql.exec(
      `UPDATE messages SET status = ?, note = ?, to_move = ?, by_hand = 0, updated = ?
       WHERE id = ? AND attempts = ? AND status IN ('queued', 'parked')`,
      status,
      note,
      toMove ? 1 : 0,
      now,
      id,
      attempt,
    );
  }

  /** Record a failed attempt: try again later, or park it after the last one. */
  fail(id: number, attempt: number, note: string, now: number): void {
    const wait = RETRY_AFTER[attempt - 1];
    this.sql.exec(
      'UPDATE messages SET status = ?, next_attempt = ?, note = ?, updated = ? WHERE id = ? AND attempts = ? AND status = \'queued\'',
      wait === undefined ? 'parked' : 'queued',
      now + (wait ?? 0),
      note,
      now,
      id,
      attempt,
    );
  }

  /** Put a claimed message back without counting the attempt, because it never got its chance. */
  release(id: number, attempt: number, now: number): void {
    this.sql.exec(
      "UPDATE messages SET attempts = attempts - 1, next_attempt = ? WHERE id = ? AND attempts = ? AND status = 'queued'",
      now,
      id,
      attempt,
    );
  }

  /** Delivered messages whose label still has to be swapped in Gmail. */
  toMove(route: string, limit: number): { id: number; messageId: string }[] {
    return this.rows('SELECT id, message_id AS messageId FROM messages WHERE route = ? AND to_move = 1 LIMIT ?', route, limit);
  }

  moved(id: number, note: string | null): void {
    this.sql.exec('UPDATE messages SET to_move = 0, note = coalesce(?, note) WHERE id = ?', note, id);
  }

  // The messages page

  list(statuses: MessageStatus[], limit: number): MessageRow[] {
    const marks = statuses.map(() => '?').join(', ');
    return this.rows<MessageRow>(`SELECT ${COLUMNS} FROM messages WHERE status IN (${marks}) ORDER BY updated DESC, id DESC LIMIT ?`, ...statuses, limit);
  }

  count(status: MessageStatus): number {
    return this.rows<{ n: number }>('SELECT count(*) AS n FROM messages WHERE status = ?', status)[0].n;
  }

  /** A person wants it sent (again), starting with a fresh set of attempts. */
  resend(id: number, now: number): boolean {
    return (
      this.rows(
        `UPDATE messages SET status = 'queued', attempts = 0, next_attempt = ?, by_hand = 1, note = NULL, updated = ?
         WHERE id = ? AND status IN ('parked', 'delivered', 'dismissed', 'skipped') RETURNING id`,
        now,
        now,
        id,
      ).length === 1
    );
  }

  dismiss(id: number, now: number): boolean {
    return this.rows("UPDATE messages SET status = 'dismissed', updated = ? WHERE id = ? AND status = 'parked' RETURNING id", now, id).length === 1;
  }

  /** Forget senders and subjects that are no longer needed. The ids stay, so nothing is delivered twice. */
  tidy(now: number): void {
    this.sql.exec(
      `UPDATE messages SET sender = NULL, subject = NULL, received = NULL
       WHERE sender IS NOT NULL AND updated < ? AND status IN ('delivered', 'dismissed', 'skipped')`,
      now - KEEP_DETAILS,
    );
  }
}

/** The same methods, called across the Durable Object boundary. */
export type Store = {
  [K in keyof IntakeTables]: (...args: Parameters<IntakeTables[K]>) => Promise<ReturnType<IntakeTables[K]>>;
};
