// The world of 100-memory-only.test.ts: a team on a server that signs people in itself, a home
// folder for each person with the settings files of four harnesses, and the admin's browser. A
// harness here is its hooks: the lines `onebrain connect` wrote into its settings, run as real
// processes with the input that harness sends, and the transcript it keeps.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { loadEnv } from '@onebrain/core';
import type { Ctx } from '@onebrain/domain';
import { expect } from 'vitest';
import { inviteLink } from '../../../../packages/domain/src/invite-link.ts';
import { createApp } from '../../src/app.ts';
import { createOidcIdentityProvider } from '../../src/auth.ts';
import { SESSION_COOKIE, SESSION_HEADER } from '../../src/routes/session.ts';
import { type Json, repoRoot, rest, startStack } from './helpers.ts';
import type { RuleModel } from './memory-only-model.ts';

const CLI = join(repoRoot, 'apps/cli/src/index.ts');
export type Ran = { code: number | null; out: string; err: string; ms: number };

/** What each person's harness remembered before One Brain came: `connect` brings it in. */
const REMEMBERED = 'The Reykjavik depot closes at noon on Fridays.\n';
const FILES: Record<string, string> = {
  '.claude.json': '{\n  "projects": {}\n}\n',
  '.claude/settings.json':
    '{\n    "model": "opus",\n    "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "true"}]}]}\n}',
  '.claude/projects/-work-shop/memory/depot.md': REMEMBERED,
  '.codex/config.toml': '# mine\nmodel = "gpt"\n',
  '.cursor/mcp.json': '{"mcpServers":{}}',
  '.gemini/settings.json': '{\n\t"ui": {}\n}\n',
};

type Said = { id: string; cwd: string };
type Moment = 'start' | 'prompt' | 'turn' | 'end';
type Harness = {
  /** The settings file with its hooks, and what each moment is called there. */
  settings: string;
  events: Partial<Record<Moment, string>>;
  transcript(said: Said): string;
  /** The hook's input beside its event's name: what all of them get, and what one moment adds. */
  input(said: Said, path: string): Json;
  more: Partial<Record<Moment, Json>>;
  /** The first lines of a transcript, then a person's line and the assistant's. */
  opens(said: Said): Json[];
  turn(said: Said, words: string): Json[];
  /** What the harness hands the model of a hook's output. */
  reads(out: string): string;
};
const at = () => new Date().toISOString();
const plain = (out: string) => out;
const answer = 'Done.';

export const HARNESSES = {
  'claude-code': {
    settings: '.claude/settings.json',
    events: { start: 'SessionStart', prompt: 'UserPromptSubmit', turn: 'Stop', end: 'SessionEnd' },
    transcript: ({ id, cwd }) => `.claude/projects/${cwd.replace(/[^a-z0-9]/gi, '-')}/${id}.jsonl`,
    input: ({ id, cwd }, path) => ({
      session_id: id,
      transcript_path: path,
      cwd,
      permission_mode: 'default',
    }),
    more: {
      start: { source: 'startup' },
      turn: { stop_hook_active: false },
      end: { reason: 'prompt_input_exit' },
    },
    opens: () => [],
    turn: ({ id, cwd }, words) => {
      const record = { sessionId: id, cwd, entrypoint: 'cli', version: '2.1.332', timestamp: at() };
      return [
        { ...record, type: 'user', uuid: randomUUID(), message: { role: 'user', content: words } },
        {
          ...record,
          type: 'assistant',
          uuid: randomUUID(),
          message: { role: 'assistant', content: [{ type: 'text', text: answer }] },
        },
      ];
    },
    reads: plain,
  },
  codex: {
    settings: '.codex/hooks.json',
    events: { start: 'SessionStart', prompt: 'UserPromptSubmit', turn: 'Stop', end: 'SessionEnd' },
    transcript: ({ id }) => `.codex/sessions/2026/12/25/rollout-2026-12-25T09-00-00-${id}.jsonl`,
    input: ({ id, cwd }, path) => ({
      session_id: id,
      transcript_path: path,
      cwd,
      model: 'gpt',
      permission_mode: 'default',
    }),
    more: { start: { source: 'startup' }, turn: { stop_hook_active: false } },
    opens: ({ id, cwd }) => [
      {
        timestamp: at(),
        type: 'session_meta',
        payload: { id, cwd, source: 'cli', originator: 'codex_cli_rs' },
      },
    ],
    turn: (_said, words) => [
      { timestamp: at(), type: 'event_msg', payload: { type: 'user_message', message: words } },
      {
        timestamp: at(),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: answer }],
        },
      },
    ],
    reads: plain,
  },
  // Its hooks add no context to a prompt.
  cursor: {
    settings: '.cursor/hooks.json',
    events: { start: 'sessionStart', turn: 'stop', end: 'sessionEnd' },
    transcript: ({ id }) => `.cursor/projects/work/agent-transcripts/${id}/${id}.jsonl`,
    input: ({ id, cwd }, path) => ({
      conversation_id: id,
      generation_id: randomUUID(),
      session_id: id,
      transcript_path: path,
      workspace_roots: [cwd],
      cursor_version: '3.1.0',
      user_email: null,
    }),
    more: { turn: { status: 'completed', loop_count: 0 }, end: { reason: 'user_close' } },
    opens: () => [],
    turn: (_said, words) => [
      {
        role: 'user',
        message: {
          content: [{ type: 'text', text: `<user_query>\n${words}\n</user_query>` }],
        },
      },
      { role: 'assistant', message: { content: [{ type: 'text', text: answer }] } },
    ],
    reads: (out) => (out === '' ? '' : (JSON.parse(out).additional_context ?? '')),
  },
  gemini: {
    settings: '.gemini/settings.json',
    events: { start: 'SessionStart', prompt: 'BeforeAgent', turn: 'AfterAgent', end: 'SessionEnd' },
    transcript: ({ id }) => `.gemini/tmp/work/chats/session-2026-12-25T09-00-${id}.jsonl`,
    input: ({ id, cwd }, path) => ({
      session_id: id,
      transcript_path: path,
      cwd,
      timestamp: at(),
    }),
    more: {
      start: { source: 'startup' },
      turn: { prompt_response: answer, stop_hook_active: false },
      end: { reason: 'exit' },
    },
    opens: ({ id }) => [
      { sessionId: id, projectHash: 'work', startTime: at(), lastUpdated: at(), kind: 'main' },
    ],
    turn: (_said, words) => [
      { id: randomUUID(), timestamp: at(), type: 'user', content: [{ text: words }] },
      { id: randomUUID(), timestamp: at(), type: 'gemini', content: answer },
    ],
    reads: (out) =>
      out === '' ? '' : (JSON.parse(out).hookSpecificOutput?.additionalContext ?? ''),
  },
} satisfies Record<string, Harness>;
export type HarnessName = keyof typeof HARNESSES;

/** Every file of a home but One Brain's own folders. */
export const settingsOf = (home: string) =>
  Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !/^\/\.(?:config|local)\//.test(path.slice(home.length)))
      // The harness's own transcripts grow with each session, and nothing of ours changes them.
      .filter((path) => !path.endsWith('.jsonl'))
      .map((path) => [path.slice(home.length + 1), readFileSync(path, 'utf8')]),
  );

/** A person with a machine of their own: a home folder, its harnesses, and the CLI. */
export function newPerson(scratch: string, name: string) {
  // Nothing of the machine that runs the tests: no sign-in, and no capture script to be found.
  const bin = mkdtempSync(join(scratch, 'bin-'));
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho inactive\nexit 3\n', { mode: 0o755 });
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 113\n', { mode: 0o755 });
  const PATH = [bin, dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(
    delimiter,
  );

  /** A command as one of this machine's processes. */
  const run = (cwd: string, [file, ...args]: string[], stdin = '') =>
    new Promise<Ran>((resolve, reject) => {
      const started = performance.now();
      const child = spawn(file as string, args, { cwd, env: { PATH, HOME: home } });
      let [out, err] = ['', ''];
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        err += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err, ms: performance.now() - started }));
      child.stdin.on('error', () => {}); // a command that reads no input may be gone by now
      child.stdin.end(stdin);
    });

  const home = mkdtempSync(join(scratch, `${name}-`));
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  const folder = (path: string) => {
    mkdirSync(join(home, path), { recursive: true });
    return join(home, path);
  };
  const cli = (args: string[], cwd = home) => run(cwd, [process.execPath, CLI, ...args]);
  /** The lines a harness has in its settings for a moment, the person's own ones too. */
  const lines = (harness: HarnessName, moment: Moment): string[] => {
    const { settings, events }: Harness = HARNESSES[harness];
    const event = events[moment];
    if (!event) return [];
    const { hooks } = JSON.parse(readFileSync(join(home, settings), 'utf8'));
    return ((hooks[event] ?? []) as Json[])
      .flatMap((entry) => entry.hooks ?? [entry])
      .map((hook) => hook.command);
  };

  /** A session of a harness in one of the person's folders. */
  function session(harness: HarnessName, inFolder: string) {
    const kind: Harness = HARNESSES[harness];
    const said = { id: randomUUID(), cwd: folder(inFolder) };
    const path = join(home, kind.transcript(said));
    const write = (records: Json[]) => {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    };
    const inputOf = (moment: Moment, more: Json = {}) =>
      JSON.stringify({
        ...kind.input(said, path),
        hook_event_name: kind.events[moment],
        ...kind.more[moment],
        ...more,
      });
    /** Runs what the settings say, as the harness does, and answers what the model gets to read. */
    const hooks = async (moment: Moment, more: Json = {}) => {
      const ran: Ran[] = [];
      for (const line of lines(harness, moment)) {
        ran.push(await run(said.cwd, ['/bin/sh', '-c', line], inputOf(moment, more)));
      }
      // A hook never fails and never shows the person anything of its own.
      expect(ran.map(({ code, err }) => [code, err])).toEqual(ran.map(() => [0, '']));
      return {
        text: ran.map(({ out }) => kind.reads(out)).join(''),
        ms: Math.max(0, ...ran.map(({ ms }) => ms)),
      };
    };
    return {
      ...said,
      start: () => hooks('start'),
      /** What a prompt gets before the model sees it. */
      prompt: (words: string) => hooks('prompt', { prompt: words }),
      write: (words: string) => {
        write([...(existsSync(path) ? [] : kind.opens(said)), ...kind.turn(said, words)]);
      },
      turn: () => hooks('turn'),
      end: () => hooks('end'),
      /** The harness itself, as a process of its own that has begun the session: what `kill -9` hits. */
      async process() {
        const start = lines(harness, 'start');
        const begin = start.map((_, i) => `printf %s "$INPUT" | /bin/sh -c "$LINE${i}"`);
        const child = spawn('/bin/sh', ['-c', `${begin.join('; ')}; echo; echo READY; read _`], {
          cwd: said.cwd,
          env: {
            PATH,
            HOME: home,
            INPUT: inputOf('start'),
            ...Object.fromEntries(start.map((line, i) => [`LINE${i}`, line])),
          },
        });
        for await (const chunk of child.stdout.setEncoding('utf8')) {
          if (/^READY$/m.test(chunk)) break;
        }
        return child;
      },
      /** The transcript as one that nobody wrote to for a minute: the sender waits for that. */
      rested: () => {
        const before = new Date(Date.now() - 60_000);
        utimesSync(path, before, before);
      },
    };
  }
  /** A whole session with one prompt. Answers what the hooks said to the model at its start and with the prompt. */
  async function works(harness: HarnessName, inFolder: string, words: string) {
    const one = session(harness, inFolder);
    const { text: brief } = await one.start();
    const { text: recalled } = await one.prompt(words);
    one.write(words);
    const { text: turn } = await one.turn();
    const { text: end } = await one.end();
    return { id: one.id, brief, recalled, rest: turn + end };
  }

  return {
    name,
    email: `${name}@test`,
    home,
    folder,
    cli,
    session,
    works,
    /**
     * What a prompt gets by itself. A hook says nothing once its 1.5 seconds are over, as on a
     * busy machine, so silence is asked again a few times before it counts.
     */
    async asks(harness: HarnessName, inFolder: string, words: string, tries = 5) {
      let text = '';
      for (let i = 0; text === '' && i < tries; i += 1) {
        text = (await session(harness, inFolder).prompt(words)).text;
      }
      return text;
    },
    /** `onebrain search`: the texts found, nearest first. */
    async finds(query: string): Promise<string[]> {
      const { code, out, err } = await cli(['search', query, '--json']);
      expect([code, err]).toEqual([0, '']);
      return (JSON.parse(out).data as { snippet: string }[]).map(({ snippet }) => snippet);
    },
    /** The key `connect` left on this machine. */
    key: () =>
      JSON.parse(readFileSync(join(home, '.config/onebrain/device.json'), 'utf8')).key as string,
    /** The MCP server as Claude Code starts it, by the entry in its settings. */
    async mcp() {
      const { mcpServers } = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'));
      const { command, args } = mcpServers.onebrain;
      const client = new Client({ name: 'claude-code', version: '2.1.332' });
      await client.connect(
        new StdioClientTransport({ command, args, cwd: home, env: { PATH, HOME: home } }),
      );
      return client;
    },
    /** What the sender of this home's sessions wrote down: refs, sizes and codes. */
    log: () => readFileSync(join(home, '.config/onebrain/capture.log'), 'utf8'),
    /** The process that sends this home's sessions, while there is one. It ends by itself after a minute. */
    senders(): number[] {
      const config = join(home, '.config/onebrain');
      if (!existsSync(config)) return [];
      return readdirSync(config)
        .filter((name) => /^capture-.*\.lock$/.test(name))
        .map((name) => JSON.parse(readFileSync(join(config, name), 'utf8')).pid);
    },
  };
}
export type Person = ReturnType<typeof newPerson>;

/**
 * A person's browser on the admin page of the server at `url`: it follows links and sends the page's
 * own forms, without scripts.
 */
function browser(url: string, session = '') {
  const read = async (response: Response) => {
    const html = await response.text();
    const text = html
      .replaceAll('<wbr>', '') // where an email may break
      .replace(/<[^>]*>/g, ' ')
      .replaceAll('&#39;', "'")
      .replace(/\s+/g, ' ');
    return { status: response.status, html, text };
  };
  const get = async (path: string, message = '') =>
    read(await fetch(new URL(path, url), { headers: { Cookie: `${session}; ${message}` } }));
  const post = async (path: string, fields: Record<string, string>) => {
    const response = await fetch(new URL(path, url), {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: url, 'Sec-Fetch-Site': 'same-origin', Cookie: session },
      body: new URLSearchParams({ workspace: 'kenso', ...fields }),
    });
    const set = response.headers.getSetCookie().map((cookie) => cookie.split(';')[0] as string);
    session = set.find((cookie) => cookie.startsWith(SESSION_COOKIE)) ?? session;
    const page =
      response.status === 303
        ? await get(response.headers.get('location') as string, set[0])
        : await read(response);
    expect(page.status, page.text).toBe(200);
    return page;
  };
  return { get, post };
}

export async function startTeam(model: RuleModel) {
  const stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  // Before the admin opens the page: a first sign-in at the issuer ends what a link of a server
  // without one began.
  const known = await rest(stack, await stack.token('admin@test')).get('/v1/me');
  expect(known.status).toBe(200);
  const theirs = stack.ctx as Ctx;
  theirs.embed = model.embed;
  // The jobs share this object, so they ask the same model. On a server both read one environment.
  const ours = loadEnv({ DATABASE_URL: stack.adminUrl, PUBLIC_URL: stack.url, ...model.env });
  for (const name of Object.keys(model.env) as (keyof typeof ours)[]) {
    Object.assign(theirs.env, { [name]: ours[name] });
  }

  // The same database behind an app with no issuer, which signs people in itself, on a port that
  // stays when the server stops.
  let app: ReturnType<typeof createApp> | undefined;
  let server: ReturnType<typeof serve> | undefined;
  const listen = (port: number) =>
    new Promise<number>((resolve) => {
      server = serve(
        {
          fetch: (request) => (app as ReturnType<typeof createApp>).fetch(request),
          port,
          hostname: '127.0.0.1',
        },
        (info: AddressInfo) => resolve(info.port),
      );
    });
  const port = await listen(0);
  const url = `http://127.0.0.1:${port}`;
  const { OIDC_ISSUER: _issuer, OIDC_AUDIENCE: _audience, ...others } = theirs.env;
  const env = { ...others, PUBLIC_URL: url } as Ctx['env'];
  app = createApp({
    ctx: { ...theirs, env, identity: createOidcIdentityProvider(env) },
  });
  const stopServer = () =>
    new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
      if ('closeAllConnections' in server) server.closeAllConnections();
      server = undefined;
    });

  const { get, post } = browser(url);
  const page = await inviteLink({
    databaseUrl: stack.adminUrl,
    env,
    workspace: 'kenso',
    email: 'admin@test',
    kind: 'page',
  });
  await post('/admin/enter', { secret: page.split('/').at(-1) as string });

  /**
   * Asks until `probe` answers something, with a limit. The jobs that a server's worker runs by
   * itself run between two looks.
   */
  async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>) {
    const limit = Date.now() + 90_000;
    for (;;) {
      await stack.runJobs();
      const found = await probe();
      if (found) return found;
      if (Date.now() > limit) throw new Error(`${what}: not within 90 seconds`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  /** The id a page's own link names, such as `person=<id>` on the button "Change alice". */
  const idOf = (html: string, field: string, label: string) =>
    new RegExp(`${field}=([^"&]+)" aria-label="${label}"`).exec(html)?.[1] as string;
  const groups: Record<string, string> = {};

  const memberId = async ({ name }: Person) =>
    idOf((await get('/admin/people')).html, 'person', `Change ${name}`);

  /** What the admin does on the page, with its own forms. */
  const admin = {
    get,
    post,
    /** Adds a person, and answers the connect link the page shows once. */
    async addPerson({ name, email }: Person): Promise<string> {
      const { html } = await post('/admin/people/add', { email, name, role: 'editor' });
      return /<code>(http[^<]*)<\/code>/.exec(html)?.[1] as string;
    },
    async addGroup(name: string, members: Person[]) {
      const { html } = await post('/admin/people/group', { group_name: name });
      const group = idOf(html, 'group', `Change ${name}`);
      groups[name] = group;
      for (const person of members) {
        await post('/admin/people/join', { group, member: await memberId(person) });
      }
    },
    /** Makes an agent of the team that writes in one folder, with a person who looks after it. */
    async addAgent(name: string, folder: string, person: Person) {
      const api = rest(stack, await stack.token('admin@test'));
      const { id } = (await api.post('agents', { name })).body;
      const granted = await api.put('grants', { path: folder, principal: name, role: 'edit' });
      expect(granted.status).toBe(200);
      const { key } = (await api.post(`agents/${id}/keys`, {})).body;
      await post('/admin/keys/person', { agent: id, person: await memberId(person) });
      return key as string;
    },
    /** Writes a rule for one group and switches it on. Answers what its preview said, and the list after. */
    async addRule(sentence: string, group: string) {
      const saved = await post('/admin/rules/save', {
        picks: '1',
        add: '1',
        sentence,
        group: groups[group] as string,
      });
      const preview = /name="preview" value="([^"]+)"/.exec(saved.html)?.[1] as string;
      const ready = await until(`the preview of "${sentence}"`, async () => {
        const shown = await get(`/admin/rules?workspace=kenso&preview=${preview}`);
        return !shown.html.includes('http-equiv="refresh"') && shown;
      });
      // The button sends who may see the rule, as its page said: without that it stays off.
      const seen = /name="seen" value="([^"]*)"/.exec(ready.html)?.[1] as string;
      await post('/admin/rules/on', { preview, seen });
      const list = await until(`"${sentence}" is applied`, async () => {
        const { text } = await get('/admin/rules?workspace=kenso');
        return !/Being applied|still looking/.test(text) && text;
      });
      return { preview: ready.text, list };
    },
  };
  return {
    stack,
    url,
    admin,
    /**
     * The browser of a person who signs in at a provider: the stack's own app has one, on the same
     * database. A page link, on the app without one, lets in admins alone.
     */
    async signsIn(email: string) {
      const response = await fetch(new URL('/v1/session', stack.url), {
        method: 'POST',
        headers: {
          Origin: stack.url,
          'Sec-Fetch-Site': 'same-origin',
          [SESSION_HEADER]: '1',
          Authorization: `Bearer ${await stack.token(email)}`,
        },
      });
      expect(response.status).toBe(204);
      return browser(stack.url, response.headers.getSetCookie()[0]?.split(';')[0]);
    },
    until,
    /** Waits until the server has read a session to its end: every part of it, and what it taught. */
    learned: (id: string) =>
      until(`the session ${id} is read`, async () => {
        const [row] = await stack.adminSql`
          select count(*)::int as parts,
                 count(*) filter (where e.state in ('done', 'skipped'))::int as read
            from source_items s left join extractions e on e.source_item_id = s.id
           where s.external_ref like ${`%${id}%`}`;
        return row && row.parts > 0 && row.parts === row.read;
      }),
    stopServer,
    startServer: () => listen(port),
    /**
     * While the server is stopped: something on its port that takes every call and never answers,
     * as a server that hangs does. Answers what takes it away again.
     */
    async silent() {
      const calls = new Set<Socket>();
      const listener = createServer((socket) => {
        calls.add(socket);
        socket.on('error', () => {}); // the hook gave up and went
        socket.on('close', () => calls.delete(socket));
      });
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(port, '127.0.0.1', resolve);
      });
      return () =>
        new Promise<void>((resolve) => {
          for (const call of calls) call.destroy();
          listener.close(() => resolve());
        });
    },
    async stop() {
      await stopServer();
      await stack.stop();
    },
  };
}
export type Team = Awaited<ReturnType<typeof startTeam>>;
