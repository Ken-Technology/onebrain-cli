import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { isUuid } from '../ids.ts';
import { tierOf } from '../salience/tier.ts';
import type { Ctx, Memory, VerifyState } from '../types.ts';

export { isUuid } from '../ids.ts';

// Postgres writes a year before 100 as "0099-01-01 00:00:00+00", which new Date() takes for 1999
// (and 0049 for 2049): every read of such a date answers that year. Not fixed here: the graph
// (tree/graph.ts) reads the same text with an `iso` of its own, and the reads must change together.
// GET memories (list.ts) and a source's memories (sources/get.ts) use this one.
export const iso = (value: string | Date) => new Date(value).toISOString();

/**
 * What the caller may see of a memory `m` joined to its folder `n`: a shared folder's memory, or
 * one that is private to the person the caller acts for. Holds whatever the row-level policies do.
 */
export const visibleTo = (caller: Caller): SQL => sql`(
  (m.folder_node_id is null and m.owner_principal_id = ${caller.actsAs})
  or (m.folder_node_id is not null
      and (n.visibility = 'workspace' or n.owner_principal_id = ${caller.actsAs}))
)`;

/**
 * For the memories `ids` that a page's rows name beside their own: a function that gives an id back
 * when the caller can read that memory, as GET memories/{id} decides (the policy, visibleTo and the
 * key's path prefix), else null. So no answer names a memory hidden from its caller. One query for
 * the page, and none when nothing on it names another.
 */
export async function onlyReadable(
  tx: Tx,
  caller: Caller,
  ids: (string | null)[],
): Promise<(id: string | null) => string | null> {
  const asked = [...new Set(ids.filter((id) => id !== null))];
  if (asked.length === 0) return () => null;
  const prefix = caller.pathPrefix?.replace(/(?<!\/)\/+$/, '');
  const rows = await tx.execute<{ id: string }>(sql`
    select m.id from memories m left join nodes n on n.id = m.folder_node_id
     where m.workspace_id = ${caller.workspaceId} and m.id = any (${`{${asked.join(',')}}`}::uuid[])
       and ${visibleTo(caller)}
       and ${prefix ? sql`(n.path = ${prefix} or starts_with(n.path, ${`${prefix}/`}))` : sql`true`}`);
  const readable = new Set(rows.map((row) => row.id));
  return (id) => (id !== null && readable.has(id) ? id : null);
}

/** The memory a source's ref names: forget() keeps its reason under `forget:<id>`. Else null. */
function forgottenIn(ref: string | null): string | null {
  const id = ref?.startsWith('forget:') ? ref.slice('forget:'.length).toLowerCase() : null;
  return id !== null && isUuid(id) ? id : null;
}

/**
 * A page's rows with every other memory they name (the one each supersedes, the one its source's
 * ref names) as the caller may see it: null when the caller cannot read that memory (onlyReadable).
 */
export async function namingOnlyReadable<
  R extends { source_ref: string | null; supersedes_id?: string | null },
>(tx: Tx, caller: Caller, rows: readonly R[]): Promise<R[]> {
  const readable = await onlyReadable(
    tx,
    caller,
    rows.flatMap((row) => [row.supersedes_id ?? null, forgottenIn(row.source_ref)]),
  );
  return rows.map((row) => {
    const forgotten = forgottenIn(row.source_ref);
    return {
      ...row,
      ...(row.supersedes_id ? { supersedes_id: readable(row.supersedes_id) } : {}),
      ...(forgotten && !readable(forgotten) ? { source_ref: null } : {}),
    };
  });
}

/** The S-tier columns of a memory row. GET memories and GET memories/{id} select and shape them alike. */
export type TierRow = {
  source_tier: number | null;
  verify_state: VerifyState | null;
  archived_at: string | Date | null;
};
export function tierFields(
  row: TierRow,
): Pick<Memory, 'sourceTier' | 'untrusted' | 'verification' | 'archivedAt'> {
  const sourceTier = tierOf({ sourceTier: row.source_tier });
  return {
    sourceTier,
    ...(sourceTier === 6 ? { untrusted: true } : {}),
    ...(row.verify_state ? { verification: row.verify_state } : {}),
    ...(row.archived_at ? { archivedAt: iso(row.archived_at) } : {}),
  };
}

/** A memory's row as loadMemory selects it, without its text. */
type Row = {
  id: string;
  status: Memory['status'];
  valid_from: string | Date;
  valid_to: string | null;
  supersedes_id: string | null;
  kind: Memory['kind'];
  created_at: string | Date;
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

/** One memory as the caller may see it, or null. */
export async function loadMemory(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  id: string,
): Promise<Memory | null> {
  const rows = await tx.execute<Row & { text_enc: Uint8Array }>(sql`
    select m.id, m.text_enc, m.status, m.valid_from, m.valid_to, m.supersedes_id, m.kind,
           m.created_at, m.source_tier, m.verify_state, m.archived_at,
           m.folder_node_id, n.path as folder, n.visibility as folder_visibility,
           s.kind as source_kind, s.external_ref as source_ref,
           m.author_principal_id as author_id, au.display_name as author_name,
           m.on_behalf_of as obo_id, ob.display_name as obo_name,
           m.decided_by, dc.display_name as decided_by_name, m.decided_at
    from memories m
    left join nodes n on n.id = m.folder_node_id
    left join source_items s on s.id = m.source_item_id
    left join principals au on au.id = m.author_principal_id
    left join principals ob on ob.id = m.on_behalf_of
    left join principals dc on dc.id = m.decided_by
    where m.id = ${id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}`);
  const [row] = await namingOnlyReadable(tx, caller, rows);
  if (!row) {
    return null;
  }
  const text = await decryptField(
    tx,
    ctx,
    caller.workspaceId,
    'memories.text_enc',
    row.id,
    row.text_enc,
  );
  return shaped(row, text);
}

/** What a save wrote of a new memory: all that its answer says of it (writtenMemory). */
export type Written = {
  id: string;
  /** The text as stored: redacted. */
  text: string;
  /** The folder's row as the caller read it, or null for a memory private to the caller's actsAs. */
  folder: { id: string; path: string; visibility: Memory['visibility'] } | null;
  validFrom: Date;
  kind: Memory['kind'];
  /** The memory's source row: this save's, or the one it reused (insertSource), with that row's ref. */
  source: { kind: string; ref: string | null };
  sourceTier: number;
  verifyState: VerifyState | null;
};

/**
 * A memory that this transaction has just inserted (insertMemory), as loadMemory answers it, from
 * what was written and not from the row: read back, the row costs the caller's whole readable set
 * (the read policy of memories, about 50 ms at 20,000 nodes), and attachConfidence costs it once
 * more when another transaction has committed in between (DEV-35560). The one statement here asks
 * no table with such a policy: the transaction's time, which is the row's created_at (its default),
 * and the names of the caller and of whom it acts for, through the policy of principals as
 * loadMemory's joins read them. A ref that names a forgotten memory is hidden as it is there.
 *
 * The text and the ref are answered as they are stored, not as they were sent (asStored). The
 * date the memory is valid from is given to Postgres and taken back in the same statement, so it
 * is the text a read gets and `iso` reads it as a read does: for a year before 100 that is another
 * year (`iso`), and a save must not answer a date that no read of the memory will.
 *
 * Only for a row insertMemory stored in this transaction: nobody has decided, retired or archived
 * it yet, and the write policy that let it in admits only what the caller may read (insertMemory).
 */
export async function writtenMemory(tx: Tx, caller: Caller, written: Written): Promise<Memory> {
  const [read] = await tx.execute<{
    created_at: string | Date;
    valid_from: string | Date;
    author_name: string | null;
    obo_name: string | null;
  }>(sql`
    select now() as created_at, ${written.validFrom.toISOString()}::timestamptz as valid_from,
           (select p.display_name from principals p
             where p.id = ${caller.principalId}::uuid) as author_name,
           (select p.display_name from principals p
             where p.id = ${caller.ownerPrincipalId}::uuid) as obo_name`);
  if (!read) throw new Error('The clock of the transaction did not answer');
  const [row] = await namingOnlyReadable(tx, caller, [
    {
      id: written.id,
      status: 'unreviewed',
      valid_from: read.valid_from,
      valid_to: null,
      supersedes_id: null,
      kind: written.kind,
      created_at: read.created_at,
      source_tier: written.sourceTier,
      verify_state: written.verifyState,
      archived_at: null,
      folder_node_id: written.folder?.id ?? null,
      folder: written.folder?.path ?? null,
      folder_visibility: written.folder?.visibility ?? null,
      source_kind: written.source.kind,
      source_ref: written.source.ref === null ? null : asStored(written.source.ref),
      author_id: caller.principalId,
      author_name: read.author_name,
      obo_id: caller.ownerPrincipalId,
      obo_name: read.obo_name,
      decided_by: null,
      decided_by_name: null,
      decided_at: null,
    } satisfies Row,
  ]);
  return shaped(row as Row, asStored(written.text));
}

/**
 * A string as a read answers it once it is stored. UTF-8 has no half of a surrogate pair (what a
 * JSON body gives for "\ud83d" alone), so the cipher (encryptField) and the driver both store
 * U+FFFD for one, with this same encoder.
 */
const asStored = (value: string) => Buffer.from(value, 'utf8').toString('utf8');

function shaped(row: Row, text: string): Memory {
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
    // 'unknown' for a principal the caller cannot see, as loadRefs in files/shape.ts does.
    author: { id: row.author_id, displayName: row.author_name ?? 'unknown' },
    onBehalfOf: row.obo_id ? { id: row.obo_id, displayName: row.obo_name ?? 'unknown' } : null,
    // Who accepted or rejected it, and when (memories/review.ts); null when nobody did. Nothing
    // waits for a person: a memory is live from the moment it is saved.
    decidedBy: row.decided_by
      ? { id: row.decided_by, displayName: row.decided_by_name ?? 'unknown' }
      : null,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    createdAt: iso(row.created_at),
    ...tierFields(row),
    // Filled by getMemory only (loop/hooks/evidence.ts): remember and forget never read the loop's tables.
    evidence: [],
  };
}
