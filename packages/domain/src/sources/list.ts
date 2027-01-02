import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { isUuid } from '../memories/shape.ts';
import { type SourceSummary, sourceSummarySchema } from '../transcripts/shared.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Source } from '../types.ts';
import {
  SOURCE_COLUMNS,
  type SourceListItem,
  type SourceRow,
  sourceVisibleTo,
  toSourceItem,
} from './get.ts';

const KINDS: readonly string[] = ['agent_save', 'session', 'upload', 'import'];
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
/** created_at in a cursor: UTC with microseconds, as to_char below writes it. */
const CURSOR_AT = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** A time Postgres takes as it is: the shape, and a real date (no 2026-02-30, no 24:00). */
function isCursorTime(at: string): boolean {
  if (!CURSOR_AT.test(at)) return false;
  const time = new Date(at);
  return !Number.isNaN(time.getTime()) && time.toISOString().slice(0, 19) === at.slice(0, 19);
}

/**
 * GET sources: the sources the caller may read, newest first (created_at, then id), a page of
 * `limit` (default 100, at most 200) with a keyset cursor. No count, no offset, no content. `folder`
 * takes the folder and every folder under it; one the caller cannot read answers as one that does
 * not exist. A key limited to a path prefix lists inside it only. No index orders sources by time,
 * so a page is a top-N sort over the rows that pass the filters. Once the workspace key is revoked
 * it answers 423.
 */
export async function listSources(
  ctx: Ctx,
  caller: Caller,
  input: { folder?: string; kind?: Source['kind']; limit?: number; cursor?: string },
): Promise<{ data: SourceListItem[]; nextCursor: string | null }> {
  requireScope(caller, 'read');
  if (input.kind !== undefined && !KINDS.includes(input.kind)) {
    throw new DomainError('invalid_request', `kind is one of ${KINDS.join(', ')}`);
  }
  const asked = Number(input.limit ?? DEFAULT_LIMIT);
  const limit = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), MAX_LIMIT) : DEFAULT_LIMIT;
  const after = decodeCursor(input.cursor);
  const folderPath = input.folder === undefined ? '' : normalizePath(input.folder);
  // The key's prefix on the typed path first: the same 403 whether the folder is there or not.
  if (folderPath !== '') requirePath(caller, folderPath);

  return withPrincipal(ctx.db, caller, async (tx) => {
    // A page with no summary decrypts nothing, so nothing else would refuse a revoked workspace.
    await assertKeyActive(tx, caller.workspaceId);
    const filters: SQL[] = [sql`s.workspace_id = ${caller.workspaceId}`, sourceVisibleTo(caller)];
    let folderId: string | null = null;
    if (folderPath !== '') {
      const folder = await findNode(tx, caller, folderPath);
      if (!folder || folder.kind === 'file') {
        throw await pathNotFound(tx, caller, folderPath, 'Not found');
      }
      folderId = folder.id;
      // The folder and every folder under it: nodes_ancestors_idx (GIN) finds the subtree.
      filters.push(sql`s.folder_node_id in (
        select d.id from nodes d
         where d.workspace_id = ${caller.workspaceId} and d.deleted_at is null
           and (d.id = ${folder.id} or d.ancestors @> array[${folder.id}]::uuid[]))`);
    }
    if (caller.pathPrefix) {
      // Inside the prefix only; a private source (no folder, so no path) is outside every prefix.
      const prefix = caller.pathPrefix.replace(/(?<!\/)\/+$/, '');
      filters.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
    }
    if (input.kind !== undefined) filters.push(sql`s.kind = ${input.kind}`);
    if (after) {
      filters.push(sql`(s.created_at, s.id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
    }
    const rows = await tx.execute<SourceRow & { cursor_at: string }>(sql`
      select ${SOURCE_COLUMNS},
             to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
        from source_items s
        left join nodes n on n.workspace_id = s.workspace_id and n.id = s.folder_node_id
       where ${sql.join(filters, sql` and `)}
       order by s.created_at desc, s.id desc
       limit ${limit + 1}`);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last ? encodeCursor(last.cursor_at, last.id) : null;
    const summaries = await summariesOf(
      tx,
      ctx,
      caller.workspaceId,
      page.map((row) => row.id),
    );
    await recordAudit(tx, caller, {
      action: 'source.list',
      resourceKind: 'source',
      resourceId: folderId,
      detail: { count: page.length },
    });
    return {
      data: page.map((row) => toSourceItem(row, summaries.get(row.id) ?? null)),
      nextCursor,
    };
  });
}

/**
 * The summaries of a page of sources, by id: a statement of its own, so the page's top-N sort
 * carries no summary bytes. Rows with none are not read. Opened with one key read for the page,
 * as the export opens them, and parsed as readSourceSummary parses one.
 */
async function summariesOf(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  ids: string[],
): Promise<Map<string, SourceSummary>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<{ id: string; summary_enc: Uint8Array }>(sql`
    select s.id, s.summary_enc from source_items s
     where s.workspace_id = ${workspaceId} and s.id = any(${`{${ids.join(',')}}`}::uuid[])
       and s.summary_enc is not null`);
  // A page with no summary reads no key.
  if (rows.length === 0) return new Map();
  return withFieldDecrypter(tx, ctx, workspaceId, (decrypt) => {
    const out = new Map<string, SourceSummary>();
    for (const row of rows) {
      const json = decrypt('source_items.summary_enc', row.id, row.summary_enc);
      out.set(row.id, sourceSummarySchema.parse(JSON.parse(json)));
    }
    return out;
  });
}

function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

/** The cursor's created_at and id, or null for the first page. Anything else is invalid_request. */
function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (cursor === undefined || cursor === '') return null;
  const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const [at, id] = parts;
  if (parts.length !== 2 || !at || !id || !isCursorTime(at) || !isUuid(id)) {
    throw new DomainError('invalid_request', 'cursor is not valid');
  }
  return { at, id };
}
