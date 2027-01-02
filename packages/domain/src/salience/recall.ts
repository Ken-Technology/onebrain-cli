import type { ConfidenceFactors } from '../types.ts';
import { RECALL_FLOOR_DEFAULT, WEIGHTS } from './weights.ts';

/**
 * What `onebrain recall` puts in front of a prompt (search's mode "recall"): at most
 * three memories, only ones about the prompt, the closest first. Close enough is measured on the
 * recall eval (scripts/eval/recall.ts), never guessed: each prompt with nothing worth knowing must
 * get nothing, and a filled list of three unrelated memories is worse than an empty one.
 */

/** At most this many memories with a prompt: what `onebrain recall` prints. */
export const RECALL_LIMIT = 3;
/**
 * Under this a memory is never shown, but for an import. From here to RECALL_FLOOR_DEFAULT it is
 * tentative.
 */
export const RECALL_SHOWN_FROM = 0.5;
/** The tier only an import has (tierFor). */
const IMPORT_TIER = 5;

/**
 * The least confidence a memory of this tier is shown at. An import from its own starting one, 0.45:
 * `onebrain connect` brings in what a harness remembered and switches the harness's own memory off,
 * so its notes would fall silent that day. One wrong mark hides it.
 */
const shownFrom = (tier: ConfidenceFactors['tier']) =>
  tier === IMPORT_TIER ? WEIGHTS.tierBase[IMPORT_TIER] : RECALL_SHOWN_FROM;
/**
 * An import under RECALL_SHOWN_FROM must also share this many of the prompt's stems, rare ones when
 * the embedding failed: a harness's note is a page and shares a word or two with most prompts.
 * Chosen on the eval's tuning part (README, "Recall quality"): held only to what other memories are,
 * imports took quiet from 80.5% to 63.4% on the local model; three stems gave all of it back.
 */
export const IMPORT_STEMS = 3;

/**
 * How close a memory must be for one embedding model, tuned on the recall eval (README, "Recall
 * quality"). Similarity is 1 minus the cosine distance of its best chunk to the prompt.
 * - `similarity`: the least; words never lift a memory whose meaning is far off.
 * - `words`: what the share of the prompt's stems the chunk holds adds (rare stems count more).
 * - `bar`: what similarity and words together must reach.
 * - `gap`: how far under the closest memory another may be.
 */
export type RecallBar = { similarity: number; words: number; bar: number; gap: number };

/**
 * By model id: the local model's, or `<model>@<endpoint>` for a remote one, as the same model may be
 * cut differently elsewhere. A model not listed: UNLISTED_BAR.
 */
export const RECALL_BARS: Readonly<Record<string, RecallBar>> = {
  // Both tuned on 113 prompts, with and without 20,000 filler memories, before imports.
  'qwen3-embedding-0.6b-int8': { similarity: 0.5, words: 0.5, bar: 0.58, gap: 0.15 },
  // The remote model docs/models.md names, at 1,024 dimensions.
  'qwen3-embedding-8b@api.melious.ai/v1': { similarity: 0.6, words: 0.3, bar: 0.66, gap: 0.1 },
};

/**
 * For a model nobody measured, whose similarities say nothing on their own: a memory must be found by
 * meaning, hold `stems` of the prompt's stems and `words` of their weight, and be within `gap` of the
 * closest such one. Strict on purpose: it finds less than a tuned row and stays quiet.
 */
export const UNLISTED_BAR = { stems: 2, words: 0.25, gap: 0.1 } as const;

/** When the embedding fails, a memory needs this many of the prompt's rare stems. */
export const RARE_NEEDED = 2;
/**
 * A stem is rare when at most this many memories the caller may read hold it. Tuned on the eval with
 * the embedding off.
 */
export const RARE_MATCHES = 50;
/** How far confidence moves a memory among about equally close ones: 0.1 of confidence, 0.005. */
const CONFIDENCE_NUDGE = 0.05;

/** One memory search found for the prompt, with what its best chunk shares with it. */
export type RecallCandidate = {
  id: string;
  /** 1 minus the cosine distance of its best chunk; null when the vector half did not find it. */
  similarity: number | null;
  /** The prompt's stems its best chunk holds. */
  shared: string[];
  confidence: number;
  factors: ConfidenceFactors;
};

/** What the rule knows about the prompt. */
export type RecallPrompt = {
  /** The model that embedded the prompt, or null when the embedding failed. */
  modelId: string | null;
  /** The prompt's stems, stop words dropped, as the full-text index holds them. */
  stems: string[];
  /** How many of the chunks the words half read hold each stem, or the index's own count. */
  frequency: ReadonlyMap<string, number>;
};

/** A memory recall shows; `score` is the order it was put in (closeness and the nudge). */
export type Recalled = { id: string; tentative: boolean; score: number };

/**
 * Never shown, however close: under the shown-from confidence, contradicted, unsupported, saved at
 * the spend cap, instruction-like (tier 6), and anything but a memory. The factors decide, not the
 * number: a contradicted one sits at up to 0.5, which a floor can miss.
 */
export function hiddenFromRecall(confidence: number, factors: ConfidenceFactors): boolean {
  return (
    factors.kind !== 'memory' ||
    confidence < shownFrom(factors.tier) ||
    factors.tier === 6 ||
    factors.contradicted ||
    factors.verifyState === 'unsupported' ||
    factors.verifyState === 'capped'
  );
}

/** A stem's weight: a stem most matches hold says little about which memory the prompt means. */
function weight(stem: string, prompt: RecallPrompt): number {
  const held = Math.max(prompt.frequency.get(stem) ?? 1, 1);
  return 1 / Math.sqrt(held);
}

/** The share of the prompt's stems the candidate holds, each weighted by how rare it is. */
export function wordShare(
  candidate: Pick<RecallCandidate, 'shared'>,
  prompt: RecallPrompt,
): number {
  const total = prompt.stems.reduce((sum, stem) => sum + weight(stem, prompt), 0);
  if (total === 0) return 0;
  const shared = new Set(candidate.shared);
  const held = prompt.stems.reduce(
    (sum, stem) => sum + (shared.has(stem) ? weight(stem, prompt) : 0),
    0,
  );
  return held / total;
}

/** The prompt's stems the candidate holds that few chunks hold: "rare" from the index. */
export function rareShared(
  candidate: Pick<RecallCandidate, 'shared'>,
  prompt: RecallPrompt,
): number {
  return candidate.shared.filter(
    (stem) => prompt.stems.includes(stem) && (prompt.frequency.get(stem) ?? 0) <= RARE_MATCHES,
  ).length;
}

/**
 * The stems whose count decides whether a chunk shares RARE_NEEDED rare ones, when the counts come
 * from only some of the matches. Every other stem is common already, or changes nothing.
 */
export function doubtfulStems(chunks: string[][], prompt: RecallPrompt): string[] {
  const doubtful = new Set<string>();
  for (const shared of chunks) {
    const rare = shared.filter((stem) => (prompt.frequency.get(stem) ?? 0) <= RARE_MATCHES);
    if (rare.length >= RARE_NEEDED) for (const stem of rare) doubtful.add(stem);
  }
  return [...doubtful];
}

/**
 * How close the candidate is to the prompt, or null when not close enough to show.
 * - A model in RECALL_BARS: similarity at least `similarity`, and with its word share times `words`
 *   at least `bar`.
 * - Another model: found by meaning and by words as UNLISTED_BAR asks; similarity orders it.
 * - No embedding: at least RARE_NEEDED rare stems shared; their count orders it.
 */
export function closeness(
  candidate: Pick<RecallCandidate, 'similarity' | 'shared'>,
  prompt: RecallPrompt,
): number | null {
  if (prompt.modelId === null) {
    const rare = rareShared(candidate, prompt);
    return rare >= RARE_NEEDED ? rare : null;
  }
  const bar = RECALL_BARS[prompt.modelId];
  if (!bar) {
    const byWords =
      candidate.shared.length >= UNLISTED_BAR.stems &&
      wordShare(candidate, prompt) >= UNLISTED_BAR.words;
    return byWords ? candidate.similarity : null;
  }
  // Never words alone: a memory the vector half did not find, or far off in meaning, is not
  // about the prompt.
  if (candidate.similarity === null || candidate.similarity < bar.similarity) return null;
  const close = candidate.similarity + bar.words * wordShare(candidate, prompt);
  return close >= bar.bar ? close : null;
}

/** The cosine distance past which closeness shows no chunk, or undefined for a model it has no bar for. */
export function farthestShown(modelId: string): number | undefined {
  const bar = RECALL_BARS[modelId];
  return bar && 1 - bar.similarity;
}

/** An import that nothing has lifted to where every other memory is shown from. */
const isNote = ({ confidence, factors }: Pick<RecallCandidate, 'confidence' | 'factors'>) =>
  factors.tier === IMPORT_TIER && confidence < RECALL_SHOWN_FROM;

/** Whether the candidate shares enough of the prompt's stems for what it is: IMPORT_STEMS. */
function sharesEnough(candidate: RecallCandidate, prompt: RecallPrompt): boolean {
  if (!isNote(candidate)) return true;
  const shared = prompt.modelId === null ? rareShared(candidate, prompt) : candidate.shared.length;
  return shared >= IMPORT_STEMS;
}

/**
 * How close a memory is that recall may show, or null for one it never does, whatever else is found.
 * Only the gap to the closest and the limit are left to pickRecall.
 */
export function closeEnough(candidate: RecallCandidate, prompt: RecallPrompt): number | null {
  if (hiddenFromRecall(candidate.confidence, candidate.factors)) return null;
  return sharesEnough(candidate, prompt) ? closeness(candidate, prompt) : null;
}

/** How far under the closest memory another may be; undefined when the embedding failed: no gap. */
const gapOf = (prompt: RecallPrompt): number | undefined =>
  prompt.modelId === null ? undefined : (RECALL_BARS[prompt.modelId]?.gap ?? UNLISTED_BAR.gap);

/**
 * Whether `picked` is pickRecall's answer for every memory, none other being closer than `next`: then
 * the rest need not be read, where hundreds can pass the bar. The gap of an import holds back other
 * imports alone.
 */
export function recallSettled(
  picked: Recalled[],
  candidates: RecallCandidate[],
  next: number,
  prompt: RecallPrompt,
  limit = RECALL_LIMIT,
): boolean {
  const last = picked[Math.min(limit, RECALL_LIMIT) - 1];
  if (last && last.score > next + CONFIDENCE_NUDGE) return true;
  const gap = gapOf(prompt);
  if (gap === undefined) return false;
  return candidates.some(
    (candidate) =>
      !hiddenFromRecall(candidate.confidence, candidate.factors) &&
      !isNote(candidate) &&
      (closeness(candidate, prompt) ?? next) - gap > next,
  );
}

/**
 * At most RECALL_LIMIT memories close enough and, unless the embedding failed, within the model's gap
 * of the closest, closest first; confidence moves one a little among about equally close ones. An
 * import under 0.5 is held to more (IMPORT_STEMS) and never counts as the closest for the others.
 * Equal ones keep a stable order (similarity, the newer, the id). One under RECALL_FLOOR_DEFAULT is
 * shown as tentative.
 */
export function pickRecall(
  candidates: RecallCandidate[],
  prompt: RecallPrompt,
  limit = RECALL_LIMIT,
): Recalled[] {
  const scored = candidates.flatMap((candidate) => {
    const near = closeEnough(candidate, prompt);
    return near === null ? [] : [{ candidate, near, note: isNote(candidate) }];
  });
  // Within the model's gap of the closest one; for all but a note, of the closest that is no note.
  const gap = gapOf(prompt);
  const top = Math.max(...scored.map(({ near }) => near));
  const topOfOthers = Math.max(...scored.map(({ near, note }) => (note ? 0 : near)));
  const close = scored
    .filter(({ near, note }) => gap === undefined || near >= (note ? top : topOfOthers) - gap)
    .map(({ candidate, near }) => ({
      candidate,
      order: near + CONFIDENCE_NUDGE * candidate.confidence,
    }));
  close.sort(
    (a, b) =>
      b.order - a.order ||
      (b.candidate.similarity ?? -1) - (a.candidate.similarity ?? -1) ||
      b.candidate.factors.createdAt.getTime() - a.candidate.factors.createdAt.getTime() ||
      (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0),
  );
  return close.slice(0, Math.min(limit, RECALL_LIMIT)).map(({ candidate, order }) => ({
    id: candidate.id,
    tentative: candidate.confidence < RECALL_FLOOR_DEFAULT,
    score: order,
  }));
}
