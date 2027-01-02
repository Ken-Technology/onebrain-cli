// AMEM-165: `onebrain agents` that follow a chat, against the real API over HTTP and a fake of the
// coding agents: a stream that breaks off anywhere loses nothing and tells nothing twice, a server
// without streams is asked instead, and `attach`, as a process of its own, never ends an agent by leaving.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Caller } from '@onebrain/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type FakeBridge,
  refusal,
  startFakeBridge,
} from '../../../packages/domain/test/coding-agents/fake-bridge.ts';
import {
  CHILD,
  type FakeThreads,
  fakeThreads,
  ROOT,
} from '../../../packages/domain/test/coding-agents/fake-threads.ts';
import { setMark } from '../../cli/src/capture/private.ts';
import { getClient, type Io } from '../../cli/src/client.ts';
import agents from '../../cli/src/commands/agents.ts';
import { main } from '../../cli/src/main.ts';
import { type Http, serveApi } from './agents-api.ts';

const CLI = join(import.meta.dirname, '../../cli/src/index.ts');
const QUICK = { beatMs: 40, checkMs: 60, waits: { first: 20, longest: 50 } };

let fake: FakeBridge;
let threads: FakeThreads;
let api: Http;
let who: Partial<Caller> | null;
let home: string;
const servers: Server[] = [];
const processes: { kill: (signal: NodeJS.Signals) => void }[] = [];

const start = (port = 0) => serveApi(fake.url, () => who, { agentStreams: QUICK, port, servers });
const settings = (url: string) => ({
  ONEBRAIN_URL: url,
  ONEBRAIN_API_KEY: ['ob', 'test', 'key'].join('_'),
  ONEBRAIN_WORKSPACE: 'kenso',
  HOME: home,
  USERPROFILE: home,
});
/** Runs the command in here, and says what it printed so far. */
function run(args: string[], url = api.url) {
  let [out, err] = ['', ''];
  const env = settings(url);
  const io: Io = {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    readStdin: async () => null,
    env,
    home,
    cwd: home,
    client: (options) => getClient({ env, home, ...options }),
  };
  return { code: main(['agents', ...args], io, [agents]), out: () => out, err: () => err };
}
/** The words of the events, in the order they were printed. */
const words = (out: string) => out.match(/\bw\d+\b/g) ?? [];
const say = (word: string, chat?: string) => threads.say('text', { text: word }, chat);
const end = () => threads.say('status', { state: 'ended' });
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const opsOf = () => fake.calls.map(({ body }) => body.op);
const streams = () => fake.calls.filter(({ body }) => body.args?.cursors).length;

beforeEach(async () => {
  who = { scopes: ['agents:read', 'agents:control'] };
  home = mkdtempSync(join(tmpdir(), 'onebrain-follow-'));
  for (const method of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  fake = await startFakeBridge();
  threads = fakeThreads(fake);
  api = await start();
});
afterEach(async () => {
  for (const one of processes.splice(0)) one.kill('SIGKILL');
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  await fake.stop();
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('--follow', () => {
  it('tells every event once while both servers start again, and ends with the chat', async () => {
    say('w1');
    say('w2', CHILD);
    const follow = run(['events', ROOT, '--follow', '--descendants']);
    await until(() => expect(words(follow.out())).toEqual(['w1', 'w2']));
    await until(() => expect(streams()).toBeGreaterThan(0)); // what comes next comes over a stream
    say('w3');
    await until(() => expect(words(follow.out())).toHaveLength(3));

    // One Brain's own server goes, and events happen meanwhile.
    const port = Number(new URL(api.url).port);
    await api.stop();
    say('w4', CHILD);
    for (let i = 5; i <= 9; i += 1) say(`w${i}`);
    await until(() => expect(follow.err()).toContain('Lost the connection'));
    api = await start(port);
    await until(() => expect(words(follow.out())).toHaveLength(9));

    // And the server of the coding agents.
    await until(() => expect(threads.waits()).toBe(1));
    threads.refuse(refusal(503, 'unavailable', 'They start again.'));
    say('w10');
    await until(() => expect(follow.err()).toContain('They start again. Waiting until they do.'));
    threads.refuse(null);
    await until(() => expect(words(follow.out())).toHaveLength(10));
    say('w11');
    end();
    expect(await follow.code).toBe(0);
    expect(words(follow.out())).toEqual(Array.from({ length: 11 }, (_, i) => `w${i + 1}`));
    expect(follow.err().match(/Lost the connection/g)).toHaveLength(1);
  });

  it('ends with the chat when only some types are asked for, and tells no other', async () => {
    const follow = run(['events', ROOT, '--follow', '--types', 'text', '--json']);
    await until(() => expect(streams()).toBeGreaterThan(0));
    threads.say('status', { state: 'busy' });
    say('w1');
    end();
    expect(await follow.code).toBe(0);
    const said = follow
      .out()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(said).toEqual([
      { v: 1, cursor: expect.any(String), events: [expect.objectContaining({ text: 'w1' })] },
    ]);
  });

  it('ends with the refusal when the key is revoked', async () => {
    const follow = run(['events', ROOT, '--follow']);
    await until(() => expect(streams()).toBeGreaterThan(0));
    who = null;
    expect(await follow.code).toBe(1);
    expect(follow.err()).toContain('This key was revoked');
  });

  it('asks a server that has no stream, and one behind something that ends it at once', async () => {
    for (const instead of [404, 200]) {
      const url = await inFront(instead);
      const follow = run(['events', ROOT, '--follow', '--cursor', threads.start], url);
      await until(() => expect(threads.waits()).toBe(1)); // a question that is held
      say(`w${instead}`);
      await until(() => expect(follow.out()).toContain(`w${instead}`));
      expect(streams()).toBe(0);
      end();
      expect(await follow.code).toBe(0);
      fake.calls.length = 0;
      threads.say('status', { state: 'busy' });
    }
  });
});

/** A server in front of the API that answers a stream itself and passes everything else on. */
async function inFront(status: number): Promise<string> {
  const server = createServer(async (req, res) => {
    if (req.url?.includes('/stream')) {
      res.writeHead(status, { 'content-type': 'application/json' });
      const error = { code: 'not_found', message: 'No such route' };
      return res.end(status === 404 ? JSON.stringify({ error }) : '');
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { authorization = '', 'x-onebrain-via': via = '' } = req.headers;
    const { method = 'GET' } = req;
    const answer = await fetch(`${api.url}${req.url}`, {
      method,
      headers: { authorization, 'content-type': 'application/json', 'x-onebrain-via': `${via}` },
      ...(method === 'GET' ? {} : { body: Buffer.concat(chunks) }),
    });
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('attach', () => {
  /** The command as somebody runs it: a process of its own, with what is typed on its stdin. */
  function attach(...flags: string[]) {
    const child = spawn(process.execPath, [CLI, 'agents', 'attach', ROOT, ...flags], {
      cwd: home,
      env: { ...process.env, ...settings(api.url) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let [out, err] = ['', ''];
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    processes.push(child);
    const code = new Promise<number | null>((resolve) => child.once('exit', resolve));
    return {
      out: () => out,
      err: () => err,
      code,
      type: (line: string) => child.stdin.write(`${line}\n`),
      close: () => child.stdin.end(),
      kill: (signal: NodeJS.Signals) => child.kill(signal),
    };
  }
  const changes = () =>
    fake.calls.flatMap(({ body: { op, args, once } }) =>
      ['read', 'events', 'commands'].includes(op) ? [] : [{ op, args, once }],
    );

  it('shows the thread as it goes and sends each line, and its own words do what they say', async () => {
    say('w1');
    const it = attach();
    await until(() => expect(words(it.out())).toEqual(['w1']));
    say('w2');
    await until(() => expect(words(it.out())).toEqual(['w1', 'w2']));
    it.type('Look at the log too');
    it.type('');
    it.type('/compact now'); // a command of the agent's vendor
    it.type('/stop-hook status'); // and these only begin as one of ours
    it.type('/stop the server and try again');
    it.type('/interrupt.sh fails');
    const approval = {
      request: 'r1',
      title: 'Run it',
      options: [{ id: 'yes', label: 'Allow it' }],
    };
    threads.say('approval.request', approval);
    await until(() => expect(it.err()).toContain('Answer it here with: /answer r1 '));
    it.type('/answer allow it');
    await until(() => expect(changes()).toHaveLength(6));
    threads.say('approval.resolved', { request: 'r1', option: 'yes' });
    const options = [{ id: 'a', label: 'All' }];
    const questions = [{ id: 'q1', question: 'Which?', options }];
    threads.say('question.request', { request: 'r2', questions }, ROOT);
    await until(() => expect(it.err()).toContain('/answer r2 '));
    it.type("/answer r2 don't touch it");
    it.type("/answer r2 --answer q1='a b' --answer q1=c");
    it.type('/answer r2 --answer "q1=don\'t touch it"');
    it.type('/interrupt');
    it.type('/stop');
    await until(() => expect(changes()).toHaveLength(11));
    end();
    expect(await it.code).toBe(0);
    expect(it.err()).toContain(
      `${ROOT} has ended. To bring it back: onebrain agents resume ${ROOT}`,
    );
    const id = ROOT;
    expect(changes().map(({ op, args }) => [op, args])).toEqual([
      ['send', { id, text: 'Look at the log too' }],
      ['command_run', { id, name: 'compact', args: 'now' }],
      ['send', { id, text: '/stop-hook status' }],
      ['send', { id, text: '/stop the server and try again' }],
      ['send', { id, text: '/interrupt.sh fails' }],
      ['answer', { id, request: 'r1', option: 'yes' }],
      ['answer', { id, request: 'r2', answers: { q1: ["don't touch it"] } }],
      ['answer', { id, request: 'r2', answers: { q1: ['a b', 'c'] } }],
      ['answer', { id, request: 'r2', answers: { q1: ["don't touch it"] } }],
      ['interrupt', { id }],
      ['stop', { id }],
    ]);
    expect(new Set(changes().map(({ once }) => once)).size).toBe(11); // each is a change of its own
  }, 30_000);

  it('runs what the menu has, and sends as a message what only looks like it', async () => {
    const it = attach();
    await until(() => expect(it.err()).toContain('Ctrl-C'));
    it.type('/usage'); // another name of cost
    it.type('/write a post');
    it.type('/both'); // two skills have this name: the server says which there are
    it.type('/acme-tools:own thing'); // the agent's vendor may know it
    it.type('/mnt/data/x.ts is broken');
    it.type('/ 2 is a half');
    await until(() => expect(changes()).toHaveLength(6));
    const id = ROOT;
    expect(changes().map(({ op, args }) => [op, args])).toEqual([
      ['command_run', { id, name: 'cost' }],
      ['skill_invoke', { id, skill: 'repo:x:write', args: 'a post' }],
      ['skill_invoke', { id, skill: 'both' }],
      ['send', { id, text: '/acme-tools:own thing' }],
      ['send', { id, text: '/mnt/data/x.ts is broken' }],
      ['send', { id, text: '/ 2 is a half' }],
    ]);
    expect(opsOf().filter((op) => op === 'commands')).toHaveLength(4); // a path is no name
    threads.say('command.result', { command: 'cost', ok: true, text: 'w1 dollars' });
    await until(() => expect(it.out()).toMatch(/result +\/cost: w1 dollars/));
    it.type('/Diff'); // it is there and cannot run: no message goes out in its place
    await until(() => expect(it.err()).toContain('error: Use agent_diff'));
    it.type('/off');
    await until(() => expect(it.err()).toContain('error: This server does not have it'));
    expect(changes()).toHaveLength(6);
    // Coding agents that have no such list yet take the line as they did before.
    threads.menu(refusal(400, 'invalid_request', 'No such operation'));
    it.type('/compact');
    await until(() => expect(changes()).toHaveLength(7));
    expect(changes().at(-1)).toMatchObject({ op: 'send', args: { id, text: '/compact' } });
    // One that cannot be asked now is no message either: the person sees why.
    threads.menu(refusal(409, 'conflict', 'The chat has ended'));
    it.type('/compact');
    await until(() => expect(it.err()).toContain('error: The chat has ended'));
    expect(changes()).toHaveLength(7);
    it.type('/detach');
    expect(await it.code).toBe(0);
  }, 30_000);

  it('goes on after a line that could not be sent, and answers nothing nobody asked', async () => {
    who = { scopes: ['agents:read'] };
    const it = attach();
    await until(() => expect(it.err()).toContain('Ctrl-C'));
    it.type('Hello');
    await until(() => expect(it.err()).toContain('agents:control'));
    it.type('/answer yes');
    await until(() => expect(it.err()).toContain('Nothing waits for an answer.'));
    say('w1');
    await until(() => expect(words(it.out())).toEqual(['w1']));
    it.type('/detach');
    expect(await it.code).toBe(0);
    expect(changes()).toEqual([]);
  }, 30_000);

  it('sends nothing from a folder that is marked --never, and shows the chat there', async () => {
    setMark(home, home, 'never');
    const it = attach();
    await until(() => expect(it.err()).toContain('Ctrl-C'));
    it.type('What stands in the plan here');
    await until(() => expect(it.err()).toContain('Nothing was sent'));
    it.type('/stop');
    await until(() => expect(it.err().match(/Nothing was sent/g)).toHaveLength(2));
    say('w1');
    await until(() => expect(words(it.out())).toEqual(['w1']));
    it.type('/detach');
    expect(await it.code).toBe(0);
    expect(changes()).toEqual([]);
  }, 30_000);

  it.each(['Ctrl-C', '/detach'])(
    'leaves with %s at once, says that the agent goes on, and stops nothing',
    async (how) => {
      const it = attach('--descendants');
      await until(() => expect(threads.waits()).toBe(1));
      const began = performance.now();
      if (how === 'Ctrl-C') it.kill('SIGINT');
      else it.type('/detach');
      expect(await it.code).toBe(0);
      expect(performance.now() - began).toBeLessThan(5_000);
      expect(it.err()).toContain(
        `Detached. ${ROOT} was not stopped, it goes on. To come back: onebrain agents attach ${ROOT}`,
      );
      expect(changes()).toEqual([]);
      await until(() => expect(threads.waits()).toBe(0));
    },
    30_000,
  );

  it('leaves with Ctrl-C while the first look is still on its way', async () => {
    fake.answer(() => {}); // nothing comes back
    const it = attach();
    await until(() => expect(opsOf()).toEqual(['read']));
    it.kill('SIGINT');
    expect(await it.code).toBe(0);
    expect(it.err()).toBe(
      `Detached. ${ROOT} was not stopped, it goes on. To come back: onebrain agents attach ${ROOT}\n`,
    );
  }, 30_000);

  it('sends what a pipe brings and then shows the chat until it has ended', async () => {
    const it = attach();
    it.type('From a file');
    it.close();
    await until(() => expect(changes()).toHaveLength(1));
    await until(() => expect(threads.waits()).toBe(1));
    say('w1');
    end();
    expect(await it.code).toBe(0);
    expect(words(it.out())).toEqual(['w1']);
    expect(opsOf()).not.toContain('stop');
  }, 30_000);
});
