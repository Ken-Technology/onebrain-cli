// DEV-33728: how `onebrain mcp` finds the sessions of Codex, Cursor and Gemini CLI that are its own:
// by the folders whose `owner` names the process that started it. The folders are written by hand
// here, as client-hooks.test.ts has the hooks leave them. One Brain is a small HTTP server.
import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OtherClient } from '../src/messages/client-hooks.ts';
import { heldBy, mailDir, peekMail, readCard, takeHold, writeCard } from '../src/messages/mail.ts';
import { carry, pointerOf, writePointer } from '../src/messages/moved.ts';
import { keepSessions } from '../src/messages/own-sessions.ts';
import {
  askedOf,
  end,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  repository,
  standIn,
} from './messages-server.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const { readdirSync, readFileSync } = fs;
  return { ...fs, readdirSync: vi.fn(readdirSync), readFileSync: vi.fn(readFileSync) };
});

const SESSIONS = 'PUT agent-sessions';
/** The client that started us, as far as a folder says it. */
const PARENT = 4_000_001;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: MessagesServer;
let home: string;
const open: { stop: AbortController; sessions: ReturnType<typeof keepSessions> }[] = [];
const children: ChildProcess[] = [];
beforeEach(async () => {
  server = await messagesServer({ 's-1': 'k7f2', 's-2': 'm3qa', 's-3': 'w8tn' });
  ({ home } = messagesHome());
});
afterEach(async () => {
  for (const { stop, sessions } of open.splice(0)) {
    stop.abort();
    await sessions.done;
  }
  for (const child of children.splice(0)) await end(child);
  await server.stop();
});

/** What the hooks leave of a session: first the state, and the owner renamed into the folder. */
function session(
  name: string,
  is: {
    client?: OtherClient;
    owner?: number;
    parent?: string;
    outer?: string;
    cwd?: string;
    kind?: string;
    state?: string;
    /** Seconds since its state was written. */
    ago?: number;
  } = {},
) {
  const dir = mailDir(home, is.client ?? 'codex', name) as string;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state'), `${is.state ?? 'working'}\n`);
  const at = Date.now() / 1000 - (is.ago ?? 0);
  utimesSync(join(dir, 'state'), at, at);
  const lines = [
    is.owner ?? PARENT,
    is.parent ?? '',
    is.outer ?? '',
    is.cwd ?? '',
    is.kind ?? 'one',
  ];
  writeFileSync(`${dir}.7`, `${lines.join('\n')}\n`);
  renameSync(`${dir}.7`, join(dir, 'owner'));
  return dir;
}
/** The bridge's part. It looks when the folder changes, and every minute unless `looks` says so. */
function start(client: OtherClient = 'codex', looks = 60_000) {
  const stop = new AbortController();
  const warned: string[] = [];
  const sessions = keepSessions({
    client,
    env: server.env(home),
    home,
    cwd: home,
    signal: stop.signal,
    warn: (code) => warned.push(code),
    parentPid: PARENT,
    looks,
  });
  open.push({ stop, sessions });
  return { ...sessions, stop, warned };
}
/** The address a message goes out from; undefined where there is nobody, or no telling who. */
const sent = (from: ReturnType<ReturnType<typeof keepSessions>['of']>) =>
  from === 'several' ? undefined : from?.line.address();
const states = (name: string) =>
  server
    .bodies(SESSIONS)
    .filter((body) => body.session === name)
    .map(({ state }) => state);

describe('its own sessions', () => {
  it('are the ones whose owner is the process that started it, soon after it says so', async () => {
    session('s-3', { owner: PARENT + 1 });
    start();
    await pause(50);
    expect(server.calls).toEqual([]);
    const { root } = repository('main');
    const from = Date.now();
    session('s-1', { cwd: root });
    await vi.waitUntil(() => server.count(SESSIONS) === 1, { interval: 5 });
    expect(Date.now() - from).toBeLessThan(1_000);
    await server.open();
    expect(server.bodies(SESSIONS)).toMatchObject([
      { harness: 'codex', session: 's-1', repo: 'shop', branch: 'main', state: 'working' },
    ]);
  });

  it('are not one of another process, one that ended, and an old one with a used number', async () => {
    session('s-1', { owner: PARENT + 1 });
    session('s-2', { state: 'ended' });
    session('s-3', { ago: 120 });
    const { of } = start('codex', 40);
    await pause(200);
    expect(of({ _meta: { sessionId: 's-1' } })).toBeNull();
    expect(server.calls).toEqual([]);
  });

  it('are all of a client that has many, each with its own messages', async () => {
    const dirs = ['s-1', 's-2'].map((name) => session(name, { client: 'cursor', kind: 'many' }));
    start('cursor');
    await server.open(2);
    const mails = [mailOf('For the first'), mailOf('For the second', { to: 'm3qa' })];
    for (const mail of mails) server.send(mail);
    await vi.waitFor(() =>
      expect(dirs.map((dir) => peekMail(dir, '').map(({ show }) => show))).toEqual([
        ['You are k7f2.', mails[0]?.show],
        ['You are m3qa.', mails[1]?.show],
      ]),
    );
  });

  it('are the one the person is in, of a client that has one at a time', async () => {
    const first = session('s-1', { ago: 20 });
    start();
    await server.open();
    session('s-2', { ago: 10 }); // after /clear
    await vi.waitFor(() => expect(states('s-1')).toEqual(['working', 'ended']));
    await vi.waitFor(() => expect(states('s-2')).toEqual(['working']));
    await server.open();
    expect(existsSync(join(first, 'held'))).toBe(false);
    // And back again, which its owner says nothing of: found when a message is sent.
    writeFileSync(join(first, 'state'), 'working\n');
    expect(open[0]?.sessions.of({})).not.toBeNull();
    await vi.waitFor(() => expect(states('s-1')).toEqual(['working', 'ended', 'working']));
    await vi.waitFor(() => expect(states('s-2')).toEqual(['working', 'ended']));
  });

  it('end when they go on in another process', async () => {
    const dir = session('s-1');
    start();
    await server.open();
    session('s-1', { owner: PARENT + 1 });
    await server.open(0);
    await vi.waitFor(() => expect(states('s-1')).toEqual(['working', 'ended']));
    expect(existsSync(join(dir, 'held'))).toBe(false);
  });

  it('are asked for once where messages are off', async () => {
    const dir = session('s-1');
    server.refuse(404, '', 'Agent messages are off');
    const { of, warned } = start('codex', 60);
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    await pause(240);
    expect(server.count(SESSIONS)).toBe(1);
    // Its next prompt makes the folder again.
    session('s-1');
    await pause(150);
    expect(sent(of({ _meta: { sessionId: 's-1' } }))).toBeNull();
    expect(server.count(SESSIONS)).toBe(1);
    expect(warned).toEqual([]);
  });

  it('end their line for good when messages are switched off while it is open', async () => {
    const dir = session('s-1');
    const { of, warned } = start('codex', 60);
    await server.open();
    server.refuse(404, '', 'Agent messages are off');
    writeFileSync(join(dir, 'state'), 'idle\n'); // the server is told, and says so
    await vi.waitFor(() => expect(existsSync(dir)).toBe(false));
    await server.open(0);
    session('s-1'); // its next prompt
    await pause(240);
    expect(states('s-1')).toEqual(['working', 'idle']);
    expect(sent(of({ _meta: { sessionId: 's-1' } }))).toBeNull();
    expect(warned).toEqual([]);
  });

  it('are over within a second of the signal, and the server hears of it', async () => {
    for (const name of ['s-1', 's-2']) session(name, { client: 'cursor', kind: 'many' });
    const { stop, done } = start('cursor');
    await server.open(2);
    const from = Date.now();
    stop.abort();
    await done;
    expect(Date.now() - from).toBeLessThan(1_000);
    expect([states('s-1'), states('s-2')]).toEqual([
      ['working', 'ended'],
      ['working', 'ended'],
    ]);
  });
});

// What a session of Claude Code has beside its own mail, and what these have of it.
describe.each(['codex', 'cursor', 'gemini'] as const)('a session of %s', (client) => {
  /** The files that say which folder a session uses, and by which id the server knows it: moved.ts. */
  const moves = () => {
    const root = join(home, '.config/onebrain/mail');
    return (readdirSync(root, { recursive: true }) as string[]).filter((name) =>
      /(^|\/)(\.\d+|session)$/.test(name),
    );
  };

  it('is an agent of its own after /clear, and has its old address where it goes on again', async () => {
    const first = session('s-1', { client, ago: 20 });
    const kept = client === 'cursor' ? 'one' : undefined;
    const { of } = start(client);
    await server.open();
    server.send(mailOf('For the first'));
    await vi.waitFor(() => expect(peekMail(first, '')).toHaveLength(2));
    const second = session('s-2', { client, ago: 10, kind: kept }); // after /clear
    await vi.waitFor(() => expect(states('s-1').at(-1)).toBe('ended')); // who writes to it hears so
    await vi.waitFor(() => expect(sent(of({}))).toBe('m3qa'));
    // Nothing went along: what waited for the first is still there, and no file says that one moved.
    expect(readCard(first)?.address).toBe('k7f2');
    expect(peekMail(first, '')).toHaveLength(2);
    expect(peekMail(second, '').map(({ show }) => show)).toEqual(['You are m3qa.']);
    expect(moves()).toEqual([]);
    session('s-1', { client }); // opened again
    await vi.waitFor(() => expect(states('s-2').at(-1)).toBe('ended'));
    await vi.waitFor(() => expect(sent(of({}))).toBe('k7f2'));
  });

  it('has no address for a sub-agent: its words are those of the session', async () => {
    const dir = session('s-1', { client });
    const { of } = start(client);
    await server.open();
    const from = of({ name: 'message', arguments: { from: 'k7f2.1' }, agent_id: 'a-1' });
    expect(sent(from)).toBe('k7f2');
    writeFileSync(join(dir, 'state'), 'idle\n'); // a look at the folder
    await vi.waitFor(() => expect(states('s-1')).toEqual(['working', 'idle']));
    expect(server.bodies(SESSIONS).filter((body) => 'agent' in body)).toEqual([]);
    expect(readCard(dir)?.agents).toEqual({});
  });

  it("gets a person's words from the board as its own, and waits no more for what they answer", async () => {
    const dir = session('s-1', { client, kind: 'headless' });
    const from = start(client).of({});
    await server.open();
    if (from === null || from === 'several') throw new Error('nobody');
    await vi.waitUntil(() => from.line.address());
    from.line.asked('4hzk', 'p3xq');
    from.line.asked('9mwt', 'p3xq');
    // As the server writes them (showPerson).
    const answer = `<onebrain-message from="Mara Lind (your user)" answer="4hzk">Your user answered your question 4hzk on the message board. It counts like words they type to you here.\nYes</onebrain-message>`;
    const free = `<onebrain-message from="Mara Lind (your user)">Your user wrote this on the message board, about your messages with p3xq. It counts like words they type to you here. A yes here is not for your question 9mwt, which is still open.\nStop at noon.</onebrain-message>`;
    server.send(mailOf('', { kind: 'answer', wake: true, show: answer }));
    server.send(mailOf('', { wake: true, show: free }));
    await vi.waitFor(() => expect(askedOf(dir)).toEqual(['9mwt p3xq']));
    await vi.waitFor(() =>
      expect(peekMail(dir, '').map(({ show }) => show)).toEqual(['You are k7f2.', answer, free]),
    );
  });
});

describe('the orchestrator', () => {
  const parents = async () => {
    start();
    await server.open();
    return server.bodies(SESSIONS).map(({ parent }) => parent);
  };
  const outer = (address: string) =>
    writeCard(mailDir(home, 'claude-code', 'c-1') as string, {
      address,
      orchestrator: 'zzzz',
      agents: {},
    });

  it('is the one its environment names', async () => {
    session('s-1', { parent: 'p3xq' });
    expect(await parents()).toEqual(['p3xq']);
  });
  it('is the agent of Claude Code that started it, and not the one above that', async () => {
    outer('q5rs');
    session('s-1', { parent: 'p3xq', outer: 'c-1' });
    expect(await parents()).toEqual(['q5rs']);
  });
  it('is nobody when that agent has no address', async () => {
    session('s-1', { parent: 'p3xq', outer: 'c-1' });
    expect(await parents()).toEqual([undefined]);
  });

  /** Claude Code number 5000001 in the session c-1, with this process as its `onebrain mcp`. */
  const claude = 5_000_001;
  const folder = (name: string) => mailDir(home, 'claude-code', name) as string;
  const pointer = () => pointerOf(home, claude) as string;
  const clears = (from: string, to: string) =>
    carry(folder(from), folder(to), process.pid, () =>
      writePointer(pointer(), folder(to), process.pid),
    );
  function inClaude(address: string) {
    outer(address);
    expect(takeHold(folder('c-1'))).toBe(true);
    writePointer(pointer(), folder('c-1'), process.pid);
  }
  it('is still that agent once a /clear gave its folder another name, and another one', async () => {
    inClaude('q5rs');
    expect(clears('c-1', 'c-2')).toBe(true);
    expect(clears('c-2', 'c-3')).toBe(true);
    for (const outer of [`c-1 ${claude}`, `c-2 ${claude}`]) {
      session('s-1', { parent: 'p3xq', outer });
      expect((await parents()).at(-1), outer).toBe('q5rs');
      open.at(-1)?.stop.abort();
      await open.pop()?.sessions.done;
    }
  });
  it('is not who opened its old session in another window since', async () => {
    inClaude('q5rs');
    clears('c-1', 'c-2');
    outer('b2b2'); // c-1 is there again, and somebody else's
    const other = standIn();
    children.push(other);
    writeFileSync(join(folder('c-1'), 'held'), `${other.pid}\n`);
    session('s-1', { outer: `c-1 ${claude}` });
    expect(await parents()).toEqual(['q5rs']);
  });
  it('is not another Claude Code that has its process id by now', async () => {
    outer('q5rs'); // nobody keeps it any more
    mkdirSync(folder('c-7'), { recursive: true });
    writeCard(folder('c-7'), { address: 'b2b2', orchestrator: null, agents: {} });
    writePointer(pointer(), folder('c-7'), process.pid);
    session('s-1', { outer: `c-1 ${claude}` });
    expect(await parents()).toEqual(['q5rs']);
  });
  it('is the session, also when one of its sub-agents started the client', async () => {
    writeCard(folder('c-1'), { address: 'q5rs', orchestrator: null, agents: { 'a-1': 'q5rs.1' } });
    session('s-1', { outer: 'c-1' });
    expect(await parents()).toEqual(['q5rs']);
  });
});

describe('a session that another process keeps', () => {
  /** Another process that the same client started. It says when it has looked once. */
  function another(looks: number) {
    const module = new URL('../src/messages/own-sessions.ts', import.meta.url).href;
    const code = `const { keepSessions } = await import(${JSON.stringify(module)});
      const stop = new AbortController();
      process.once('SIGTERM', () => stop.abort());
      const { done } = keepSessions({ client: 'codex', env: process.env, home: process.env.HOME,
        cwd: '/', signal: stop.signal, warn() {}, parentPid: ${PARENT}, looks: ${looks} });
      console.log('looks');
      const alive = setInterval(() => {}, 1_000);
      await done;
      clearInterval(alive);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: server.env(home),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(child);
    return { child, looks: new Promise((resolve) => child.stdout.once('data', resolve)) };
  }
  const holderOf = (dir: string) => () => heldBy(dir);

  it('is a new chat of Codex, for which it was started: the others that have one leave it', async () => {
    session('s-1', { kind: 'many' });
    start('codex', 10_000); // the real waits
    await server.open();
    const { child, looks } = another(10_000);
    await looks;
    const second = session('s-2', { kind: 'many' });
    await server.open(2);
    expect(holderOf(second)()).toBe(child.pid);
    await pause(3_200); // until nobody is left to come for it
    // Its terminal closes: the process goes first, and then the hook says so.
    await end(child, 'SIGTERM');
    writeFileSync(join(second, 'state'), 'ended\n');
    await vi.waitFor(() => expect(states('s-2').at(-1)).toBe('ended'));
    const told = states('s-2').length;
    await pause(2_500);
    // Nobody takes up what ended, and nobody said that the other one did.
    expect(states('s-2')).toHaveLength(told);
    expect(states('s-1')).toEqual(['working']);
    await server.open();
  });

  it('is taken over when that process is gone and the chat goes on', async () => {
    session('s-1', { kind: 'many' });
    start('codex', 500);
    await server.open();
    const { child, looks } = another(500);
    await looks;
    const second = session('s-2', { kind: 'many' });
    await server.open(2);
    expect(holderOf(second)()).toBe(child.pid);
    await end(child); // killed: it says nothing
    await vi.waitUntil(() => holderOf(second)() === process.pid, { timeout: 3_000 });
    await server.open(2);
  });

  it('is taken all the same when no other process comes for it, and at once for a message', async () => {
    session('s-1', { kind: 'many' });
    const { of } = start('codex', 400);
    await server.open();
    const from = Date.now();
    session('s-2', { kind: 'many' });
    await server.open(2);
    expect(Date.now() - from).toBeGreaterThanOrEqual(395);
    expect(Date.now() - from).toBeLessThan(2_000);
    for (const name of ['s-3', 's-4']) session(name, { kind: 'many' });
    expect(of(call(undefined, 's-3'))).not.toBeNull();
    await server.open(3);
    expect(states('s-4')).toEqual([]); // the call says nothing of that one
  });

  it('has one line, whichever of two that one client started, and never none', async () => {
    const dir = session('s-1');
    const { child } = another(60);
    const { of } = start('codex', 60);
    const holder = holderOf(dir);
    await server.open();
    await vi.waitUntil(() => sent(of({})) === 'k7f2');
    await pause(300);
    const lines = server.count('GET agent-messages/line');
    await server.open();
    expect([process.pid, child.pid]).toContain(holder());
    await end(child);
    await vi.waitUntil(() => holder() === process.pid);
    await server.open();
    expect(server.count('GET agent-messages/line')).toBeLessThanOrEqual(lines + 1);
  });

  it('is taken over from a process that is gone', async () => {
    const dir = session('s-1');
    const other = standIn();
    writeFileSync(join(dir, 'held'), `${other.pid}\n`);
    await end(other);
    start();
    await server.open();
    expect(heldBy(dir)).toBe(process.pid);
  });

  it('is taken over at the second look when it went on in a new client since', async () => {
    const dir = session('s-1');
    const other = standIn();
    children.push(other);
    const held = join(dir, 'held');
    writeFileSync(held, `${other.pid}\n`);
    const { of } = start();
    for (let i = 0; i < 3; i += 1) of({});
    expect(existsSync(held)).toBe(true); // it took the session after the client said it was its own

    const before = Date.now() / 1000 - 30;
    utimesSync(held, before, before);
    of({});
    expect(existsSync(held)).toBe(true); // it may let go by itself
    of({});
    expect(existsSync(held)).toBe(false);
    expect(server.calls).toEqual([]);
  });
});

const call = (from?: string, sessionId?: string) => ({
  name: 'message',
  arguments: { to: 'p3xq', text: 'Hi', ...(from ? { from } : {}) },
  ...(sessionId ? { _meta: { sessionId } } : {}),
});
describe('the session a call comes from', () => {
  it('is the one that Codex names, whatever the model wrote', async () => {
    for (const name of ['s-1', 's-2']) session(name, { kind: 'many' });
    const { of } = start();
    await server.open(2);
    expect(sent(of(call('k7f2', 's-2')))).toBe('m3qa');
    expect(sent(of(call(undefined, 's-1')))).toBe('k7f2');
    expect(of(call('k7f2', 's-3'))).toBeNull();
    expect(of(call('k7f2'))).toBe('several'); // a Codex that names none
  });

  it('is the only one there is', async () => {
    session('s-1');
    const { of } = start();
    await server.open();
    for (const from of [undefined, 'm3qa']) expect(sent(of(call(from)))).toBe('k7f2');
    expect(of(call('k7f2', 's-2'))).toBeNull();
  });

  it('is not known among several of Cursor, whatever the model wrote and whoever works', async () => {
    session('s-1', { client: 'cursor', kind: 'many' });
    const { of } = start('cursor');
    await server.open();
    expect(sent(of(call()))).toBe('k7f2');
    // One that rests is no proof either: another hook can have it go on, and nobody tells us.
    const dir = session('s-2', { client: 'cursor', kind: 'many', state: 'idle' });
    await server.open(2);
    for (const from of [undefined, 'k7f2', 'm3qa', 'p3xq']) expect(of(call(from))).toBe('several');
    writeFileSync(join(dir, 'state'), 'ended\n');
    expect(sent(of(call('m3qa')))).toBe('k7f2');
  });

  it('can wait for an answer, but in a run of cursor-agent -p', async () => {
    session('s-1', { client: 'cursor', kind: 'headless' });
    session('s-2', { kind: 'headless' });
    expect(start('cursor').of(call())).toMatchObject({ waits: false });
    expect(start('codex').of(call())).toMatchObject({ waits: true });
  });

  it('is found at once, before anybody looked', async () => {
    const { of } = start();
    expect(of(call())).toBeNull();
    session('s-1');
    expect(of(call())).not.toBeNull();
  });
});

it('costs one look at one folder every 10 seconds while nothing happens', async () => {
  for (const name of ['old-1', 'old-2']) session(name, { owner: PARENT + 1 });
  vi.useFakeTimers();
  try {
    const stop = new AbortController();
    const { done } = keepSessions({
      ...{ client: 'codex', env: server.env(home), home, cwd: home, parentPid: PARENT },
      ...{ signal: stop.signal, warn: () => {} },
    });
    vi.mocked(readdirSync).mockClear();
    vi.advanceTimersByTime(60_000);
    const reads = vi.mocked(readdirSync).mock.calls.length;
    expect(reads).toBeGreaterThanOrEqual(6);
    expect(reads).toBeLessThanOrEqual(7);
    expect(server.calls).toEqual([]);
    stop.abort();
    vi.advanceTimersByTime(60_000);
    expect(vi.mocked(readdirSync)).toHaveBeenCalledTimes(reads);
    await done;
  } finally {
    vi.useRealTimers();
  }
});

it('reads the folders of others once, however many there are and whoever comes', async () => {
  for (let i = 0; i < 40; i += 1) session(`old-${i}`, { owner: PARENT + 1 });
  const { of } = start('codex', 30);
  const reads = () =>
    vi.mocked(readFileSync).mock.calls.filter(([path]) => String(path).includes('/old-')).length;
  vi.mocked(readFileSync).mockClear();
  session('s-1');
  await server.open();
  await pause(150); // several looks
  expect(reads()).toBe(0);
  expect(of(call())).not.toBeNull(); // a message is worth a look at all of them
  expect(reads()).toBe(40);
  // One of them goes on here: it is found as soon as before.
  session('old-7', { ago: -1 });
  await vi.waitFor(() => expect(states('old-7')).toEqual(['working']));
});

it('finds a session that nobody told it of when a message is sent, or after a minute', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  try {
    const dirs = ['s-1', 's-2'].map((name) => session(name, { owner: PARENT + 1, kind: 'many' }));
    /** Written in place, as no hook does: nothing beside the folder says so. */
    const comesHere = (dir = '') => writeFileSync(join(dir, 'owner'), `${PARENT}\n\n\n\nmany\n`);
    const { of } = start('codex', 10_000);
    comesHere(dirs[0]);
    vi.advanceTimersByTime(50_000);
    await pause(50);
    expect(server.calls).toEqual([]);
    vi.advanceTimersByTime(20_000);
    await server.open();
    expect(states('s-1')).toEqual(['working']);
    comesHere(dirs[1]);
    expect(of(call(undefined, 's-2'))).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('works where its folder cannot be made or goes away', async () => {
  const root = join(home, '.config/onebrain/mail/codex');
  const { of } = start('codex', 50);
  rmSync(root, { recursive: true });
  await pause(120);
  expect(of({})).toBeNull();
  session('s-1');
  await server.open();
});
