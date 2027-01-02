// Step 14 of the acceptance test of agent messages: how long a message takes from one machine to another
// through the server both use. `node scripts/messages/latency.ts --to other-box` sends 100 notes, one after
// the other, from an `onebrain mcp` here to one there, each with its machine's own sign-in. Two machines
// never agree on the time to the millisecond, so only this one's clock counts: from the call to the
// word of the other machine that the message is there. Prints numbers only, and leaves nothing on either.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { UNCONFIRMED } from '../../apps/cli/src/messages/mail.ts';
import { Missing, readOptions, runScript, table, type Undo, type Verdict } from './numbers.ts';

const FAST_MS = 1_000;
/** The share of the messages, in percent, that must arrive within FAST_MS. */
const NEEDED = 95;
const LOST_MS = 10_000;
const PAUSE_MS = 200;
/** What a run may take: enough for messages that are all just fast enough, each with its pause. */
export const secondsFor = (count: number) => 30 + Math.ceil((count * (FAST_MS + PAUSE_MS)) / 1_000);
/** `onebrain mcp` tries a refused confirmation again after 10 seconds at most (WAITS.look). */
const CONFIRMED_MS = 12_000;

const USAGE = `Usage: node scripts/messages/latency.ts --to <ssh alias | local> [--count 100] [--command onebrain]
--to       the machine the messages go to, or local for a second session on this one
--count    how many messages
--command  what starts the onebrain command, on both machines`;

export type Run = {
  /** From the call to the word that it is there, Infinity for one that was lost. */
  times: number[];
  /** What the sender was told of each message the server did not take: those are not lost. */
  refused: string[];
  /** Messages that were not sent any more. */
  unsent: number;
  /** Whether that is because the other side had ended, and not because the time was over. */
  isGone: boolean;
  /** Messages that came, and the server did not take the word that they did. */
  unconfirmed: number;
};

export function report(run: Run): { text: string; verdict: Verdict } {
  const { times, refused, unsent, isGone, unconfirmed } = run;
  const count = times.length + refused.length + unsent;
  const fast = times.filter((time) => time <= FAST_MS).length;
  const lost = times.filter((time) => time === Number.POSITIVE_INFINITY).length;
  const why = refused.length > 0 ? ` (${[...new Set(refused)].join(', ')})` : '';
  const text = [
    table({ 'from the call to the arrival': times }),
    '',
    `Within ${FAST_MS} ms: ${fast} of ${count} (needs ${NEEDED}%). Lost: ${lost}. Refused: ${refused.length}${why}. Not sent: ${unsent}. Not confirmed: ${unconfirmed}`,
    'Each time is an upper bound: the word that the message is there comes back to this machine first.',
  ].join('\n');
  const verdict = (): Verdict => {
    if (unconfirmed > 0) {
      return `fail: the server did not take the confirmation of ${unconfirmed} messages, so it sends them again`;
    }
    if (fast * 100 >= NEEDED * count) return 'pass';
    // With so many missed already, the ones that were not sent change nothing.
    if ((count - fast - unsent) * 100 > (100 - NEEDED) * count) {
      const taken = refused.length > 0 ? `, and the server refused ${refused.length}` : '';
      return `fail: only ${fast} of ${count} arrived within ${FAST_MS} ms${taken}`;
    }
    const part = `${count - unsent} of ${count} messages`;
    return isGone
      ? `fail: the other side ended after ${part}`
      : `unclear: the time was over after ${part}`;
  };
  return { text, verdict: verdict() };
}

/** What a client says first. `onebrain mcp` opens its line once it has the answers. */
const HELLO = [
  {
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '0' },
    },
  },
  { method: 'notifications/initialized' },
  { id: 2, method: 'tools/list' },
]
  .map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  .join('');

/**
 * The other side, for a machine that has Node 22 and the command but not this repository: it comes on
 * stdin. An `onebrain mcp` of its own, and a word on stdout for each message that is in its folder.
 */
const receiver = (command: string) => `
const COMMAND = ${JSON.stringify(command)};
const HELLO = ${JSON.stringify(HELLO)};
const UNCONFIRMED = ${JSON.stringify(UNCONFIRMED)};
${String.raw`
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const [session, count, seconds] = process.argv.slice(2);
const dir = join(homedir(), '.config/onebrain/mail/claude-code', session);
const inbox = join(dir, 'in');
const env = { ...process.env, CLAUDE_CODE_SESSION_ID: session };
delete env.ONEBRAIN_PARENT;
let over = false;
const end = () => { over = true; };
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, end);
process.stdout.on('error', end); // the other machine is gone
const say = (value) => process.stdout.write(JSON.stringify(value) + '\n');
// The messages here that the server does not know to be here (line.ts).
const unconfirmed = () => {
  try {
    return readFileSync(join(dir, UNCONFIRMED), 'utf8').split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};
setInterval(() => say({ unconfirmed: unconfirmed() }), 1000).unref(); // also so that it is noticed soon
setTimeout(end, seconds * 1000).unref();

const mcp = spawn('/bin/sh', ['-c', 'exec ' + COMMAND + ' mcp'], {
  cwd: homedir(), env, stdio: ['pipe', 'ignore', 'ignore'],
});
const gone = new Promise((resolve) => mcp.on('exit', resolve).on('error', resolve));
gone.then(end);
mcp.stdin.on('error', () => {});
mcp.stdin.write(HELLO);

for (const until = Date.now() + 20_000; !over && Date.now() < until; await sleep(50)) {
  if (existsSync(join(dir, 'card.json'))) break;
}
let left = Number(count);
const look = () => {
  let names = [];
  try {
    names = readdirSync(inbox);
  } catch {} // messages were switched off, and onebrain mcp took the folder away
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(inbox, name);
    const [text] = /latency \d+ [0-9a-f]{8}/.exec(JSON.parse(readFileSync(file, 'utf8')).show) ?? [];
    if (text) {
      say({ text });
      left -= 1;
    }
    rmSync(file);
  }
};
if (existsSync(join(dir, 'card.json'))) {
  say({ address: JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8')).address });
  mkdirSync(inbox, { recursive: true, mode: 0o700 });
  const watcher = watch(inbox, look).on('error', () => {});
  for (; !over && left > 0; await sleep(5)) look();
  watcher.close();
  await sleep(300); // the last one is being confirmed
  for (const until = Date.now() + ${CONFIRMED_MS}; !over && unconfirmed() > 0 && Date.now() < until; ) {
    await sleep(50);
  }
  say({ unconfirmed: unconfirmed() });
} else say({ error: 'no address' });

mcp.kill('SIGTERM');
await Promise.race([gone, sleep(3000)]);
mcp.kill('SIGKILL');
await gone;
rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
process.exit(0);
`}`;

/** Ends a process that ends well when asked to, and waits for it. */
async function endOf(child: ChildProcess, waitMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([gone, sleep(waitMs, undefined, { ref: false })]);
  child.kill('SIGKILL');
  await gone;
}

const linesOf = (child: ChildProcess, take: (line: Record<string, unknown>) => void) =>
  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', (line) => {
    try {
      take(JSON.parse(line));
    } catch {} // an empty line, or what a login shell says
  });

/** The other side: its address, and what it says is there. */
function startReceiver(undo: Undo, to: string, count: number, command: string) {
  // Later than this side gives up, so that an end of the other one is never the time.
  const seconds = secondsFor(count) + 30;
  const args = ['--input-type=module', '-', `latency-${randomUUID()}`, count, seconds];
  const child =
    to === 'local'
      ? spawn(process.execPath, args.map(String), { stdio: ['pipe', 'pipe', 'inherit'] })
      : spawn('ssh', ['-o', 'BatchMode=yes', to, `node ${args.join(' ')}`], {
          stdio: ['pipe', 'pipe', 'inherit'],
        });
  undo(() => endOf(child, 8_000));
  child.stdin?.on('error', () => {}); // it is not there: its end says so
  child.stdin?.end(receiver(command));
  /** Whoever waits for the message with this text. */
  const arrivals = new Map<string, () => void>();
  let isGone = false;
  let unconfirmed = 0;
  const gone = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null)).once('exit', resolve);
  });
  void gone.then(() => {
    isGone = true;
  });
  const address = new Promise<string | null>((resolve) => {
    linesOf(child, ({ address: name, text, unconfirmed: open }) => {
      if (typeof name === 'string') resolve(name);
      if (typeof text === 'string') arrivals.get(text)?.();
      if (typeof open === 'number') unconfirmed = open;
    });
    void gone.then(() => resolve(null));
  });
  return { address, arrivals, gone, isGone: () => isGone, unconfirmed: () => unconfirmed };
}

type Answer = { id?: unknown; error?: { message?: string }; result?: Json };
type Json = { isError?: boolean; content?: { text?: string }[] };
/** What the answer to a call says against it, or null. */
function refusalIn({ error, result }: Answer): string | null {
  if (error === undefined && result?.isError !== true) return null;
  const said = error?.message ?? result?.content?.[0]?.text ?? '';
  try {
    return JSON.parse(said).error.message;
  } catch {
    return said || 'no reason given';
  }
}

/** This side: an `onebrain mcp` as Claude Code starts it, and `send`, which answers why it was refused. */
async function startSender(undo: Undo, command: string) {
  const session = `latency-${randomUUID()}`;
  const dir = join(homedir(), '.config/onebrain/mail/claude-code', session);
  const { ONEBRAIN_PARENT: _, ...env } = process.env;
  const child = spawn('/bin/sh', ['-c', `exec ${command} mcp`], {
    cwd: homedir(),
    env: { ...env, CLAUDE_CODE_SESSION_ID: session },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  undo(async () => {
    await endOf(child, 3_000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  child.stdin?.on('error', () => {});
  child.stdin?.write(HELLO);
  const answers = new Map<unknown, (why: string | null) => void>();
  linesOf(child, (answer: Answer) => answers.get(answer.id)?.(refusalIn(answer)));
  const isRegistered = () => {
    try {
      return typeof JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8')).address === 'string';
    } catch {
      return false;
    }
  };
  const until = performance.now() + 20_000;
  while (!isRegistered()) {
    if (child.exitCode !== null || performance.now() > until) return null;
    await sleep(50);
  }
  let id = 10;
  return (to: string, text: string): Promise<string> => {
    id += 1;
    const params = { name: 'message', arguments: { to, text } };
    const call = { jsonrpc: '2.0', id, method: 'tools/call', params };
    child.stdin?.write(`${JSON.stringify(call)}\n`);
    return new Promise((resolve) => answers.set(id, (why) => why !== null && resolve(why)));
  };
}

export function main(argv: string[]): Promise<number> {
  return runScript(async (undo) => {
    const given = readOptions(argv, USAGE, { to: '', count: 100, command: 'onebrain' });
    const { to, count, command } = given;
    // A name that starts with - would be an option of ssh.
    if (!/^[\w][\w.@-]*$/.test(to)) throw new Missing(USAGE);
    const until = performance.now() + secondsFor(count) * 1_000;
    const other = startReceiver(undo, to, count, command);
    const [address, send] = await Promise.all([other.address, startSender(undo, command)]);
    if (address === null && to !== 'local' && other.isGone() && (await other.gone) === 255) {
      throw new Missing(`Could not reach ${to} over ssh`);
    }
    if (address === null || send === null) {
      const box = address === null && to !== 'local' ? to : 'this box';
      const why = `Messages are off in this workspace, or ${box} needs onebrain connect again, with a newer onebrain if it is old`;
      throw new Missing(why);
    }
    const run: Run = { times: [], refused: [], unsent: 0, isGone: false, unconfirmed: 0 };
    for (let n = 1; n <= count; n += 1) {
      run.isGone = other.isGone();
      if (run.isGone || performance.now() > until) {
        run.unsent = count - n + 1;
        break;
      }
      const text = `latency ${n} ${randomBytes(4).toString('hex')}`;
      const there = new Promise<number>((resolve) => {
        other.arrivals.set(text, () => resolve(performance.now()));
      });
      const started = performance.now();
      const lost = sleep(LOST_MS, Number.POSITIVE_INFINITY, { ref: false });
      const came = await Promise.race([there, send(address, text), lost]);
      if (typeof came === 'string') run.refused.push(came);
      else run.times.push(came - started);
      await sleep(PAUSE_MS);
    }
    // With all of them there it ends by itself, and takes its folder away.
    const areThere = run.times.filter(Number.isFinite).length === count;
    const isDone = () => other.isGone() || (!areThere && other.unconfirmed() === 0);
    const last = performance.now() + CONFIRMED_MS + 5_000;
    while (!isDone() && performance.now() < last) await sleep(100);
    run.unconfirmed = other.unconfirmed();
    const { text, verdict } = report(run);
    console.log(text);
    return verdict;
  });
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(), 5_000).unref();
  });
}
