// DEV-32651: a shared box sends its sessions with a key that may only `remember`. Such a key may not ask
// which workspace it opens (GET /v1/me needs `read`), so ONEBRAIN_WORKSPACE names it, and the server still
// decides: it takes the key in its own workspace alone. A server over real HTTP, with the words of the real one.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureStatus } from '../src/capture/state.ts';
import { targetOf } from '../src/capture/target.ts';
import { getClient, type Io } from '../src/client.ts';
import capture, { syncCaptures } from '../src/commands/capture.ts';
import privateCommand from '../src/commands/private.ts';
import search from '../src/commands/search.ts';
import status from '../src/commands/status.ts';
import { main } from '../src/main.ts';
import { keyId, keyWorkspaces } from '../src/sign-in.ts';
import { type FakeCall, type FakeReply, type FakeRoutes, serveFake, testIo } from './helpers.ts';
import { later, MINUTE, machine, PROXY } from './support/team-machine.ts';

// The Python script of this machine is not asked.
vi.mock('../src/capture/from-script.ts', async (original) => ({
  ...(await original<typeof import('../src/capture/from-script.ts')>()),
  scriptRuns: () => false,
  scriptExcludedDirs: () => [],
  adoptScriptState: () => null,
}));

const KEY = 'ob_box';
const NAME_IT =
  'This agent key may not ask which workspace it belongs to: set ONEBRAIN_WORKSPACE=<workspace>.';
const WRONG =
  'The server has no workspace acme for this agent key: set ONEBRAIN_WORKSPACE to the one it belongs to.';

const refusal = (status: number, code: string, message: string, more: object = {}): FakeReply => ({
  status,
  body: { error: { code, message, ...more } },
});
const lacks = (scope: string) =>
  refusal(403, 'insufficient_scope', `This key does not have the ${scope} scope`, {
    access: { need: { kind: 'scope', scope } },
  });

const stops: (() => Promise<void>)[] = [];

/** A server with the workspaces kenso and acme. The key belongs to kenso. */
async function server(...scopes: ('read' | 'remember')[]) {
  const calls: string[] = [];
  const got: string[] = [];
  const instead: { all?: FakeReply | undefined } = {};
  const may = (scope: 'read' | 'remember', answer: (call: FakeCall) => unknown) => {
    return async (call: FakeCall): Promise<FakeReply> =>
      scopes.includes(scope) ? { body: await answer(call) } : lacks(scope);
  };
  const own: FakeRoutes = {
    // As the real one: a key that may only send gets it too.
    'GET capture/config': may(scopes.includes('read') ? 'read' : 'remember', () => ({
      captureFolder: 'sessions',
    })),
    'GET status': may('read', () => ({ ok: true, problems: [], machines: [] })),
    'POST search': may('read', () => ({ data: [], vector: true })),
    'POST sources': may('remember', async (call) => {
      const text = await new Response(call.form?.get('content') ?? '').text();
      got.push(...[...text.matchAll(/<<([^>]*)>>/g)].map(([, words = '']) => words));
      return { id: 's1', folder: 'sessions' };
    }),
  };
  const routes: FakeRoutes = {
    'GET /v1/me': may('read', () => ({
      actsFor: null,
      currentWorkspace: { slug: 'kenso' },
      workspaces: [{ slug: 'kenso' }],
    })),
    'GET /v1/device': may('read', () => ({ workspace: 'kenso', agent: { id: 'a', name: 'box' } })),
  };
  for (const [route, answer] of Object.entries(own)) {
    const [method, path] = route.split(' ');
    routes[`${method} /v1/workspaces/kenso/${path}`] = answer;
    // Before any scope, and in the same words as for a workspace that is not there.
    routes[`${method} /v1/workspaces/acme/${path}`] = () =>
      refusal(404, 'not_found', 'No such workspace');
  }
  const { url, stop } = await serveFake(
    Object.fromEntries(
      Object.entries(routes).map(([route, answer]) => [
        route,
        (call: FakeCall) => {
          calls.push(`${call.method} ${call.path.replace('/v1/workspaces/', '')}`);
          if (instead.all) return instead.all;
          if (call.headers.get('authorization') !== `Bearer ${KEY}`) {
            return refusal(401, 'unauthorized', 'The agent key is not valid');
          }
          return answer(call);
        },
      ]),
    ),
  );
  stops.push(stop);
  return { url, calls, got, instead };
}

/** A box with that key in its environment, and the commands as `onebrain` runs them. */
function box(url: string, workspace?: string) {
  const env: Record<string, string> = { ONEBRAIN_URL: url, ONEBRAIN_API_KEY: KEY };
  if (workspace) env.ONEBRAIN_WORKSPACE = workspace;
  const m = machine(env);
  const ioFor = (flag: string | null = null) => {
    const one = testIo({ home: m.home, env: m.env });
    const client: Io['client'] = (options) =>
      getClient({ ...options, env: one.io.env, home: m.home, workspace: flag });
    return { ...one, io: { ...one.io, client, workspace: flag } };
  };
  return {
    ...m,
    /** `onebrain <args>`, and all it says. */
    cli: async (args: string[], flag: string | null = null) => {
      const { io, stdout, stderr } = ioFor(flag);
      const code = await main(args, io, [capture, privateCommand, search, status]);
      return { code, out: stdout(), err: stderr() };
    },
    /** `onebrain capture --sync`, until it would wait for something. */
    sync: async () => {
      const { io, stdout, stderr } = ioFor();
      const sleep = () => Promise.reject(new Error('done'));
      const code = await syncCaptures(io, { sleep, now: () => Date.now() });
      return { code, out: stdout(), err: stderr() };
    },
    /** A session that a hook noted and nobody sent yet. */
    waits: async (name: string, words: string) => {
      m.say('claude-code', name, words);
      await m.hook('claude-code', name);
    },
    known: () => keyWorkspaces(m.home)[keyId(KEY, url)],
    transcript: () => {
      const path = join(m.home, 'talk.jsonl');
      writeFileSync(path, m.lineOf('claude-code', 'by hand'));
      return path;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now(), shouldAdvanceTime: true });
});
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of stops.splice(0)) await stop();
});

describe('a key that may only remember, with ONEBRAIN_WORKSPACE', () => {
  it('sends the sessions with capture --sync, and asks for its workspace once', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    // The hook notes a session under the same target with or without the variable: none is left behind.
    expect(targetOf(b.io()).id).toBe(
      targetOf({ ...b.io(), env: { ...b.env, ONEBRAIN_WORKSPACE: '' } }).id,
    );
    await b.hook('claude-code', '1', 'SessionStart');
    await b.waits('1', 'one');
    await b.sync();
    await b.waits('1', 'two');
    await b.sync();
    expect(s.got).toEqual(['one', 'two']);
    expect(captureStatus(b.home)).toMatchObject({ waiting: 0, stopped: null });
    // Each refused question is a line in the server's audit log: a sender must not ask before each part.
    expect(s.calls.filter((call) => call === 'GET /v1/me')).toHaveLength(1);
    expect(s.calls.slice(0, 2)).toEqual(['GET /v1/me', 'GET kenso/capture/config']);
    expect(b.known()).toBe('kenso');
    // The proof of a sign-in for who sets a box up: this file is there once the server answered.
    const { id } = targetOf(b.io());
    expect(existsSync(join(b.home, '.config/onebrain', `capture-${id}.config.json`))).toBe(true);
  });

  it('sends a transcript with capture <file>, also with --workspace in the place of the variable', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    expect(await b.cli(['capture', b.transcript()])).toMatchObject({ code: 0, out: 's1\n' });
    const c = box(s.url);
    expect(await c.cli(['capture', c.transcript()], 'kenso')).toMatchObject({ code: 0 });
    // The flag comes before the variable.
    const d = box(s.url, 'acme');
    expect(await d.cli(['capture', d.transcript()], 'kenso')).toMatchObject({ code: 0 });
    expect(s.got).toEqual(['by hand', 'by hand', 'by hand']);
  });

  it('sets the hooks up with capture on, and lists the marks with private --list, which asks nobody', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    const on = await b.cli(['capture', 'on']);
    expect(on).toMatchObject({ code: 0, err: '' });
    expect(on.out).toContain('Session capture is on: Claude Code');
    expect(readFileSync(join(b.home, '.claude/settings.json'), 'utf8')).toContain('init hook');
    s.calls.length = 0;
    expect(await b.cli(['private', '--list'])).toMatchObject({ code: 0 });
    expect(await b.cli(['capture', 'status'])).toMatchObject({ code: 0 });
    expect(s.calls).toEqual([]);
  });

  it('shows with status what it can, and says in one sentence what needs read', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    await b.hook('claude-code', '1', 'SessionStart');
    await b.waits('1', 'one');
    const { code, out, err } = await b.cli(['status']);
    expect({ code, err }).toEqual({ code: 1, err: '' }); // whether all is fine there it cannot tell
    const NEEDS =
      'This key may not read, so what the server needs and your machines are not shown.';
    expect(out.split('\n')).toEqual([
      `Signed in to ${s.url} (workspace kenso), but this machine has no key of its own.`,
      'This machine: no capture yet, 1 session waits to be sent.',
      NEEDS,
      '',
    ]);
    const json = JSON.parse((await b.cli(['status', '--json'])).out);
    expect(json).toMatchObject({
      ok: false,
      connected: { url: s.url, workspace: 'kenso' },
      capture: { waiting: 1 },
      server: null,
      serverNotShown: NEEDS,
    });
    expect(json).not.toHaveProperty('notConnected');
  });

  it('keeps the workspace it knows after a command that needs read, and says what that lacks', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    await b.cli(['capture', b.transcript()]);
    expect(await b.cli(['search', 'renewal'])).toMatchObject({
      code: 1,
      err: 'error: insufficient_scope: This key does not have the read scope\n',
    });
    await b.cli(['status']);
    expect(b.known()).toBe('kenso');
  });

  it('goes on after something before the server refused it, once that is out of the way', async () => {
    const s = await server('remember');
    const b = box(s.url, 'kenso');
    await b.hook('claude-code', '1', 'SessionStart');
    await b.waits('1', 'one');
    await b.sync();
    s.instead.all = PROXY;
    // The team's settings are still fresh, so the next run does not ask for them: only the check after a
    // refusal (refusedBy) can find the workspace again, which that 401 made this machine forget.
    later(5 * MINUTE);
    await b.waits('1', 'two');
    expect((await b.sync()).err).toBe('capture --sync: stopped (401)\n');
    expect(b.known()).toBeUndefined();
    s.instead.all = undefined;
    later(MINUTE);
    await b.sync();
    expect(s.got).toEqual(['one', 'two']);
    expect(captureStatus(b.home)).toMatchObject({ waiting: 0, stopped: null });
  });
});

describe('a key that may only remember, with no workspace named', () => {
  it('says to set ONEBRAIN_WORKSPACE, and what waits goes as soon as it is', async () => {
    const s = await server('remember');
    const b = box(s.url);
    await b.hook('claude-code', '1', 'SessionStart');
    await b.waits('1', 'one');
    expect(await b.sync()).toEqual({ code: 1, out: '', err: `capture --sync: ${NAME_IT}\n` });
    expect(s.calls).toEqual(['GET /v1/me']);
    b.env.ONEBRAIN_WORKSPACE = 'kenso';
    await b.sync();
    expect(s.got).toEqual(['one']);
  });

  it('says so in every command of a capture box', async () => {
    const s = await server('remember');
    const b = box(s.url);
    const byHand = await b.cli(['capture', b.transcript()]);
    expect(byHand.code).toBe(1);
    expect(byHand.err.endsWith(`\nerror: ${NAME_IT}\n`)).toBe(true);
    expect(await b.cli(['capture', 'on'])).toEqual({
      code: 1,
      out: '',
      err: `error: Nothing was changed. ${NAME_IT}\n`,
    });
    expect((await b.cli(['status'])).out).toBe(
      `Not connected to ${s.url}: ${NAME_IT}\nThis machine: no capture yet, nothing waits to be sent.\n`,
    );
    expect(s.got).toEqual([]);
  });
});

describe('a key that may only remember, with the name of another workspace', () => {
  it('is refused by the server, the command says so, and what waits goes once the name is right', async () => {
    const s = await server('remember');
    const b = box(s.url, 'acme');
    await b.hook('claude-code', '1', 'SessionStart');
    await b.waits('1', 'one');
    expect(await b.sync()).toEqual({ code: 1, out: '', err: `capture --sync: ${WRONG}\n` });
    // Nothing of a session goes to a workspace that is not the key's.
    expect(s.calls).toEqual(['GET /v1/me', 'GET acme/capture/config']);
    expect(captureStatus(b.home)).toMatchObject({ waiting: 1, stopped: null });
    expect(b.known()).toBeUndefined();
    b.env.ONEBRAIN_WORKSPACE = 'kenso';
    await b.sync();
    expect(s.got).toEqual(['one']);
  });

  it('says so in every command of a capture box, also after the right one was known', async () => {
    const s = await server('remember');
    const b = box(s.url, 'acme');
    expect((await b.cli(['capture', b.transcript()])).err).toContain(`error: ${WRONG}\n`);
    expect((await b.cli(['capture', 'on'])).err).toBe(`error: Nothing was changed. ${WRONG}\n`);
    expect((await b.cli(['status'])).out).toContain(`Not connected to ${s.url}: ${WRONG}\n`);
    expect(s.got).toEqual([]);
    b.env.ONEBRAIN_WORKSPACE = 'kenso';
    await b.cli(['capture', b.transcript()]);
    // Another --workspace is refused on the server's word, not on a remembered one.
    s.calls.length = 0;
    expect((await b.cli(['capture', b.transcript()], 'acme')).err).toContain(`error: ${WRONG}\n`);
    expect(s.calls).toEqual(['GET /v1/me', 'POST acme/sources']);
    expect(s.got).toEqual(['by hand']);
  });
});

describe('a key that may read', () => {
  it('goes by the lookup, whatever the variable says, and refuses another --workspace as before', async () => {
    const s = await server('read', 'remember');
    const b = box(s.url, 'acme');
    expect(await b.cli(['capture', b.transcript()])).toMatchObject({ code: 0 });
    expect(s.calls).toEqual(['GET /v1/me', 'POST kenso/sources']);
    s.calls.length = 0;
    const { code, err } = await b.cli(['capture', b.transcript()], 'acme');
    expect(code).toBe(2);
    expect(err).toContain('error: This agent key belongs to workspace kenso.\n');
    expect(s.calls).toEqual(['GET /v1/me']);
  });

  it('is not taken to the named workspace when the lookup fails for another reason', async () => {
    const s = await server('read', 'remember');
    const b = box(s.url, 'kenso');
    for (const reply of [refusal(403, 'forbidden', 'No'), refusal(500, 'internal_error', 'No')]) {
      s.instead.all = reply;
      s.calls.length = 0;
      expect(await b.cli(['capture', b.transcript()])).toMatchObject({ code: 1 });
      expect(s.calls).toEqual(['GET /v1/me']);
    }
  });
});
