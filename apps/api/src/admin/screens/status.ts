// Status: what needs a person first, in words, then the backups, learning, the sessions that wait to
// be read and every machine. The same getStatus as GET status and onebrain status, so a problem
// shows in all three and goes away by itself.
import {
  countText,
  getStatus,
  type StatusBackups,
  type StatusLearning,
  type StatusMachine,
  type StatusSessions,
} from '@onebrain/domain';
import { html } from 'hono/html';
import { type AdminScreen, type Html, link, notice, table } from '../page.ts';

const DAY = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
const TIME = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
const day = (at: string): Html => html`<time datetime="${at}">${DAY.format(new Date(at))}</time>`;
const time = (at: string | null, none: string): Html =>
  at ? html`<time datetime="${at}">${TIME.format(new Date(at))} UTC</time>` : html`${none}`;
const dollars = (cents: number) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const ended = (ok: boolean | null, worked: string, failed: string) =>
  ok === null ? '' : ok ? `, ${worked}` : `, ${failed}`;

/** The problems, the most urgent first, or one line that says all is fine. */
function problemsPart(problems: string[]): Html {
  if (problems.length === 0) return notice('done', 'All is fine: nothing needs a person.');
  const heading =
    problems.length === 1
      ? '1 problem needs a person'
      : `${problems.length} problems need a person`;
  // The triangle of a refused notice is a shape, and the sentence says it: never a color alone.
  return html`<h2>${heading}</h2>
${problems.map((problem) => html`<p class="notice refused">${problem}</p>`)}`;
}

/**
 * The backups as one row, a column a fact: in a narrow box a row is a card whose lines each say
 * their column's head (page.ts), which a table of names and values would say twice.
 */
function backupsTable(backups: StatusBackups | undefined): Html {
  if (!backups?.managed) {
    const rows = backups
      ? [[html`This page cannot see them. Ask whoever runs this server how its backups are kept.`]]
      : [];
    return table({ caption: 'Backups', heads: ['State'], rows, empty: 'Not known' });
  }
  const { lastFullAt, lastFullOk, lastTestAt, lastTestOk, restoreTests } = backups;
  const { failing, since, reportedAt } = backups;
  const row = [
    html`${time(lastFullAt, 'None yet')}${ended(lastFullOk, 'the last try worked', 'the last try failed')}`,
    restoreTests === false
      ? html`No restore test runs on this server`
      : html`${time(lastTestAt, 'None passed yet')}${ended(lastTestOk, 'the last one passed', 'the last one failed')}`,
    !failing
      ? html`Nothing`
      : failing.includes(' ') // a sentence, else a code
        ? html`${failing} Since ${time(since, 'a while')}`
        : html`<code>${failing}</code> since ${time(since, 'a while')}`,
    time(reportedAt, 'None'),
  ];
  return table({
    caption: 'Backups',
    heads: ['Last full backup', 'Last restore test', 'Failing now', 'Last report'],
    rows: [row],
    empty: 'Not known',
  });
}

/** Learning's state, this month's cost against the cap, and the sessions that wait for it. */
function learningTable(
  c: { workspace: { slug: string } },
  learning: StatusLearning | undefined,
  sessions: StatusSessions | undefined,
): Html {
  // Short heads: a narrow box shows each beside its value, in 100 pixels (style.css).
  const heads = ['Learning', 'This month', 'Waiting'];
  if (!learning || !sessions)
    return table({ caption: 'Learning', heads, rows: [], empty: 'Not known' });
  const { enabled, paused, pausedSince, costCents, capCents } = learning;
  const state = !enabled
    ? html`Off`
    : paused === 'cap'
      ? html`Paused: the cap of this month is reached`
      : paused === 'endpoint'
        ? html`Paused: the model does not answer, since ${time(pausedSince, 'a while')}`
        : html`On`;
  const spent =
    capCents === null
      ? `${dollars(costCents)} spent, and no cap is set`
      : `${dollars(costCents)} spent of a cap of ${dollars(capCents)}`;
  const { waiting, since } = sessions;
  const waits =
    waiting === 0
      ? html`No session waits to be read`
      : waiting === 1
        ? html`1 session to read, there since ${time(since, 'a while')}`
        : html`${countText(waiting)} sessions to read, the oldest since ${time(since, 'a while')}`;
  const row = [
    html`${state}<br><a href="${link(c, 'settings')}">Settings</a>`,
    html`${spent}`,
    waits,
  ];
  return table({ caption: 'Learning', heads, rows: [row], empty: 'Not known' });
}

function machineRows(machines: StatusMachine[]): Html[][] {
  return machines.map((one) => [
    html`${one.name}${one.isNew ? html` <span class="badge">New</span>` : ''}`,
    html`${one.person ?? 'Someone who left'}`,
    day(one.joinedAt),
    time(one.lastSeenAt, 'Never'),
    time(one.lastCaptureAt, 'None yet'),
  ]);
}

export const status: AdminScreen = {
  path: 'status',
  title: 'Status',
  async render(c) {
    // An admin always gets the backups, learning and sessions: "Not known" is never shown as fine.
    const now = await getStatus(c.ctx, c.caller);
    return html`${problemsPart(now.problems)}
${backupsTable(now.backups)}
${learningTable(c, now.learning, now.sessions)}
${table({
  caption: 'Machines',
  heads: ['Machine', 'Owner', 'Connected', 'Last active', 'Last session sent'],
  rows: machineRows(now.machines),
  empty: 'None yet. A machine is listed here once someone connects it.',
})}
<p class="hint">New: connected in the last 14 days. A machine acts for its owner: to end one nobody knows, revoke its key in <a href="${link(c, 'keys')}">Agents and keys</a>, or run onebrain disconnect on that machine.</p>`;
  },
};
