import { type Caller, IMPROVEMENT_STATUSES, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { drawnInsidePrefix } from '../loop/hooks/key-prefix.ts';
import { withoutJit } from '../no-jit.ts';
import { normalizePath } from '../tree/nodes.ts';
import type { Ctx, Improvement } from '../types.ts';
import { reviewersOf } from './policy.ts';
import { isUuid, type Loaded, loadImprovements } from './shape.ts';

type Status = Improvement['status'];
const STATUSES: readonly string[] = IMPROVEMENT_STATUSES;
/** The most improvements one page holds, and the page a call without a limit gets. */
const PAGE_MAX = 200;
const MICROS = /^\d{1,18}$/;
// created_at in microseconds since 1970. It orders exactly as loadImprovements' `created_at desc`,
// and keeps the microseconds a JS Date would drop, so two proposals made in the same millisecond
// still page apart.
const CREATED_US = sql`(extract(epoch from i.created_at) * 1000000)::bigint`;
const badCursor = () => new DomainError('invalid_request', 'cursor is not valid');

/** `status` as sent: one status, a comma list or `all`. Left out or empty: pending. */
function statusesOf(value: string | undefined): Status[] | 'all' {
  const asked = (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (asked.length === 0) return ['pending'];
  if (asked.includes('all')) return 'all';
  if (!asked.every((part) => STATUSES.includes(part))) {
    throw new DomainError(
      'invalid_request',
      `status is ${STATUSES.join(', ')}, a comma list of them, or all`,
    );
  }
  return [...new Set(asked)] as Status[];
}

/** `limit` held to 1 to 200; left out, 200. */
function pageSize(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return PAGE_MAX;
  return Math.min(Math.max(Math.floor(limit), 1), PAGE_MAX);
}

const encodeCursor = (row: Loaded) =>
  Buffer.from(JSON.stringify({ us: row.createdUs, id: row.improvement.id })).toString('base64url');

/** The key of the last improvement a page answered. Left out or empty: the first page. */
function decodeCursor(cursor: string | undefined): { us: string; id: string } | null {
  if (cursor === undefined || cursor === '') return null;
  let key: unknown;
  try {
    key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw badCursor();
  }
  if (typeof key !== 'object' || key === null) throw badCursor();
  const { us, id } = key as Record<string, unknown>;
  if (typeof us !== 'string' || !MICROS.test(us) || typeof id !== 'string' || !isUuid(id)) {
    throw badCursor();
  }
  return { us, id };
}

/**
 * GET improvements: newest first, at most 200 a page, with a cursor for the next. `status` is one
 * status, a comma list or `all`, pending when left out. `path` keeps one file's improvements,
 * `folder` those of the files under it at any depth; an empty one counts as left out. Row-level
 * security shows only improvements on files the caller can read, so a path they cannot read lists
 * as a missing one: nothing. An agent key's path prefix narrows it, to proposals on files inside
 * it that were not drawn from outside it.
 */
export async function listImprovements(
  ctx: Ctx,
  caller: Caller,
  input: { status?: string; path?: string; folder?: string; limit?: number; cursor?: string },
): Promise<{ data: Improvement[]; nextCursor?: string | null }> {
  requireScope(caller, 'read');
  const statuses = statusesOf(input.status);
  const path = input.path === undefined ? '' : normalizePath(input.path);
  const folder = input.folder === undefined ? '' : normalizePath(input.folder);
  const size = pageSize(input.limit);
  const from = decodeCursor(input.cursor);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // an empty list decrypts nothing
    const filters: SQL[] = [];
    if (statuses !== 'all') {
      filters.push(
        sql`i.status in (${sql.join(
          statuses.map((status) => sql`${status}`),
          sql`, `,
        )})`,
      );
    }
    if (path !== '') filters.push(sql`n.path = ${path}`);
    if (folder !== '') filters.push(sql`starts_with(n.path, ${`${folder}/`})`);
    if (from) {
      filters.push(
        sql`(${CREATED_US} < ${from.us}::bigint or (${CREATED_US} = ${from.us}::bigint and i.id > ${from.id}::uuid))`,
      );
    }
    if (caller.pathPrefix) {
      const prefix = caller.pathPrefix.replace(/(?<!\/)\/+$/, '');
      filters.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
      // And no loop proposal drawn from memories outside the prefix (loop/hooks/key-prefix.ts).
      filters.push(drawnInsidePrefix(prefix));
    }
    const where = filters.length > 0 ? sql.join(filters, sql` and `) : sql`true`;
    await withoutJit(tx); // a list reads every improvement through the policy
    const loaded = await loadImprovements(tx, ctx, caller.workspaceId, where, size + 1);
    const page = loaded.slice(0, size);
    const last = page.at(-1);
    const nextCursor = loaded.length > size && last ? encodeCursor(last) : null;
    // Who may accept each one: one statement for the page (packages/db/sql/104-reviewers.sql).
    const reviewers = await reviewersOf(
      tx,
      page.map((row) => row.nodeId),
    );
    await recordAudit(tx, caller, {
      action: 'improvement.list',
      resourceKind: 'improvement',
      detail: { count: page.length, status: statuses === 'all' ? 'all' : statuses.join(',') },
    });
    return {
      data: page.map((row) => {
        // reviewersFrom null: no folder above has reviewers, any writer may accept. Set with no
        // people (a group nobody is in): only an admin may.
        const found = reviewers.get(row.nodeId);
        return {
          ...row.improvement,
          reviewers: found?.people ?? [],
          reviewersFrom: found?.folderPath ?? null,
        };
      }),
      nextCursor,
    };
  });
}
