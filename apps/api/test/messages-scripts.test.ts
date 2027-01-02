// DEV-33776: the three scripts that measure agent messages (scripts/messages). What they make of
// their numbers, what load.ts makes of a server that is broken, and then one short run of each.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  Agent as Connections,
  createServer,
  request as httpRequest,
  type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json, text as textOf } from 'node:stream/consumers';
import { closeDb, createDb } from '@onebrain/db';
import { createTestDatabase, testServerUrl } from '@onebrain/db/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { claudeCode } from '../../../apps/cli/src/agents/claude-code.ts';
import { addressWords, startWords } from '../../../apps/cli/src/messages/hooks.ts';
import { caller, madeUpAgents, timesOf } from '../../../scripts/messages/agents.ts';
import * as latency from '../../../scripts/messages/latency.ts';
import * as load from '../../../scripts/messages/load.ts';
import { percentile } from '../../../scripts/messages/numbers.ts';
import { largestParts, type Profile, profiler } from '../../../scripts/messages/profile.ts';
import * as tokens from '../../../scripts/messages/tokens.ts';
import { repoRoot, rest, type Stack, startStack } from './acceptance/helpers.ts';

/** One run of a script: what it printed and the databases it made. The runs go on side by side. */
type Run = { log: string[]; error: string[]; databases: string[]; also?: (line: string) => void };
const runs = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  return new AsyncLocalStorage<Run>();
});
vi.mock(import('../../../packages/db/src/testing.ts'), async (original) => {
  const testing = await original();
  const createTestDatabase = async () => {
    const database = await testing.createTestDatabase();
    runs.getStore()?.databases.push(new URL(database.url).pathname.slice(1));
    return database;
  };
  return { ...testing, createTestDatabase };
});

const times = (count: number, time: number): number[] => Array(count).fill(time);
const LOST = Number.POSITIVE_INFINITY;

describe('percentile', () => {
  it('is the nearest rank', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
  });
});

describe('what latency.ts says', () => {
  const run = (times: number[], more: Partial<latency.Run> = {}): latency.Run => ({
    ...{ times, refused: [], unsent: 0, isGone: false, unconfirmed: 0 },
    ...more,
  });
  const OFF = Array(13).fill('Agent messages are off');
  it.each<[string, latency.Run, string]>([
    ['100 fast ones', run(times(100, 999)), 'pass'],
    ['95 fast ones', run([...times(95, 1_000), ...times(5, 1_001)]), 'pass'],
    [
      '94 fast ones',
      run([...times(94, 80), ...times(6, 1_001)]),
      'fail: only 94 of 100 arrived within 1000 ms',
    ],
    ['5 lost, which are slow', run([...times(95, 80), ...times(5, LOST)]), 'pass'],
    [
      '6 lost',
      run([...times(94, 80), ...times(6, LOST)]),
      'fail: only 94 of 100 arrived within 1000 ms',
    ],
    [
      '13 refused',
      run(times(87, 80), { refused: OFF }),
      'fail: only 87 of 100 arrived within 1000 ms, and the server refused 13',
    ],
    [
      'a time that was over',
      run(times(86, 800), { unsent: 14 }),
      'unclear: the time was over after 86 of 100 messages',
    ],
    [
      'a time that was over with too many slow ones',
      run([...times(80, 80), ...times(6, 1_001)], { unsent: 14 }),
      'fail: only 80 of 100 arrived within 1000 ms',
    ],
    ['a time that was over with 95 there', run(times(95, 800), { unsent: 5 }), 'pass'],
    [
      'the other side gone',
      run(times(40, 80), { unsent: 60, isGone: true }),
      'fail: the other side ended after 40 of 100 messages',
    ],
    [
      'confirmations that nobody took',
      run(times(100, 80), { unconfirmed: 100 }),
      'fail: the server did not take the confirmation of 100 messages, so it sends them again',
    ],
  ])('of %s', (_, given, verdict) => {
    expect(latency.report(given).verdict).toBe(verdict);
  });

  it('that its times are an upper bound, how many were lost, and why others were refused', () => {
    const { text } = latency.report(run([...times(85, 80), ...times(2, LOST)], { refused: OFF }));
    expect(text).toContain('upper bound');
    expect(text).toContain(
      'Within 1000 ms: 85 of 100 (needs 95%). Lost: 2. Refused: 13 (Agent messages are off).',
    );
    expect(text).toContain('| 80 ms | 80 ms | never |');
  });

  it('has the time for messages that are all just fast enough', () => {
    expect(latency.secondsFor(100)).toBeGreaterThanOrEqual(100 * 1.2);
  });
});

describe('what load.ts says', () => {
  const good: load.Measured = {
    messages: times(1_000, 60),
    wrong: 0,
    unconfirmed: 0,
    refused: {},
    ended: 0,
    before: times(20, 100),
    during: times(100, 105),
    after: times(20, 100),
    busy: 0.9,
    limited: true,
    full: true,
    only: 0,
  };
  const small = { full: false };
  const only = { full: false, only: 60 };
  const confirmations = { 'confirmation (HTTP 500)': 170 };
  it.each<[string, Partial<load.Measured>, string | RegExp]>([
    ['a good run', {}, 'pass'],
    ['5% slow', { messages: [...times(950, 60), ...times(50, 1_001)] }, 'pass'],
    ['5.1% slow', { messages: [...times(949, 60), ...times(51, 1_001)] }, /^fail: only 949 of/],
    ['one lost', { messages: [...times(999, 60), LOST] }, 'fail: 1 of 1000 messages were lost'],
    ['one lost on a busy machine', { messages: [LOST], busy: 9 }, /^fail: 1 of 1 .* lost/],
    ['one at the wrong agent', { wrong: 1, busy: 9 }, /^fail: 1 messages came to another agent/],
    [
      'one never confirmed',
      { unconfirmed: 1, busy: 9, ...small },
      'fail: the server never took the confirmation of 1 messages, so it sends them again',
    ],
    [
      'refused confirmations',
      { refused: confirmations },
      'fail: the server refused 170 x confirmation (HTTP 500)',
    ],
    ['the same, not full', { refused: confirmations, ...small }, /^fail: the server refused 170/],
    ['the same on a busy machine', { refused: confirmations, busy: 1.6 }, /^unclear: .* 1\.6 for/],
    [
      'refused messages and searches',
      { refused: { 'message (HTTP 503)': 1, 'search (no answer)': 2 } },
      'fail: the server refused 1 x message (HTTP 503), 2 x search (no answer)',
    ],
    ['a line that ended', { ended: 1 }, 'fail: 1 lines ended in the middle'],
    ['search at 1.10', { during: times(100, 110) }, 'pass'],
    ['search at 1.11', { during: times(100, 111) }, /^fail: .* up to 111 ms, .* at most 100 ms$/],
    [
      'search slower than the slower quiet phase, on a busy machine',
      { before: times(20, 73), after: times(20, 86), during: times(100, 965), busy: 3 },
      'fail: with messages 95 of 100 searches took up to 965 ms, and without at most 86 ms',
    ],
    [
      'search that never came, on a busy machine',
      { during: [...times(94, 100), ...times(6, LOST)], busy: 3 },
      'fail: with messages 6 of 100 searches did not find their memory, or got no answer',
    ],
    ['11% between the quiet ones', { after: times(20, 111) }, /^unclear: .* 100 ms .* 111 ms/],
    ['10% between them', { after: times(20, 110), during: times(100, 110) }, 'pass'],
    ['a load of 1.6', { busy: 1.6 }, /^unclear: .* 1\.6 for each CPU/],
    ['servers without a limit', { limited: false }, /^unclear: .* without the limits/],
    ['a slow search, not full', { during: times(100, 900), ...small }, 'pass'],
    ['a busy machine, not full', { busy: 9, ...small }, 'pass'],
    [
      'slow messages, not full',
      { messages: times(10, 2_000), ...small },
      /^fail: only 0 of 10 messages/,
    ],
    ['a good run with --only', only, /^unclear: nothing was wrong in 60 seconds/],
    ['a slow search with --only', { during: times(100, 900), ...only }, /^fail: with messages/],
    ['a busy machine with --only', { busy: 9, ...only }, /^unclear: .* 9\.0 for each CPU/],
    ['one lost with --only', { messages: [LOST], ...only }, /^fail: 1 of 1 .* lost/],
  ])('of %s', (_, change, verdict) => {
    expect(load.judge({ ...good, ...change })).toMatch(verdict);
  });
});

describe('the settings of load.ts', () => {
  const full = { lines: 2_000, rate: 50, searches: 4, turns: 30, keys: 6 };
  it('are fixed for --full, and for --only but for the time and the memories', () => {
    const typed = ['--rate', '1', '--searches', '1', '--turns', '0', '--seconds', '9'];
    expect(load.settingsOf(['--full', ...typed])).toMatchObject({
      ...full,
      ...{ seconds: 600, memories: 5_000 },
    });
    expect(load.settingsOf(['--only', '60', ...typed])).toMatchObject({
      ...full,
      ...{ seconds: 60, memories: 1_000 },
    });
    expect(load.settingsOf(typed)).toMatchObject({ rate: 1, searches: 1, turns: 0, seconds: 9 });
  });

  it('know which memories a question has to find', () => {
    const third = { question: 'Which?', place: 2, of: 57 };
    expect(load.finds([{ snippet: 'Note 59: it Which' }], third)).toBe(true);
    expect(load.finds([{ snippet: 'Note 58: it Which' }], third)).toBe(false);
    expect(load.finds([], third)).toBe(false);
    expect(load.finds(undefined, third)).toBe(false);
  });
});

/** The API as far as the made-up agents know it. A test breaks one thing in it. */
type Mail = { id: string; to: string; agent: string; kind: string; show: string };
type Broken = {
  /** What goes down which line for a message. */
  deliver?: (mail: Mail, line: string, n: number) => [line: string, event: string][];
  /** What the confirmation of this number is answered. */
  confirm?: (n: number) => number;
};
const event = (mail: Mail) => `event: message\nid: ${mail.id}\ndata: ${JSON.stringify(mail)}\n\n`;

async function brokenApi({ deliver, confirm }: Broken = {}) {
  const lines = new Map<string, ServerResponse>();
  const asked = new Map<string, string>(); // the question's name, and who asked
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let [sessions, messages, confirmations] = [0, 0, 0];
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url as string, 'http://localhost');
    const path = pathname.replace('/v1/workspaces/kenso/', '');
    if (path === 'agent-messages/line') {
      lines.set(searchParams.get('session') as string, response);
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
      return;
    }
    const body = (await json(request)) as Record<string, unknown>;
    calls.push({ path, body });
    const answer = (status: number, value?: unknown) =>
      response.writeHead(status).end(value === undefined ? '' : JSON.stringify(value));
    if (path === 'agent-messages/received') return answer(confirm?.(++confirmations) ?? 204);
    if (path === 'agent-sessions') {
      // load-7 is s7, and its sub-agent s7.1.
      const address = `s${String(body.session).slice(5)}${body.agent ? '.1' : ''}`;
      sessions += 1;
      return answer(200, { address });
    }
    const { params } = body as { params: { arguments: Record<string, string> } };
    const { from = '', text = '', needs_reply: asks, reply_to: ref } = params.arguments;
    messages += 1;
    const name = asks ? `q${messages}` : ref;
    const to = (ref ? asked.get(ref) : params.arguments.to) as string;
    if (asks) asked.set(name as string, from);
    const kind = asks ? 'question' : ref ? 'answer' : 'note';
    const about = name ? ` ${kind}="${name}"` : '';
    const show = `<onebrain-message from="${from} (another agent of yours)"${about}>${text}</onebrain-message>`;
    const mail = { id: `id-${messages}`, to, kind, show, agent: to.includes('.') ? 'sub-1' : '' };
    const line = to.replace(/\..*/, '');
    const out = deliver?.(mail, line, messages) ?? [[line, event(mail)]];
    for (const [to, text] of out) lines.get(to as string)?.write(text);
    const said = JSON.stringify(asks ? { asked: to, id: name } : { sent: to });
    return answer(200, {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: said }] },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stop = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return { url, calls, stop, sessions: () => sessions };
}

/** 60 messages between the made-up agents of 10 sessions, and what load.ts says of them. */
async function sixtyMessages(broken?: Broken) {
  const api = await brokenApi(broken);
  const connections = new Connections({ keepAlive: true });
  // Long ones, which only a message that never comes takes: a busy machine can hold one up for a second.
  const waits = { lost: 3_000, look: 150, confirmed: 3_000 };
  const agents = madeUpAgents(api.url, caller(api.url, connections), ['key-1', 'key-2'], waits);
  try {
    await agents.start(10);
    for (let n = 0; n < 60; n += 1) await agents.message(performance.now());
    await agents.settle();
    const { count, refused } = agents;
    const verdict = load.judge({
      messages: timesOf(agents.sent),
      ...{ wrong: count.wrong, unconfirmed: agents.unconfirmed(), refused, ended: count.ended },
      ...{ before: [], during: [], after: [], busy: 3, limited: true, full: false, only: 0 },
    });
    return {
      verdict,
      count,
      refused,
      sent: agents.sent,
      calls: api.calls,
      unconfirmed: agents.unconfirmed(),
    };
  } finally {
    agents.close();
    connections.destroy();
    await api.stop();
  }
}

// Side by side: a message that never comes takes three seconds.
describe.concurrent('what load.ts makes of a server', () => {
  /** One message in 20 is broken in this way. */
  const oneIn20 =
    (breakIt: (mail: Mail, line: string) => [string, string][]): Broken['deliver'] =>
    (mail, line, n) =>
      n % 20 === 0 ? breakIt(mail, line) : [[line, event(mail)]];
  const elsewhere = (line: string) => (line === 's0' ? 's1' : 's0');

  it('that is in order: a pass', async () => {
    const { verdict, count, calls, sent, unconfirmed } = await sixtyMessages();
    expect(verdict).toBe('pass');
    expect(count).toEqual({ wrong: 0, twice: 0, ended: 0, questions: 6, answers: 6 });
    expect(unconfirmed).toBe(0);
    // As real agents do it: through /mcp, some as a sub-agent, some with an orchestrator.
    const sends = calls.filter(({ path }) => path === '/mcp');
    expect(sends).toHaveLength(60);
    expect(calls.filter(({ path }) => path === 'agent-messages')).toEqual([]);
    const registered = calls
      .filter(({ path }) => path === 'agent-sessions')
      .map(({ body }) => body);
    expect(registered.filter(({ agent }) => agent === 'sub-1')).toHaveLength(2);
    expect(registered.filter(({ parent }) => /^s\d+$/.test(String(parent)))).not.toEqual([]);
    expect(sent.filter(({ kind }) => kind === 'answer').map(({ ref }) => ref)).not.toContain(null);
  });

  const WRONG = /^fail: 3 messages came to another agent, or not as they were sent$/;
  const LOST_3 = /^fail: 3 of 60 messages were lost$/;
  const changed = (change: (mail: Mail) => Partial<Mail>) =>
    oneIn20((mail, line) => [[line, event({ ...mail, ...change(mail) })]]);
  it.each<[string, Broken['deliver'], RegExp]>([
    [
      'sends them to another session',
      oneIn20((mail, line) => [[elsewhere(line), event(mail)]]),
      WRONG,
    ],
    [
      'also gives them to somebody else',
      oneIn20((mail, line) => [
        [line, event(mail)],
        [elsewhere(line), event(mail)],
      ]),
      WRONG,
    ],
    ['names another agent', changed(() => ({ to: 's99' })), WRONG],
    ['gives them another text', changed(() => ({ show: "somebody else's text" })), WRONG],
    ['cuts them short', changed(({ show }) => ({ show: show.slice(0, 120) })), WRONG],
    [
      'names another sender',
      changed(({ show }) => ({ show: show.replace(/from="[^ ]+/, 'from="zzzz') })),
      WRONG,
    ],
    ['makes a notice of them', changed(() => ({ kind: 'notice' })), WRONG],
    [
      'sends them as two messages',
      oneIn20((mail, line) => [[line, event(mail) + event({ ...mail, id: `${mail.id}-2` })]]),
      WRONG,
    ],
    ['sends no JSON', oneIn20((_, line) => [[line, 'id: x\ndata: {"id":\n\n']]), WRONG],
    ['sends no data', oneIn20((mail, line) => [[line, `id: ${mail.id}\n\n`]]), LOST_3],
    ['sends nothing', oneIn20(() => []), LOST_3],
  ])('that %s: a fail', async (_, deliver, verdict) => {
    expect((await sixtyMessages({ deliver })).verdict).toMatch(verdict);
  });

  it('that sends one again: a pass, as the client knows it by its id', async () => {
    const { verdict, count } = await sixtyMessages({
      deliver: oneIn20((mail, line) => [[line, event(mail) + event(mail)]]),
    });
    expect([verdict, count.twice]).toEqual(['pass', 3]);
  });

  it('that takes no confirmation: a fail', async () => {
    const { verdict, unconfirmed } = await sixtyMessages({ confirm: () => 500 });
    expect(unconfirmed).toBe(60);
    expect(verdict).toMatch(/^fail: the server never took the confirmation of 60 messages/);
  });

  it('that refuses one confirmation: it is tried again at the next look', async () => {
    // The last one: no later message brings the next try.
    const { unconfirmed, refused, verdict, calls } = await sixtyMessages({
      confirm: (n) => (n === 60 ? 503 : 204),
    });
    expect(calls.filter(({ path }) => path === 'agent-messages/received')).toHaveLength(61);
    expect(unconfirmed).toBe(0);
    expect(refused).toEqual({ 'confirmation (HTTP 503)': 1 });
    expect(verdict).toBe('fail: the server refused 1 x confirmation (HTTP 503)');
  });
});

describe('the profile of load.ts', () => {
  const at = (functionName: string, url = '', lineNumber = 0) => ({
    functionName,
    url,
    lineNumber,
  });
  const root = '/repo/';
  const made: Profile = {
    nodes: [
      { id: 1, callFrame: at('(root)'), children: [2, 3, 6, 7] },
      { id: 2, callFrame: at('(idle)') },
      {
        id: 3,
        callFrame: at(
          'write',
          'file:///repo/node_modules/.pnpm/postgres@3/node_modules/postgres/src/socket.js',
          92,
        ),
        children: [4],
      },
      { id: 4, callFrame: at('writev', 'node:net', 10), children: [5] },
      { id: 5, callFrame: at('writeUtf8String') },
      { id: 6, callFrame: at('', 'file:///repo/packages/domain/src/a.ts', 6) },
      { id: 7, callFrame: at('(garbage collector)') },
    ],
    samples: [2, 3, 5, 6, 7, 4],
    timeDeltas: [9_000_000, 200_000, 300_000, 200_000, 100_000, 200_000],
  };

  it('gives what Node does for a function to that function, and leaves the waiting out', () => {
    const { worked, parts } = largestParts(made, root);
    expect(worked).toBeCloseTo(1);
    expect(parts.map(({ share, what, where }) => [share.toFixed(2), what, where])).toEqual([
      ['0.70', 'write', 'postgres/src/socket.js:93'],
      ['0.20', '(no name)', 'packages/domain/src/a.ts:7'],
      ['0.10', 'Node itself, with no file above it', '-'],
    ]);
    expect(largestParts(made, root, 1).parts).toHaveLength(1);
  });

  it('is taken of a process between two signals', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'onebrain-profile-'));
    try {
      const { args, start, stop } = profiler(folder);
      const script = join(folder, 'busy.mjs');
      // Busy for 50 ms, says so, and waits for 50 ms or more, however slow the machine is. Not before the profile
      // is on: the time of a function that ran before that is Node's in it.
      writeFileSync(
        script,
        `function burn() { for (const end = Date.now() + 50; Date.now() < end; ); console.log('.'); setTimeout(burn, 50); }
process.once('SIGUSR2', () => setTimeout(burn, 50));
setInterval(() => {}, 60_000); // a signal alone keeps no process
console.log('.');`,
      );
      const child = spawn(process.execPath, [...args, script], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      try {
        let turns = 0;
        child.stdout.setEncoding('utf8').on('data', (more: string) => {
          turns += more.split('.').length - 1;
        });
        const after = (more: number) => {
          const until = turns + more;
          return vi.waitFor(() => expect(turns).toBeGreaterThanOrEqual(until), 20_000);
        };
        await after(1);
        const started = performance.now();
        start(child.pid as number);
        await after(20);
        const { worked, parts } = largestParts(await stop(child.pid as number), `${folder}/`);
        const took = (performance.now() - started) / 1_000;
        expect(parts[0]).toMatchObject({ what: 'burn', where: 'busy.mjs:1' });
        expect(parts[0]?.share).toBeGreaterThan(0.7);
        // It worked for 50 ms and waited for 50 ms, 20 times.
        expect(worked).toBeGreaterThan(0.4);
        expect(worked).toBeLessThan(took - 0.4);
      } finally {
        child.kill('SIGKILL');
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('what tokens.ts says', () => {
  const sizes = Array.from({ length: 20 }, (_, i) => 50_000 + i * 90);
  const off: tokens.Session = {
    sizes,
    tools: ['Read', 'mcp__onebrain__search'],
    definition: 0,
    intros: 0,
  };
  const start = `Another agent's note comes in a <onebrain-message> block${'.'.repeat(130)}`;
  const intro = { parts: [start, 'One Brain: you are k7f2.'], address: 'k7f2' };
  const text = intro.parts.join('');
  const DEFINITION = 700;
  // The first prompt's introduction comes later than its size is taken, or not: it does not count.
  const grown = (by: number) =>
    sizes.map((size, i) => size + (i === 0 ? DEFINITION : DEFINITION + text.length + by));
  const on: tokens.Session = {
    sizes: grown(88),
    tools: ['Read', 'mcp__onebrain__message', 'mcp__onebrain__search'],
    definition: DEFINITION,
    intros: 1,
  };
  const longer = { ...intro, parts: [...intro.parts, 'x'.repeat(800)] };
  it.each<
    [string, Partial<tokens.Session>, Partial<tokens.Session>, string | RegExp, typeof intro?]
  >([
    ['the same difference 19 times', {}, {}, 'pass'],
    [
      '1 character more in prompt 12',
      { sizes: on.sizes.map((size, i) => size + (i === 11 ? 1 : 0)) },
      {},
      /^fail: prompt 12 costs \d+ characters more/,
    ],
    [
      'a session that ended early',
      { sizes: on.sizes.slice(0, 19) },
      {},
      /^fail: 19 and 20 prompts/,
    ],
    ['the introduction twice', { intros: 2 }, {}, /^fail: the introduction is there 2 times/],
    ['no introduction', { intros: 0 }, {}, /^fail: the introduction is there 0 times/],
    ['no tool', { tools: off.tools }, {}, /^fail: the tool message is there 0 times/],
    ['the tool with messages off', {}, { tools: on.tools }, /^fail: with messages off/],
    ['the introduction with messages off', {}, { intros: 1 }, /^fail: with messages off/],
    ['100 characters around the two parts', { sizes: grown(100) }, {}, 'pass'],
    ['101 around them', { sizes: grown(101) }, {}, /^fail: beside .* has 101 characters more/],
    // DEV-33776: each of these said pass.
    ['800 more in the instructions', { sizes: grown(846) }, {}, /^fail: beside .* has 846 char/],
    [
      'a second tool',
      { sizes: grown(846), tools: [...on.tools, 'mcp__onebrain__extra'] },
      {},
      'fail: more tools with messages on: mcp__onebrain__extra',
    ],
    [
      'a tool less',
      { tools: on.tools.slice(1) },
      {},
      /^fail: 1 other tools with messages on, and 2/,
    ],
    [
      '800 more in the introduction',
      { sizes: grown(846) },
      {},
      `fail: the introduction has ${text.length + 800} characters, and 150 tokens are about 600`,
      longer,
    ],
    ['an introduction that is cut', { sizes: grown(-20) }, {}, /^fail: beside .* has -20 char/],
  ])('of %s', (_, changeOn, changeOff, verdict, said = intro) => {
    expect(tokens.judge({ ...on, ...changeOn }, { ...off, ...changeOff }, said)).toMatch(verdict);
  });

  // The script needs a real `claude`, so CI never saw the start words grow past it (DEV-38727).
  it('has room for the introduction as it ships', () => {
    const intro = `${startWords(null)} ${addressWords('k7f2')}`;
    expect(intro.length).toBeLessThanOrEqual(tokens.INTRO_MOST * 4);
  });

  it('by the last request of each prompt, and the words the server itself sends', () => {
    const said = `PostToolUse:Read hook additional context: ${intro.parts[1]}`;
    const messages = [{ content: `SessionStart hook additional context: ${start}` }];
    const message = { name: 'mcp__onebrain__message', description: 'Message another AI agent' };
    const tools = [{ name: 'Read' }, message];
    const first = { system: 's', messages: [] };
    const last = { ...first, tools, messages };
    expect(tokens.inSession([first, last], intro)).toEqual({
      sizes: [
        JSON.stringify(['s', null, []]).length,
        JSON.stringify(['s', tools, messages]).length,
      ],
      tools: ['Read', 'mcp__onebrain__message'],
      definition: JSON.stringify(message).length + 1,
      intros: 1,
    });
    // The address is not taken for the words. A second introduction counts, whatever its address is,
    // and nothing where no agent was registered.
    const whole = { ...last, messages: [...messages, { content: said }] };
    expect(tokens.inSession([whole], intro).intros).toBe(1);
    const second = `${start} ${intro.parts[1]?.replace('k7f2', 'p3d9')}`;
    const twice = { ...whole, messages: [...whole.messages, { content: second }] };
    expect(tokens.inSession([twice], intro).intros).toBe(2);
    expect(tokens.inSession([twice], null).intros).toBe(0);
  });
});

describe('a wrong call', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['latency', latency.main, ['--to']],
    ['latency', latency.main, []],
    ['latency', latency.main, ['--to', 'local', '--fast']],
    ['latency', latency.main, ['--to', 'local', '--count', 'ten']],
    ['latency', latency.main, ['--to', 'local', '--count', '0']],
    ['latency', latency.main, ['--to', '-oProxyCommand=true']],
    ['load', load.main, ['--line', '20']],
    ['load', load.main, ['--lines', '1e3']],
    ['load', load.main, ['--lines', '1']],
    ['load', load.main, ['--database', 'mine']],
    ['load', load.main, ['20']],
    ['load', load.main, ['--full', '--only', '60']],
    ['load', load.main, ['--only', 'short']],
    ['tokens', tokens.main, ['--prompts', '2']],
    ['tokens', tokens.main, ['--prompts', 'all']],
    ['tokens', tokens.main, ['--model', 'haiku']],
  ] as const)('of %s.ts answers 2 and the usage: %#', async (name, main, argv) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main([...argv])).toBe(2);
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(`Usage: node scripts/messages/${name}.ts`),
    );
  });

  it.each([[['--full']], [['--only', '60']]])(
    'of load.ts %j on another Postgres: 2',
    async (whole) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await load.main([...whole, '--database', 'given'])).toBe(2);
      expect(error).toHaveBeenCalledWith(
        expect.stringMatching(/^--full and --only are for a Postg/),
      );
    },
  );
});

it('a test stack takes its folders away, so tokens.ts does too', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'onebrain-stack-'));
  vi.stubEnv('TMPDIR', folder);
  try {
    const stack = await startStack();
    expect(readdirSync(folder)).toHaveLength(3);
    await stack.stop();
    expect(readdirSync(folder)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }
}, 120_000);

/** Runs a script's main and answers what it printed. `also` sees each line as it comes. */
async function runOf(main: () => Promise<number>, also?: (line: string, run: Run) => void) {
  const run: Run = { log: [], error: [], databases: [] };
  if (also) run.also = (line) => also(line, run);
  const code = await runs.run(run, main);
  return { ...run, code, output: run.log.join('\n') };
}

/** A run that found nothing broken: `isFast` says whether enough messages came within a second. */
function expectVerdict(
  { code, output }: { code: number; output: string },
  isFast: boolean,
  slow: string,
) {
  expect([code, output.split('\n').at(-1)], output).toEqual(
    isFast ? [0, 'pass'] : [1, `fail: ${slow}`],
  );
}

/**
 * The API behind an address of its own. `came` answers the ids of the messages that went down its lines, and
 * `beforeSend` is waited for before the call that sends message `n` goes on.
 */
async function inFrontOf(url: string, beforeSend?: (n: number) => Promise<unknown> | undefined) {
  let sends = 0;
  const heard: string[][] = [];
  const server = createServer(async (request, response) => {
    const body = await textOf(request);
    // Each line also asks once who else is at work (othersAtWork in line.ts), with `at_work` and no
    // `find`: that sends nothing.
    const isSend = /"method":"tools\/call"/.test(body) && !/"at_work":/.test(body);
    if (isSend) await beforeSend?.(++sends);
    const { method, headers, url: path = '/' } = request;
    const { hostname, port } = new URL(url);
    const onward = httpRequest({ hostname, port, path, method, headers }, (answer) => {
      if (path.split('?')[0]?.endsWith('/agent-messages/line')) {
        const parts: string[] = [];
        heard.push(parts);
        answer.on('data', (part) => parts.push(String(part)));
      }
      answer.pipe(response.writeHead(answer.statusCode as number, answer.headers));
    });
    onward.on('error', () => response.destroy()).end(body);
    response.on('close', () => onward.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    came: () => heard.flatMap((parts) => parts.join('').match(/(?<=^id: ).+$/gm) ?? []),
    stop: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

// The runs take half a minute each and need nothing of one another.
describe.concurrent('a short run', () => {
  const isRunning = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  beforeAll(() => {
    for (const to of ['log', 'error'] as const) {
      const print = console[to].bind(console);
      vi.spyOn(console, to).mockImplementation((...said: unknown[]) => {
        const run = runs.getStore();
        if (!run) return print(...said);
        run[to].push(String(said[0]));
        if (to === 'log') run.also?.(String(said[0]));
      });
    }
  });

  describe('latency.ts on this machine', () => {
    let stack: Stack;
    let home: string;
    const args = [
      '--to',
      'local',
      '--command',
      `${process.execPath} ${repoRoot}apps/cli/src/index.ts`,
    ];
    const turn = async (agentMessages: boolean) => {
      const admin = rest(stack, await stack.token('admin@test'));
      expect((await admin.patch('/v1/workspaces/kenso', { agentMessages })).status).toBe(200);
    };
    /** Ten messages, and the ids of those that came down a line. */
    const run = async (beforeSend?: Parameters<typeof inFrontOf>[1]) => {
      const front = await inFrontOf(stack.url, beforeSend);
      vi.stubEnv('ONEBRAIN_URL', front.url);
      try {
        const ran = await runOf(() => latency.main([...args, '--count', '10']));
        return { ...ran, came: front.came() };
      } finally {
        vi.stubEnv('ONEBRAIN_URL', stack.url);
        await front.stop();
      }
    };
    const folders = () => {
      try {
        return readdirSync(join(home, '.config/onebrain/mail/claude-code'));
      } catch {
        return [];
      }
    };

    beforeAll(async () => {
      stack = await startStack();
      await stack.bootstrap('Kenso', 'admin@test', 'kenso');
      const admin = rest(stack, await stack.token('admin@test'));
      const agent = await admin.post('agents', { name: 'laptop', owner: 'admin@test' });
      const { key } = (await admin.post(`agents/${agent.body.id}/keys`, {})).body;
      home = mkdtempSync(join(tmpdir(), 'onebrain-latency-'));
      claudeCode.installMessageHooks?.(home, process.execPath, 'cli'); // as onebrain connect does
      vi.stubEnv('HOME', home);
      vi.stubEnv('CLAUDE_CONFIG_DIR', undefined); // of the agent that runs this
      vi.stubEnv('ONEBRAIN_URL', stack.url);
      vi.stubEnv('ONEBRAIN_API_KEY', key);
    }, 300_000);
    afterAll(async () => {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
      await stack?.stop();
    });

    // One after the other: both are about the one setting of the workspace.
    it('sends ten messages and leaves nothing', {
      concurrent: false,
      timeout: 120_000,
    }, async () => {
      await turn(true);
      const { code, output, came } = await run();
      expect(output).toContain('Lost: 0. Refused: 0. Not sent: 0. Not confirmed: 0\n');
      // How many of the ten are fast enough is up to the machine. What the script makes of them is not.
      const fast = Number(/Within 1000 ms: (\d+) of 10 \(needs 95%\)/.exec(output)?.[1]);
      const [, half, last] = / (\d+) ms \| \d+ ms \| (\d+) ms \|/.exec(output) ?? [];
      // A time is rounded, so 1000 can be either.
      if (half !== '1000') expect(Number(half) < 1_000, output).toBe(fast >= 5);
      if (last !== '1000') expect(Number(last) < 1_000, output).toBe(fast === 10);
      expectVerdict({ code, output }, fast === 10, `only ${fast} of 10 arrived within 1000 ms`);
      expect(folders()).toEqual([]);
      const sessions = await stack.adminSql`select client_session, state from agent_sessions`;
      expect(sessions.map(({ state }) => state)).toEqual(['ended', 'ended']);
      for (const { client_session } of sessions) expect(client_session).toMatch(/^latency-/);
      const messages = await stack.adminSql`
        select state, count(*)::int as n from agent_messages group by state`;
      expect(messages).toEqual([{ state: 'delivered', n: 10 }]);
      expect([came.length, new Set(came).size]).toEqual([10, 10]); // each once
    });

    it('says why the server took no more, when messages go off in the middle', {
      concurrent: false,
      timeout: 120_000,
    }, async () => {
      await turn(true);
      const { code, output } = await run((n) => (n === 4 ? turn(false) : undefined));
      expect(code, output).toBe(1);
      expect(output).toContain(
        'Lost: 0. Refused: 7 (Agent messages are off). Not sent: 0. Not confirmed: 0\n',
      );
      expect(output).toMatch(
        /\nfail: only [0-3] of 10 arrived within 1000 ms, and the server refused 7$/,
      );
      expect(folders()).toEqual([]);
    });

    it('says so when messages are off', { concurrent: false, timeout: 120_000 }, async () => {
      await turn(false);
      const { code, error } = await runOf(() => latency.main([...args, '--count', '10']));
      expect(code).toBe(2);
      expect(error).toEqual([
        'Messages are off in this workspace, or this box needs onebrain connect again, with a newer onebrain if it is old',
      ]);
      expect(folders()).toEqual([]);
    });
  });

  describe('load.ts, a short run', () => {
    const args = ['--database', 'given', '--lines', '20', '--rate', '10', '--seconds', '5'];
    const small = [...args, '--searches', '2', '--memories', '20'];
    const pidsIn = (text: string) =>
      (/processes (\d+) and (\d+)/.exec(text) ?? []).slice(1).map(Number);
    /** Nothing of the run is left: its processes and its database. */
    const expectGone = async ({ databases, output }: { databases: string[]; output: string }) => {
      expect(pidsIn(output)).toHaveLength(2);
      expect(pidsIn(output).filter(isRunning)).toEqual([]);
      expect(databases).toHaveLength(1);
      const server = createDb(testServerUrl(), { max: 1 });
      const name = databases[0] as string;
      const left = await server.$client`select 1 from pg_database where datname = ${name}`;
      await closeDb(server);
      expect(left).toHaveLength(0);
    };

    it('has every message there, and says whether they came fast enough', async () => {
      const run = await runOf(() => load.main(small));
      const late = Number(
        /^Messages: 50 sent, 0 refused, 0 lost, (\d+) later than 1000 ms, 0 came wrong, 0 came twice, 0 never confirmed$/m.exec(
          run.output,
        )?.[1],
      );
      // How many are late is up to the machine. What the script makes of them is not.
      const slow = `only ${50 - late} of 50 messages arrived within 1000 ms`;
      expectVerdict(run, late <= 2, slow);
      // The last question can come too late for an answer.
      expect(run.output).toMatch(/^Of them 5 questions and [1-5] answers$/m);
      expect(run.output).toMatch(/ 20 of 57 questions find theirs: only those are asked/);
      expect(run.output).toContain('Refused: nothing. Lines that ended: 0');
      await expectGone(run);
    }, 180_000);

    it('answers 1 when the API goes away with messages under way, and cleans up', async () => {
      const killLater = (line: string, { log }: Run) => {
        if (!line.includes('Messages and searches')) return;
        const [api] = pidsIn(log.join('\n')) as [number];
        setTimeout(() => process.kill(api, 'SIGKILL'), 2_000);
      };
      const run = await runOf(() => load.main(small), killLater);
      expect(run.code, run.output).toBe(1);
      expect(run.output).toMatch(/\nfail: \d+ of 50 messages were lost$/);
      await expectGone(run);
    }, 180_000);
  });

  it('load.ts counts what the API does alone, whatever the worker and another run do', async (t) => {
    const [database, other] = [await createTestDatabase(), await createTestDatabase()];
    const postgres = createRequire(join(repoRoot, 'packages/db/package.json')).resolve('postgres');
    // As the worker does each minute: nine statements to a commit.
    const tidies = `
      import postgres from ${JSON.stringify(postgres)};
      const sql = postgres(process.env.F_URL, { max: 1 });
      for (;;) {
        await sql.begin(async (tx) => { for (let i = 0; i < 9; i += 1) await tx\`select 1 from pg_class limit 1\`; });
        console.log('.');
      }`;
    const worker = spawn(process.execPath, ['--input-type=module', '-e', tidies], {
      env: { PATH: process.env.PATH, F_URL: database.workerUrl },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      const admin = database.connect('admin').$client;
      const others = other.connect('admin').$client;
      for (const sql of [admin, others])
        await sql`create extension if not exists pg_stat_statements`;
      const app = database.connect('app').$client;
      // Of a table: with nothing else to report, a connection keeps its commits to itself.
      const ask = () => app`select 1 from pg_class limit 1`;
      await ask(); // the first one also asks for the types
      await once(worker.stdout, 'data');
      const goOn = await load.holdStill(admin, worker.pid as number);
      const before = await load.counted(admin);
      if (!before) return t.skip('nobody counts on this Postgres');
      await load.countAnew(others);
      for (let i = 0; i < 100; i += 1) await ask();
      const after = (await load.counted(admin)) as typeof before;
      expect(after.statements - before.statements).toBe(100);
      // And autovacuum's, which comes to a new database once.
      expect(after.commits - before.commits).toBeGreaterThanOrEqual(100);
      expect(after.commits - before.commits).toBeLessThanOrEqual(150);
      goOn();
      await once(worker.stdout, 'data');
    } finally {
      worker.kill('SIGKILL');
      await Promise.all([database.drop(), other.drop()]);
    }
  }, 120_000);

  it('load.ts counts once no connection holds a commit back', async () => {
    const database = await createTestDatabase();
    try {
      const sql = database.connect('admin').$client;
      // Autovacuum commits up to twice for each table, and comes to a new database within a minute.
      const commits = async () => {
        const [row] = await sql`
          select xact_commit::int - 2 * (select sum(autovacuum_count + autoanalyze_count)::int
                                           from pg_stat_all_tables) as n
            from pg_stat_database where datname = current_database()`;
        return row?.n as number;
      };
      await Promise.all(Array.from({ length: 200 }, () => sql`select 1`));
      await load.settled();
      const before = await commits();
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      // The two looks themselves, and what Postgres does on its own.
      expect((await commits()) - before).toBeLessThanOrEqual(5);
    } finally {
      await database.drop();
    }
  }, 120_000);

  const hasClaude = (() => {
    try {
      execFileSync('claude', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  describe.skipIf(!hasClaude)('tokens.ts with the real Claude Code', () => {
    it('answers 0 for three prompts', async () => {
      const { code, output } = await runOf(() => tokens.main(['--prompts', '3']));
      expect(code, output).toBe(0);
      expect(output).toMatch(/Prompts 2 to 3 cost more: \d+ characters\n/);
    }, 180_000);
  });
});
