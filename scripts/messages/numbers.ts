// What the three scripts beside this one share: options, a table of times, the verdict, and taking
// away what a run made. Exit codes: 0 pass, 1 fail, 3 unclear, 2 a wrong call or a missing part.
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

/** What the numbers say, as the last line prints it. */
export type Verdict = 'pass' | `fail: ${string}` | `unclear: ${string}`;

/** A wrong call, or a part this machine does not have: exit code 2 and this one sentence. */
export class Missing extends Error {}

/** The nearest-rank percentile. A time of Infinity is something that never came. */
export function percentile(times: number[], p: number): number {
  const sorted = [...times].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? Number.NaN;
}

export const inMs = (time: number): string =>
  Number.isNaN(time) ? '-' : Number.isFinite(time) ? `${Math.round(time)} ms` : 'never';

export function table(rows: Record<string, number[]>): string {
  return [
    '| what | p50 | p95 | max |',
    '|---|---|---|---|',
    ...Object.entries(rows).map(
      ([what, times]) =>
        `| ${what} | ${[50, 95, 100].map((p) => inMs(percentile(times, p))).join(' | ')} |`,
    ),
  ].join('\n');
}

/**
 * The options, each of the type of its default. A number is a whole one, and 0 only where that is
 * the default. Anything else is the usage: parseArgs's own error quotes what was typed.
 */
export function readOptions<T extends Record<string, string | number | boolean>>(
  argv: string[],
  usage: string,
  defaults: T,
): T {
  const options = Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => [
      name,
      { type: typeof value === 'boolean' ? ('boolean' as const) : ('string' as const) },
    ]),
  );
  let given: Record<string, unknown>;
  try {
    given = parseArgs({ args: argv, options }).values;
  } catch {
    throw new Missing(usage);
  }
  const read = Object.entries(given).map(([name, value]) => {
    if (typeof defaults[name] !== 'number') return [name, value];
    const least = defaults[name] === 0 ? 0 : 1;
    if (!/^\d{1,9}$/.test(String(value)) || Number(value) < least) throw new Missing(usage);
    return [name, Number(value)];
  });
  return { ...defaults, ...Object.fromEntries(read) };
}

/** Says what takes something away that was just made. */
export type Undo = (step: () => unknown) => void;

/**
 * A script's main: runs `work`, takes away what it made, the last first, and prints how long it took
 * and the verdict. It takes it away too when the work fails or somebody stops it.
 */
export async function runScript(work: (undo: Undo) => Promise<Verdict>): Promise<number> {
  const started = performance.now();
  const steps: (() => unknown)[] = [];
  let cleaning: Promise<void> | undefined;
  const clean = () => {
    cleaning ??= (async () => {
      // One that is added meanwhile, by work that was still going on, is taken too.
      for (let step = steps.pop(); step; step = steps.pop()) {
        try {
          await step();
        } catch (error) {
          console.error('Could not clean up:', (error as Error).message);
        }
      }
    })();
    return cleaning;
  };
  const stopped = () => void clean().then(() => process.exit(130));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stopped);
  let verdict: Verdict;
  try {
    verdict = await work((step) => steps.push(step));
  } catch (error) {
    if (error instanceof Missing) {
      console.error(error.message);
      return 2;
    }
    verdict = `unclear: the run did not get to its end. ${(error as Error).message}`;
  } finally {
    await clean();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.off(signal, stopped);
  }
  console.log(`It took ${Math.round((performance.now() - started) / 1000)} s.`);
  console.log(verdict);
  return verdict === 'pass' ? 0 : verdict.startsWith('fail') ? 1 : 3;
}
