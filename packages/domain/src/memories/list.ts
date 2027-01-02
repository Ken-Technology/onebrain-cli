import { type Caller, MEMORY_KINDS, MEMORY_STATUSES, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { attachConfidence } from '../salience/attach.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Memory, MemoryKind } from '../types.ts';
import { iso, isUuid, namingOnlyReadable, type TierRow, tierFields, visibleTo } from './shape.ts';

const STATUSES: readonly Memory['status'][] = MEMORY_STATUSES;
/** No status asked for: the live memories, the ones search shows. An archived one is asked for. */
const LIVE: readonly Memory['status'][] = ['unreviewed', 'accepted'];
const KINDS: readonly string[] = MEMORY_KINDS;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
/**
 * The longest reference an answer gives. One is saved with at most 500 characters (SourceRefSchema,
 * apps/api/src/schemas/content.ts) and masked after that. No mask makes it three times as long: the
 * shortest value there is, `a@b.co`, becomes the 16 characters of `[redacted:email]`.
 */
const MAX_SOURCE = 1500;
/**
 * All that is written after a session's reference: `/<path>` for a subagent (a workflow's is
 * `/workflows/<run>/<agent>`), then any run of `#v<n>` (the transcript was rewritten: capture/sync.ts
 * in the CLI), `#part-<n>`, the capture script's `@<offset>` (a part from there on), `#turn-<n>` (what
 * the SDK's README suggests) and `#distilled` (the Mac app's short version). Anything else after a
 * `#` or an `@` is refused, as an address or a file's path holds those marks itself:
 * `page:https://medium.com/@someone` is not a part of `page:https://medium.com/`.
 */
const AFTER_SESSION = '^(/[^#@]+)?((#v|#part-|#turn-|@)[0-9]+|#distilled)*$';
/** created_at in a cursor: UTC with microseconds, as to_char below writes it. */
const CURSOR_AT = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

type Row = {
  id: string;
  text_enc: Uint8Array;
  status: Memory['status'];
  valid_from: string;
  valid_to: string | null;
  supersedes_id: string | null;
  kind: Memory['kind'];
  created_at: string;
  cursor_at: string;
  folder_node_id: string | null;
  folder: string | null;
  folder_visibility: Memory['visibility'] | null;
  source_kind: string | null;
  source_ref: string | null;
  author_id: string;
  author_name: string | null;
  obo_id: string | null;
  obo_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
} & TierRow;

/**
 * GET memories: the memories the caller may read, newest first (created_at, then id), a page of
 * `limit` (default 100, at most 200) with a keyset cursor. No count and no offset: a workspace
 * can hold very many. `status` is the raw comma list and defaults to the live two. `folder` takes
 * the folder and every folder under it; one the caller cannot read answers as one that does not
 * exist. A key limited to a path prefix lists inside it only. A page walks
 * memories_created_idx (303-memories-created.sql) from the newest memory, or from its cursor,
 * until it has `limit + 1` that pass the filters; for a small folder the planner may read the
 * folder's memories through memories_folder_idx and sort them instead. `includeArchived` adds the
 * archived memories to whatever `status` asks for. `source` is a source's reference, or a whole
 * session's (sourcesNamed): the page is then found among the memories of those sources alone. One the
 * caller may not read, or whose reference the answer hides from them, answers as one not there.
 */
export async function listMemories(
  ctx: Ctx,
  caller: Caller,
  input: {
    status?: string; // the raw comma list, checked by the route's schema
    folder?: string;
    author?: string;
    kind?: MemoryKind;
    source?: string; // source.ref as the answer gives it, or a whole session's
    includeArchived?: boolean; // also the archived ones, beside the statuses asked for
    limit?: number;
    cursor?: string;
  },
): Promise<{ data: Memory[]; nextCursor: string | null }> {
  requireScope(caller, 'read');
  const statuses = statusesOf(input.status);
  if (input.includeArchived && !statuses.includes('archived')) statuses.push('archived');
  // The route's schema refuses these first; an MCP or direct caller reaches the checks here.
  if (input.kind !== undefined && !KINDS.includes(input.kind)) {
    throw new DomainError('invalid_request', `kind is one of ${KINDS.join(', ')}`);
  }
  if (input.author !== undefined && !isUuid(input.author)) {
    throw new DomainError('invalid_request', 'author is a principal id');
  }
  const { source } = input;
  // Postgres takes no text with a NUL in it, so no reference holds one.
  if (source !== undefined && (!source || source.length > MAX_SOURCE || source.includes('\0'))) {
    throw new DomainError('invalid_request', `source is 1 to ${MAX_SOURCE} characters`);
  }
  const asked = Number(input.limit ?? DEFAULT_LIMIT);
  const limit = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), MAX_LIMIT) : DEFAULT_LIMIT;
  const after = decodeCursor(input.cursor);
  const folderPath = input.folder === undefined ? '' : normalizePath(input.folder);
  // The key's prefix on the typed path first: the same 403 whether the folder is there or not.
  if (folderPath !== '') requirePath(caller, folderPath);

  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // an empty page decrypts nothing
    const filters: SQL[] = [
      sql`m.workspace_id = ${caller.workspaceId}`,
      visibleTo(caller),
      // A memory of a deleted folder is gone for every reader (the policy hides it too).
      sql`(m.folder_node_id is null or n.deleted_at is null)`,
      sql`m.status in (${sql.join(
        statuses.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ];
    let folderId: string | null = null;
    if (folderPath !== '') {
      const folder = await findNode(tx, caller, folderPath);
      if (!folder || folder.kind === 'file') {
        throw await pathNotFound(tx, caller, folderPath, 'Not found');
      }
      folderId = folder.id;
      // The folder and every folder under it: nodes_ancestors_idx (GIN) finds the subtree.
      filters.push(sql`m.folder_node_id in (
        select d.id from nodes d
         where d.workspace_id = ${caller.workspaceId} and d.deleted_at is null
           and (d.id = ${folder.id} or d.ancestors @> array[${folder.id}]::uuid[]))`);
    }
    if (caller.pathPrefix) {
      // Inside the prefix only; a private memory (no folder, so no path) is outside every prefix.
      const prefix = caller.pathPrefix.replace(/(?<!\/)\/+$/, '');
      filters.push(sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))`);
    }
    if (input.author !== undefined) filters.push(sql`m.author_principal_id = ${input.author}`);
    // A memory saved with no kind stores null (D13) and counts as a fact, as search counts it.
    if (input.kind === 'fact') filters.push(sql`(m.kind = 'fact' or m.kind is null)`);
    else if (input.kind !== undefined) filters.push(sql`m.kind = ${input.kind}`);
    let memories = sql`memories m`;
    if (source !== undefined) {
      // What the caller may read, worked out here whatever is found, and kept for the request
      // (255-stier-latency.sql; this transaction writes only its audit event). The policies ask for
      // it only once a row matches, so a hidden source would else take twice as long as a missing one.
      // What is left is the policy's look at the row found: about 1 ms with 6,000 folders.
      await tx.execute(sql`
        select set_config('app.readable_per_request', 'on', true), cardinality(readable_node_ids())`);
      // The source's own memories first, then the page of them. offset 0 holds the planner to that:
      // where sources have many memories each it would walk the whole workspace by time instead.
      memories = sql`(select x.* from memories x
         where x.workspace_id = ${caller.workspaceId}
           and x.source_item_id = any (array(${sourcesNamed(caller, source)}))
        offset 0) m`;
      // The answer hides a reference that names a memory the caller may not read: so does this.
      const [named] = await namingOnlyReadable(tx, caller, [{ source_ref: source }]);
      if (named?.source_ref == null) filters.push(sql`false`);
    }
    if (after) {
      filters.push(sql`(m.created_at, m.id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
    }

    // The page is found over memories and their folders only; the joins and the decrypting below
    // run on the page alone.
    const rows = await tx.execute<Row>(sql`
      with page as (
        select m.id
          from ${memories}
          left join nodes n on n.id = m.folder_node_id
         where ${sql.join(filters, sql` and `)}
         order by m.created_at desc, m.id desc
         limit ${limit + 1}
      )
      select m.id, m.text_enc, m.status, m.valid_from, m.valid_to, m.supersedes_id, m.kind,
             m.created_at, m.source_tier, m.verify_state, m.archived_at,
             to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
             m.folder_node_id, n.path as folder, n.visibility as folder_visibility,
             s.kind as source_kind, s.external_ref as source_ref,
             m.author_principal_id as author_id, au.display_name as author_name,
             m.on_behalf_of as obo_id, ob.display_name as obo_name,
             m.decided_by, dc.display_name as decided_by_name, m.decided_at
        from page p
        join memories m on m.id = p.id and m.workspace_id = ${caller.workspaceId}
        left join nodes n on n.id = m.folder_node_id
        left join source_items s on s.id = m.source_item_id
        left join principals au on au.id = m.author_principal_id
        left join principals ob on ob.id = m.on_behalf_of
        left join principals dc on dc.id = m.decided_by
       order by m.created_at desc, m.id desc`);
    const page = await namingOnlyReadable(tx, caller, rows.slice(0, limit));
    const data =
      page.length === 0
        ? []
        : await withFieldDecrypter(tx, ctx, caller.workspaceId, (decrypt) =>
            page.map((row) => toMemory(row, decrypt('memories.text_enc', row.id, row.text_enc))),
          );
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last ? encodeCursor(last.cursor_at, last.id) : null;
    await attachConfidence(tx, data, new Date());
    await recordAudit(tx, caller, {
      action: 'memory.list',
      resourceKind: 'memory',
      resourceId: folderId,
      detail: { count: data.length, statuses },
    });
    return { data, nextCursor };
  });
}

/**
 * The ids of the sources `ref` names, of those the caller may read (the policy source_items_app):
 * the ones with that reference, and the ones where only AFTER_SESSION comes after it. A subagent and
 * an offset are a session's alone: `page:<url>` names neither the pages under it nor `page:<url>@18`.
 * Each arm is one range of source_items_ref_idx (401-source-ref-index.sql), from the mark to the next
 * character in bytes. No pattern holds `ref`, so a `%` or a `_` in it means itself.
 */
function sourcesNamed(caller: Caller, ref: string): SQL {
  const followedBy = (mark: string, next: string) =>
    sql`(s.external_ref ~>=~ ${ref + mark} and s.external_ref ~<~ ${ref + next})`;
  return sql`select s.id from source_items s
     where s.workspace_id = ${caller.workspaceId}
       and (s.external_ref = ${ref} or ${followedBy('#', '$')}
            or (s.kind = 'session' and (${followedBy('/', '0')} or ${followedBy('@', 'A')})))
       and substr(s.external_ref, char_length(${ref}::text) + 1) ~ ${AFTER_SESSION}`;
}

/** The statuses asked for, from the comma list; the live two when none. */
function statusesOf(value: string | undefined): Memory['status'][] {
  const asked = (value ?? '')
    .split(',')
    .map((status) => status.trim())
    .filter((status) => status !== '');
  if (asked.length === 0) return [...LIVE];
  if (asked.some((status) => !(STATUSES as readonly string[]).includes(status))) {
    throw new DomainError('invalid_request', `status is one of ${STATUSES.join(', ')}`);
  }
  return [...new Set(asked)] as Memory['status'][];
}

/** Where a page ended, for the caller to hand back: also what the page "To decide" pages with. */
export function encodeCursor(at: string, id: string): string {
  return Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
}

/** The cursor's created_at and id, or null for the first page. Anything else is invalid_request. */
export function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (cursor === undefined || cursor === '') return null;
  const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const [at, id] = parts;
  if (parts.length !== 2 || !at || !id || !CURSOR_AT.test(at) || !isInstant(at) || !isUuid(id)) {
    throw new DomainError('invalid_request', 'cursor is not valid');
  }
  return { at, id };
}

/** A real instant, so ::timestamptz never fails on it: 2026-02-30 or 24:00 would read back as another day. */
function isInstant(at: string): boolean {
  const time = Date.parse(at);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === at.slice(0, 19);
}

/** One row as GET memories/{id} shapes it (loadMemory, shape.ts), plus who decided and when. */
function toMemory(row: Row, text: string): Memory {
  return {
    id: row.id,
    text,
    folder: row.folder,
    // A folder memory is as visible as its folder; one with no folder is private to its owner.
    visibility: row.folder_node_id ? (row.folder_visibility ?? 'workspace') : 'private',
    status: row.status,
    validFrom: iso(row.valid_from),
    validTo: row.valid_to ? iso(row.valid_to) : null,
    supersedesId: row.supersedes_id,
    kind: row.kind,
    source: row.source_kind ? { kind: row.source_kind, ref: row.source_ref } : null,
    // 'unknown' for a principal the caller cannot see, as loadMemory does.
    author: { id: row.author_id, displayName: row.author_name ?? 'unknown' },
    onBehalfOf: row.obo_id ? { id: row.obo_id, displayName: row.obo_name ?? 'unknown' } : null,
    decidedBy: row.decided_by
      ? { id: row.decided_by, displayName: row.decided_by_name ?? 'unknown' }
      : null,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    createdAt: iso(row.created_at),
    ...tierFields(row),
    // Evidence quotes come with GET memories/{id} only.
    evidence: [],
  };
}
