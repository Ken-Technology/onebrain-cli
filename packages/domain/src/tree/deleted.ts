import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { DELETED_KEEP_DAYS } from '../lifecycle/purge.ts';
import type { Ctx, DeletedNode } from '../types.ts';
import { normalizePath } from './nodes.ts';

/** The page a call without a limit gets, and the most one page holds. */
const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;
const KEEP_MS = DELETED_KEEP_DAYS * 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MICROS = /^\d{1,18}$/;
const badCursor = () => new DomainError('invalid_request', 'cursor is not valid');

type Row = {
  id: string;
  kind: DeletedNode['kind'];
  name: string;
  path: string;
  visibility: DeletedNode['visibility'];
  deleted_at: Date | string;
  deleted_us: string; // deleted_at in microseconds since 1970: the cursor's key
  node_count: number;
};

/** The key of the last row a page answered. Left out or empty: the first page. */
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
  if (typeof us !== 'string' || !MICROS.test(us) || typeof id !== 'string' || !UUID.test(id)) {
    throw badCursor();
  }
  return { us, id };
}

const encodeCursor = (row: Row) =>
  Buffer.from(JSON.stringify({ us: row.deleted_us, id: row.id })).toString('base64url');

/**
 * GET deleted: what was deleted in the last 30 days that the caller may restore, one row per delete, newest
 * first. Row-level security hides deleted rows from the API role, so deleted_nodes (104-deleted.sql) lists
 * them, asking what deleteNode asked. Who may not restore does not learn a row exists, and an agent is listed
 * nothing.
 */
export async function listDeleted(
  ctx: Ctx,
  caller: Caller,
  input: { under?: string; limit?: number; cursor?: string },
): Promise<{ data: DeletedNode[]; nextCursor: string | null }> {
  requireScope(caller, 'read');
  const under = input.under === undefined ? '' : normalizePath(input.under);
  if (under !== '') requirePath(caller, under);
  const size = Math.min(Math.max(Math.floor(input.limit ?? PAGE_DEFAULT), 1), PAGE_MAX);
  const from = decodeCursor(input.cursor);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // Nothing here is decrypted, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    // Microseconds, exactly: a JS Date would drop them and a page would skip or repeat a row.
    const before = from
      ? sql`'epoch'::timestamptz + ${from.us}::bigint * interval '1 microsecond'`
      : sql`null::timestamptz`;
    const rows =
      caller.kind === 'agent'
        ? []
        : Array.from(
            await tx.execute<Row>(sql`
              select * from deleted_nodes(${under === '' ? null : under}::text, ${before},
                                          ${from?.id ?? null}::uuid, ${size + 1}::int)`),
          );
    const page = rows.slice(0, size);
    const last = page.at(-1);
    const data = page.map((row): DeletedNode => {
      const deletedAt = new Date(row.deleted_at);
      return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        path: row.path,
        visibility: row.visibility,
        deletedAt: deletedAt.toISOString(),
        purgeAt: new Date(deletedAt.getTime() + KEEP_MS).toISOString(),
        count: Number(row.node_count),
      };
    });
    await recordAudit(tx, caller, {
      action: 'node.deleted.list',
      resourceKind: 'node',
      detail: { count: data.length },
    });
    return { data, nextCursor: rows.length > size && last ? encodeCursor(last) : null };
  });
}
