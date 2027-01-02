import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from '@useonebrain/sdk/redaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { whyPrivate } from '../src/capture/private.ts';
import { captureStatus, readSessions, registerSession, startOf } from '../src/capture/state.ts';
import type { SendPart } from '../src/capture/sync.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { getClient, type Io, SignedOut } from '../src/client.ts';
import capture, { sendPart, syncCaptures } from '../src/commands/capture.ts';
import { handleHook } from '../src/commands/init.ts';
import {
  type FakeCall,
  type FakeReply,
  fakeApi,
  fakeFetch,
  homeVars,
  serveFake,
  signedIn,
  testIo,
} from './helpers.ts';

const SOURCES = 'POST /v1/workspaces/kenso/sources';
const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const FOLDER = 'team/sessions';
/** The server's answer to a source: in the capture folder, or private when the caller asks or there is none. */
const stored = (call: FakeCall, folder: string | null = FOLDER): FakeReply => {
  const landed = call.form?.get('visibility') === 'private' ? null : folder;
  return {
    status: 201,
    body: { id: 's', folder: landed, visibility: landed ? 'workspace' : 'private' },
  };
};
const logOf = (home: string) => {
  const file = join(home, '.config/onebrain/capture.log');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

// No whole key may sit in the repository, so each is put together here.
const PASSWORD = ['Summer', 'ab', '2026!'].join('');
const AWS = ['AKIA', 'Q3EGR7TYZ2WVN5KD'].join('');
const OWN = ['ob', 'a1B2c3D4e5F6', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp'].join('_');
const HEX = ['9f86d081884c7d659a2feaa0c55ad015', 'a3bf4f1b2b0b822cd15d6c15b0f00a08'].join('');
const EMAIL = ['dana', 'acme-widgets.example'].join('@');
const SECRETS = [PASSWORD, AWS, OWN, HEX, EMAIL];

const said = (text: string) =>
  `${JSON.stringify({ type: 'user', sessionId: 's', message: { role: 'user', content: text } })}\n`;
const ran = (command: string) =>
  `${JSON.stringify({
    type: 'assistant',
    sessionId: 's',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }],
    },
  })}\n`;
/** What the command printed: a hook runs after it, so a call has its answer by then. */
const printed = (content: string) =>
  `${JSON.stringify({
    type: 'user',
    sessionId: 's',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content }] },
  })}\n`;

/** One machine: its home, a transcript folder, a fake server, and hooks that start no process. */
function machine(answer: (call: FakeCall) => FakeReply = stored) {
  const { api, calls } = fakeApi({ [SOURCES]: answer });
  const t = testIo({ api });
  signedIn(t.home);
  let clock = Date.now();
  let started = 0;
  const project = join(t.home, 'work', 'app');
  mkdirSync(project, { recursive: true });
  const pathOf = (id: string) => join(t.home, `${id}.jsonl`);
  return {
    ...t,
    calls,
    project,
    pathOf,
    started: () => started,
    write: (id: string, text: string) => {
      appendFileSync(pathOf(id), text);
      utimesSync(pathOf(id), clock / 1000, clock / 1000);
    },
    hook: (
      client: string,
      id: string | null,
      input: Record<string, unknown> = {},
      ...flags: string[]
    ) =>
      handleHook(
        [client, ...flags],
        {
          ...t.io,
          readStdin: async () =>
            JSON.stringify({
              hook_event_name: 'Stop',
              cwd: project,
              ...(id ? { session_id: id, transcript_path: pathOf(id) } : {}),
              ...input,
            }),
        },
        () => {
          started += 1;
        },
      ),
    /** The sender to its end, on a clock of its own. `atLeast`: how long each of its rests takes, in ms. */
    sync: (atLeast = 0) =>
      syncCaptures(t.io, {
        now: () => clock,
        sleep: async (ms) => {
          clock += Math.max(ms, atLeast);
        },
      }),
    state: (id: string) => readSessions(t.home).find((one) => one.sessionId === id),
    texts: () =>
      Promise.all(calls.map((call) => new Response(call.form?.get('content') ?? '').text())),
    field: (name: string) => calls.map((call) => call.form?.get(name) ?? null),
  };
}

describe('hooks and the sender', () => {
  it('sends a transcript that grows over three hooks as three parts, masked, once each', async () => {
    const m = machine();
    const parts = [
      said(`deploy with ${AWS}`) + ran(`sshpass -p ${PASSWORD} ssh root@host`) + printed('ok'),
      said(`the key is ${OWN}`),
      said(`write to ${EMAIL}`) + ran(`echo ${HEX}`) + printed(HEX),
    ];
    for (const part of parts) {
      m.write('s1', part);
      expect(await m.hook('claude-code', 's1', {}, '--shared')).toBe(0);
      expect(await m.sync()).toBe(0);
    }
    expect(m.field('externalRef')).toEqual([
      'claude-code:s1',
      'claude-code:s1#part-2',
      'claude-code:s1#part-3',
    ]);
    const mask = (text: string) => redact(text, { toolOutput: true }).text;
    expect(await m.texts()).toEqual(parts.map(mask));
    expect((await m.texts()).join('')).toContain('[redacted:secret]');
    for (const secret of SECRETS) {
      expect((await m.texts()).join('')).not.toContain(secret);
      expect(logOf(m.home)).not.toContain(secret);
    }
    expect(new Set(m.field('kind'))).toEqual(new Set(['session']));
    expect(await m.sync()).toBe(0);
    expect(m.calls).toHaveLength(3); // nothing goes twice
  });

  it('leaves out what One Brain never reads', async () => {
    const m = machine();
    const noise = `${JSON.stringify({
      type: 'attachment',
      sessionId: 's',
      attachment: { type: 'hook_success', content: 'listing '.repeat(5_000) },
    })}\n`;
    m.write('s1', said('one') + noise + said('two'));
    await m.hook('claude-code', 's1', {}, '--shared');
    await m.sync();
    expect(await m.texts()).toEqual([said('one') + said('two')]);
  });

  it("sends the parts of a Codex session with the session's first line in front", async () => {
    const m = machine();
    const head = `${JSON.stringify({ type: 'session_meta', payload: { id: 'c1', source: 'cli' } })}\n`;
    const turn = (text: string) =>
      `${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: text } })}\n`;
    for (const part of [head + turn('one'), turn('two'), turn('three')]) {
      m.write('c1', part);
      await m.hook('codex', 'c1', {}, '--shared');
      await m.sync();
    }
    expect(await m.texts()).toEqual([head + turn('one'), head + turn('two'), head + turn('three')]);
  });

  it('sends the session of a client that was killed with the next hook of another session', async () => {
    const m = machine();
    m.write('killed', said('one'));
    await m.hook('claude-code', 'killed', {}, '--shared');
    m.write('killed', said('two')); // written after its last hook: no other hook comes
    m.write('next', said('three'));
    await m.hook('codex', 'next', {}, '--shared');
    await m.sync();
    expect(m.field('externalRef').sort()).toEqual(['claude-code:killed', 'codex:next']);
    expect((await m.texts()).join('')).toContain('two');
  });

  it('keeps what waits while there is no connection, and a hook with no session sends it', async () => {
    let online = false;
    const m = machine((call) => {
      if (!online) throw new TypeError('fetch failed');
      return stored(call);
    });
    m.write('s1', said('one'));
    await m.hook('claude-code', 's1', {}, '--shared');
    // It gives up after an hour of its clock, and tries once a minute by then. It also looks at its
    // files every 5 seconds: 720 looks took this test 2 minutes on a busy machine, so each rest here
    // takes a minute.
    expect(await m.sync(60_000)).toBe(1);
    expect(m.calls.length).toBeGreaterThan(50);
    expect(captureStatus(m.home)).toMatchObject({ waiting: 1, lastSentAt: null });
    online = true;
    m.calls.length = 0;
    const before = m.started();
    expect(await m.hook('codex', null, { transcript_path: null })).toBe(0);
    expect(m.started()).toBe(before + 1);
    expect(readSessions(m.home)).toHaveLength(1);
    expect(await m.sync()).toBe(0);
    expect(m.field('externalRef')).toEqual(['claude-code:s1']);
  });

  it('names the repository of the folder, and when the transcript was last written', async () => {
    const m = machine();
    writeFileSync(join(m.project, '.onebrain.json'), JSON.stringify({ repo: 'Acme-Backend' }));
    m.write('s1', said('one'));
    await m.hook('claude-code', 's1', {}, '--shared');
    await m.sync();
    expect(m.field('repo')).toEqual(['acme-backend']);
    expect(m.field('occurredAt')).toEqual([statSync(m.pathOf('s1')).mtime.toISOString()]);
    expect(m.field('folder')).toEqual([null]);
  });

  it('names the folder of ONEBRAIN_CAPTURE_FOLDER, but not for a session that is private', async () => {
    const m = machine();
    m.io.env.ONEBRAIN_CAPTURE_FOLDER = FOLDER;
    m.write('s1', said('one'));
    await m.hook('claude-code', 's1', {}, '--shared');
    m.write('s2', said('two'));
    await m.hook('claude-code', 's2', {}, '--private');
    await m.sync();
    const sent = m.calls.map(({ form }) => [form?.get('folder'), form?.get('visibility')]);
    expect(sent.sort()).toEqual([
      [null, 'private'],
      [FOLDER, null],
    ]);
  });

  it('says from the event whether the session ended', async () => {
    const m = machine();
    for (const [event, ended] of [
      ['Stop', false],
      ['SessionEnd', true],
      ['UserPromptSubmit', false],
      ['sessionEnd', true],
      [undefined, false],
    ] as const) {
      await m.hook('cursor', 's1', { hook_event_name: event });
      expect(m.state('s1')?.ended, String(event)).toBe(ended);
    }
  });

  it('does nothing for a Claude Code hook that Cursor runs, and all for its own', async () => {
    const m = machine();
    expect(await m.hook('claude-code', 's1', { cursor_version: '3.1.0' }, '--shared')).toBe(0);
    expect([m.started(), readSessions(m.home).length]).toEqual([0, 0]);
    await m.hook('cursor', 's1', { cursor_version: '3.1.0' }, '--shared');
    expect([m.started(), readSessions(m.home).length]).toEqual([1, 1]);
  });

  it("sends no subagent's transcript, and goes on with the session it worked for", async () => {
    const m = machine();
    const agent = { hook_event_name: 'SubagentStop', agent_transcript_path: '/t/agent-1.jsonl' };
    await m.hook('claude-code', 'main', agent);
    expect(readSessions(m.home).map((one) => one.path)).toEqual([m.pathOf('main')]);
    await m.hook('claude-code', 'a1', { ...agent, transcript_path: '/t/agent-1.jsonl' });
    await m.hook('claude-code', null, { ...agent, session_id: 'a1' });
    expect(readSessions(m.home).map((one) => one.path)).toEqual([m.pathOf('main')]);
    expect(m.started()).toBe(3);
  });

  it('exits 0 and prints nothing when it cannot write its files', async () => {
    const m = machine();
    rmSync(join(m.home, '.config'), { recursive: true });
    writeFileSync(join(m.home, '.config'), ''); // no folder can be made under it
    expect(await m.hook('claude-code', 's1')).toBe(0);
    expect(m.stdout() + m.stderr()).toBe('');
  });
});

describe('who may see a session', () => {
  const visibility = async (
    flags: string[],
    prepare: (m: ReturnType<typeof machine>) => Record<string, unknown> | undefined = () =>
      undefined,
  ) => {
    const m = machine();
    const input = prepare(m) ?? {};
    m.write('s1', said('one'));
    await m.hook('cursor', 's1', input, ...flags);
    await m.sync();
    expect(m.calls).toHaveLength(1);
    return m.field('visibility')[0];
  };
  const mark = (dir: string, text = '{"private":true}') => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.onebrain.json'), text);
  };

  it.each([
    [['--shared'], null],
    [['--share-captures'], null],
    [['--private'], 'private'],
    [[], 'private'], // a hook from before there was a choice
    [['--shared', '--private'], 'private'],
    [['--Shared'], 'private'],
  ])('a hook with %j', async (flags, seen) => {
    expect(await visibility(flags)).toBe(seen);
  });

  it('private in a folder marked private, or in one under it', async () => {
    expect(await visibility(['--shared'], (m) => void mark(m.project))).toBe('private');
    expect(await visibility(['--shared'], (m) => void mark(join(m.home, 'work')))).toBe('private');
  });

  it('private when any folder of the window is, not only the first', async () => {
    const roots = (m: ReturnType<typeof machine>) => {
      mark(join(m.home, 'own'));
      return { cwd: undefined, workspace_roots: [m.project, join(m.home, 'own')] };
    };
    expect(await visibility(['--shared'], roots)).toBe('private');
  });

  it('private when the folder was marked after the hook ran', async () => {
    const m = machine();
    m.write('s1', said('one'));
    await m.hook('claude-code', 's1', {}, '--shared');
    mark(m.project);
    await m.sync();
    expect(m.field('visibility')).toEqual(['private']);
    expect(m.state('s1')?.private).toBe(true);
  });

  it('private when its folder is gone the first time it is seen: nobody can ask it any more', async () => {
    const gone = (m: ReturnType<typeof machine>) => {
      const cwd = join(m.home, 'worktree');
      mark(cwd);
      rmSync(cwd, { recursive: true });
      return { cwd };
    };
    expect(await visibility(['--shared'], gone)).toBe('private');
    expect(
      await visibility(['--shared'], (m) => ({
        cwd: undefined,
        workspace_roots: [m.project, gone(m).cwd],
      })),
    ).toBe('private');
  });

  it('as its folder said while it was there, once that is gone', async () => {
    const m = machine();
    const cwd = join(m.home, 'worktree');
    for (const [id, text] of [
      ['shared', '{}'],
      ['own', '{"private":true}'],
    ] as const) {
      mark(cwd, text);
      await m.hook('claude-code', id, { cwd }, '--shared');
      rmSync(cwd, { recursive: true });
      m.write(id, said('one'));
      await m.hook('claude-code', id, { cwd, hook_event_name: 'SessionEnd' }, '--shared');
      expect(m.state(id)?.private, id).toBe(id === 'own');
      // Another folder that is gone was never asked.
      await m.hook('claude-code', id, { cwd: join(m.home, 'elsewhere') }, '--shared');
      expect(m.state(id)?.private, id).toBe(true);
    }
  });

  it('private to its end once the server said there is no capture folder', async () => {
    let folder: string | null = null;
    const m = machine((call) => stored(call, folder));
    for (const text of ['one', 'two']) {
      m.write('s1', said(text));
      await m.hook('claude-code', 's1', {}, '--shared');
      await m.sync();
      expect(m.state('s1')?.private).toBe(true);
      folder = FOLDER; // an admin sets one while the session goes on
    }
    m.write('s2', said('three'));
    await m.hook('claude-code', 's2', {}, '--shared');
    await m.sync();
    // The first part named no place, and this server keeps such a session private.
    expect(m.field('visibility')).toEqual([null, 'private', null]);
    expect(m.state('s2')?.private).toBe(false);
  });

  it('whyPrivate: what the file says there or above, and yes in doubt', () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-private-'));
    const at = (name: string, text?: string) => {
      const dir = join(home, name, 'deep', 'er');
      mkdirSync(dir, { recursive: true });
      if (text !== undefined) mark(join(home, name), text);
      return whyPrivate(dir, home) !== null;
    };
    expect(at('none')).toBe(false);
    expect(at('yes', '{"private":true}')).toBe(true);
    expect(at('no', '{"private":false}')).toBe(false);
    expect(at('silent', '{"scope":["a"]}')).toBe(false);
    expect(at('word', '{"private":"yes"}')).toBe(true);
    expect(at('broken', '{"private":tr')).toBe(true);
    expect(at('list', '[]')).toBe(true);
    expect(at('large', JSON.stringify({ pad: 'p'.repeat(300_000) }))).toBe(true);
    mkdirSync(join(home, 'folder', '.onebrain.json'), { recursive: true });
    expect(at('folder')).toBe(true);
    // A folder below cannot take back what one above says.
    mark(join(home, 'yes', 'deep'), '{"private":false}');
    expect(whyPrivate(join(home, 'yes', 'deep'), home) !== null).toBe(true);
    // Of one that is gone only the folders above still speak: the hook takes it for private when
    // it never saw it there.
    expect(whyPrivate(join(home, 'none', 'gone'), home) !== null).toBe(false);
    expect(whyPrivate(join(home, 'yes', 'gone'), home) !== null).toBe(true);
    expect(whyPrivate(null, home) !== null).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('finds the mark through a link to the folder', () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-private-'));
    mark(join(home, 'own'));
    mkdirSync(join(home, 'own', 'app'));
    symlinkSync(join(home, 'own', 'app'), join(home, 'link'));
    expect(whyPrivate(join(home, 'link'), home) !== null).toBe(true);
  });
});

describe('capture --sync', () => {
  /** sendPart, for the target of its Io. */
  const sender = (io: Io) => {
    const send = sendPart(io);
    return (part: Omit<Parameters<SendPart>[0], 'target'>) =>
      send({ ...part, target: targetOf(io).id });
  };
  const PART = {
    ref: 'claude-code:s1',
    content: Buffer.from(said('one')),
    path: '/work/s1.jsonl',
    private: false,
    cwd: '/work/app',
    occurredAt: '2026-12-01T00:00:00.000Z',
  };
  /** An Io whose client is the one the CLI builds, on `fetchFn`. */
  const real = (fetchFn: typeof fetch, env: Record<string, string> = {}): Io => {
    const t = testIo();
    vi.stubGlobal('fetch', fetchFn);
    return {
      ...t.io,
      client: (options) =>
        getClient({
          ...options,
          env: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso', ...env },
          home: t.home,
        }),
    };
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('takes nothing beside it', async () => {
    const t = testIo();
    for (const args of [
      ['--sync', 'a.jsonl'],
      ['--sync', '--private'],
      ['--sync', '--ref', 'x'],
    ]) {
      expect(await capture.run(args, t.io)).toBe(2);
    }
    expect(t.stderr()).toContain('onebrain capture --sync');
  });

  it("answers the server's status and its Retry-After, and leaves trying again to the sender", async () => {
    const calls: FakeCall[] = [];
    let retryAfter: string | null = '17';
    const busy = (): FakeReply => ({
      status: 503,
      body: { error: { code: 'busy', message: 'Busy' } },
      headers: retryAfter === null ? {} : { 'Retry-After': retryAfter },
    });
    const send = sender(real(fakeFetch({ [SOURCES]: busy }, calls)));
    expect(await send(PART)).toEqual({ status: 503, retryAfter: 17 });
    for (retryAfter of [null, 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      expect(await send(PART)).toEqual({ status: 503, retryAfter: null });
    }
    expect(calls).toHaveLength(3);
  });

  it('answers what the workspace lookup said, and 401 when nobody is signed in', async () => {
    const calls: FakeCall[] = [];
    const me = () => ({ status: 503, body: { error: { code: 'busy', message: 'Busy' } } });
    const send = sender(real(fakeFetch({ 'GET /v1/me': me }, calls), { ONEBRAIN_WORKSPACE: '' }));
    expect(await send(PART)).toEqual({ status: 503, retryAfter: null });
    expect(calls).toHaveLength(1);
    const signedOut = {
      ...testIo().io,
      client: () => Promise.reject(new SignedOut('Not signed in.')),
    };
    expect(await sender(signedOut)(PART)).toEqual({ status: 401, retryAfter: null });
  });

  it('answers 401 for a token no request can carry: no wait mends it', async () => {
    const calls: FakeCall[] = [];
    const send = sender(real(fakeFetch({}, calls), { ONEBRAIN_TOKEN: 'a “quoted” token' }));
    expect(await send(PART)).toEqual({ status: 401, retryAfter: null });
    expect(calls).toEqual([]);
  });

  it('sends nothing when the sign-in changed since the sender looked', async () => {
    const calls: FakeCall[] = [];
    const io = real(fakeFetch({ [SOURCES]: stored }, calls));
    await expect(sendPart(io)({ ...PART, target: 'another' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('does not take a folder that is not there for a sign-in the server refuses', async () => {
    const answers = (message: string) => {
      const error = { code: 'not_found', message };
      const { api } = fakeApi({ [SOURCES]: () => ({ status: 404, body: { error } }) });
      const { io } = testIo({ api, env: { ONEBRAIN_CAPTURE_FOLDER: FOLDER } });
      return sender(io)(PART);
    };
    expect(await answers(`No folder at ${FOLDER}`)).toMatchObject({ kept: 'no_folder' });
    expect(await answers('No such workspace')).toMatchObject({ status: 404, own: true });
  });

  it('gives a large part more time: one second for every 50 KB', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const send = sender({ ...testIo().io, client: () => new Promise(() => {}) });
    let over = false;
    const sent = send({ ...PART, content: Buffer.alloc(4_000_000) }).catch(() => {
      over = true;
    });
    await vi.advanceTimersByTimeAsync(99_000);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await sent;
    expect(over).toBe(true);
  });

  it.each(['the post', 'the lookup'])('ends %s after 20 seconds', async (which) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let ended = 0;
    let asked: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const never = ((input: Request, init?: RequestInit) =>
      new Promise((_, reject) => {
        for (const signal of [input.signal, init?.signal]) {
          signal?.addEventListener('abort', () => {
            ended += 1;
            reject(signal.reason);
          });
        }
        asked();
      })) as typeof fetch;
    const send = sender(real(never, which === 'the lookup' ? { ONEBRAIN_WORKSPACE: '' } : {}));
    let outcome = 'waits';
    const sent = send(PART).then(
      () => 'answered',
      () => 'gave up',
    );
    void sent.then((how) => {
      outcome = how;
    });
    await waiting;
    await vi.advanceTimersByTimeAsync(19_000);
    expect([outcome, ended]).toEqual(['waits', 0]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await sent).toBe('gave up');
    expect(ended).toBeGreaterThan(0);
  });

  it('gives up after 20 seconds on a sign-in that does not answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const send = sender({ ...testIo().io, client: () => new Promise(() => {}) });
    const sent = expect(send(PART)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    await sent;
  });

  it('leaves a request with a limit of its own alone: cut off, a renewal would end the sign-in', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal('fetch', (_: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise(() => {});
    });
    const own = new AbortController();
    const send = sender({
      ...testIo().io,
      client: async ({ fetch: bounded = fetch } = {}) => {
        void bounded('https://issuer.test/token', { method: 'POST', signal: own.signal });
        void bounded('https://api.test/v1/me');
        return new Promise(() => {});
      },
    });
    const sent = expect(send(PART)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    await sent;
    expect(signals[0]).toBe(own.signal);
    expect(signals.map((signal) => signal?.aborted)).toEqual([false, true]);
  });

  it('says what stopped it by its code, and nothing of what it read', async () => {
    const m = machine(() => ({
      status: 401,
      body: { error: { code: 'unauthorized', message: 'No: one' } },
    }));
    m.write('s1', said('one word'));
    await m.hook('claude-code', 's1', {}, '--shared');
    expect(await m.sync()).toBe(1);
    expect(m.stderr()).toBe('capture --sync: stopped (401)\n');
    expect(captureStatus(m.home).stopped).toBe('401');
    expect(logOf(m.home)).toMatch(/^\S+Z claude-code:s1 \d+ bytes: 401, stopped\n$/);
  });

  it('says only the code of an error of its own files', async () => {
    const t = testIo();
    writeFileSync(join(t.home, '.config'), '');
    expect(await syncCaptures(t.io)).toBe(1);
    expect(t.stderr()).toMatch(/^capture --sync: stopped \([A-Z]+\)\n$/);
  });
});

describe('masking', () => {
  // The server masks what arrives once more, and stores what that gives.
  const LINES = [
    `sshpass -p ${PASSWORD} ssh root@host`,
    `sshpass -p '${PASSWORD}' ssh root@host`,
    `the admin password is ${PASSWORD} for now`,
    `SMTP_PASSWORD=${PASSWORD}`,
    `db:\n  password: ${PASSWORD}\n`,
    `{"user": "app", "password": "${PASSWORD}"}`,
    `mysql -u root -p${PASSWORD} shop`,
    `psql --password ${PASSWORD} -h db.example.test`,
    `Cookie: appSession=${HEX}`,
    `curl -s https://api.example.test/me -b 'sid=${HEX}'`,
    `token file holds ${HEX}`,
    `the key is ${AWS} for now`,
    `export ONEBRAIN_API_KEY=${OWN}`,
    `mail ${EMAIL} or call +44 20 7946 0958`,
    `${['4242', '4242', '4242', '4242'].join('')}+44 20 7946 0958`,
    `password: [redacted:secret] and password: ${PASSWORD}`,
    `curl -u "admin:${PASSWORD}" https://api.example.test/me`,
    `curl --user ${EMAIL} https://api.example.test/me`,
  ];
  const mask = (text: string) => redact(text, { toolOutput: true }).text;
  const SHAPES: [string, (text: string) => string][] = [
    ['as it is', (text) => text],
    ['in a message', said],
    ['in a command', ran],
    ['in JSON in a record', (text) => said(JSON.stringify({ command: text }))],
  ];

  it.each(SHAPES)('masks twice what it masks once, %s', (_, shape) => {
    for (const text of LINES) {
      const once = mask(shape(text));
      expect(once, text).toContain('[redacted:');
      expect(mask(once), text).toBe(once);
    }
    const all = mask(LINES.map(shape).join('\n'));
    expect(mask(all)).toBe(all);
    for (const secret of SECRETS) expect(all).not.toContain(secret);
  });
});

describe('the processes', () => {
  const pids: number[] = [];
  afterEach(() => {
    // Each sender was started by a hook of this file, and its id read from this file's own homes.
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  });
  const until = async (what: string, done: () => boolean, seen: () => unknown) => {
    for (const end = Date.now() + 40_000; !done(); ) {
      if (Date.now() > end) throw new Error(`waited 40 s for ${what}: ${JSON.stringify(seen())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  /** The senders that hold a lock of this home, one per target. */
  const sendersOf = (home: string): number[] => {
    const dir = join(home, '.config/onebrain');
    const found = readdirSync(dir).flatMap((name) => {
      try {
        const lock = /^capture-.+\.lock$/.test(name) ? readFileSync(join(dir, name), 'utf8') : '{}';
        const { pid } = JSON.parse(lock) as { pid?: number };
        return pid === undefined ? [] : [pid];
      } catch {
        return []; // released, or just being written
      }
    });
    pids.push(...found.filter((pid) => !pids.includes(pid)));
    return found;
  };
  const senderOf = (home: string): number | null => sendersOf(home)[0] ?? null;
  const isGone = (pid: number) => {
    try {
      process.kill(pid, 0);
      return startOf(pid) === 'ended'; // nobody asked for its exit code yet
    } catch {
      return true;
    }
  };
  const old = (path: string) => utimesSync(path, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  const runHook = (home: string, args: string[], input: unknown, env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--no-warnings', CLI, 'init', 'hook', ...args], {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...homeVars(home),
          ...env,
        },
      });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (out += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end(JSON.stringify(input));
    });

  it('one sender goes on in the background, and the next hook replaces one that was killed', async () => {
    const calls: FakeCall[] = [];
    const server = await serveFake({
      [SOURCES]: (call) => {
        calls.push(call);
        return stored(call);
      },
    });
    try {
      const home = mkdtempSync(join(tmpdir(), 'onebrain-hook-'));
      const env = { ONEBRAIN_URL: server.url, ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' };
      const input = (id: string) => ({
        session_id: id,
        transcript_path: join(home, `${id}.jsonl`),
        cwd: home,
        hook_event_name: 'Stop',
      });
      const hook = async (id: string) => {
        const args = ['claude-code', '--shared'];
        expect(await runHook(home, args, input(id), env)).toEqual({ code: 0, out: '' });
      };
      const refs = () => calls.map((call) => call.form?.get('externalRef'));
      /** How many parts the sender is done with: its log line is the last it does for one. */
      const done = () => logOf(home).split('\n').length - 1;

      const [a, b] = [join(home, 'a.jsonl'), join(home, 'b.jsonl')];
      await hook('a'); // it starts, and nothing is said yet
      writeFileSync(a, said(`one ${AWS}`));
      old(a);
      await hook('a');
      await until('the first part', () => done() === 1, refs);
      const first = senderOf(home);
      expect(first).not.toBeNull();
      if (process.platform !== 'win32') {
        // It leads a process group of its own: what ends the client's does not end it.
        expect(() => process.kill(-(first as number), 0)).not.toThrow();
      }

      appendFileSync(a, said('two'));
      old(a);
      await hook('a');
      await until('the second part', () => done() === 2, refs);
      expect(senderOf(home)).toBe(first); // no second one

      // It dies with a part still to send. The hook of another session starts the next one.
      process.kill(first as number, 'SIGKILL');
      await until(
        'its end',
        () => isGone(first as number),
        () => first,
      );
      appendFileSync(a, said('three'));
      old(a);
      writeFileSync(b, said('four'));
      old(b);
      await hook('b');
      await until('both sessions', () => done() === 4, refs);
      expect(senderOf(home)).not.toBe(first);
      expect(refs().slice(0, 2)).toEqual(['claude-code:a', 'claude-code:a#part-2']);
      expect(refs().slice(2).sort()).toEqual(['claude-code:a#part-3', 'claude-code:b']);
      const [one] = calls.map((call) => call.form?.get('content') as Blob);
      expect(await one?.text()).toContain('one [redacted:secret]');
      // Ids, sizes and codes: no text of a session, no path, no key.
      for (const line of logOf(home).trimEnd().split('\n')) {
        expect(line).toMatch(/^\S+Z claude-code:[ab](#part-\d)? \d+ bytes: 201$/);
      }
    } finally {
      await server.stop();
    }
  }, 120_000);

  it('takes each session where its own hook pointed: two people and three workspaces on one machine', async () => {
    const [ana, ben] = [OWN, OWN.replace('Zz9', 'Aa1')];
    const posted: string[] = [];
    const slugOf = (call: FakeCall) =>
      call.headers.get('authorization')?.endsWith(ana) ? 'a' : 'b';
    const store = (call: FakeCall) => {
      const { path, headers, form } = call;
      posted.push(
        [form?.get('externalRef'), path.split('/')[3], headers.get('authorization')].join(),
      );
      return stored(call);
    };
    const server = await serveFake({
      'GET /v1/me': (call) => ({
        body: { currentWorkspace: { slug: slugOf(call) }, workspaces: [] },
      }),
      ...Object.fromEntries(
        ['a', 'b', 'team-a', 'team-b', 'team-c'].map((slug) => [
          `POST /v1/workspaces/${slug}/sources`,
          store,
        ]),
      ),
    });
    try {
      const home = mkdtempSync(join(tmpdir(), 'onebrain-hook-'));
      const shells: Record<string, Record<string, string>> = {
        ana: { ONEBRAIN_API_KEY: ana },
        ben: { ONEBRAIN_API_KEY: ben },
        one: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'team-a' },
        two: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'team-b' },
        flag: { ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'team-b' },
      };
      const hook = async (id: string, text: string) => {
        const path = join(home, `${id}.jsonl`);
        if (text !== '') {
          appendFileSync(path, said(text));
          old(path);
        }
        const input = { session_id: id, transcript_path: path, cwd: home, hook_event_name: 'Stop' };
        const env = { ONEBRAIN_URL: server.url, ...shells[id] };
        // The flag goes before the variable, in the sender the hook starts too.
        const flag = id === 'flag' ? ['--workspace', 'team-c'] : [];
        const args = ['claude-code', '--shared', ...flag];
        expect(await runHook(home, args, input, env)).toEqual({ code: 0, out: '' });
      };
      const wanted = (part: string) => [
        `claude-code:ana${part},a,Bearer ${ana}`,
        `claude-code:ben${part},b,Bearer ${ben}`,
        `claude-code:flag${part},team-c,Bearer tok`,
        `claude-code:one${part},team-a,Bearer tok`,
        `claude-code:two${part},team-b,Bearer tok`,
      ];
      for (const id of Object.keys(shells)) await hook(id, ''); // each starts
      for (const id of Object.keys(shells)) await hook(id, 'one');
      await until(
        'the first parts',
        () => posted.length >= 5,
        () => posted,
      );
      expect(posted.splice(0).sort()).toEqual(wanted(''));
      expect(new Set(sendersOf(home)).size).toBe(5); // side by side
      for (const id of Object.keys(shells).reverse()) await hook(id, 'two');
      await until(
        'the second parts',
        () => posted.length >= 5,
        () => posted,
      );
      expect(posted.sort()).toEqual(wanted('#part-2'));
      // The senders note it after the server answered: a file of theirs may go while it is read.
      const noted = () => logOf(home).split('\n').length - 1;
      await until('the notes of all ten parts', () => noted() === 10, noted);
      // No file of ours says whose a session is in a way that gives the key away.
      const dir = join(home, '.config/onebrain');
      for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        if (!statSync(join(dir, name)).isFile()) continue;
        expect(readFileSync(join(dir, name), 'utf8'), name).not.toMatch(
          new RegExp(`${ana}|${ben}`),
        );
      }
    } finally {
      await server.stop();
    }
  }, 120_000);

  it.skipIf(process.platform === 'win32')(
    'a hook started in a folder that was deleted exits 0, prints nothing and notes the session',
    () => {
      const home = mkdtempSync(join(tmpdir(), 'onebrain-hook-'));
      const folder = join(home, 'worktree');
      mkdirSync(folder);
      const env = { PATH: process.env.PATH, ...homeVars(home), ONEBRAIN_TOKEN: 'tok' };
      const input = { session_id: 's1', transcript_path: join(home, 's1.jsonl') };
      holdLock(home, env);
      // Node enters the folder, deletes it and starts the hook from there: no shell reads a path.
      const gone = [
        'const [folder, program, ...args] = process.argv.slice(1);',
        'process.chdir(folder);',
        "require('node:fs').rmdirSync(folder);",
        "const ran = require('node:child_process').spawnSync(program, args, { stdio: 'inherit' });",
        'process.exit(ran.status ?? 1);',
      ].join('\n');
      const command = [process.execPath, '--no-warnings', CLI, 'init', 'hook', 'codex', '--shared'];
      const ran = spawnSync(process.execPath, ['-e', gone, folder, ...command], {
        env,
        input: JSON.stringify(input),
        encoding: 'utf8',
      });
      expect([ran.status, ran.stdout, ran.stderr]).toEqual([0, '', '']);
      // Nobody can say which folder it was.
      expect(readSessions(home).map((one) => one.private)).toEqual([true]);
    },
  );

  /** This process as the sender of a home, so that a hook does its own work only. */
  const holdLock = (home: string, env: Record<string, string | undefined>) =>
    writeFileSync(
      senderLock(home, targetOf({ home, env })),
      JSON.stringify({ pid: process.pid, started: null, id: 'x' }),
    );

  it('a hook reads nothing of the transcript: 50 MB cost it under 100 ms of work', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-hook-'));
    const transcript = join(home, 's1.jsonl');
    writeFileSync(transcript, said('one'));
    truncateSync(transcript, 50 * 1024 * 1024);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...homeVars(home) };
    holdLock(home, env);
    const input = JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: home });
    // What the process itself did, told as it ends: its processor time, which other work on the
    // machine does not add to as it does to the clock, and on Linux the bytes it read.
    const tell = `import { readFileSync, writeFileSync } from 'node:fs';
      process.on('exit', () => {
        const { user, system } = process.cpuUsage();
        const io = process.platform === 'linux' ? readFileSync('/proc/self/io', 'utf8') : 'rchar: 0';
        writeFileSync(process.env.TELL, JSON.stringify([(user + system) / 1000, Number(/rchar: (\\d+)/.exec(io)[1])]));
      });`;
    const work = async (client: string) => {
      const told = join(home, `told-${client}.json`);
      const load = `data:text/javascript,${encodeURIComponent(tell)}`;
      const args = ['--no-warnings', '--import', load, CLI, 'init', 'hook', client, '--shared'];
      const ran = spawn(process.execPath, args, {
        env: { ...env, TELL: told },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const ended = new Promise((resolve) => ran.on('close', resolve));
      ran.stdin.end(input);
      expect(await ended).toBe(0);
      return JSON.parse(readFileSync(told, 'utf8')) as [number, number];
    };
    // The least of seven runs. A client nobody knows ends the hook as soon as Node and the CLI have
    // started. The two run side by side: the machine is as busy for the one as for the other, and 14
    // starts one after the other took most of a minute on a busy one.
    const runs: { start: [number, number]; hook: [number, number] }[] = [];
    for (let i = 0; i < 7; i += 1) {
      const [start, hook] = await Promise.all([work('nobody'), work('claude-code')]);
      runs.push({ start, hook });
    }
    const least = (what: 'start' | 'hook') =>
      [0, 1].map((n) => Math.min(...runs.map((run) => run[what][n] as number))) as [number, number];
    const [start, hook] = [least('start'), least('hook')];
    expect(readSessions(home)).toHaveLength(1);
    expect(existsSync(join(home, '.config/onebrain/capture.log'))).toBe(false); // none was started
    expect(hook[0] - start[0]).toBeLessThan(100);
    expect(hook[1] - start[1]).toBeLessThan(1024 * 1024);
  }, 120_000);

  it.skipIf(process.platform === 'win32')('never opens it at all', async () => {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-hook-'));
    const pipe = join(home, 's1.jsonl');
    expect(spawnSync('mkfifo', [pipe]).status).toBe(0); // opening it to read would wait for ever
    registerSession(home, {
      client: 'codex',
      sessionId: 'x',
      path: join(home, 'x'),
      cwd: home,
      private: true,
    });
    let started = 0;
    const input = { session_id: 's1', transcript_path: pipe, cwd: home };
    // First as a process: one that waits can be ended, and this one cannot end itself.
    const env = { PATH: process.env.PATH, ...homeVars(home) };
    holdLock(home, env);
    const command = ['--no-warnings', CLI, 'init', 'hook', 'claude-code'];
    const ran = spawnSync(process.execPath, command, {
      env,
      input: JSON.stringify(input),
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });
    expect(ran.status).toBe(0);
    const { io } = testIo({ home, stdin: JSON.stringify(input) });
    expect(
      await handleHook(['claude-code'], io, () => {
        started += 1;
      }),
    ).toBe(0);
    expect([started, readSessions(home).length]).toEqual([1, 2]);
  });
});
