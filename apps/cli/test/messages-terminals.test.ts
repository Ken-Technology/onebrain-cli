// DEV-33730: which session is which agent when more than one terminal is involved, or when a /clear
// comes before there is an address. A terminal is the process that Claude Code is there: this one's
// parent for a line in this process, and this process for a real `onebrain mcp` that it starts.
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLine, type Line } from '../src/messages/line.ts';
import { heldBy, mailDir, nameOf, peekMail, readCard, takeMail } from '../src/messages/mail.ts';
import { pointerOf } from '../src/messages/moved.ts';
import {
  end,
  goOnAs,
  introOf,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  startMcp,
} from './messages-server.ts';

const SESSIONS = 'PUT agent-sessions';
/** The Claude Code of each terminal. */
const A = { pid: process.ppid };
const B = { pid: process.pid };

let server: MessagesServer;
let home: string;
const open: { stop: AbortController; line: Line }[] = [];
const children: ChildProcess[] = [];

beforeEach(async () => {
  server = await messagesServer();
  ({ home } = messagesHome());
  server.name('s-1', 'k7f2');
  for (const [session, address] of [
    ['s-2', 'c2c2'],
    ['s-3', 'm3qa'],
    ['s-4', 'f4f4'],
    ['s-9', 'y9y9'],
  ]) {
    server.name(session as string, address as string);
  }
});
afterEach(async () => {
  for (const { stop, line } of open.splice(0)) {
    stop.abort();
    await line.done;
  }
  for (const child of children.splice(0)) await end(child);
  await server.stop();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Until it is so. There is time for a real process on a busy machine. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 15_000 });

const root = () => dirname(mailDir(home, 'claude-code', 'x') as string);
const at = (session: string) => join(root(), session);
const address = (session: string) => readCard(at(session))?.address ?? null;
const shows = (session: string) => peekMail(at(session), '').map(({ show }) => show);
const folders = () => readdirSync(root()).filter((name) => !name.startsWith('.'));
/** The line of terminal A, in this process, for the id its Claude Code started with. */
function startA(session = 's-1', waits = {}, send: typeof fetch = fetch) {
  const stop = new AbortController();
  const warned: string[] = [];
  const line = keepLine({
    env: { ...server.env(home), CLAUDE_CODE_SESSION_ID: session },
    home,
    cwd: home,
    signal: stop.signal,
    warn: (code) => warned.push(code),
    fetch: send,
    waits: { first: 30, spread: 0, longest: 120, refused: 300, look: 100, ...waits },
  });
  open.push({ stop, line });
  return { line, warned };
}
/** The `onebrain mcp` of terminal B. */
async function startB(session: string) {
  const child = await startMcp(server, home, session);
  children.push(child);
  return child;
}
/** Each of these sessions has an address, its introduction is read, and a line is open for each. */
async function up(...sessions: string[]) {
  await soon(() => {
    for (const session of sessions) expect(address(session), session).not.toBeNull();
    const all = [...new Set(sessions.map(address))].sort();
    expect(server.lines()).toEqual(all);
  });
  for (const session of sessions) takeMail(at(session), '');
}
/** A message to each of these addresses is in the folder of its session, and nowhere else. */
async function gets(expected: Record<string, string>) {
  const all = Object.entries(expected);
  const mails = all.map(([session, to]) => mailOf(`For ${session}`, { to }));
  const others = () => folders().flatMap((name) => (name in expected ? [] : [[name, shows(name)]]));
  const before = others();
  for (const mail of mails) server.send(mail);
  await soon(() => {
    for (const [i, [session]] of all.entries()) expect(shows(session)).toEqual([mails[i]?.show]);
  });
  expect(others()).toEqual(before);
  for (const [session] of all) takeMail(at(session), '');
}
/** What the server heard last of the session it knows by this id. */
const told = (session: string) =>
  server
    .bodies(SESSIONS)
    .filter((body) => body.session === session)
    .at(-1)?.state;

describe.skipIf(process.platform === 'win32')('two terminals', () => {
  // The check's finding 1. After /branch Claude Code itself says to open the old one in a terminal.
  it('one goes on under a new id, the old one is opened: the first keeps the address', async () => {
    startA();
    await up('s-1');
    expect(await goOnAs(home, 's-1', 's-2', 'fork', A)).toBe(introOf('k7f2'));
    await startB('s-1');
    await up('s-1', 's-2');
    await gets({ 's-1': 'n3w3', 's-2': 'k7f2' });
    // The server never heard of a second one with the first one's id.
    expect(server.bodies(SESSIONS).filter(({ session }) => session === 's-1')).toHaveLength(1);
  });

  // Finding 2.
  it('a /resume and a /clear, and that session is opened: each finds its own again', async () => {
    startA();
    await up('s-1');
    await goOnAs(home, 's-1', 's-3', 'resume', A);
    await goOnAs(home, 's-3', 's-4', 'clear', A);
    const child = await startB('s-3');
    await up('s-3', 's-4');
    expect([address('s-4'), address('s-3')]).toEqual(['k7f2', 'm3qa']);
    await gets({ 's-4': 'k7f2', 's-3': 'm3qa' });
    // The `onebrain mcp` of A starts again, as after /mcp reconnect.
    const { stop, line } = open.splice(0)[0] as (typeof open)[number];
    stop.abort();
    await line.done;
    startA('s-4');
    await up('s-3', 's-4');
    await gets({ 's-4': 'k7f2', 's-3': 'm3qa' });
    expect(child.exitCode).toBeNull();
  });

  // Finding 3.
  it('a /resume of one that is open there: this one has ended, and says so', async () => {
    startA();
    await startB('s-3');
    await up('s-1', 's-3');
    const { line } = open[0] as (typeof open)[number];
    expect(line.address()).toBe('k7f2');
    server.send(mailOf('Not seen before it left'));
    await soon(() => expect(shows('s-1')).toHaveLength(1));
    await goOnAs(home, 's-1', 's-3', 'resume', A);
    expect(line.address()).not.toBe('k7f2'); // from the first call on
    await soon(() => expect(told('s-1')).toBe('ended'));
    await soon(() => expect(server.lines()).toEqual(['m3qa']));
    // It is a second window of that session now, which it sends as.
    await soon(() => expect(line.address()).toBe('m3qa'));
    expect(shows('s-1')).toHaveLength(1); // for when it is resumed
    await gets({ 's-3': 'm3qa' });

    // And with a /clear there it is an agent of its own, and is told its address.
    await goOnAs(home, 's-3', 's-4', 'clear', A);
    await soon(() => expect(shows('s-4')).toEqual([introOf('f4f4')]));
    await up('s-3', 's-4');
    await gets({ 's-3': 'm3qa', 's-4': 'f4f4' });
    expect([line.address(), told('s-3')]).toEqual(['f4f4', 'working']);
  });

  // The two terminals of one session, whichever of them keeps the line.
  it.each(['the one that keeps the line', 'the other one'])(
    'one session in both, and /clear in %s: two agents, and each is told its address',
    async (which) => {
      startA();
      await up('s-1');
      await startB('s-1');
      await soon(() => expect(existsSync(pointerOf(home, B.pid) as string)).toBe(true));
      expect(heldBy(at('s-1'))).toBe(process.pid);
      const first = which === 'the other one' ? B : A;
      const said = await goOnAs(home, 's-1', 's-2', 'clear', first);
      // The address goes with the one that keeps the line. The other one is told its own: with
      // /clear in the new session, and without it in the old one, whose address is gone.
      const other: Record<string, string> = first === A ? { 's-1': 'n3w3' } : { 's-2': 'c2c2' };
      expect(said).toBe(first === A ? introOf('k7f2') : null);
      for (const [session, own] of Object.entries(other)) {
        await soon(() => expect(shows(session)).toEqual([introOf(own)]));
      }
      await up('s-1', 's-2');
      await gets({ [first === A ? 's-2' : 's-1']: 'k7f2', ...other });
    },
  );

  it('one session in both, and /clear in both at once', async () => {
    startA();
    await up('s-1');
    await startB('s-1');
    await soon(() => expect(existsSync(pointerOf(home, B.pid) as string)).toBe(true));
    await Promise.all([
      goOnAs(home, 's-1', 's-2', 'clear', A),
      goOnAs(home, 's-1', 's-9', 'clear', B),
    ]);
    await up('s-2', 's-9');
    // Where B had taken the old session already, as A was gone from it, it goes on with that one's.
    const own = address('s-9') as string;
    expect(['y9y9', 'n3w3']).toContain(own);
    await gets({ 's-2': 'k7f2', 's-9': own });
    expect(folders()).toEqual(['s-2', 's-9']);
  });

  // `claude --resume` with the old and the new id at the same moment, once both are closed.
  it('both ids of one agent opened at once: never one address for both', async () => {
    mkdirSync(at('s-2'), { recursive: true });
    writeFileSync(join(at('s-2'), 'session'), 's-1\n');
    startA('s-2');
    await startB('s-1');
    await up('s-1', 's-2');
    const [one, two] = [address('s-1'), address('s-2')];
    expect(one).not.toBe(two);
    await gets({ 's-1': one as string, 's-2': two as string });
  });
});

// Finding 4.
describe.skipIf(process.platform === 'win32')('a /clear before there is an address', () => {
  /** What Claude Code itself says of its process: which session it is in. */
  const list = (session: string, claude = A) => {
    const file = join(home, '.claude/sessions', `${claude.pid}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ pid: claude.pid, sessionId: session }));
    return file;
  };

  it('while One Brain is down: the session of now gets its messages', async () => {
    mkdirSync(root(), { recursive: true }); // messages were on before
    server.refuse(503);
    startA();
    await soon(() => expect(existsSync(pointerOf(home, A.pid) as string)).toBe(true));
    expect(await goOnAs(home, 's-1', 's-2', 'clear', A)).toBeNull();
    server.refuse(null);
    await up('s-2');
    expect([folders(), address('s-2')]).toEqual([['s-2'], 'k7f2']);
    await gets({ 's-2': 'k7f2' });
  });

  it('and a prompt meanwhile: the hooks that write do not start the registration over', async () => {
    mkdirSync(root(), { recursive: true });
    const late = async (...[input, init]: Parameters<typeof fetch>) => {
      const answer = await fetch(input, init);
      if (String(input instanceof Request ? input.url : input).endsWith('/agent-sessions')) {
        for (const [i, word] of ['working', 'idle', 'working'].entries()) {
          writeFileSync(join(at('s-1'), 'state'), `${word}\n`);
          await new Promise((resolve) => setTimeout(resolve, 60 + i));
        }
      }
      return answer;
    };
    startA('s-1', {}, late as typeof fetch);
    await up('s-1');
    expect([server.count(SESSIONS), server.count('GET agent-messages/line')]).toEqual([1, 1]);
  });

  it('while messages are off: its line is over, and a /clear makes nothing', async () => {
    startA();
    await up('s-1');
    server.refuse(404, 'agent-sessions', 'Agent messages are off');
    writeFileSync(join(at('s-1'), 'state'), 'idle\n');
    await soon(() => expect([folders(), server.lines()]).toEqual([[], []]));
    const before = server.calls.length;
    await goOnAs(home, 's-1', 's-2', 'clear', A);
    server.refuse(null);
    await pause(300);
    expect([folders(), server.calls.length]).toEqual([[], before]);
  });

  it('on the day messages are switched on: it is found, and nothing was there before', async () => {
    await goOnAs(home, 's-1', 's-2', 'clear', A);
    list('s-2');
    expect(existsSync(dirname(root()))).toBe(false); // it pays nothing
    startA(); // once its client asked for the tools again
    await soon(() => expect(shows('s-2')).toEqual([introOf('c2c2')]));
    await up('s-2');
    await gets({ 's-2': 'c2c2' });
    expect(folders()).toEqual(['s-2']);
    // From now on the hook says it, whatever that list has.
    list('s-1');
    expect(await goOnAs(home, 's-2', 's-4', 'clear', A)).toBe(introOf('c2c2'));
    await gets({ 's-4': 'c2c2' });
  });

  it('on that day with a /clear just as the server gives the address', async () => {
    list('s-1');
    server.onRegistered(() => list('s-2'));
    startA();
    await up('s-2');
    // It was registered already, and goes along.
    await gets({ 's-2': 'k7f2' });
    expect([folders(), told('s-1')]).toEqual([['s-2'], 'working']);
  });

  it('takes no word from a list that an older Claude Code with this process id left', async () => {
    const file = list('s-9');
    utimesSync(file, new Date(0), new Date(0));
    startA();
    await up('s-1');
    expect(folders()).toEqual(['s-1']);
  });
});

// Finding 5: another name for the same server in the project's own settings.
it.skipIf(process.platform === 'win32')(
  'two onebrain mcp under one Claude Code: a /clear leaves one line, and nothing where nobody reads',
  async () => {
    const [first, second] = [await startB('s-1'), await startB('s-1')];
    await up('s-1');
    for (const [from, to] of [
      ['s-1', 's-2'],
      ['s-2', 's-4'],
    ] as const) {
      expect(await goOnAs(home, from, to, 'clear', B)).toBe(introOf('k7f2'));
      await gets({ [to]: 'k7f2' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect([folders(), server.lines()]).toEqual([[to], ['k7f2']]);
    }
    // The one that keeps the line goes: the other takes over, and says so to the hook.
    const holder = [first, second].find(({ pid }) => pid === heldBy(at('s-4')));
    await end(holder as ChildProcess, 'SIGINT');
    const other = holder === first ? second : first;
    await soon(() => expect(heldBy(at('s-4'))).toBe(other.pid));
    await soon(() => expect(server.lines()).toEqual(['k7f2']));
    expect(readFileSync(pointerOf(home, B.pid) as string, 'utf8')).toBe(
      `s-4 ${nameOf(other.pid as number)}\n`,
    );
    expect(await goOnAs(home, 's-4', 's-9', 'clear', B)).toBe(introOf('k7f2'));
    await gets({ 's-9': 'k7f2' });
    rmSync(root(), { recursive: true, force: true });
  },
);
