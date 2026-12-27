// The sub-agents of a session (DEV-33727) when the session's folder gets another name (DEV-33730):
// with /clear, a resume or a fork, in one terminal and in two. A terminal is the process that Claude
// Code is there: this one's parent for the line in this process, and this process for a real
// `onebrain mcp` that it starts. The hooks are the real ones.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addressWords } from '../src/messages/hooks.ts';
import { keepLine, type Line } from '../src/messages/line.ts';
import { heldBy, type Mail, mailDir, peekMail, readCard, takeMail } from '../src/messages/mail.ts';
import { moved, pointerOf } from '../src/messages/moved.ts';
import { subAgents } from '../src/messages/sub-agents.ts';
import { NO_ANSWER } from '../src/messages/wake.ts';
import {
  answerOf,
  askedOf,
  end,
  goOnAs,
  introOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  startHook,
  startMcp,
} from './messages-server.ts';

const SESSIONS = 'PUT agent-sessions';
/** The Claude Code of each terminal. */
const A = { pid: process.ppid };
const B = { pid: process.pid };

let server: MessagesServer;
let home: string;
let root: string;
const open: { stop: AbortController; line: Line }[] = [];
const children: ChildProcess[] = [];

beforeEach(async () => {
  server = await messagesServer();
  ({ home } = messagesHome());
  root = dirname(mailDir(home, 'claude-code', 'x') as string);
  for (const [session, address] of Object.entries({ 's-1': 'k7f2', 's-2': 'c2c2', 's-3': 'm3qa' }))
    server.name(session, address);
});
afterEach(async () => {
  for (const { stop, line } of open.splice(0)) {
    stop.abort();
    await line.done;
  }
  for (const child of children.splice(0)) await end(child);
  await server.stop();
});

/** Until it is so. There is time for a real process on a busy machine. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });
const at = (session: string) => join(root, session);
const folders = () => readdirSync(root).filter((name) => !name.startsWith('.'));
const agents = (session: string) => readCard(at(session))?.agents;
const shows = (session: string, agent = '') => peekMail(at(session), agent).map(({ show }) => show);
const holds = (session: string) => heldBy(at(session));

/** The line of terminal A, in this process. */
function startA(session = 's-1', look = 100) {
  const stop = new AbortController();
  const line = keepLine({
    env: { ...server.env(home), CLAUDE_CODE_SESSION_ID: session },
    home,
    cwd: home,
    signal: stop.signal,
    warn: () => {},
    waits: { first: 30, spread: 0, longest: 120, look },
  });
  open.push({ stop, line });
  return line;
}
/** The `onebrain mcp` of terminal B, once the hooks know which folder it uses. */
async function startB(session: string) {
  const child = await startMcp(server, home, session);
  children.push(child);
  await soon(() => expect(existsSync(pointerOf(home, B.pid) as string)).toBe(true));
  return child;
}

/** What Claude Code says of a sub-agent to its hooks. Its title is there, but for `late`. */
function of(agent: string, late = false) {
  const transcripts = mkdtempSync(join(tmpdir(), 'onebrain-transcripts-'));
  const folder = join(transcripts, 's-1/subagents');
  const title = () => {
    mkdirSync(folder, { recursive: true });
    const meta = JSON.stringify({ description: `The work of ${agent}` });
    writeFileSync(join(folder, `agent-${agent}.meta.json`), meta);
  };
  if (!late) title();
  return { input: { transcript_path: join(transcripts, 's-1.jsonl') }, title };
}
/** Starts one in a terminal. */
async function begin(agent: string, claude = A, session = 's-1', { input } = of(agent)) {
  await startHook(home, 'SubagentStart', { claude, session, agent, input }).ended;
}
/** And waits until it has its address. */
async function started(agent: string, claude = A, session = 's-1') {
  await begin(agent, claude, session);
  await soon(() => expect(agents(session)).toHaveProperty([agent]));
}
/** Its end. In the background, it waits for the answer to its question. */
const finish = (agent: string, claude = A, session = 's-1') =>
  startHook(home, 'SubagentStop', { claude, session, agent, tasks: [{ id: agent }] });
/** What it reads after a tool call. */
const read = (session: string, agent: string) =>
  takeMail(at(session), agent).map(({ show }) => show);

/** What the server heard of sub-agents: the id of the session, of the sub-agent, and its state. */
const told = () =>
  server
    .bodies(SESSIONS)
    .filter((body) => 'agent' in body)
    .map(({ session, agent, state }) => `${session} ${agent} ${state}`);
const mine = (to: string, agent: string, text: string, more: Partial<Mail> = {}) =>
  mailOf(text, { to, agent, ...more });

describe.skipIf(process.platform === 'win32')('a sub-agent that runs through a /clear', () => {
  it('keeps its address, and gets what waited for it and what comes', async () => {
    startA();
    await server.open();
    await started('a-1');
    const before = mine('k7f2.1', 'a-1', 'Before');
    server.send(before);
    await soon(() => expect(shows('s-1', 'a-1')).toHaveLength(2));
    await goOnAs(home, 's-1', 's-2');
    const after = mine('k7f2.1', 'a-1', 'After');
    server.send(after);
    await soon(() =>
      expect(shows('s-2', 'a-1')).toEqual([addressWords('k7f2.1'), before.show, after.show]),
    );
    // Its own tool call finds them, in the session of now.
    const { stdout } = await startHook(home, 'PostToolUse', {
      claude: A,
      session: 's-2',
      agent: 'a-1',
      input: { tool_name: 'Bash' },
    }).ended;
    expect(stdout).toContain('After');
    await finish('a-1', A, 's-2').ended;
    await soon(() => expect(told()).toEqual(['s-1 a-1 working', 's-1 a-1 ended']));
    // The card is written once the server has answered.
    await soon(() => expect([folders(), agents('s-2')]).toEqual([['s-2'], {}]));
  });

  it('that comes while its title is looked for: it is told of once, with its title', async () => {
    startA('s-1', 60_000);
    await server.open();
    const late = of('a-1', true);
    await begin('a-1', A, 's-1', late);
    // What the hook does, without the start of its process: a title is looked for one second long.
    const cleared = { event: 'SessionStart', dir: at('s-2'), input: { source: 'clear' } };
    moved(cleared, home, String(A.pid));
    late.title();
    await soon(() => expect(agents('s-2')).toEqual({ 'a-1': 'k7f2.1' }));
    const bodies = server.bodies(SESSIONS).filter((body) => 'agent' in body);
    expect(bodies).toMatchObject([{ session: 's-1', task: 'The work of a-1', state: 'working' }]);
    expect(folders()).toEqual(['s-2']);
  });

  it.each(['working', 'ended'])(
    'that comes while the server hears that it is %s: it hears that once',
    async (state) => {
      startA('s-1', 60_000);
      await server.open();
      let cleared = false;
      server.onRegistered(async (body) => {
        if (!body.agent || body.state !== state || cleared) return;
        cleared = true;
        await goOnAs(home, 's-1', 's-2');
      });
      await begin('a-1');
      await soon(() => expect(agents(state === 'ended' ? 's-1' : 's-2')).toHaveProperty(['a-1']));
      const session = state === 'ended' ? 's-1' : 's-2';
      expect(read(session, 'a-1')).toEqual([addressWords('k7f2.1')]);
      await finish('a-1', A, session).ended;
      await soon(() => expect(agents('s-2')).toEqual({}));
      await new Promise((resolve) => setTimeout(resolve, 200)); // for another look
      expect(told()).toEqual(['s-1 a-1 working', 's-1 a-1 ended']);
      // The old folder did not come back, and no file of it is left but that it was introduced.
      expect(folders()).toEqual(['s-2']);
      expect(readdirSync(at('s-2')).filter((name) => name.endsWith('-a-1'))).toEqual(['intro-a-1']);
    },
  );

  it('waits for the answer to its question also when its hook looks only after the /clear', async () => {
    const line = startA();
    await server.open();
    await started('a-1');
    read('s-1', 'a-1');
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    await goOnAs(home, 's-1', 's-2');
    vi.stubEnv('CLAUDE_PID', String(A.pid));
    try {
      const input = { agent_id: 'a-1', background_tasks: [{ id: 'a-1' }] };
      const answer = await subAgents({ event: 'SubagentStop', dir: at('s-1'), input }, 300);
      expect(JSON.parse(answer?.stdout ?? '{}')).toEqual({ decision: 'block', reason: NO_ANSWER });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(agents('s-2')).toEqual({ 'a-1': 'k7f2.1' });
  });

  it('goes on waiting for the answer to its question', async () => {
    const line = startA();
    await server.open();
    await started('a-1');
    read('s-1', 'a-1');
    line.asked('4hzk', 'p3xq', 'k7f2.1');
    const waits = finish('a-1');
    await new Promise((resolve) => setTimeout(resolve, 600)); // it has looked
    await goOnAs(home, 's-1', 's-2');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(waits.isOver()).toBe(false);
    const answer = { ...answerOf('4hzk', '9090'), to: 'k7f2.1', agent: 'a-1' };
    server.send(answer);
    expect(JSON.parse((await waits.ended).stdout)).toEqual({
      decision: 'block',
      reason: answer.show,
    });
    await finish('a-1', A, 's-2').ended;
    await soon(() => expect(told().at(-1)).toBe('s-1 a-1 ended'));
    expect(askedOf(at('s-2'), 'a-1')).toEqual([]);
  });
});

// The folder goes with one of the two, or stays. Each sub-agent runs in the terminal it was started
// in, so it is an agent of the session that is there.
describe.skipIf(process.platform === 'win32')(
  'one session in two terminals, a sub-agent in each',
  () => {
    it.each(['the one that keeps the line', 'the other one'])(
      'and /clear in %s: each gets its messages where its hooks look',
      async (which) => {
        startA();
        await server.open();
        await startB('s-1');
        expect(holds('s-1')).toBe(process.pid);
        await started('a-1', A);
        await started('b-1', B);
        expect(agents('s-1')).toEqual({ 'a-1': 'k7f2.1', 'b-1': 'k7f2.2' });
        const unread = [
          mine('k7f2.1', 'a-1', 'Unread of a-1'),
          mine('k7f2.2', 'b-1', 'Unread of b-1'),
        ];
        for (const mail of unread) server.send(mail);
        await soon(() => expect([shows('s-1', 'a-1'), shows('s-1', 'b-1')].flat()).toHaveLength(4));

        const isHolder = which === 'the one that keeps the line';
        await goOnAs(home, 's-1', 's-2', 'clear', isHolder ? A : B);
        // Where each is now, and its address. The one in the terminal that keeps k7f2 keeps its own.
        const [a, b] = isHolder
          ? (['s-2', 's-1'] as const) // B is told n3w3: its old id has the address that A took along
          : (['s-1', 's-2'] as const);
        const own = isHolder ? 'n3w3.1' : 'c2c2.1';
        await soon(() =>
          expect([agents(a), agents(b)]).toEqual([{ 'a-1': 'k7f2.1' }, { 'b-1': own }]),
        );
        const [one, two] = [mine('k7f2.1', 'a-1', 'For a-1'), mine(own, 'b-1', 'For b-1')];
        for (const mail of [one, two]) server.send(mail);
        await soon(() => {
          expect(shows(a, 'a-1')).toEqual([addressWords('k7f2.1'), unread[0]?.show, one.show]);
          // It is told its new address, and has lost nothing.
          expect(shows(b, 'b-1')).toEqual([introOf(own), unread[1]?.show, two.show]);
        });
        // Neither session got what was for a sub-agent, and the old address has ended.
        expect([shows(a), shows(b)].flat().filter((show) => /[ab]-1/.test(show))).toEqual([]);
        await soon(() => expect(told()).toContain('s-1 b-1 ended'));
        expect(told()).not.toContain('s-1 a-1 ended');
        // Each ends in its own terminal, and the server hears it.
        for (const [agent, session, claude] of [
          ['a-1', a, A],
          ['b-1', b, B],
        ] as const) {
          read(session, agent);
          await finish(agent, claude, session).ended;
          await soon(() => expect(agents(session)).toEqual({}));
        }
        expect(told().filter((one) => one.endsWith(' ended'))).toHaveLength(3);
      },
    );

    it('and the end of a turn in one of them, or of its Claude Code, ends its own alone', async () => {
      startA();
      await server.open();
      await startB('s-1');
      await started('a-1', A);
      await started('b-1', B);
      await started('b-2', B);
      const ended = () => told().filter((one) => one.endsWith(' ended'));
      const running = () => Object.keys(agents('s-1') ?? {}).sort();
      /** The end of a turn, a while after they started. What runs in the background is listed. */
      const stop = async (claude: typeof A, ...tasks: string[]) => {
        const before = new Date(Date.now() - 5_000);
        for (const name of readdirSync(at('s-1')).filter((one) => one.startsWith('sub-')))
          utimesSync(join(at('s-1'), name), before, before);
        const list = tasks.map((id) => ({ id, type: 'subagent', status: 'running' }));
        await startHook(home, 'Stop', { claude, tasks: list }).ended;
      };
      const quiet = () => new Promise((resolve) => setTimeout(resolve, 400));

      // Nothing is in the background of A: that says nothing of B's.
      await stop(A);
      await soon(() => expect(running()).toEqual(['b-1', 'b-2']));
      // Nor does a list of A, with something else in it. One of B says which of B's are gone.
      await stop(A, 'x-1');
      await quiet();
      expect(running()).toEqual(['b-1', 'b-2']);
      await stop(B, 'b-2');
      await soon(() => expect(running()).toEqual(['b-2']));
      expect(ended()).toEqual(['s-1 a-1 ended', 's-1 b-1 ended']);

      // A third window, whose Claude Code is killed: no hook says it, and its sub-agent is gone too.
      const C = spawn('sleep', ['60']);
      children.push(C);
      await started('c-1', C as typeof A);
      await stop(A);
      await quiet();
      expect(running()).toEqual(['b-2', 'c-1']);
      C.kill('SIGKILL');
      await soon(() => expect(running()).toEqual(['b-2']));
      expect(ended().at(-1)).toBe('s-1 c-1 ended');
    });

    it('and it sends and asks with the address it has after a /clear in the other one', async () => {
      await startB('s-1');
      await server.open();
      const line = startA();
      await soon(() => expect(line.address()).toBe('k7f2'));
      await started('a-1', A);
      await goOnAs(home, 's-1', 's-2', 'clear', A);
      // At once, before anybody looked: which agent this Claude Code is changes while it waits.
      await startHook(home, 'PreToolUse', {
        claude: A,
        session: 's-2',
        agent: 'a-1',
        input: { tool_name: 'mcp__onebrain__message', tool_input: {}, tool_use_id: 'toolu_1' },
      }).ended;
      expect(await line.sender('toolu_1')).toBe('c2c2.1');
      line.asked('4hzk', 'p3xq', 'c2c2.1');
      expect(askedOf(at('s-2'), 'a-1')).toEqual(['4hzk p3xq']);
      expect(askedOf(at('s-2'))).toEqual([]);
      expect(await line.sender('toolu_2')).toBe('c2c2');
    });

    // The system gives a process id out again: that one belongs to a Claude Code that was killed.
    it('and one that a Claude Code with this process id left long ago is not taken for its own', async () => {
      mkdirSync(at('s-9'), { recursive: true });
      const left = join(at('s-9'), 'sub-z-1');
      writeFileSync(left, JSON.stringify({ claude_pid: String(A.pid), agent_id: 'z-1' }));
      utimesSync(left, new Date(0), new Date(0));
      startA();
      await server.open();
      await started('a-1', A);
      expect(agents('s-1')).toEqual({ 'a-1': 'k7f2.1' });
      expect(existsSync(left)).toBe(true);
    });

    it('and a /resume of a session that is open in the other one: it goes along', async () => {
      startA();
      await server.open();
      await startB('s-3');
      await soon(() => expect(server.lines()).toEqual(['k7f2', 'm3qa']));
      await started('a-1', A);
      await goOnAs(home, 's-1', 's-3', 'resume', A);
      await soon(() => expect(agents('s-3')).toEqual({ 'a-1': 'm3qa.1' }));
      const mail = mine('m3qa.1', 'a-1', 'There');
      server.send(mail);
      await soon(() => expect(shows('s-3', 'a-1')).toEqual([introOf('m3qa.1'), mail.show]));
    });
  },
);
