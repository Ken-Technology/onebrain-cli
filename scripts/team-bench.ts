// The team-memory benchmark. `node scripts/team-bench.ts
// --endpoint fake` builds the synthetic team in scripts/eval/team-bench/ on a local stack, asks its
// questions and prints recall@5, leaks (must be 0), contradiction accuracy and checked vs
// unchecked memories. Exits 0 when nothing leaked, 1 when anything leaked, 2 on a usage error and
// 3 when the run failed (the stack did not start, a question errored, or nothing leaked and the
// --json file could not be written).
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { formatReport, loadBench } from './eval/team-bench/bench.ts';
import { runBench } from './eval/team-bench/run.ts';

export const USAGE =
  'usage: node scripts/team-bench.ts --endpoint <fake | fake-uncalibrated> [--json <file>]';

function options(argv: string[]): { endpoint?: string; json?: string } | null {
  try {
    const parsed = parseArgs({
      args: argv,
      options: { endpoint: { type: 'string' }, json: { type: 'string' } },
    });
    return parsed.values;
  } catch {
    return null; // an unknown option, a missing value or a positional argument
  }
}

export async function main(argv: string[]): Promise<number> {
  const given = options(argv);
  if (!given?.endpoint) {
    console.error(USAGE);
    return 2;
  }
  const report = await runBench(loadBench(), given.endpoint);
  // After the stack stopped: stdout also holds the stack's log lines. Before the --json write, so
  // a failed write still shows the numbers.
  console.log(formatReport(report));
  const leaked = report.leaks.length > 0;
  if (given.json) {
    try {
      writeFileSync(given.json, `${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
      // A leak still reads as a leak (1); with none, the failed write fails the run (3).
      console.error(`team bench: could not write ${given.json}:`, error);
      return leaked ? 1 : 3;
    }
  }
  return leaked ? 1 : 0;
}

/** main's exit code, or 3 when the run failed: a crash never reads as a leak (1). */
export function cli(argv: string[]): Promise<number> {
  return main(argv).catch((error: unknown) => {
    console.error('team bench: the run failed:', error);
    return 3;
  });
}

// No top-level await, as in scripts/eval-loop.ts. A pool still closing must not keep the process.
if (import.meta.main) {
  cli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(), 5_000).unref();
  });
}
