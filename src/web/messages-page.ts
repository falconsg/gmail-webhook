/** The page where a person sees what could not be delivered, and sends it again. */
import type { Config } from '../config';
import { type Connection, MAX_ATTEMPTS, type MessageRow, type MessageStatus, type RouteHealth } from '../store/store';
import { escapeHtml, page } from './html';

export interface MessagesView {
  email: string;
  csrf: string;
  config: Config;
  connection: Connection;
  health: RouteHealth[];
  parked: MessageRow[];
  parkedCount: number;
  waiting: MessageRow[];
  waitingCount: number;
  recent: MessageRow[];
  notice?: string;
  now: number;
}

const e = (value: string | null | undefined) => escapeHtml(value ?? '');
const time = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const STATUS: Partial<Record<MessageStatus, string>> = { delivered: 'Delivered', skipped: 'Not delivered', dismissed: 'Dismissed' };

function button(view: MessagesView, action: string, label: string, options: { id?: number; primary?: boolean } = {}): string {
  return `<form method="post" action="${action}"><input type="hidden" name="csrf" value="${e(view.csrf)}">
${options.id ? `<input type="hidden" name="id" value="${options.id}">` : ''}<button${options.primary ? ' class="primary"' : ''}>${e(label)}</button></form>`;
}

const title = (row: MessageRow) => (row.sender ? e(row.subject) || '(no subject)' : 'Message not read yet');
const origin = (row: MessageRow) =>
  `${e(row.route)}${row.sender ? `, from ${e(row.sender)}` : ''}${row.received ? `, received ${time(row.received)}` : ''}`;

function parkedCard(view: MessagesView, row: MessageRow): string {
  return `<section class="card"><h3>${title(row)}</h3><p class="soft small">${origin(row)}</p>
<div class="note"><p><strong>${e(row.note)}</strong></p><p>Tried ${row.attempts} times, last on ${time(row.updated)}.</p></div>
<div class="actions">${button(view, '/messages/resend', 'Send again', { id: row.id, primary: true })}${button(view, '/messages/dismiss', 'Don\'t deliver', { id: row.id })}</div></section>`;
}

function waitingItem(row: MessageRow, now: number): string {
  const tried = row.attempts ? `${e(row.note ?? 'Being delivered')}. Attempt ${row.attempts} of ${MAX_ATTEMPTS}` : 'Waiting for its turn';
  const next = row.attempts && row.nextAttempt > now ? `, next try after ${time(row.nextAttempt)}` : '';
  return `<li><div class="what"><h3>${title(row)}</h3><p class="soft small">${origin(row)}</p><p class="small">${tried}${next}.</p></div></li>`;
}

function recentItem(view: MessagesView, row: MessageRow): string {
  const note = row.note ? `: ${e(row.note)}` : '';
  return `<li><div class="what"><h3>${row.sender ? title(row) : `Message ${row.id}`}</h3><p class="soft small">${origin(row)}</p>
<p class="small"><span class="${row.status === 'delivered' ? 'good' : ''}">${STATUS[row.status]}</span>${note}, ${time(row.updated)}</p></div>
<div class="actions">${button(view, '/messages/resend', row.status === 'delivered' ? 'Send again' : 'Send anyway', { id: row.id })}</div></li>`;
}

function connectionCard(view: MessagesView): string {
  const { config, connection } = view;
  if (connection.status !== 'connected' || connection.mailbox !== config.mailbox) {
    const text = connection.status === 'needs_reconnect' ? 'Google ended the connection, so no mail is being read.' : 'Gmail is not connected, so no mail is being read.';
    return `<section class="card"><div class="note"><p><strong>${text}</strong></p></div>
<p>Connect, and choose the account <strong>${e(config.mailbox)}</strong> when Google asks.</p>
<div class="actions">${button(view, '/gmail/connect', 'Connect Gmail', { primary: true })}</div></section>`;
  }
  const routes = config.routes
    .map((route) => {
      const health = view.health.find((h) => h.route === route.name);
      const state = !health ? 'Not checked yet' : health.problem ? `<span class="bad">${e(health.problem)}</span>` : `Checked ${time(health.checked)}`;
      return `<li><div class="what"><h3>${e(route.name)}</h3><p class="small">Label "${e(route.label)}" goes to ${e(new URL(route.url).host)}</p><p class="soft small">${state}</p></div></li>`;
    })
    .join('');
  const needsMove = config.routes.some((route) => route.moveTo) && !connection.canMove;
  return `<ul class="card list">${routes}</ul>
${needsMove ? `<div class="note"><p>Google has not granted the permission to change labels, so delivered mail keeps its label. Connect again to allow it.</p></div>` : ''}
<div class="actions">${needsMove ? button(view, '/gmail/connect', 'Connect again', { primary: true }) : ''}${button(view, '/gmail/disconnect', 'Disconnect Gmail')}</div>`;
}

export function messagesPage(view: MessagesView): string {
  const connected = view.connection.status === 'connected' && view.connection.mailbox === view.config.mailbox;
  const more = (shown: number, all: number) => (all > shown ? `<p class="soft small">Showing ${shown} of ${all}.</p>` : '');
  const routes = `<h2>Routes</h2>${connectionCard(view)}`;
  return page(
    'Messages',
    `<div class="top"><div><h1>Messages</h1><p class="soft">${e(view.config.mailbox)}, signed in as ${e(view.email)}</p></div>
<div class="actions">${button(view, '/logout', 'Sign out')}</div></div>
${view.notice ? `<div class="done" role="status"><p>${e(view.notice)}</p></div>` : ''}
${connected ? '' : connectionCard(view)}
<h2>Needs attention</h2>
${view.parked.length ? view.parked.map((row) => parkedCard(view, row)).join('') + more(view.parked.length, view.parkedCount) : '<div class="card"><p>Nothing. Messages that could not be delivered appear here.</p></div>'}
${view.waiting.length ? `<h2>Waiting</h2><ul class="card list">${view.waiting.map((row) => waitingItem(row, view.now)).join('')}</ul>${more(view.waiting.length, view.waitingCount)}` : ''}
${view.recent.length ? `<h2>Recent</h2><ul class="card list">${view.recent.map((row) => recentItem(view, row)).join('')}</ul>` : ''}
${connected ? routes : ''}`,
    false,
  );
}
