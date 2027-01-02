import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { fieldDecrypter } from '../../crypto/index.ts';
import type { Ctx, Evidence } from '../../types.ts';
import { stripLinksAndImages } from '../strip.ts';

const QUOTE_COLUMN = 'memory_evidence.quote_enc';

/**
 * A memory's evidence for GET memories/{id}: one entry per source, oldest source first, with the
 * source's id, kind and time and its quote decrypted. Runs inside the caller's withPrincipal
 * transaction, after getMemory loaded the memory through core's policy; records no audit event of
 * its own (getMemory's memory.read covers it). Never call it inside withLoop: the loop role's
 * policy shows the whole workspace.
 *
 * Who sees what: memory_evidence_app shows a row only with its memory (its subquery runs under
 * memories_app), so for a memory the caller cannot read this returns [] whatever id it is given.
 * A quote is seen with its memory, as the memory's own text is. The source's kind and time come
 * through source_items_app. The loop keeps a memory's evidence in the memory's own place, so its
 * reader reads its sources too; a source row out of sight anyway keeps its quote and id, with kind
 * 'unknown' and the time the quote was recorded. Not while the workspace has an active access rule:
 * a quote is the session's own words, which nothing checked against the rules, so it shows only to
 * who may read that session (374-access-sources.sql), and its id would say that there is one. A
 * deleted source's rows are gone (the foreign key cascades): nothing is cached here.
 *
 * applyExtraction made the quote storable before merge kept it, but saveLoopMemory stores the
 * quote it is handed. Links and images are stripped again here, so the API never serves one from
 * text a model picked, whichever way the row was written.
 */
export async function memoryEvidence(
  tx: Tx,
  ctx: Ctx,
  workspaceId: string,
  memoryId: string,
): Promise<Evidence[]> {
  const rows = await tx.execute<{
    evidence_id: string;
    source_id: string;
    source_kind: string | null;
    quote_enc: Uint8Array;
    source_at: string | Date;
  }>(sql`
    select e.id as evidence_id, e.source_item_id as source_id, s.kind as source_kind, e.quote_enc,
           coalesce(s.occurred_at, s.created_at, e.created_at) as source_at
    from memory_evidence e
    left join source_items s on s.id = e.source_item_id
    where e.workspace_id = ${workspaceId} and e.memory_id = ${memoryId}
      and (s.id is not null or not (select access_rules_active()))
    order by source_at, source_id`);
  if (rows.length === 0) {
    return [];
  }
  const decrypt = await fieldDecrypter(tx, ctx, workspaceId);
  return rows.map((row) => ({
    sourceId: row.source_id,
    sourceKind: row.source_kind ?? 'unknown',
    quote: stripLinksAndImages(decrypt(QUOTE_COLUMN, row.evidence_id, row.quote_enc)),
    at: new Date(row.source_at).toISOString(),
  }));
}
