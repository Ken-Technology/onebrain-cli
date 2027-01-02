// How long a person waits for recall: starts the real `onebrain recall --hook claude-code` 100
// times, one at a time, against ONEBRAIN_URL, and times each whole process, its start included.
// Beside each it times the same search over HTTP, for the server's own part, and with --sender the
// same recall over the connection of a capture sender, in a home of its own. Who goes first of them
// changes from prompt to prompt, as the first one brings the database's pages into memory. Signs in as the command does
// (ONEBRAIN_API_KEY, ONEBRAIN_TOKEN or onebrain login). Prints numbers only: never a prompt, a
// memory or an address. The API keeps a query's embedding for 5 minutes (QUERY_CACHE), so wait
// that long before a second run, or it measures the cache.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type CliClient, getClient } from '../apps/cli/src/client.ts';
import { configDir } from '../apps/cli/src/config.ts';
import { CLI } from '../apps/cli/src/fail-open.ts';

const RUNS = 100;
/** From one search to the next at the least: an agent key may send 120 a minute, and a recall over that prints nothing. */
const APART_MS = 520;
/** How long the sender may take until its line is there, and its connection after that. */
const SENDER_MS = 10_000;
const OPEN_MS = 2_000;
const FAST_MS = 500;
/** The share of the runs, in percent, that must take FAST_MS or less. */
const NEEDED = 95;
/** Times one search is sent again after a 429, and the longest wait before each. */
const RETRIES = 3;
const MAX_WAIT_SECONDS = 120;
const SET = fileURLToPath(new URL('./eval/sets/recall-questions.jsonl', import.meta.url));

export type Run = { ms: number; silent: boolean };

/**
 * One prompt a line: a JSON object with a `prompt`, as in the set, or the prompt itself. A wrong
 * line is named by its number: JSON.parse's own error quotes the text.
 */
export function readPrompts(text: string): string[] {
  const prompts = text.split('\n').flatMap((raw, i) => {
    const line = raw.trim();
    if (!line.startsWith('{')) return line === '' ? [] : [line];
    try {
      const { prompt } = JSON.parse(line) as { prompt?: unknown };
      if (typeof prompt === 'string') return [prompt];
    } catch {}
    throw new Error(`Line ${i + 1} of the prompts is not JSON with a "prompt"`);
  });
  if (prompts.length === 0) throw new Error('The prompts file is empty');
  return prompts;
}

/** `count` prompts taken evenly from the whole list, so the set's quiet end is in it too. */
export const spread = (prompts: string[], count: number): string[] =>
  Array.from({ length: count }, (_, i) => prompts[Math.floor((i * prompts.length) / count)] ?? '');

/** The nearest-rank percentile, in whole milliseconds. */
function percentile(times: number[], p: number): number {
  const sorted = [...times].sort((a, b) => a - b);
  return Math.round(sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0);
}

/** `different` is how many different prompts the runs used, `held` the runs beside a sender. */
export function report(
  runs: Run[],
  server: number[],
  different: number,
  held: Run[] = [],
): { text: string; pass: boolean } {
  const row = (name: string, times: number[]) =>
    `| ${name} | ${[50, 95, 100].map((p) => `${percentile(times, p)} ms`).join(' | ')} |`;
  const ways = [{ name: 'onebrain recall', runs, about: '' }];
  if (held.length > 0) {
    ways.push({ name: 'with a sender', runs: held, about: ' with a sender' });
  }
  const isFast = (some: Run[]) =>
    some.filter((run) => run.ms <= FAST_MS).length * 100 >= NEEDED * some.length;
  const pass = ways.every((way) => isFast(way.runs));
  const text = [
    '| what | p50 | p95 | max |',
    '|---|---|---|---|',
    ...ways.map((way) =>
      row(
        way.name,
        way.runs.map((run) => run.ms),
      ),
    ),
    row('server search', server),
    '',
    ...ways.flatMap(({ about, runs: some }) => [
      `${FAST_MS} ms or less${about}: ${some.filter((run) => run.ms <= FAST_MS).length} of ${some.length} (needs ${NEEDED}%): ${isFast(some) ? 'pass' : 'fail'}`,
      `Printed nothing${about}: ${some.filter((run) => run.silent).length} of ${some.length}`,
    ]),
    `Different prompts: ${different} of ${runs.length}`,
    ...(different < runs.length
      ? ['The server keeps the embedding of a repeated prompt, so these times are too low.']
      : []),
  ].join('\n');
  return { text, pass };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Starts the capture sender as a hook does, in `home`, and waits until its line is there and its
 * connection had the time to open. There is no session in that home, so it sends none.
 */
async function startSender(cli: string, home: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [cli, 'capture', '--sync'], {
    cwd: home,
    env,
    stdio: 'ignore',
  });
  child.on('error', () => {}); // no line then
  for (const until = performance.now() + SENDER_MS; performance.now() < until; await sleep(50)) {
    if (!readdirSync(configDir(home)).some((name) => /^capture-recall-.*sock$/.test(name)))
      continue;
    await sleep(OPEN_MS);
    return child;
  }
  child.kill();
  throw new Error(
    'The capture sender opened no line: a shorter TMPDIR may help, a socket’s path has 103 characters at most',
  );
}

/** One recall as Claude Code's prompt hook starts it, from spawn to exit. */
function timeRecall(
  cli: string,
  cwd: string,
  prompt: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Run> {
  return new Promise((done, fail) => {
    const started = performance.now();
    const child = spawn(process.execPath, [cli, 'recall', '--hook', 'claude-code'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let printed = 0;
    child.stdout.on('data', (data: Buffer) => {
      printed += data.length;
    });
    child.on('error', () => fail(new Error('The onebrain command did not start')));
    child.on('close', (code) => {
      const ms = performance.now() - started;
      // recall always exits 0 (D32), so anything else is a CLI that never ran, not a fast one.
      if (code === 0) done({ ms, silent: printed === 0 });
      else fail(new Error(`The onebrain command ended with code ${code}`));
    });
    child.stdin.on('error', () => {}); // it may end before it reads its input
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, cwd }));
  });
}

/**
 * The search recall sends, timed over HTTP from this process on an open connection. An agent key may
 * send 120 a minute (RATE_LIMIT_SEARCHES_PER_MINUTE), and others may use it too, so a 429 is waited
 * out and sent again. Only the request that was answered is timed.
 */
export async function timeSearch({ api, workspace }: CliClient, prompt: string): Promise<number> {
  // The full stop makes it a new text, so the server embeds it as it did for the command.
  const query = `${prompt.replace(/\s+/g, ' ').trim().slice(0, 499)}.`;
  for (let retry = 0; ; retry++) {
    const started = performance.now();
    const { response } = await api.POST('/v1/workspaces/{workspace}/search', {
      params: { path: { workspace } },
      body: { query, limit: 3, mode: 'recall' },
    });
    if (response.ok) return performance.now() - started;
    if (response.status !== 429 || retry >= RETRIES) {
      throw new Error(`The server refused a search (HTTP ${response.status})`);
    }
    // The limit's window is a minute, so that is the wait when the answer names none.
    const seconds = Number(response.headers.get('retry-after') ?? Number.NaN);
    const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds : 60;
    await sleep(Math.min(wait, MAX_WAIT_SECONDS) * 1000);
  }
}

const USAGE = `Usage: ONEBRAIN_URL=<api> node scripts/recall-latency.ts [--prompts <file>] [--cli <file>] [--sender]
--prompts  one prompt a line, or JSON lines with a "prompt" (default: the recall set)
--cli      the onebrain entry to start (default: this checkout's source; dist/index.js is what npm installs)
--sender   also with a capture sender, in a home of its own (needs ONEBRAIN_API_KEY, or ONEBRAIN_TOKEN and ONEBRAIN_WORKSPACE)`;

/** The flags, or null for any it does not know: parseArgs's own error quotes what was typed. */
function flags(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        prompts: { type: 'string' },
        cli: { type: 'string' },
        sender: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    }).values;
  } catch {
    return null;
  }
}

/** The prompts file. A failed read is said without the name: it can be a prompt typed as one. */
function readSet(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new Error('Could not read the prompts file');
  }
}

/** The command. Returns the exit code: 1 when too few runs were fast enough, or none could be made. */
export async function main(argv: string[]): Promise<number> {
  const values = flags(argv);
  if (values === null) {
    console.error(USAGE);
    return 1;
  }
  const cwd = mkdtempSync(join(tmpdir(), 'ob-latency-')); // no .onebrain.json narrows it
  let sender: ChildProcess | undefined;
  try {
    // Named each time: without it the command would use the saved login's server.
    if (values.help || !process.env.ONEBRAIN_URL) {
      console.log(USAGE);
      return values.help ? 0 : 1;
    }
    const prompts = spread(readPrompts(readSet(values.prompts ?? SET)), RUNS);
    const client = await getClient().catch(() => {
      throw new Error('No sign-in for ONEBRAIN_URL, or no server there');
    });
    const cli = values.cli ? resolve(values.cli) : CLI;
    const runs: Run[] = [];
    const held: Run[] = [];
    const server: number[] = [];
    // Each asks with a text of its own, or the second would find the vector of the first.
    const ways = [
      async (prompt: string) => void runs.push(await timeRecall(cli, cwd, prompt)),
      async (prompt: string) => void server.push(await timeSearch(client, prompt)),
    ];
    if (values.sender) {
      const env = { ...process.env, HOME: cwd, USERPROFILE: cwd };
      await getClient({ env, home: cwd }).catch(() => {
        throw new Error(
          '--sender needs ONEBRAIN_API_KEY, or ONEBRAIN_TOKEN and ONEBRAIN_WORKSPACE',
        );
      }); // which notes the key's workspace there, as a connected machine has it
      sender = await startSender(cli, cwd, env);
      ways.push(async (prompt) => void held.push(await timeRecall(cli, cwd, `- ${prompt}`, env)));
    }
    // First, so a refused sign-in ends the run: recall itself would only print nothing, fast.
    await timeSearch(client, 'One Brain');
    for (const [i, prompt] of prompts.entries()) {
      for (const [at] of ways.entries()) {
        const next = sleep(APART_MS);
        await ways[(i + at) % ways.length]?.(prompt);
        await next;
      }
    }
    const { text, pass } = report(runs, server, new Set(prompts).size, held);
    console.log(text);
    return pass ? 0 : 1;
  } catch (error) {
    // fetch's own message names no address; its cause does, so only the message is printed.
    console.error(error instanceof Error ? error.message : 'The run failed');
    return 1;
  } finally {
    sender?.kill();
    rmSync(cwd, { recursive: true, force: true });
  }
}

// No top-level await, as in scripts/eval-loop.ts: a test imports this module.
if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
