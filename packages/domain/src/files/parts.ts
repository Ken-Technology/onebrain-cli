import { type Span, spansOf } from '../chunks/split.ts';

// The cut is the splitter's own: a hit names a part by the place of its chunk.
export { type Span, spansOf };

/**
 * A file cut where chunks end: part n is chunk n's text with headings and blank lines above, so the parts
 * join to the whole. The cut is on the stored text, then \r\n becomes \n, or the splitter would cut
 * elsewhere.
 */
export function fileParts(body: string): string[] {
  const spans = spansOf(body);
  // Never between a \r and its \n: the pair goes to the part after it, whole.
  const cuts = spans
    .slice(0, -1)
    .map(({ end }) => (body[end - 1] === '\r' && body[end] === '\n' ? end - 1 : end));
  return [0, ...cuts].map((from, i) =>
    body.slice(from, cuts[i] ?? body.length).replace(/\r\n/g, '\n'),
  );
}

/**
 * How many parts a hit names, the best matched: over 355 questions the answer was among the best 4 in nine of
 * ten searches, the 5th-9th in one of sixteen, the 10th-12th in none. Missing the answer costs more than the parts.
 */
export const HIT_PARTS = 9;
/** Parts as a reference names them, from 1: `7`, `3+6-7+15`. */
export const PARTS = /^\d{1,6}(-\d{1,6})?(\+\d{1,6}(-\d{1,6})?){0,49}$/;
/** What stands where a part read leaves text out. */
export const GAP = '[...]';

/** `3+6-7+15` for 3, 6, 7 and 15: the numbers in order, a run of them as its ends. */
export function formatParts(numbers: number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    let end = i;
    while (sorted[end + 1] === (sorted[end] as number) + 1) end += 1;
    runs.push(end === i ? `${sorted[i]}` : `${sorted[i]}-${sorted[end]}`);
    i = end;
  }
  return runs.join('+');
}

/**
 * The first parts are named whatever their rank. Later ones only at HIT_NEAR of the best's rank
 * (chunksOfFiles): on 355 questions every answer at 5th-9th ranked at least 0.48 of the best.
 */
export const HIT_SURE = 4;
export const HIT_NEAR = 0.35;

/**
 * The parts a hit names, HIT_PARTS at most: chunks the search ranked, then `own`, the file's own ranking. A
 * search ranks 50 chunks across the workspace, so it knows few per file. Past HIT_SURE, a part `own` ranks
 * under HIT_NEAR is left out; unknown ones stay. None named when they are the whole file (isWhole).
 */
export function partsOfHit(
  matched: Map<number, number>,
  own: { ordinal: number; rank: number }[] = [],
  of?: number,
): string {
  const ranked = [...matched].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([at]) => at);
  const rank = new Map(own.map((chunk) => [chunk.ordinal, chunk.rank]));
  const floor = HIT_NEAR * Math.max(0, ...rank.values());
  const best = [...new Set([...ranked, ...own.map((chunk) => chunk.ordinal)])]
    .slice(0, HIT_PARTS)
    .filter((ordinal, at) => at < HIT_SURE || (rank.get(ordinal) ?? floor) >= floor);
  if (of !== undefined && isWhole(best.length, of)) return '';
  return formatParts(best.map((ordinal) => ordinal + 1));
}

/** A printed reference `a.md:3+6-7` as path and parts. Paths hold no colon. */
export function splitReference(reference: string): { path: string; parts?: string } {
  const at = reference.lastIndexOf(':');
  const parts = at < 0 ? '' : reference.slice(at + 1).trim();
  return PARTS.test(parts) ? { path: reference.slice(0, at), parts } : { path: reference };
}

/**
 * At this share of the file's parts or more, the whole file is returned: less is left out than shown, saving
 * less than a second read costs. By part count, as a search knows that but not lengths.
 */
export const WHOLE_FROM = 0.5;

/** Whether a read of `named` of a file's `of` parts is the whole file. */
export const isWhole = (named: number, of: number): boolean =>
  named >= of || named >= WHOLE_FROM * of;

/**
 * The named parts of `body` in order, with GAP where text is left out. Null when that is the whole file: all,
 * WHOLE_FROM or more, or none exist (stale reference).
 */
export function readParts(
  body: string,
  parts: string,
): { body: string; shown: string; of: number } | null {
  const all = fileParts(body);
  const wanted = new Set<number>();
  for (const run of PARTS.test(parts) ? parts.split('+') : []) {
    const [from, to = from] = run.split('-').map(Number) as [number, number?];
    for (let n = Math.max(1, from); n <= Math.min(to, all.length); n += 1) wanted.add(n);
  }
  if (wanted.size === 0 || isWhole(wanted.size, all.length)) return null;
  const shown = [...wanted].sort((a, b) => a - b);
  const out: string[] = [];
  let last = 0;
  for (const n of shown) {
    const text = all[n - 1] as string;
    if (n === last + 1 && out.length > 0) out[out.length - 1] += text;
    else out.push(...(n > 1 ? [GAP] : []), text);
    last = n;
  }
  if (last < all.length) out.push(GAP);
  return {
    body: out.map((text) => text.replace(/^\n+|\s+$/g, '')).join('\n'),
    shown: formatParts(shown),
    of: all.length,
  };
}
