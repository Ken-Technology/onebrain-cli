import { type Caller, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { iso, isUuid, namingOnlyReadable } from '../memories/shape.ts';
import type { SourceSummary } from '../transcripts/shared.ts';
import type { Ctx, Source, SourceDetail } from '../types.ts';
import { bodyRow, type RawBodyColumns, readSourceBody, readSourceSummary } from './body.ts';

/** How much of a source GET sources/{id} answers, in UTF-16 code units: never a whole session. */
export const EXCERPT_LENGTH = 2000;

// The same hint for a hidden source, a missing one and an id that is not one (access/hints.ts).
const notFound = () => idNotFound('No such source');

/** What a source `s` joined to its folder `n` gives a reader. Never the content. */
export const SOURCE_COLUMNS = sql`s.id, s.kind, s.content_hash, s.created_at, s.folder_node_id,
  s.content_removed_at, n.path as folder, n.visibility as folder_visibility`;

export type SourceRow = {
  id: string;
  kind: string;
  content_hash: string;
  created_at: string;
  folder_node_id: string | null;
  content_removed_at: string | Date | null;
  folder: string | null;
  folder_visibility: Source['visibility'] | null;
};

/** A source as GET sources answers it: its summary and when its body was removed (spec 7.2). */
export type SourceListItem = Source & {
  summary: SourceSummary | null;
  contentRemovedAt: string | null;
};
/** GET sources/{id}: excerpt null once the body was removed at its keep time (spec 7.3). */
export type SourceDetailItem = Omit<SourceDetail, 'excerpt'> &
  SourceListItem & { excerpt: string | null };

/**
 * What the caller may see of a source `s` joined to its folder `n` (on workspace and id): one in a
 * live folder they read, or one private to the person they act for. Holds whatever
 * source_items_app does, as visibleTo does for memories (memories/shape.ts).
 */
export const sourceVisibleTo = (caller: Caller): SQL => sql`(
  (s.folder_node_id is null and s.owner_principal_id = ${caller.actsAs})
  or (s.folder_node_id is not null and n.deleted_at is null
      and (n.visibility = 'workspace' or n.owner_principal_id = ${caller.actsAs}))
)`;

/**
 * A row as POST sources shapes a Source (toSource, sources/create.ts), with its summary and when
 * its body was removed. duplicate only means something there.
 */
export function toSourceItem(row: SourceRow, summary: SourceSummary | null): SourceListItem {
  return {
    id: row.id,
    kind: row.kind as Source['kind'],
    folder: row.folder,
    visibility: row.folder_node_id ? (row.folder_visibility ?? 'workspace') : 'private',
    contentHash: row.content_hash,
    duplicate: false,
    createdAt: iso(row.created_at),
    summary,
    contentRemovedAt: row.content_removed_at === null ? null : iso(row.content_removed_at),
  };
}

/** The first EXCERPT_LENGTH code units, without the first half of a surrogate pair at the end. */
export function excerptOf(text: string): string {
  if (text.length <= EXCERPT_LENGTH) return text;
  const cut = text.slice(0, EXCERPT_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * GET sources/{id}: a source's fields and the first 2,000 characters of its content, as stored
 * (redacted then). The whole content is read through readSourceBody, from the transcripts store or
 * the column, and decrypted (the encryption is authenticated), then cut.
 * Once the body was removed at its keep time, excerpt is null; the summary, when there is one,
 * says what the session was.
 * A source the caller cannot see, or outside a key's prefix, is not_found, the same body as a
 * missing one or an id that is not one. Once the workspace key is revoked it answers 423.
 */
export async function getSource(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<SourceDetailItem> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing source decrypts nothing
    if (!isUuid(input.id)) {
      throw notFound();
    }
    const [row] = await tx.execute<
      SourceRow &
        RawBodyColumns & {
          external_ref: string | null;
          occurred_at: string | null;
          summary_enc: Uint8Array | null;
        }
    >(sql`
      select ${SOURCE_COLUMNS}, s.external_ref, s.occurred_at,
             s.content_enc, s.content_blob, s.summary_enc
        from source_items s
        left join nodes n on n.workspace_id = s.workspace_id and n.id = s.folder_node_id
       where s.workspace_id = ${caller.workspaceId} and s.id = ${input.id}
         and ${sourceVisibleTo(caller)}`);
    if (!row) {
      throw notFound();
    }
    try {
      requirePath(caller, row.folder ?? '');
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing source, as deleteSource does.
      if (error instanceof DomainError && error.code === 'insufficient_scope') throw notFound();
      throw error;
    }
    // From the transcripts store or the column; null once removed at its keep time.
    const text = await readSourceBody(tx, ctx, bodyRow(row.id, caller.workspaceId, row));
    if (text === null && row.content_removed_at === null) {
      // Removed after the row was read (readSourceBody read the stamp again): answer when.
      const [now] = await tx.execute<{ content_removed_at: string | Date | null }>(sql`
        select content_removed_at from source_items
         where workspace_id = ${caller.workspaceId} and id = ${row.id}`);
      row.content_removed_at = now?.content_removed_at ?? null;
    }
    const summary = await readSourceSummary(tx, ctx, {
      id: row.id,
      workspaceId: caller.workspaceId,
      summaryEnc: row.summary_enc,
    });
    const excerpt = text === null ? null : excerptOf(text);
    // A forget's source names its memory (forget:<id>): null when a rule hides that memory from
    // the caller, who may still read the source (its own person, say, once the memory is keyed).
    const [named] = await namingOnlyReadable(tx, caller, [{ source_ref: row.external_ref }]);
    await recordAudit(tx, caller, {
      action: 'source.read',
      resourceKind: 'source',
      resourceId: row.id,
      detail: { kind: row.kind },
    });
    return {
      ...toSourceItem(row, summary),
      externalRef: named?.source_ref ?? null,
      occurredAt: row.occurred_at ? iso(row.occurred_at) : null,
      excerpt,
      truncated: text !== null && excerpt !== null && excerpt.length < text.length,
    };
  });
}
