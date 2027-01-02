import type { Caller, Tx } from '@onebrain/db';
import { type RankOptions, rankResults } from '../salience/rank.ts';
import type { ParsedQuery, SearchResult } from '../types.ts';
import { expertWords, rankExperts, topicItems } from './experts.ts';

/** The most people a "who" search puts in front of its results. */
export const EXPERT_RESULTS_MAX = 3;
/** The words of a "who" question that name no topic. */
const WHO_WORDS = /\b(who|whom|knows?|knowing|experts?|about)\b/gi;

/**
 * search() step 8 (D27): for a query that asks "who", the people and agents who know most about
 * the rest of it, as results of kind person, at most min(limit, 3). Words only: this runs in the
 * search's transaction, with no embedder. The topic keeps to the query's time range and memory
 * kinds, and goes through the search's own ranking (D5): an item below `minConfidence` credits
 * nobody, and each person carries the highest confidence of the items that credit them. Records
 * nothing: search's own audit event covers it.
 */
export async function expertResults(
  tx: Tx,
  caller: Caller,
  parsed: ParsedQuery,
  limit: number,
  options: RankOptions,
): Promise<SearchResult[]> {
  if (!parsed.who) return [];
  const topic = parsed.text.replace(WHO_WORDS, ' ').replace(/\s+/g, ' ').trim();
  if (topic === '') return [];
  const { from, to, memoryKinds } = parsed;
  const items = await topicItems(tx, caller, topic, null, { from, to, memoryKinds });
  const ranked = await rankResults(tx, caller, items, options);
  const experts = await rankExperts(tx, caller, ranked, Math.min(limit, EXPERT_RESULTS_MAX));
  return experts.map(
    (expert): SearchResult => ({
      id: expert.principalId,
      kind: 'person',
      path: null,
      title: expert.name,
      snippet: expertWords(expert),
      status: 'accepted',
      source: null,
      score: expert.score,
      ...(expert.confidence !== undefined ? { confidence: expert.confidence } : {}),
    }),
  );
}
