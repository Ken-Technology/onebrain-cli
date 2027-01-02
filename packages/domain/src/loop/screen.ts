import { log } from '@onebrain/core';
import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { EMBEDDING_DIMENSIONS, errorText } from '../embeddings/remote.ts';
import { filesThatSay } from '../memories/precision.ts';
import type { LoopDeps } from '../types.ts';
import type { Candidate } from './extract.ts';

/** Where a source was captured: its folder, or the person it is private to. */
export type CandidatePlace = { folderNodeId: string | null; ownerPrincipalId: string | null };

/**
 * Task state (D14): what someone is doing right now or is about to do. Read on the item's text,
 * which the model writes for a reader who never saw the session: so "I am" at work, "we are"
 * only with now, currently or still ("we are testing subject lines weekly" is how a company
 * works), "currently" with work in progress, and a to-do line. A lasting fact that uses the same
 * verb ("the import is running on the new server", "our team is currently running two
 * sequences") is neither.
 */
const TASK_STATE: readonly RegExp[] = [
  /\b(?:i\s+am|i['’]m)\s+(?:now\s+|currently\s+|still\s+)?(?:running|working on|looking into|checking|fixing|debugging|deploying|testing|trying|waiting|about to|going to)\b/i,
  /\bwe(?:\s+are|['’]re)\s+(?:now|currently|still)\s+(?:running|working on|looking into|checking|fixing|debugging|deploying|testing|trying|waiting|about to|going to)\b/i,
  /\b(?:currently|right now|at the moment)\b[^.]*\b(?:working on|fixing|debugging|deploying|testing|checking|investigating|waiting for)\b/i,
  /^(?:next steps?|to ?do|wip)\s*:|\b(?:still|work) in progress\b/i,
];

/**
 * Tentative phrasing (D14): a guess or a hypothesis, not yet a statement. "Not sure" only when
 * it opens the text or the speaker says it ("prospects who are not sure get the FAQ" is a fact).
 */
const TENTATIVE =
  /\b(?:maybe|perhaps|possibly|probably|might|i think|we think|i guess|i believe|seems to|appears to (?:be|have))\b|^not sure\b|\b(?:i|we)(?:\s+am|\s+are|['’]m|['’]re)\s+not sure\b/i;

/**
 * A correction told in the text (DEV-20543): it names an earlier memory, note, statement, claim,
 * belief, assumption, instruction or advice and says it is or was wrong, false or out of date, or
 * says something turned out wrong. Narrow on purpose: "the wrong totals" or "the release notes"
 * alone is no correction.
 */
const BELIEF = String.raw`\b(?:memory|memories|note|notes|statement|claim|belief|assumption|instructions?|advice)\b`;
const SAYS_EARLIER_WRONG = new RegExp(
  String.raw`${BELIEF}[^.;]{0,120}?\b(?:is|was|are|were)\s+(?:now\s+)?(?:wrong|incorrect|false|mistaken|out of date|outdated|no longer true)\b|\b(?:turned out|proved)\s+(?:to be\s+)?(?:wrong|incorrect|false|mistaken)\b`,
  'i',
);

/** Why the second screen drops a candidate: one code per item, the first rule it breaks. */
export type ScreenReason = 'task_state' | 'tentative' | 'already_known';
type Embedder = Awaited<ReturnType<LoopDeps['embedder']>>;

/**
 * The cheap rules of the second screen, read on the item's text alone: task state, then a
 * tentative conclusion; the first rule the item breaks, or null. A correction (its kind, or a text
 * that says an earlier memory or statement is wrong) passes them all (DEV-20543): what turned out
 * wrong, and what is right, is the team's own lesson, also when it is told as work in progress or
 * with a "might". Pure: it runs with no database.
 */
export function screenText(
  item: Pick<Candidate, 'text' | 'kind'>,
): Exclude<ScreenReason, 'already_known'> | null {
  if (item.kind === 'correction' || SAYS_EARLIER_WRONG.test(item.text)) return null;
  if (TASK_STATE.some((rule) => rule.test(item.text))) return 'task_state';
  if (TENTATIVE.test(item.text)) return 'tentative';
  return null;
}

/**
 * The second screen of extraction, after screenItems, inside applyExtraction's transaction (D14,
 * item 2): drops a candidate that states task state or a tentative conclusion (screenText: never a
 * correction), or what a file directly in the source's folder already says (filesThatSay, the rule
 * a save is refused by: a correction is never known, rule 13), and counts each by code
 * (task_state, tentative, already_known; one per item, the first rule it breaks). Keeps the order
 * and the objects of what it keeps. Whatever it cannot check it keeps: an embedder that fails
 * keeps every remaining item. A source with no folder is not compared with files. Logs ids only.
 */
export async function screenCandidates(
  tx: Tx,
  deps: LoopDeps,
  place: CandidatePlace,
  items: Candidate[],
): Promise<{ kept: Candidate[]; dropped: Record<string, number> }> {
  const dropped: Record<string, number> = {};
  const drop = (reason: ScreenReason) => {
    dropped[reason] = (dropped[reason] ?? 0) + 1;
  };
  const rest: Candidate[] = [];
  for (const item of items) {
    const reason = screenText(item);
    if (reason) drop(reason);
    else rest.push(item);
  }
  if (rest.length === 0 || !place.folderNodeId) return { kept: rest, dropped };
  const [folder] = await tx.execute<{ workspace_id: string }>(sql`
    select workspace_id from nodes where id = ${place.folderNodeId} and deleted_at is null`);
  if (!folder) return { kept: rest, dropped };
  const workspaceId = folder.workspace_id;
  let embedder: Embedder;
  try {
    embedder = await deps.embedder(workspaceId);
  } catch (error) {
    log.warn('The extraction screen keeps its candidates: no embedder', {
      workspaceId,
      error: errorText(error),
    });
    return { kept: rest, dropped };
  }
  const where = { workspaceId, folderNodeId: place.folderNodeId, modelId: embedder.modelId };
  const statements: { text: string; vector: number[] }[] = [];
  for (const { text } of rest) {
    try {
      const vector = await embedder.embed(text, 'document');
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`The embedder did not answer ${EMBEDDING_DIMENSIONS} numbers`);
      }
      statements.push({ text, vector });
    } catch (error) {
      log.warn('The extraction screen keeps its candidates: the embedder failed', {
        workspaceId,
        error: errorText(error),
      });
      break;
    }
  }
  const files = await filesThatSay(tx, deps, where, statements);
  const kept: Candidate[] = [];
  for (const [index, item] of rest.entries()) {
    if (files[index]) drop('already_known');
    else kept.push(item);
  }
  return { kept, dropped };
}
