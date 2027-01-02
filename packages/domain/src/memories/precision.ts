import type { Caller, Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { statedIn } from '../salience/facts.ts';
import { DEDUPE_SIMILARITY } from '../salience/weights.ts';
import type { Ctx, SavePlace, SaveVector, SourceTier } from '../types.ts';

/** On: remember embeds each save (embed-save.ts reads this) and knownInFile compares it. */
export const KNOWN_IN_FILE_ON: boolean = true;

/**
 * D14's phrasing rules: short on purpose. A rule that refuses real knowledge costs more than a
 * guess that slips through, because the verifier checks every agent save after it lands.
 */
const TASK_STATE: RegExp[] = [
  // "I am now running", "we're currently looking into", "I am still waiting"; not "we are now a team of 12"
  /\b(?:i|we)(?:'m| am|'re| are) (?:(?:now|currently|still) \w+ing|about to|in the middle of)\b/i,
  // "I am running", "I'm checking": the agent itself, then work in progress. Not "we": "we are
  // testing subject lines weekly" is how a company states a practice.
  /\bi(?:'m| am) (?:running|working on|looking into|checking|testing|debugging|investigating|fixing|waiting for|trying to)\b/i,
  // "Let me check", "Next, I will", "Now we'll"; not "Let's Encrypt"
  /^let me\b/i,
  /^(?:next|now|then|first),? (?:i|we)(?:'ll| will)\b/i,
  // "TODO: ...", "WIP: ...", "In progress: ..."; not "In progress deals live in the pipeline"
  /^(?:todo|wip|in progress)\s*:/i,
];

const TENTATIVE: RegExp[] = [
  /\b(?:maybe|perhaps|possibly|probably)\b/i,
  // "We believe the CFO prefers email"; not "we believe in plain-text emails", a stated value
  /\b(?:i|we) (?:think|guess|believe(?! in\b)|suspect|assume)\b/i,
  // "Not sure, but ...", "I'm unsure whether ..."; not "prospects unsure about pricing"
  /^not sure\b|\b(?:i|we)(?:'m| am|'re| are) (?:not sure|unsure)\b/i,
];

/**
 * POST memories, before anything is stored: refuses an agent's save that reads as the state of a task
 * (400 invalid_request, reason task_state) or a guess (reason tentative). A person's own save (tier 1)
 * skips both: the rules are a bar for agents.
 */
export function screenSave(text: string, tier: SourceTier): void {
  if (tier === 1) return;
  const plain = text.replace(/[‘’]/g, "'").trim();
  if (TASK_STATE.some((rule) => rule.test(plain))) {
    throw new DomainError(
      'invalid_request',
      'This reads as the state of a task, not something to remember',
      { reason: 'task_state' },
    );
  }
  if (TENTATIVE.some((rule) => rule.test(plain))) {
    throw new DomainError('invalid_request', 'This reads as a guess. Save it once it is known', {
      reason: 'tentative',
    });
  }
}

/**
 * POST memories, in its transaction: refuses, with 409 already_known and the file, a save that a file
 * directly in its folder already says (filesThatSay). A private memory has no folder and is compared
 * with no file. Only files the caller reads count. Every tier. With no vector nothing is compared.
 */
export async function knownInFile(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  caller: Caller,
  place: SavePlace,
  vector: SaveVector | null,
  text: string,
): Promise<void> {
  if (!vector || !place.folderNodeId) return;
  const where = {
    workspaceId: caller.workspaceId,
    folderNodeId: place.folderNodeId,
    modelId: vector.modelId,
  };
  const [file] = await filesThatSay(tx, ctx, where, [{ text, vector: vector.embedding }]);
  if (file) {
    throw new DomainError('already_known', `${file.path} already says this`, {
      duplicateOf: { kind: 'file', id: file.id, path: file.path },
    });
  }
}

/** The most file chunks within the floor that filesThatSay reads for a statement, nearest first. */
const FILE_NEIGHBOURS = 20;

/**
 * The one rule for "a file in this folder already says this", for a save and for the loop's
 * candidates. For each statement in order: the live file directly in the folder with a chunk, under
 * the model, at DEDUPE_SIMILARITY or more, one sentence of which states the text (statedIn: same
 * numbers, dates, frequencies, names and "not"); the nearest such chunk's file, or null. Not a
 * subfolder's: it may have fewer readers, and dropping the statement would hide the fact from others.
 *
 * One statement, shaped like search's exactQuery, so it costs what the folder holds, not the table: a
 * walk of the HNSW index met almost only other folders' rows. Keep the vectors read from
 * chunk_embeddings_file_read_idx alone (367-file-read-index.sql; a column it lacks brings back every
 * row and vector), the distances in a materialized CTE with no order, and halfvec(): it fetches a
 * stored vector once, and the cast ::halfvec(1024) is dropped by Postgres. Chunk text is decrypted
 * only for chunks within the floor, and never logged.
 */
export async function filesThatSay(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  where: { workspaceId: string; folderNodeId: string; modelId: string },
  statements: { text: string; vector: number[] }[],
): Promise<({ id: string; path: string } | null)[]> {
  if (statements.length === 0) return [];
  const { workspaceId, folderNodeId, modelId } = where;
  const vectors = `{${statements.map(({ vector }) => `"[${vector.join(',')}]"`).join(',')}}`;
  const near = await tx.execute<{
    at: number;
    chunk_id: string;
    text_enc: Uint8Array;
    id: string;
    path: string;
  }>(sql`
    with near as materialized (
      select n.id, n.path, n.current_version, v.chunk_id, d.at, d.distance
        from nodes n
        cross join lateral (
          select e.chunk_id, halfvec(e.embedding, 1024, true) as embedding
            from chunk_embeddings e
           where e.workspace_id = ${workspaceId} and e.node_id = n.id
             and e.model_id = ${modelId} and e.file_chunk
          offset 0) v
        cross join lateral (
          select s.at, v.embedding <=> s.vector as distance
            from unnest(${vectors}::halfvec(1024)[]) with ordinality s(vector, at)
          offset 0) d
       where n.workspace_id = ${workspaceId} and n.parent_id = ${folderNodeId}
         and n.kind = 'file' and n.deleted_at is null
         and d.distance <= ${1 - DEDUPE_SIMILARITY}
    )
    select a.at, found.chunk_id, found.text_enc, found.id, found.path
      from generate_series(1, ${statements.length}::int) a(at)
      cross join lateral (
        select s.chunk_id, s.distance, kept.text_enc, s.id, s.path
          from (select * from near where near.at = a.at order by distance, chunk_id) s
          cross join lateral (
            select c.text_enc
              from chunks c
              join file_versions fv on fv.workspace_id = c.workspace_id and fv.id = c.owner_id
             where c.workspace_id = ${workspaceId} and c.id = s.chunk_id and c.node_id = s.id
               and c.owner_kind = 'file_version' and fv.version = s.current_version
            offset 0) kept
         order by s.distance, s.chunk_id
         limit ${sql.raw(String(FILE_NEIGHBOURS))}) found
     order by a.at, found.distance, found.chunk_id`);
  const files: ({ id: string; path: string } | null)[] = statements.map(() => null);
  for (const chunk of near) {
    const statement = statements[chunk.at - 1];
    if (!statement || files[chunk.at - 1]) continue;
    const said = await decryptField(
      tx,
      ctx,
      workspaceId,
      'chunks.text_enc',
      chunk.chunk_id,
      chunk.text_enc,
    );
    if (statedIn(statement.text, said)) files[chunk.at - 1] = { id: chunk.id, path: chunk.path };
  }
  return files;
}
