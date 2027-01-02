import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { decryptField } from '../../crypto/index.ts';
import { isUuid } from '../../improvements/shape.ts';
import type { Ctx, EditQuote, ImprovementEdit } from '../../types.ts';
import { Edit } from '../prompts/draft.ts';
import { memoryEvidence } from './evidence.ts';

/** Quotes shown per memory and edit: a memory seen in thirty sessions does not flood a review. */
export const MAX_EDIT_QUOTES = 3;

/** The stored edits, or null when the value is not a list of edits. */
function parseStored(text: string): Edit[] | null {
  try {
    const parsed = z.array(Edit).safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The applied edits of a loop proposal for GET improvements/{id}, each with the evidence quotes of
 * the memories it rests on that the caller may read (the spec, "Additions of 14 Nov", 4).
 * Undefined when the proposal has no stored edits: a new skill, a person's proposal, one made
 * before edits were stored, or a row the caller cannot see. A new file has one stored edit, an
 * insert of its whole text.
 *
 * Runs inside the caller's withPrincipal transaction, after getImprovement loaded the proposal
 * through the improvements policy. Never call it inside withLoop: the loop role's policies show
 * the whole workspace. It records no audit event: getImprovement's improvement.read covers it.
 *
 * Who sees a quote is decided by Postgres. memoryEvidence selects memory_evidence as the caller,
 * and memory_evidence_app shows a row only with its memory, so a memory the caller cannot read
 * gives no quote here whatever the stored edit names, and nothing in this file compares folders,
 * owners or grants. A reviewer of a shared private proposal therefore gets the edits with empty
 * lists. The ids of an edit's memories are not returned: an id appears only in a quote the caller
 * may read. One rule is code, because core's is: a key limited to a path gets no quote at all,
 * since getMemory would refuse it a memory outside its prefix (requirePath).
 */
export async function editEvidence(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  improvementId: string,
): Promise<ImprovementEdit[] | undefined> {
  const workspaceId = caller.workspaceId;
  const [row] = await tx.execute<{ edits_enc: Uint8Array | null }>(sql`
    select edits_enc from improvements where workspace_id = ${workspaceId} and id = ${improvementId}`);
  if (!row?.edits_enc) return undefined;
  const stored = parseStored(
    await decryptField(
      tx,
      ctx,
      workspaceId,
      'improvements.edits_enc',
      improvementId,
      row.edits_enc,
    ),
  );
  if (!stored) return undefined;

  const quotes = new Map<string, EditQuote[]>();
  if (!caller.pathPrefix) {
    for (const memoryId of new Set(stored.flatMap((edit) => edit.memories ?? []))) {
      if (!isUuid(memoryId)) continue;
      const evidence = await memoryEvidence(tx, ctx, workspaceId, memoryId);
      quotes.set(
        memoryId,
        evidence.slice(0, MAX_EDIT_QUOTES).map((quote) => ({ memoryId, ...quote })),
      );
    }
  }
  return stored.map((edit) => {
    const found = (edit.memories ?? []).flatMap((memoryId) => quotes.get(memoryId) ?? []);
    return edit.op === 'replace'
      ? { op: 'replace', find: edit.find, with: edit.with, quotes: found }
      : { op: 'insert', afterHeading: edit.afterHeading, text: edit.text, quotes: found };
  });
}
