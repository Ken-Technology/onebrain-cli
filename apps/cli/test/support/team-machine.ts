// A team's server and a computer with all four clients, for tests of what goes to whom (DEV-32571): the
// commands as they are over real HTTP, and session files in the formats of their clients.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, vi } from 'vitest';
import { captureStatus, readSessions, updateSession } from '../../src/capture/state.ts';
import { targetOf } from '../../src/capture/target.ts';
import { type Command, getClient, type Io } from '../../src/client.ts';
import capture, { syncCaptures } from '../../src/commands/capture.ts';
import connectCommand from '../../src/commands/connect.ts';
import { disconnect } from '../../src/commands/disconnect.ts';
import { handleHook } from '../../src/commands/init.ts';
import login from '../../src/commands/login.ts';
import recall from '../../src/commands/recall.ts';
import { captureLines } from '../../src/commands/status.ts';
import workspace from '../../src/commands/workspace.ts';
import { clock } from '../../src/hook.ts';
import { type FakeCall, type FakeReply, type FakeRoutes, serveFake, testIo } from '../helpers.ts';
import { oldInit } from './old-init.ts';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** The clock is one a test sets, and goes on by a second whenever something is said. */
export const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

const servers: (() => Promise<void>)[] = [];
export const stopTeams = async () => {
  for (const stop of servers) await stop();
};

export type Client = 'claude-code' | 'codex' | 'cursor' | 'gemini';

/** What stands before One Brain and refuses in its own words. */
export const PROXY: FakeReply = { status: 401, text: '<h1>Sign in</h1>', contentType: 'text/html' };
export const DOWN: FakeReply = { status: 503, text: 'down' };
/** One Brain's own word to a key without the right to read. */
export const NO_READ: FakeReply = {
  status: 403,
  body: { error: { code: 'insufficient_scope', message: 'This key does not have the read scope' } },
};

/** The workspaces of a server. */
const PLACES = ['kenso', 'acme'];
type Got = { to: string; ref: string; own: boolean; said: string[] };

/** A team's server. It knows its keys and logins, and keeps what it gets as each client says it. */
export async function team() {
  /** Whose each key is. */
  const good = new Map<string, string>();
  /** The workspaces of each login, that of `person-9`, and which of them the server has as theirs now. */
  const seats = new Map<string, string[]>();
  let current: string | null = null;
  let made = 0;
  let person = 'person-1';
  /**
   * What it answers in the place of everything, to what a key is, to what the team chose, to a prompt or to
   * sources, or the next times to GET /v1/me.
   */
  const instead: {
    all?: FakeReply | undefined;
    device?: FakeReply | undefined;
    config?: FakeReply | undefined;
    search?: FakeReply | undefined;
    sources?: FakeReply | undefined;
    me: FakeReply[];
  } = { me: [] };
  const got: Got[] = [];
  const calls: FakeCall[] = [];
  const no = (status: number, code: string): FakeReply => ({
    status,
    body: { error: { code, message: 'No' } },
  });
  const tokenOf = ({ headers }: FakeCall) => headers.get('authorization')?.slice(7) ?? '';
  const isLogin = (call: FakeCall) => tokenOf(call).startsWith('login-');
  type Answer = (call: FakeCall) => FakeReply | Promise<FakeReply>;
  /**
   * A key that ended is not known any more, and one that is good opens `kenso` alone. A login stays one, and
   * its person is not in the team.
   */
  const known =
    (answer: Answer, place = 'kenso'): Answer =>
    (call) => {
      if (!isLogin(call)) {
        if (!good.has(tokenOf(call))) return no(401, 'unauthorized');
        return place === 'kenso' ? answer(call) : no(404, 'not_found');
      }
      return seats.get(tokenOf(call))?.includes(place) ? answer(call) : no(404, 'not_found');
    };
  const meOf = (call: FakeCall): FakeReply => {
    const slugs = seats.get(tokenOf(call)) ?? [];
    return {
      body: {
        principal: { id: 'person-9', kind: 'human', displayName: 'Ana', email: 'ana@team.test' },
        actsFor: null,
        workspaces: slugs.map((slug) => ({ slug })),
        currentWorkspace: current && slugs.includes(current) ? { slug: current } : null,
      },
    };
  };
  const inPlace = (place: string): FakeRoutes => {
    const at = `/v1/workspaces/${place}`;
    return {
      [`GET ${at}/capture/config`]: known(
        () => instead.config ?? { body: { captureFolder: 'sessions' } },
        place,
      ),
      [`GET ${at}/status`]: known(() => ({ body: { machines: [] } }), place),
      [`POST ${at}/memories`]: known(() => ({ status: 201, body: { id: 'm' } }), place),
      [`POST ${at}/search`]: known(() => instead.search ?? { body: { results: [] } }, place),
      [`POST ${at}/sources`]: known(async (call) => {
        if (instead.sources) return instead.sources;
        const text = await new Response(call.form?.get('content') ?? '').text();
        const own = call.form?.get('visibility') === 'private';
        const said = [...text.matchAll(/<<([^>]*)>>/g)].map(([, words = '']) => words);
        got.push({ to: place, ref: String(call.form?.get('externalRef')), own, said });
        return { status: 201, body: { id: 's', folder: own ? null : 'sessions' } };
      }, place),
    };
  };
  let url = '';
  const routes: FakeRoutes = {
    'POST /v1/join': () => {
      made += 1;
      const key = `ob_key_${made}`;
      good.set(key, person);
      return { body: { workspace: 'kenso', key, agentId: `agent-${made}`, person: {} } };
    },
    // The key a person who signed in with the browser gets for their machine.
    'POST /v1/device': () => {
      made += 1;
      const key = `ob_key_${made}`;
      good.set(key, person);
      return { body: { workspace: 'kenso', key, agentId: `agent-${made}`, person: {} } };
    },
    'GET /v1/device': known(
      () =>
        instead.device ?? {
          body: {
            workspace: 'kenso',
            agent: { id: 'a', name: 'n' },
            person: null,
            cliVersion: '0',
          },
        },
    ),
    'DELETE /v1/device': known((call) => {
      good.delete(tokenOf(call));
      return { status: 204 };
    }),
    'GET /v1/me': (call) =>
      instead.me.shift() ??
      (isLogin(call)
        ? meOf(call)
        : known(() => ({
            body: {
              actsFor: { id: good.get(tokenOf(call)) },
              currentWorkspace: { slug: 'kenso' },
              workspaces: [{ slug: 'kenso' }],
            },
          }))(call)),
    'PUT /v1/me/workspace': (call) => {
      current = (call.body as { workspace: string }).workspace;
      return meOf(call);
    },
    ...Object.assign({}, ...PLACES.map(inPlace)),
    // The sign-in service, for onebrain login. It is always the same person.
    'GET /.well-known/oauth-protected-resource/mcp': () => ({
      body: { authorization_servers: [`${url}/`], onebrain_cli_client_id: 'cli' },
    }),
    'GET /.well-known/openid-configuration': () => ({
      body: { device_authorization_endpoint: `${url}/code`, token_endpoint: `${url}/token` },
    }),
    'POST /code': () => ({
      body: {
        device_code: 'd',
        user_code: 'U',
        verification_uri: url,
        interval: 0,
        expires_in: 600,
      },
    }),
    'POST /token': () => ({
      body: { access_token: 'login-1', refresh_token: 'rt', expires_in: 86_400 },
    }),
  };
  const server = await serveFake(
    Object.fromEntries(
      Object.entries(routes).map(([route, answer]) => [
        route,
        (call: FakeCall) => {
          calls.push(call);
          return instead.all ?? answer(call);
        },
      ]),
    ),
  );
  url = server.url;
  servers.push(server.stop);
  const saidIn = (is: (one: Got) => boolean) => got.filter(is).flatMap(({ said }) => said);
  return {
    url,
    good,
    calls,
    got,
    instead,
    /** A connect link for a person, each its own: it works once. */
    link: (who = 'person-1') => {
      person = who;
      return `${url}/join#${`${Math.random()}`.slice(2).padEnd(44, 'x')}`;
    },
    /** Puts the person who signs in with onebrain login into these workspaces. */
    invite: (...slugs: string[]) => {
      seats.set('login-1', slugs);
    },
    /** Which of theirs the server has as theirs now. */
    use: (slug: string) => {
      current = slug;
    },
    /** An admin takes everybody's keys and seats away. */
    remove: () => {
      good.clear();
      seats.clear();
    },
    all: () => saidIn(() => true),
    /** What the whole team sees, and what only its person does. */
    shared: () => saidIn(({ own }) => !own),
    own: () => saidIn(({ own }) => own),
    /** What came to one workspace. */
    to: (place: string) => saidIn(({ to }) => to === place),
  };
}

export const ID: Record<Client, (name: string) => string> = {
  'claude-code': (n) => `aaaaaaaa-0000-4000-8000-${n.padStart(12, '0')}`,
  codex: (n) => `bbbbbbbb-0000-4000-8000-${n.padStart(12, '0')}`,
  cursor: (n) => `cccccccc-0000-4000-8000-${n.padStart(12, '0')}`,
  gemini: (n) => `dddddddd-0000-4000-8000-${n.padStart(12, '0')}`,
};

/** A computer with all four clients. `env`: what its shells export. */
export function machine(env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'onebrain-connection-'));
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  put(join(home, '.claude.json'), '{}');
  for (const name of ['.claude', '.gemini']) put(join(home, name, 'settings.json'), '{}');
  put(join(home, '.codex/config.toml'), '');
  put(join(home, '.cursor/mcp.json'), '{}');
  const ioFor = (stdin: string | null = null) => {
    const one = testIo({ home, env, stdin });
    const client: Io['client'] = (options) => getClient({ ...options, env: one.io.env, home });
    return { ...one, io: { ...one.io, client } };
  };
  const pathOf = (client: Client, name: string) => {
    const id = ID[client](name);
    return {
      'claude-code': join(home, `.claude/projects/-work/${id}.jsonl`),
      codex: join(home, `.codex/sessions/2026/12/24/rollout-2026-12-24T10-00-00-${id}.jsonl`),
      cursor: join(home, `.cursor/projects/work/agent-transcripts/${id}/${id}.jsonl`),
      gemini: join(home, `.gemini/tmp/work/chats/session-2026-12-24T10-00-${id}.jsonl`),
    }[client];
  };
  /** A line as this client writes it, with the time where it has one. */
  const lineOf = (client: Client, words: string) => {
    const text = `<<${words}>>`;
    const timestamp = new Date().toISOString();
    const lines = {
      'claude-code': { type: 'user', timestamp, cwd: home, message: { content: text } },
      codex: {
        timestamp,
        type: 'event_msg',
        payload: { type: 'user_message', message: text },
      },
      cursor: { role: 'user', message: { content: [{ type: 'text', text }] } },
      gemini: { id: words, timestamp, type: 'user', content: [{ text }] },
    };
    return `${JSON.stringify(lines[client])}\n`;
  };
  const headOf = (client: Client, name: string, more: object = {}) =>
    client === 'codex'
      ? `${JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: ID.codex(name), cwd: home, ...more } })}\n`
      : client === 'gemini'
        ? `${JSON.stringify({ sessionId: ID.gemini(name), projectHash: 'x' })}\n`
        : '';
  const say = (client: Client, name: string, ...words: string[]) => {
    const path = pathOf(client, name);
    if (!existsSync(path)) put(path, headOf(client, name));
    for (const one of words) {
      later(1_000);
      appendFileSync(path, lineOf(client, one));
      utimesSync(path, Date.now() / 1_000, Date.now() / 1_000); // by the clock of the test
    }
    return path;
  };
  /** The client runs our hook, as it does at the start and the end of a session. */
  const hook = (client: Client, name: string, event = 'SessionEnd', more: object = {}) => {
    const input = {
      hook_event_name: event,
      session_id: ID[client](name),
      conversation_id: ID[client](name),
      transcript_path: pathOf(client, name),
      cwd: home,
      workspace_roots: [home],
      ...more,
    };
    return handleHook([client, '--shared'], ioFor(JSON.stringify(input)).io, () => {});
  };
  /** The sender, until it would wait for something. */
  const send = () => {
    const sleep = () => Promise.reject(new Error('done'));
    return syncCaptures(ioFor().io, { sleep, now: () => Date.now() });
  };
  /** Runs a command, which has to exit 0, and answers what it said. */
  const run = async (command: Command, ...args: string[]) => {
    const { io, stdout, stderr } = ioFor();
    const code = await command.run(args, { ...io, workspace: null });
    expect(code, stderr()).toBe(0);
    return { out: stdout(), err: stderr() };
  };
  return {
    home,
    env,
    io: () => ioFor().io,
    put,
    pathOf,
    lineOf,
    headOf,
    say,
    hook,
    send,
    /** Said, and sent at once if it may be. */
    tell: async (client: Client, name: string, ...words: string[]) => {
      say(client, name, ...words);
      await hook(client, name);
      await send();
    },
    run,
    connect: async (link?: string) => (await run(connectCommand, ...(link ? [link] : []))).out,
    /** Signs in with the browser. */
    login: (url: string) => {
      env.ONEBRAIN_URL = url;
      return run(login);
    },
    use: (slug: string) => run(workspace, 'use', slug),
    init: () => oldInit(ioFor().io),
    captureOn: async () => (await run(capture, 'on')).out,
    disconnect: async () => {
      const { io, stdout, stderr } = ioFor();
      const code = await disconnect(io, { sendMs: 300 });
      return { code, out: stdout(), err: stderr() };
    },
    prompt: async (words: string) => {
      const input = { hook_event_name: 'UserPromptSubmit', prompt: words, cwd: home };
      const { io, stdout } = ioFor(JSON.stringify(input));
      clock.startedAt = performance.now(); // as in a process of its own
      await recall.run(['--hook', 'claude-code'], io);
      return stdout();
    },
    /** The lines of onebrain status on what became of the sessions. */
    captured: () => captureLines(captureStatus(home, targetOf(ioFor().io))),
    /** What failed is tried again at once. */
    again: () => {
      for (const { path } of readSessions(home)) updateSession(home, path, { retryAt: null });
    },
  };
}

export const CLIENTS: Client[] = ['claude-code', 'codex', 'cursor', 'gemini'];
