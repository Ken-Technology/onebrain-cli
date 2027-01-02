// DEV-33603: one message of 8,000 signs held the API process's thread for tens of seconds, at every
// read: an expression looked for a label with gaps of any length, and tried each way to read them.
// So whatever runs over a text that an agent, a file or a page wrote is timed on texts made of its
// own special signs. apps/cli/test/busy-texts.ts is the same: the command line imports nothing
// from here.

/** A message is 8,000 signs at most (apps/api/src/mcp/message.ts). */
export const SIGNS = 8_000;
/**
 * The most that one text may take, in milliseconds. The walk that replaced the expression takes
 * 1 to 4 on a quiet machine, and what it replaced took 70 for 1,000 signs and 24,000 for 8,000.
 */
export const MOST_MS = 50;

/**
 * Texts of `size` signs to keep an expression busy: each of its special signs alone, repeated, and
 * `many` mixes of a few of them, the same ones at every run.
 */
export function busyTexts(parts: string[], size = SIGNS, many = 400): string[] {
  let seed = 33_603;
  const below = (most: number): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * most);
  };
  const filled = (next: () => string): string => {
    let text = '';
    while (text.length < size) text += next();
    return text.slice(0, size);
  };
  const texts = parts.map((part) => filled(() => part));
  for (let n = 0; n < many; n++) {
    const some = Array.from({ length: 2 + below(5) }, () => parts[below(parts.length)] as string);
    texts.push(filled(() => some[below(some.length)] as string));
  }
  return texts;
}

/**
 * How long a run takes, in milliseconds: the fastest of up to five, and of each the time on the
 * clock or the time this process had a processor, whichever is less. A machine that does other
 * work gives a run less of its processors, not more to do, and code that tries every way is slow
 * each time and by either count.
 */
export function fastest(run: () => unknown): number {
  let best = Number.POSITIVE_INFINITY;
  for (let again = 0; again < 5 && best >= MOST_MS; again++) {
    const start = performance.now();
    const before = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(before);
    best = Math.min(best, performance.now() - start, (user + system) / 1_000);
  }
  return best;
}

/** The slowest of these texts for `run`, with how long it took. */
export function slowest(
  texts: string[],
  run: (text: string) => unknown,
): [ms: number, text: string] {
  let worst: [number, string] = [0, ''];
  for (const text of texts) {
    const took = fastest(() => run(text));
    if (took > worst[0]) worst = [took, text.slice(0, 40)];
  }
  return worst;
}
