/** A letter or a digit: what a word is made of. */
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
/** How far before its first match a snippet starts, so the match is read in its sentence. */
const LEAD = 60;
/** The matches a long text is searched for at most: past them a later passage is not considered. */
const MATCHES_MAX = 2000;
/** Two weights under this apart are the same: a sum of fractions is not exact. */
const SAME = 1e-9;
type Match = { at: number; stem: string };
/**
 * What a call did on a long text. A test reads it to hold the work to the size of the text, which a time
 * cannot do on a busy machine.
 */
export type SnippetWork = { matches: number; steps: number };

/**
 * The passage that says most about the query, white space collapsed. Up to `max` characters come back whole,
 * else a window moved to a word start, with ... on each cut end. A query word matches on its first 4
 * characters at a word start. The window whose distinct query words weigh most wins, the earliest of equals;
 * a word weighs 1 over its count in the text, so the one "Frankfurt" outweighs forty "the". It starts up to
 * 60 characters before its rarest word's match when that weighs as much, else before its first. `work` is
 * filled for tests and changes nothing.
 */
export function buildSnippet(text: string, query: string, max = 240, work?: SnippetWork): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const lower = flat.toLowerCase();
  const stems = new Set(
    query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 1)
      .map((word) => word.slice(0, 4)),
  );
  // Each place a query word stands, in the order of the text.
  const matches: Match[] = [];
  const times = new Map<string, number>();
  for (const stem of stems) {
    let at = lower.indexOf(stem);
    for (; at !== -1 && matches.length < MATCHES_MAX; at = lower.indexOf(stem, at + 1)) {
      if (at > 0 && WORD_CHARACTER.test(lower[at - 1] as string)) continue;
      matches.push({ at, stem });
      times.set(stem, (times.get(stem) ?? 0) + 1);
    }
  }
  matches.sort((a, b) => a.at - b.at);
  const rarity = (stem: string) => 1 / (times.get(stem) as number);
  let steps = 0;
  /** The window that shows match `index`: where it starts, its words (each at its first match), their weight. */
  const windowAt = (index: number) => {
    const from = startBefore(flat, (matches[index] as Match).at);
    let first = index;
    while (first > 0 && (matches[first - 1] as Match).at >= from) {
      first -= 1;
      steps += 1;
    }
    const held = new Map<string, number>();
    for (let next = first; next < matches.length; next++) {
      steps += 1;
      const { at, stem } = matches[next] as Match;
      if (at + stem.length > from + max) break;
      if (!held.has(stem)) held.set(stem, next);
    }
    let weight = 0;
    for (const stem of held.keys()) weight += rarity(stem);
    return { from, held, weight };
  };
  let best: ReturnType<typeof windowAt> | null = null;
  for (let index = 0; index < matches.length; index++) {
    const window = windowAt(index);
    if (best === null || window.weight > best.weight + SAME) best = window;
  }
  if (best !== null) {
    // Its rarest word, where the window first has it: the earliest of equals, as `held` is in text order.
    let rare = -1;
    for (const [stem, index] of best.held) {
      if (rare === -1 || rarity(stem) > rarity((matches[rare] as Match).stem) + SAME) rare = index;
    }
    const moved = windowAt(rare);
    if (moved.weight > best.weight - SAME) best = moved;
  }
  if (work) {
    work.matches = matches.length;
    work.steps = steps;
  }
  const start = best?.from ?? 0;
  const end = Math.min(flat.length, start + max);
  return `${start > 0 ? '...' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '...' : ''}`;
}

/** Where a window starts that shows the match at `hit`: up to LEAD characters before it, at a word start. */
function startBefore(flat: string, hit: number): number {
  const start = Math.max(0, hit - LEAD);
  if (start > 0 && flat[start - 1] !== ' ') {
    const space = flat.indexOf(' ', start);
    if (space !== -1 && space < hit) return space + 1;
  }
  return start;
}

/**
 * A memory's title: its text with white space collapsed, at most `max` characters, cut at the last
 * word that fits (or at `max` when one word is longer), with ... after a cut.
 */
export function memoryTitle(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const space = flat.lastIndexOf(' ', max);
  return `${space > 0 ? flat.slice(0, space) : flat.slice(0, max)}...`;
}
