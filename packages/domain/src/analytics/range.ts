// What the reads of analytics share (overview.ts, files.ts, review.ts, people.ts, skills.ts): the
// window, the limit, who sees names, the channels and the folder a read is narrowed to. Not
// exported from the folder's index, so none of these names can clash with another analytics
// file's under export *.
import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { DomainError } from '../errors.ts';
import { findNode } from '../tree/nodes.ts';
import type { AnalyticsDays, NodeRow } from '../types.ts';

const absent = (value: unknown) => value === undefined || value === null || value === '';

/** `days` of an analytics read: 7, 30 or 90, 30 when absent. A number or its digits. */
export function analyticsDays(value: unknown): AnalyticsDays {
  const days = absent(value) ? 30 : Number(value);
  if (days !== 7 && days !== 30 && days !== 90) {
    throw new DomainError('invalid_request', 'days is 7, 30 or 90');
  }
  return days;
}

/** `limit` of an analytics list: a whole number from 1 to 100, 20 when absent. */
export function analyticsLimit(value: unknown): number {
  const limit = absent(value) ? 20 : Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new DomainError('invalid_request', 'limit is a whole number from 1 to 100');
  }
  return limit;
}

/** The UTC days of the range, by the database's clock: first_day and last_day, inclusive. */
export const bounds = (days: AnalyticsDays) => sql`
  select (now() at time zone 'UTC')::date - ${days - 1}::int as first_day,
         (now() at time zone 'UTC')::date as last_day`;

/** Every UTC day of the range, oldest first, as `day`. Needs a `bounds` CTE before it. */
export const everyDay = sql`
  select g::date as day
    from bounds, generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') g`;

/**
 * Who sees a person beside a read: a workspace admin who is a person, the people who read the
 * audit log (requireAdmin). An agent never does, even one an admin owns.
 */
export const seesPeople = (caller: Caller): boolean =>
  caller.kind === 'user' && caller.role === 'admin';

/**
 * The five channels the API shows, in their order: 'desktop' is the Mac app (X-OneBrain-Via:
 * desktop). A stored 'worker' row counts under 'unknown'.
 */
export const CHANNELS = ['rest', 'mcp', 'cli', 'desktop', 'unknown'] as const;
export const channelSql = sql`case when d.via in ('rest', 'mcp', 'cli', 'desktop') then d.via else 'unknown' end`;

/**
 * The folder a read is narrowed to: null for '' (the whole workspace), else the live folder or
 * skill at that normalized path. A file, a missing path and one the caller cannot read get the
 * 404 a missing folder gets.
 */
export async function folderOf(tx: Tx, caller: Caller, folder: string): Promise<NodeRow | null> {
  if (folder === '') return null;
  const node = await findNode(tx, caller, folder);
  if (node === null || node.kind === 'file') {
    throw await pathNotFound(tx, caller, folder, 'No such folder');
  }
  return node;
}

/** `and n.ancestors @> array[folder]`: only nodes under the folder, with no `like` on paths. */
export const under = (folder: NodeRow | null) =>
  folder ? sql`and n.ancestors @> array[${folder.id}]::uuid[]` : sql``;

/** An ISO 8601 time from what postgres.js answers for a timestamptz. */
export const iso = (value: Date | string): string => new Date(value).toISOString();
