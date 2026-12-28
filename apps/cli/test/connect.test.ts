// DEV-32629: onebrain connect sets up a whole machine. The server here answers as One Brain does
// and records every request; the same against the real one is with the API's tests.
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { putMessageHooks } from '../src/agents/claude-code.ts';
import { dropHooks } from '../src/agents/files.ts';
import { undoAll } from '../src/agents/ledger.ts';
import { type Adopted, ScriptStateUnreadable } from '../src/capture/from-script.ts';
import { readMarks } from '../src/capture/private.ts';
import {
  captureStatus,
  readSession,
  readSessions,
  registerSession,
  saveSession,
  updateSession,
} from '../src/capture/state.ts';
import { isOff, setOff } from '../src/capture/switch.ts';
import { targetOf } from '../src/capture/target.ts';
import { CliError, getClient, type Io } from '../src/client.ts';
import { syncCaptures } from '../src/commands/capture.ts';
import command, { gitBashNote } from '../src/commands/connect.ts';
import { disconnect } from '../src/commands/disconnect.ts';
import { handleHook } from '../src/commands/init.ts';
import mail from '../src/commands/mail.ts';
import { writeConfig } from '../src/config.ts';
import { captureOff } from '../src/connect/capture-alone.ts';
import { readUpkeep, upkeep } from '../src/connect/update.ts';
import { createCredentialStore } from '../src/credentials.ts';
import { type Device, readDevice, saveDevice } from '../src/device.ts';
import { clientHooks } from '../src/messages/client-hooks.ts';
import { messageHooks, TOUCHED_TOOLS } from '../src/messages/hooks.ts';
import { type FakeCall, type FakeReply, type FakeRoutes, fakeFetch, testIo } from './helpers.ts';

const windows = process.platform === 'win32';
const URL_ = 'https://brain.test';
const SECRET = 'c2VjcmV0LW9mLXRoZS1saW5rLW5vYm9keS1zZWVzLWl0';
const LINK = `${URL_}/join#${SECRET}`;
const CONFIG = 'GET /v1/workspaces/kenso/capture/config';

/** The Python script of this machine, as the tests of from-script.ts cover it. */
const script = vi.hoisted(() => ({
  runs: (): boolean => false,
  excluded: (): string[] => [],
  adopt: (_home: string): Partial<Adopted> | null => null,
}));
vi.mock('../src/capture/from-script.ts', async (original) => ({
  ...(await original<typeof import('../src/capture/from-script.ts')>()),
  scriptRuns: () => script.runs(),
  scriptExcludedDirs: () => script.excluded(),
  adoptScriptState: (home: string) => script.adopt(home),
}));

/** How long the memories may take: the real limit, unless a test shortens it. */
const memories = vi.hoisted(() => ({ limitMs: 0 }));
vi.mock('../src/connect/memories.ts', async (original) => {
  const real = await original<typeof import('../src/connect/memories.ts')>();
  memories.limitMs = real.MEMORIES_LIMIT_MS;
  return {
    ...real,
    get MEMORIES_LIMIT_MS() {
      return memories.limitMs;
    },
  };
});

/** A person's own files, each with something no setup may touch. Every text is invented. */
const FILES: Record<string, string> = {
  '.claude.json': '{\n  "projects": {},\n  "theme": "dark"\n}\n',
  '.claude/settings.json': '{\n    "model": "opus",\n    "hooks": {}\n}',
  '.claude/projects/-work-shop/memory/tests.md': 'Run `make check` before a push.\n',
  '.claude-work/settings.json': '{ "env": { "A": "1" } }\n',
  '.claude-work/.claude.json': '{}',
  '.claude-third/.claude.json': '{ "x": 1 }\n',
  '.codex/config.toml': '# mine\nmodel = "gpt"\n\n[features]\nmemories = true # on\n',
  '.codex/memories/MEMORY.md': 'The API listens on port 4000.\n',
  '.cursor/mcp.json': '{"mcpServers":{"other":{"command":"x"}}}',
  '.gemini/settings.json': '{\n\t"ui": {}\n}\n',
  '.gemini/GEMINI.md': '# Mine\n\n## Gemini Added Memories\n- The user works in Lisbon.\n',
};

let home = '';
let calls: FakeCall[] = [];
let routes: FakeRoutes = {};
/** Whether the workspace has agent messages on. Undefined: the server does not say. */
let agentMessages: boolean | undefined;
let keys: Set<string>;

const put = (path: string, text: string) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
};
const read = (path: string) => readFileSync(join(home, path), 'utf8');
/** Every file of the home but One Brain's own, with its bytes. */
const snapshot = () =>
  Object.fromEntries(
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(home.length + 1))
      .filter((path) => !path.replaceAll('\\', '/').startsWith('.config/onebrain/'))
      .sort()
      .map((path) => [path, read(path)]),
  );
/** The lines of a report that say something. */
const linesOf = (out: string) => out.split('\n').filter((line) => line.trim() !== '');
const requests = (path: string) => calls.filter((call) => call.path === path);
const error = (status: number, code: string, extra = {}): FakeReply => ({
  status,
  body: { error: { code, message: 'No', ...extra } },
});
const keyOf = (call: FakeCall) => call.headers.get('authorization')?.slice('Bearer '.length) ?? '';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-connect-'));
  for (const [path, text] of Object.entries(FILES)) put(path, text);
  Object.assign(script, { runs: () => false, excluded: () => [], adopt: () => null });
  keys = new Set();
  calls = [];
  agentMessages = true;
  let made = 0;
  const newKey = (): FakeReply => {
    made += 1;
    const [key, agentId] = [`ob_key_${made}`, `agent-${made}`];
    keys.add(key);
    return { body: { url: 'https://other.test', workspace: 'kenso', key, agentId, person: {} } };
  };
  let used: string[] = [];
  const known = (reply: (call: FakeCall) => FakeReply) => (call: FakeCall) =>
    keys.has(keyOf(call)) ? reply(call) : error(401, 'unauthorized');
  routes = {
    'POST /v1/join': ({ body }) => {
      const { secret } = body as { secret: string };
      if (used.includes(secret)) return error(404, 'invite_not_valid');
      used = [...used, secret];
      return newKey();
    },
    'POST /v1/device': newKey,
    'GET /v1/device': known(() => ({
      body: { workspace: 'kenso', agent: { id: 'a', name: 'n' }, person: null, cliVersion: '0' },
    })),
    'DELETE /v1/device': known((call) => {
      keys.delete(keyOf(call));
      return { status: 204 };
    }),
    'GET /v1/workspaces/kenso': known(() =>
      agentMessages === undefined ? error(503, 'unavailable') : { body: { agentMessages } },
    ),
    'GET /v1/me': known(() => ({ body: { actsFor: { id: 'person-1' } } })),
    [CONFIG]: known(() => ({ body: { captureFolder: 'sessions' } })),
    'POST /v1/workspaces/kenso/memories': known(() => ({ status: 201, body: { id: 'm' } })),
  };
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    fakeFetch(routes, calls)(input, init),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function connect(
  args: string[] = [],
  env: Record<string, string> = {},
  workspace?: string,
  platform: NodeJS.Platform = process.platform,
) {
  // On Windows the message hooks go in where Git Bash is: any file stands for it.
  const bash = { CLAUDE_CODE_GIT_BASH_PATH: process.execPath };
  const { io, stdout, stderr } = testIo({ home, env: { ...bash, ...env } });
  let failure = '';
  let code = 0;
  try {
    code = await command.run(args, { ...io, workspace: workspace ?? null }, { platform });
  } catch (thrown) {
    if (!(thrown instanceof CliError)) throw thrown;
    failure = thrown.message;
    code = thrown.exitCode;
  }
  return { code, failure, out: stdout(), err: stderr() };
}

/** Every command our hooks run in a file, in any client's shape. */
const hooksIn = (path: string): string[] =>
  existsSync(join(home, path))
    ? [...read(path).matchAll(/"command": ?"((?:[^"\\]|\\.)*)"/g)]
        .map(([, text]) => JSON.parse(`"${text}"`) as string)
        .filter((text) => text.includes(' --hook ') || text.includes(' init hook '))
    : [];

describe('a machine whose capture was switched off', () => {
  it('stays so when onebrain connect runs again, and undo still restores every byte', async () => {
    const before = snapshot();
    await connect([LINK]);
    const { io } = testIo({ home });
    expect(captureOff(io)).toBe(0);
    expect(hooksIn('.codex/hooks.json').filter((text) => text.includes('init hook'))).toEqual([]);
    expect(hooksIn('.codex/hooks.json').length).toBeGreaterThan(0); // recall goes on
    const { code, out } = await connect();
    expect(code).toBe(0);
    expect(out).toContain('Session capture stays off here');
    expect(out).not.toContain('is shared with your team from now on');
    expect(isOff(home)).toBe(true);
    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it('stays so after onebrain disconnect and a new connect, which both say it and how to switch it on', async () => {
    await connect([LINK]);
    const { io, stdout } = testIo({ home });
    expect(captureOff(io)).toBe(0);
    expect(await disconnect(io)).toBe(0);
    expect(stdout()).toContain(
      'Session capture stays off here, also when this machine is connected',
    );
    expect(isOff(home)).toBe(true);
    const { code, out } = await connect([LINK.replace(SECRET, 'x'.repeat(SECRET.length))]);
    expect(code).toBe(0);
    expect(out).toContain(
      'Session capture stays off here, as you switched it off: onebrain capture on.',
    );
    expect(out).not.toContain('is shared with your team from now on');
    put('s.jsonl', '{"type":"user","message":{"role":"user","content":"hello"}}\n');
    const event = { session_id: 's', transcript_path: join(home, 's.jsonl'), cwd: home };
    const hooked = { ...io, readStdin: async () => JSON.stringify(event) };
    await handleHook(['claude-code', '--shared'], hooked, () => {
      throw new Error('a sender was started');
    });
    expect(readSessions(home)).toEqual([]);
    // Without the choice, nothing is said of it, and a disconnect leaves no trace of capture.
    setOff(home, false);
    const again = testIo({ home });
    expect(await disconnect(again.io)).toBe(0);
    expect(again.stdout()).not.toContain('Session capture');
  });
});

describe('onebrain connect <link>', () => {
  it('sets up every config folder, brings the memories in, and undo restores every byte', async () => {
    const before = snapshot();
    const { code, out, err, failure } = await connect([LINK]);
    expect([failure, code]).toEqual(['', 0]);

    // The secret goes into one body, and nowhere else.
    expect(requests('/v1/join').map((call) => call.body)).toEqual([
      { secret: SECRET, machine: hostname().replace(/\.local$/, '') },
    ]);
    const all = Object.values(snapshot()).join('') + read('.config/onebrain/device.json');
    expect(all + out + err).not.toContain(SECRET);
    expect(out + err + Object.values(snapshot()).join('')).not.toContain('ob_key');
    // The address of the link, whatever the server calls itself.
    expect(readDevice(home)).toEqual({
      url: URL_,
      workspace: 'kenso',
      key: 'ob_key_1',
      agentId: 'agent-1',
      person: 'person-1',
      own: true,
    });

    const tools = (path: string) => JSON.parse(read(path)).mcpServers;
    for (const file of [
      '.claude.json',
      '.claude-work/.claude.json',
      '.claude-third/.claude.json',
    ]) {
      expect(tools(file).onebrain, file).toMatchObject({
        type: 'stdio',
        args: [expect.any(String), 'mcp'],
      });
    }
    expect(Object.keys(tools('.cursor/mcp.json'))).toEqual(['other', 'onebrain']);
    expect(tools('.gemini/settings.json').onebrain.args.at(-1)).toBe('mcp');
    expect(read('.codex/config.toml')).toMatch(/\[mcp_servers\.onebrain\]\ncommand = /);

    for (const [file, client] of [
      ['.claude/settings.json', 'claude-code'],
      ['.claude-work/settings.json', 'claude-code'],
      ['.claude-third/settings.json', 'claude-code'],
      ['.codex/hooks.json', 'codex'],
      ['.cursor/hooks.json', 'cursor'],
      ['.gemini/settings.json', 'gemini'],
    ] as const) {
      const words = hooksIn(file).map((text) => text.replace(/^.*index\.ts["'] /, ''));
      expect(words, file).toContain(`context --hook ${client}`);
      expect(
        words.filter((text) => text === `init hook ${client} --shared`),
        file,
      ).toHaveLength(3);
    }

    expect(requests('/v1/workspaces/kenso/memories')).toHaveLength(3);
    expect(JSON.parse(read('.claude/settings.json')).autoMemoryEnabled).toBe(false);
    expect(read('.codex/config.toml')).toContain('memories = false');

    expect(out).toContain('This machine is connected to https://brain.test (workspace kenso).');
    expect(out).toContain('  Claude Code: 3 folders, 1 memory brought in, its own memory is off.');
    expect(out).toContain('  Codex: 1 folder, 1 memory brought in, its own memory is off.');
    expect(out).toContain('  Cursor: 1 folder.');
    expect(out).toContain('  Gemini CLI: 1 folder, 1 memory brought in.');
    expect(out).toContain('Its own memory cannot be switched off');
    expect(out).toContain('is shared with your team from now on');
    expect(out).toContain('onebrain private');
    expect(out).toContain('Codex: open /hooks once and trust the new hooks (~');
    expect(out).toContain('Restart the AI sessions that are open now');
    expect(out).toContain('To undo all of it: onebrain disconnect.');
    // No memory in what it says.
    expect(out).not.toMatch(/make check|port 4000|Lisbon/);

    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it('changes nothing when it runs again, needs no link, and puts back what is gone', async () => {
    await connect([LINK]);
    const whole = snapshot();
    const times = () =>
      Object.keys(whole).map((path) => [
        path,
        statSync(join(home, path), { bigint: true }).mtimeNs,
      ]);
    const written = times();
    calls = [];

    const again = await connect();
    expect([again.failure, again.code]).toEqual(['', 0]);
    expect(times()).toEqual(written);
    expect(readDevice(home)?.key).toBe('ob_key_1');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /v1/device',
      'GET /v1/workspaces/kenso', // whether messages are on
    ]);
    expect(again.out).not.toMatch(/Left for you|\/hooks|Restart/);

    // Somebody took the hooks out of one file and the server out of another.
    put('.claude-work/settings.json', '{ "env": { "A": "1" } }\n');
    put('.cursor/mcp.json', FILES['.cursor/mcp.json'] ?? '');
    // The link that is used up by now says no more than none.
    const repaired = await connect([LINK]);
    expect([repaired.failure, repaired.code]).toEqual(['', 0]);
    expect(snapshot()).toEqual(whole);
    expect(repaired.out).toContain('Restart the AI sessions');
    expect(repaired.out).not.toContain('/hooks');
  });

  it('does not go on with a key that opens another workspace than this machine has noted', async () => {
    await connect([LINK]);
    saveDevice(home, { ...(readDevice(home) as Device), workspace: 'acme' });
    const again = await connect([LINK]);
    expect(again.failure).toContain('does not work any more');
  });

  it('takes the place of a direct connection, and undo puts it back', async () => {
    const direct = { type: 'http', url: `${URL_}/mcp`, headers: { Authorization: 'Bearer x' } };
    put('.claude.json', JSON.stringify({ mcpServers: { onebrain: direct } }));
    put(
      '.codex/config.toml',
      `model = "gpt"\n\n[mcp_servers.onebrain]\nurl = "${URL_}/mcp"\nbearer_token_env_var = "K"\n\n[mcp_servers.onebrain.http_headers]\nx = "1"\n\n[tools]\nweb = true\n`,
    );
    const before = snapshot();
    expect((await connect([LINK])).failure).toBe('');
    expect(read('.claude.json')).not.toContain('/mcp"');
    const toml = read('.codex/config.toml');
    expect(toml.match(/\[mcp_servers\.onebrain/g)).toHaveLength(1);
    expect(toml).not.toMatch(/brain\.test|http_headers/);
    expect(toml).toContain('[tools]\nweb = true');
    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it('gives a direct connection back in a file that someone changed since, too', async () => {
    put(
      '.codex/config.toml',
      `model = "gpt"\n\n[mcp_servers.onebrain]\nurl = "${URL_}/mcp"\nbearer_token_env_var = "K"\n`,
    );
    await connect([LINK]);
    const mine = '\n[profiles.mine]\nmodel = "other"\n';
    put('.codex/config.toml', read('.codex/config.toml') + mine);
    undoAll(home);
    const toml = read('.codex/config.toml');
    expect(toml).toContain(
      `[mcp_servers.onebrain]\nurl = "${URL_}/mcp"\nbearer_token_env_var = "K"`,
    );
    expect(toml.match(/\[mcp_servers\.onebrain/g)).toHaveLength(1);
    expect(toml).toContain(mine.trim());
    expect(toml).not.toContain('command = ');
  });

  it('keeps which tools the person approved in Codex when it runs again', async () => {
    await connect([LINK]);
    // Codex writes them inside our block, before its last line.
    const approved = read('.codex/config.toml').replace(
      /\n# <<< onebrain <<</,
      '\n\n[mcp_servers.onebrain.tools.remember]\napproval_mode = "approve"$&',
    );
    expect(approved).toContain('approval_mode');
    put('.codex/config.toml', approved);
    expect((await connect()).code).toBe(0);
    expect(read('.codex/config.toml')).toBe(approved);
  });

  it('names a file it cannot change, and sets up the rest', async () => {
    put('.claude-work/settings.json', '{ broken');
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(read('.claude-work/settings.json')).toBe('{ broken');
    // What is not broken in that folder is set up all the same.
    expect(read('.claude-work/.claude.json')).toContain('onebrain');
    expect(out).toContain('  Claude Code: 2 folders');
    expect(out).toMatch(/Left for you:\n {2}- .*\.claude-work.settings\.json/);
    expect(out).toContain('onebrain connect again');
    expect(hooksIn('.claude-third/settings.json')).toHaveLength(12);
  });

  it('names both files of a folder where neither can be changed', async () => {
    put('.claude-work/settings.json', '{ broken');
    put('.claude-work/.claude.json', '{ broken too');
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toMatch(
      /- ~.\.claude-work.settings\.json is not valid JSON; .*onebrain connect again/,
    );
    expect(out).toMatch(
      /- ~.\.claude-work.\.claude\.json is not valid JSON; .*onebrain connect again/,
    );
  });

  const theirs = '[mcp_servers.onebrain]\nurl = "https://elsewhere.test/mcp"\n';
  it.each([
    ['nothing of it', '{ broken', '  Codex: not set up, '],
    ['only its hooks', '{}', '  Codex: not set up, '],
  ])('leaves the own memory of Codex on where %s could be set up', async (_what, hooks, line) => {
    const config = `[features]\nmemories = true\n\n${theirs}`;
    put('.codex/config.toml', config);
    put('.codex/hooks.json', hooks);
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(read('.codex/config.toml')).toBe(config);
    expect(out).toContain(`${line}1 memory brought in, its own memory stays on.`);
    expect(out).toMatch(/- ~.\.codex.config\.toml already has .*run onebrain connect again/);
    // The others are not held up by it.
    expect(JSON.parse(read('.claude/settings.json')).autoMemoryEnabled).toBe(false);
  });

  it('says so when there is no AI client', async () => {
    home = mkdtempSync(join(tmpdir(), 'onebrain-connect-'));
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toContain('No AI client is here yet.');
    expect(out).not.toContain('from now on');
  });
});

describe('the message hooks', () => {
  const CLAUDE = ['.claude', '.claude-work', '.claude-third'].map((dir) => `${dir}/settings.json`);
  const marked = (path: string) => read(path).includes('/onebrain/mail/');
  type Hook = { command: string; timeout?: number; asyncRewake?: boolean };
  /** The message hooks of an event in a settings file. */
  const messagesIn = (path: string, event: string) =>
    ((JSON.parse(read(path)).hooks[event] ?? []) as { hooks: Hook[] }[])
      .flatMap((group) => group.hooks)
      .filter((hook) => hook.command.includes('/onebrain/mail/claude-code/'));

  it.skipIf(windows)(
    'go into every Claude Code folder, and cost one sh each while nothing is there',
    async () => {
      // A Node that says when it is started.
      put('node', `#!/bin/sh\necho started >>"${home}/started"\n`);
      chmodSync(join(home, 'node'), 0o755);
      mkdirSync(join(home, 'no-programs'));
      const usual = process.execPath;
      process.execPath = join(home, 'node');
      try {
        expect((await connect([LINK])).failure).toBe('');
      } finally {
        process.execPath = usual;
      }
      for (const file of CLAUDE) {
        const [tool, failed, prompt, end, last] = [
          'PostToolUse',
          'PostToolUseFailure',
          'UserPromptSubmit',
          'Stop',
          'SessionEnd',
        ].map((event) => messagesIn(file, event));
        expect([tool, failed, prompt, end, last].map((hooks) => hooks?.length)).toEqual([
          5, 3, 1, 2, 1,
        ]);
        expect(end?.map((hook) => hook.asyncRewake ?? false)).toEqual([false, true]);
        // The four others after a tool call never start Node: TaskStop, Touched, Ran and Planted.
        const notes = [...(tool?.splice(1) ?? []), ...(failed?.splice(1) ?? [])];
        expect(notes).toHaveLength(6);
        expect(notes[0]?.command).toContain('"$d/end-$t"');
        expect(notes[1]?.command).toContain('>>"$d/touched"');
        for (const ran of [notes[2], notes[4]]) expect(ran?.command).toContain('>"$d/ran-$$"');
        for (const planted of [notes[3], notes[5]]) {
          expect(planted?.command).toContain("|<onebrain-message'");
        }
        expect(notes.map((hook) => hook.command).join()).not.toContain(
          realpathSync(join(home, 'node')),
        );
        for (const hook of [tool, failed, prompt, end].flatMap((hooks) => hooks ?? [])) {
          expect(hook.command).toContain(realpathSync(join(home, 'node'))); // it would say so
        }
        const every = [tool, notes, failed, prompt, end, last].flatMap((hooks) => hooks ?? []);
        for (const { command } of every) {
          for (const CLAUDE_CODE_ENTRYPOINT of ['cli', 'sdk-cli']) {
            const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', command], {
              encoding: 'utf8',
              input: '{"session_id":"s-1"}',
              // No program at all is found: what runs is this one sh.
              env: {
                HOME: home,
                PATH: join(home, 'no-programs'),
                CLAUDE_CODE_SESSION_ID: 's-1',
                CLAUDE_CODE_ENTRYPOINT,
              },
            });
            expect({ status, stdout, stderr }, command).toEqual({
              status: 0,
              stdout: '',
              stderr: '',
            });
          }
        }
      }
      expect(existsSync(join(home, 'started'))).toBe(false);
      expect(readdirSync(join(home, '.config/onebrain/mail/claude-code'))).toEqual([]);
    },
  );

  it.skipIf(windows).each([
    ['codex', '.codex/hooks.json', 'Stop'],
    ['cursor', '.cursor/hooks.json', 'stop'],
    ['gemini', '.gemini/settings.json', 'AfterAgent'],
  ] as const)(
    'go into the settings of %s once, beside the hooks of the person',
    async (client, file, event) => {
      // As the person wrote it: their own spaces, a hook at an event of ours and one of their own.
      const own = (command: string) =>
        client === 'cursor'
          ? { command }
          : { matcher: 'x', hooks: [{ type: 'command', command, timeout: 7 }] };
      const hooks = { [event]: [own('echo "mine"')], Other: [own('echo other')] };
      put(file, `${JSON.stringify({ version: 1, theme: 'dark', hooks }, null, 3)}\n\n`);
      const before = snapshot();
      expect((await connect([LINK])).failure).toBe('');

      const mark = `/onebrain/mail/${client}/`;
      const { hooks: found, theme } = JSON.parse(read(file)) as {
        hooks: Record<string, (Hook & { hooks?: Hook[] })[]>;
        theme: string;
      };
      expect([theme, found.Other, found[event]?.[0]]).toEqual([
        'dark',
        hooks.Other,
        own('echo "mine"'),
      ]);
      const messages = Object.entries(found).flatMap(([name, entries]) =>
        entries
          .flatMap((entry) => entry.hooks ?? [entry])
          .filter((hook) => hook.command.includes(mark))
          .map(({ command }) => [name, command]),
      );
      const [, node = '', cli = ''] =
        /ONEBRAIN_CLIENT_PID=\$PPID '\\''([^']+)'\\'' '\\''([^']+)'\\'' mail /.exec(
          String(messages[0]?.[1]),
        ) ?? [];
      expect(cli).toMatch(/index\.ts$/);
      expect(messages.sort()).toEqual(
        clientHooks(client, node, cli)
          .map((hook) => [hook.event, hook.command])
          .sort(),
      );
      const first = snapshot();
      await connect();
      expect(snapshot()).toEqual(first);

      undoAll(home);
      expect(snapshot()).toEqual(before);
    },
  );

  /** The settings files that have message hooks in them. */
  const hooked = () =>
    Object.keys(snapshot()).filter((path) => read(path).includes('/onebrain/mail/'));
  const ALL = [
    ...CLAUDE,
    ...(windows ? [] : ['.codex/hooks.json', '.cursor/hooks.json', '.gemini/settings.json']),
  ].sort();

  // DEV-33603. The hook at the start of a session makes a folder in that of its client, so that the
  // first prompt is its task.
  it('are written only where the server says that messages are on, with a folder for each client', async () => {
    const mail = join(home, '.config/onebrain/mail');
    const before = snapshot();
    for (const said of [undefined, false]) {
      agentMessages = said;
      expect((await connect([LINK])).failure).toBe('');
      expect([hooked(), existsSync(mail)], String(said)).toEqual([[], false]);
    }
    agentMessages = true;
    await connect();
    expect([hooked(), readdirSync(mail).sort()]).toEqual([
      ALL,
      windows ? ['claude-code'] : ['claude-code', 'codex', 'cursor', 'gemini'],
    ]);
    if (!windows) expect(statSync(join(mail, 'claude-code')).mode & 0o777).toBe(0o700);
    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it('go out again with the next connect once messages are off, and stay while nobody says so', async () => {
    const before = snapshot();
    agentMessages = false;
    await connect([LINK]);
    const never = snapshot();
    agentMessages = true;
    await connect();
    const mail = join(home, '.config/onebrain/mail');
    put('.config/onebrain/mail/codex/s-7/in/1-m.json', '{}');
    agentMessages = undefined;
    await connect();
    expect([hooked(), existsSync(mail)]).toEqual([ALL, true]);
    agentMessages = false;
    await connect();
    const parsed = (files: Record<string, string>) =>
      Object.entries(files).map(([path, text]) => [
        path,
        path.endsWith('.json') ? JSON.parse(text) : text,
      ]);
    expect([hooked(), existsSync(mail)]).toEqual([[], false]);
    expect(parsed(snapshot())).toEqual(parsed(never));
    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it('stay the same bytes when connect runs again, and are the ones messageHooks says', async () => {
    await connect([LINK]);
    const first = snapshot();
    await connect();
    expect(snapshot()).toEqual(first);
    const [hook, stopped, notes, ran, planted] = messagesIn('.claude/settings.json', 'PostToolUse');
    const [, node = '', cli = ''] = /'([^']+)' '([^']+)' mail /.exec(hook?.command ?? '') ?? [];
    const ours = messageHooks(node, cli);
    expect([hook, stopped, notes, ran, planted].map((one) => one?.command)).toEqual([
      ours.PostToolUse,
      ours.TaskStop,
      ours.Touched,
      ours.Ran,
      ours.Planted,
    ]);
    const groups = JSON.parse(read('.claude/settings.json')).hooks.PostToolUse;
    expect(groups.map(({ matcher }: { matcher?: string }) => matcher)).toEqual([
      undefined,
      'TaskStop',
      TOUCHED_TOOLS,
      'Bash',
      '.*',
    ]);
    expect(messagesIn('.claude/settings.json', 'Stop').map(({ command }) => command)).toEqual([
      ours.Stop,
      ours.StopWake,
    ]);
  });

  it('get the one for a call that failed on a machine connected before there was one', async () => {
    await connect([LINK]);
    const now = snapshot();
    const files = [...CLAUDE, ...(windows ? [] : ['.cursor/hooks.json'])];
    for (const file of files) {
      const doc = JSON.parse(read(file));
      const event = file.startsWith('.cursor') ? 'postToolUseFailure' : 'PostToolUseFailure';
      expect(JSON.stringify(doc.hooks[event]), file).toContain('/onebrain/mail/');
      delete doc.hooks[event];
      put(file, `${JSON.stringify(doc, null, 2)}\n`);
    }
    expect((await connect()).failure).toBe('');
    for (const file of files) {
      // The new event is the last in the file by then, and all else is as it was.
      expect(JSON.parse(read(file)), file).toEqual(JSON.parse(now[file] as string));
    }
    undoAll(home);
    for (const file of files) expect(snapshot()[file] ?? '', file).not.toContain('/onebrain/');
  });

  it('name a settings file that is no JSON once', async () => {
    put('.claude-work/settings.json', '{ broken');
    const { out } = await connect([LINK]);
    expect(out.match(/settings\.json/g)).toHaveLength(1);
    expect(marked('.claude/settings.json')).toBe(true);
  });

  it('go into the settings of each folder, whichever one this shell names', async () => {
    await connect([LINK], { CLAUDE_CONFIG_DIR: join(home, '.claude-work') });
    for (const file of CLAUDE) {
      expect(messagesIn(file, 'PostToolUse'), file).toHaveLength(5);
      expect(messagesIn(file, 'Stop'), file).toHaveLength(2);
    }
  });

  it('need Git Bash on Windows, and connect says so once', () => {
    const claude = { client: 'claude-code' as const, dir: '/c', env: {}, ownsHooks: true };
    const codex = { ...claude, client: 'codex' as const };
    const none = { ProgramFiles: join(home, 'none') };
    put('programs/Git/bin/bash.exe', '');
    const some = { ProgramFiles: join(home, 'programs') };
    expect(gitBashNote([claude, codex, claude], none, 'win32')).toBe(
      'Agents on this machine get no messages from each other: Claude Code needs Git for Windows for that. Install it, then run onebrain connect again.',
    );
    expect(gitBashNote([claude, claude], some, 'win32')).toBeNull();
    expect(gitBashNote([codex], none, 'win32')).toBeNull();
    expect(gitBashNote([claude], none, 'linux')).toBeNull();
  });

  /** `onebrain connect` as on Windows, with Git Bash or without it. */
  const onWindows = (hasBash: boolean, args: string[] = []) =>
    connect(args, hasBash ? {} : { CLAUDE_CODE_GIT_BASH_PATH: '' }, undefined, 'win32');
  const NOTE = /Claude Code needs Git for Windows for that/g;

  it('are left out on Windows without Git Bash: the report says so, and the rest is set up', async () => {
    const { code, out } = await onWindows(false, [LINK]);
    expect(code).toBe(0);
    for (const file of CLAUDE) {
      expect(marked(file), file).toBe(false);
      expect(hooksIn(file).join('\n'), file).toContain('context --hook claude-code');
      expect(hooksIn(file).join('\n'), file).toContain('init hook claude-code --shared');
    }
    expect(out.match(NOTE)).toHaveLength(1);

    // Installed since: they go in, and there is nothing more to say.
    const again = await onWindows(true);
    expect([again.code, again.out.match(NOTE)]).toEqual([0, null]);
    for (const file of CLAUDE) expect(messagesIn(file, 'Stop'), file).toHaveLength(2);
  });

  it('go out again on Windows when Git Bash is gone at the next connect', async () => {
    const before = snapshot();
    await onWindows(true, [LINK]);
    const { code, out } = await onWindows(false);
    expect([code, out.match(NOTE)?.length]).toEqual([0, 1]);
    for (const file of CLAUDE) {
      expect(marked(file), file).toBe(false);
      expect(hooksIn(file).join('\n'), file).toContain('recall --hook claude-code');
    }
    const without = snapshot();
    await onWindows(false);
    expect(snapshot()).toEqual(without);
    undoAll(home);
    expect(snapshot()).toEqual(before);
  });

  it("go out alone: a person's own hooks of the same events stay", async () => {
    await onWindows(true, [LINK]);
    const doc = JSON.parse(read('.claude/settings.json'));
    const own = { hooks: [{ type: 'command', command: 'echo mine' }] };
    doc.hooks.PostToolUse.push(own);
    doc.hooks.Stop.unshift(own);
    put('.claude/settings.json', JSON.stringify(doc));
    expect((await onWindows(false)).code).toBe(0);
    const { hooks } = JSON.parse(read('.claude/settings.json'));
    expect(marked('.claude/settings.json')).toBe(false);
    expect(hooks.PostToolUse).toEqual([own]);
    expect(hooks.Stop[0]).toEqual(own);
    expect(hooks.Stop).toHaveLength(2); // and the capture of sessions
  });

  // DEV-35730: a machine whose settings a sync of its own writes asks for them, and gets what
  // connect leaves in a folder: the same hooks in the same groups, and the same server.
  it.skipIf(windows)(
    'are printed by `mail --settings claude-code` as connect writes them, and that writes nothing',
    async () => {
      const before = snapshot();
      const asked = testIo({ home });
      expect(await mail.run(['--settings', 'claude-code'], asked.io)).toBe(0);
      expect([asked.stderr(), snapshot()]).toEqual(['', before]);
      type Group = { matcher?: string; hooks: Hook[] };
      const said = JSON.parse(asked.stdout()) as {
        mark: string;
        hooks: Record<string, Group[]>;
        mcpServers: { onebrain: object };
      };
      expect(said.mark).toBe('/onebrain/mail/claude-code/');

      await connect([LINK]);
      // Ours alone: connect writes the brief, the recall and the capture there too.
      const ours = (path: string) =>
        Object.fromEntries(
          Object.entries(JSON.parse(read(path)).hooks as Record<string, Group[]>)
            .map(([event, groups]): [string, Group[]] => [
              event,
              groups
                .map((group) => ({
                  ...group,
                  hooks: group.hooks.filter((hook) => hook.command.includes(said.mark)),
                }))
                .filter((group) => group.hooks.length > 0),
            ])
            .filter(([, groups]) => groups.length > 0),
        );
      for (const path of CLAUDE) expect(ours(path), path).toEqual(said.hooks);
      for (const path of ['.claude.json', '.claude-work/.claude.json']) {
        expect(JSON.parse(read(path)).mcpServers.onebrain, path).toEqual(said.mcpServers.onebrain);
      }
    },
  );

  // DEV-38040: the boxes whose settings a sync writes get the brief and the recall from it too.
  describe.skipIf(windows)(
    'with the brief and the recall, for a sync that asks with --context',
    () => {
      type Group = { matcher?: string; hooks: Hook[] };
      type Said = {
        mark: string;
        marks?: string[];
        hooks: Record<string, Group[]>;
        mcpServers: { onebrain: { command: string; args: string[] } };
      };
      const BRIEF = ' context --hook claude-code';
      const RECALL = ' recall --hook claude-code';

      const settingsFor = async (...more: string[]) => {
        const asked = testIo({ home });
        expect(await mail.run(['--settings', 'claude-code', ...more], asked.io)).toBe(0);
        return { text: asked.stdout(), said: JSON.parse(asked.stdout()) as Said };
      };
      /** What the sync does with a settings file: ours go out by their marks, then `hooks` go in at the end. */
      const sync = (path: string, marks: string[], hooks: Said['hooks'] = {}) => {
        const doc = JSON.parse(read(path));
        dropHooks(doc, ({ command }) => marks.some((mark) => String(command).includes(mark)));
        for (const [event, groups] of Object.entries(hooks)) {
          doc.hooks[event] = [...(doc.hooks[event] ?? []), ...groups];
        }
        put(path, `${JSON.stringify(doc, null, 2)}\n`);
      };
      const allOf = (hooks: Said['hooks']) =>
        Object.entries(hooks).flatMap(([event, groups]) =>
          groups.flatMap((group) => group.hooks.map((hook) => ({ event, group, hook }))),
        );
      /** Each hook of ours in a file that holds one of the marks, as `event: words after the command`. */
      const contextIn = (path: string) =>
        allOf(JSON.parse(read(path)).hooks)
          .filter(({ hook }) => [BRIEF, RECALL].some((mark) => hook.command.includes(mark)))
          .map(({ event, hook }) => `${event}:${hook.command.replace(/^.*index\.ts"/, '')}`)
          .sort();
      const BOTH = [`SessionStart:${BRIEF}`, `UserPromptSubmit:${RECALL}`];

      it('has both, with their events and time limits, and a mark for every hook in it', async () => {
        const before = snapshot();
        const { said } = await settingsFor('--context');
        expect(snapshot()).toEqual(before);
        expect(said.marks).toEqual([said.mark, BRIEF, RECALL]);
        const all = allOf(said.hooks);
        const ours = all.filter(({ hook }) => !hook.command.includes(said.mark));
        expect(ours).toEqual([
          {
            event: 'SessionStart',
            group: { hooks: [ours[0]?.hook] }, // no matcher: every kind of start
            hook: {
              type: 'command',
              command: expect.stringMatching(`^"[^"]+" "[^"]+"${BRIEF}$`),
              timeout: 5,
            },
          },
          {
            event: 'UserPromptSubmit',
            group: { hooks: [ours[1]?.hook] },
            hook: {
              type: 'command',
              command: expect.stringMatching(`^"[^"]+" "[^"]+"${RECALL}$`),
              timeout: 3,
            },
          },
        ]);
        // A hook that no mark names would stay in the settings for good.
        for (const { hook } of all) {
          expect(said.marks?.filter((mark) => hook.command.includes(mark))).toHaveLength(1);
        }
      });

      it('without --context prints what it did before, to the byte', async () => {
        const { text, said } = await settingsFor();
        const { command: node, args } = said.mcpServers.onebrain;
        const doc: Record<string, unknown> = {};
        putMessageHooks(doc, messageHooks(node, args[0] as string));
        const { hooks } = doc;
        const mark = '/onebrain/mail/claude-code/';
        const mcpServers = { onebrain: { type: 'stdio', command: node, args } };
        expect(text).toBe(`${JSON.stringify({ mark, hooks, mcpServers }, null, 2)}\n`);
        expect(text).not.toMatch(/ (context|recall) --hook /);
        // And with it all of that is there too.
        const { said: more } = await settingsFor('--context');
        for (const event of ['SessionStart', 'UserPromptSubmit']) more.hooks[event]?.shift();
        expect(more).toEqual({ ...said, marks: more.marks });
      });

      it('is what connect writes, so one after the other leaves one of each', async () => {
        const { said } = await settingsFor('--context');
        const { marks = [], hooks } = said;
        // The sync first. Connect finds them, and adds the capture of sessions alone.
        sync(CLAUDE[0] as string, marks, hooks);
        const synced = allOf(JSON.parse(read(CLAUDE[0] as string)).hooks);
        expect(contextIn(CLAUDE[0] as string)).toEqual(BOTH);
        await connect([LINK]);
        for (const path of CLAUDE) expect(contextIn(path), path).toEqual(BOTH);
        const others = allOf(JSON.parse(read(CLAUDE[0] as string)).hooks).filter(
          ({ hook }) => !hook.command.includes(' init hook '),
        );
        expect(others).toEqual(synced);

        // The sync after connect: in a folder that connect alone wrote, nothing is left to change.
        const { hooks: found } = JSON.parse(read(CLAUDE[1] as string)) as Said;
        const ours = Object.entries(found)
          .map(([event, groups]) => [
            event,
            groups.filter(({ hooks: [hook] }) =>
              marks.some((mark) => hook?.command.includes(mark)),
            ),
          ])
          .filter(([, groups]) => groups?.length);
        expect(Object.fromEntries(ours)).toEqual(hooks);
        for (const path of CLAUDE) {
          sync(path, marks, hooks);
          expect(contextIn(path), path).toEqual(BOTH);
        }
      });

      it('leaves nothing behind when the sync takes it out, all of it or these two alone', async () => {
        const own = { hooks: [{ type: 'command', command: 'echo "recall --hook of mine"' }] };
        const doc = { model: 'opus', hooks: { UserPromptSubmit: [own], SessionStart: [own] } };
        const path = CLAUDE[0] as string;
        put(path, `${JSON.stringify(doc, null, 2)}\n`);
        const before = read(path);
        const { said } = await settingsFor('--context');
        const { marks = [], hooks } = said;
        sync(path, marks, hooks);
        expect(contextIn(path)).toEqual(BOTH);
        sync(path, marks);
        expect(read(path)).toBe(before);

        // A sync that asks without --context again still knows the marks it wrote.
        const messages = (await settingsFor()).said.hooks;
        sync(path, [said.mark], messages);
        const without = read(path);
        sync(path, marks, hooks);
        sync(path, marks, messages);
        expect(read(path)).toBe(without);
      });
    },
  );

  it('are printed for Claude Code alone: anything else is told how to ask, and gets nothing', async () => {
    for (const args of [
      ['--settings'],
      ['--settings', 'codex'],
      ['--settings', 'codex', '--context'],
      ['--settings', '--context'],
      ['--settings', 'claude-code', 'x'],
      ['--settings', 'claude-code', '--context', 'x'],
    ]) {
      const { io, stdout, stderr } = testIo({ home });
      expect([await mail.run(args, io), stdout(), stderr()], args.join(' ')).toEqual([
        2,
        '',
        'Usage: onebrain mail --settings claude-code [--context]\n',
      ]);
    }
  });
});

describe('memories that are not all in', () => {
  it('says how many are to come, and leaves the memory of that harness on', async () => {
    routes['POST /v1/workspaces/kenso/memories'] = (call) =>
      JSON.stringify(call.body).includes('port 4000')
        ? error(403, 'forbidden')
        : JSON.stringify(call.body).includes('Lisbon')
          ? error(400, 'invalid_request', { reason: 'tentative' })
          : { status: 201, body: { id: 'm' } };
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toContain('  Codex: 1 folder. 1 more memory comes in by itself while you work');
    expect(out).toContain('The server did not take ~/.codex/memories/MEMORY.md.');
    expect(read('.codex/config.toml')).toContain('memories = true # on');
    // The sender goes on with that one alone.
    expect(readUpkeep(home)).toMatchObject({ update: true, pending: ['codex'] });
    expect(out).toContain('1 left out, as guesses or notes on a task: ~/.gemini/GEMINI.md.');
    expect(JSON.parse(read('.claude/settings.json')).autoMemoryEnabled).toBe(false);
  });

  it('gets all of them in by itself, once each, where a key takes 60 a minute', async () => {
    for (let n = 0; n < 70; n += 1) put(`.codex/memories/${n}.md`, `Fact ${n} about the shop.\n`);
    let room = 60;
    const took: string[] = [];
    routes['POST /v1/workspaces/kenso/memories'] = ({ body }) => {
      if (room <= 0)
        return { ...error(429, 'too_many_requests'), headers: { 'retry-after': '40' } };
      room -= 1;
      took.push((body as { source: { ref: string } }).source.ref);
      return { status: 201, body: { id: 'm' } };
    };
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toContain('12 more memories come in by themselves while you work, and its own ');
    expect(read('.codex/config.toml')).toContain('memories = true # on');

    room = 60; // later, beside the sender
    const later = Date.now() + 11 * 60_000;
    expect(await upkeep(testIo({ home }).io, later)).toBe(false);
    expect(read('.codex/config.toml')).toContain('memories = false');
    expect(readUpkeep(home)?.pending).toEqual([]);
    // One of Claude Code, 71 of Codex and one of Gemini CLI.
    expect([took.length, new Set(took).size]).toEqual([73, 73]);
  });

  it('gives all harnesses together 30 seconds, also when the server never answers', async () => {
    expect(memories.limitMs).toBe(30_000);
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const { url, signal } = new Request(input, init);
      if (!url.endsWith('/memories')) return answer(input, init);
      // As fetch does: a request that begins after the time is up is refused at once. Without this
      // a request that begins in that moment waits for an abort that already happened, for ever.
      if (signal.aborted) return Promise.reject(signal.reason);
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      );
    });
    const limitMs = memories.limitMs;
    memories.limitMs = 300;
    try {
      const { code, out } = await connect([LINK]);
      expect(code).toBe(0);
      expect(out.match(/1 more memory comes in/g)).toHaveLength(3);
    } finally {
      memories.limitMs = limitMs;
    }
    expect(read('.codex/config.toml')).toContain('memories = true # on');
  });

  it('never sends what was learned in a folder the script was told to leave out', async () => {
    script.excluded = () => ['/work/shop'];
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    const sent = JSON.stringify(requests('/v1/workspaces/kenso/memories').map(({ body }) => body));
    expect(sent).toContain('port 4000');
    expect(sent).not.toContain('make check');
    expect(out).toContain(
      '  Claude Code: 3 folders, its own memory is off. 1 left out, as about a folder marked --never: ~/.claude/projects/-work-shop/memory/tests.md.',
    );
  });
});

it('updates itself unless the person says no, which a later run keeps', async () => {
  await connect([LINK, '--no-update']);
  expect(readUpkeep(home)?.update).toBe(false);
  await connect();
  expect(readUpkeep(home)?.update).toBe(false);
  await connect(['--update']);
  expect(readUpkeep(home)?.update).toBe(true);
});

describe('the onebrain-capture script', () => {
  it('sets up everything but capture while it runs, and says what to stop', async () => {
    script.runs = () => true;
    script.adopt = () => {
      throw new Error('its state is still in use');
    };
    script.excluded = () => [join(home, 'secret')];
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(hooksIn('.claude/settings.json').join()).toContain('recall --hook');
    expect(hooksIn('.claude/settings.json').join()).not.toContain('init hook');
    expect(out).toContain('Sessions are not captured yet.');
    expect(out).toContain(process.platform === 'darwin' ? 'launchctl bootout' : 'systemctl --user');
    expect(out).toContain('Then run onebrain connect again.');
    expect(out).not.toContain('from now on');

    // It is stopped: the next run takes over.
    script.runs = () => false;
    script.adopt = () => ({ sessions: 2, waiting: 1 });
    const next = await connect();
    expect(hooksIn('.claude/settings.json').join()).toContain('init hook claude-code --shared');
    expect(next.out).toContain(
      '2 sessions of the onebrain-capture script go on where it stopped: 1 of them had something left to send, which goes up now.',
    );
  });

  it('marks what it left out, with the key saved, takes over, and only then adds the hooks', async () => {
    const seen: unknown[] = [];
    mkdirSync(join(home, 'secret'));
    script.excluded = () => [join(home, 'secret'), join(home, 'gone')];
    script.adopt = () => {
      seen.push(Object.values(readMarks(home) ?? {}).length > 0);
      seen.push(readDevice(home)?.key);
      seen.push(hooksIn('.claude/settings.json').filter((text) => text.includes('init hook')));
      return { sessions: 1, waiting: 0 };
    };
    routes['GET /v1/me'] = () => {
      seen.push([readMarks(home) !== null, readDevice(home)]); // still without the key
      return { body: { actsFor: { id: 'person-1' } } };
    };
    const { out } = await connect([LINK]);
    expect(seen).toEqual([[true, null], true, 'ob_key_1', []]);
    expect([...(readMarks(home)?.folders.keys() ?? [])].join()).toContain('gone');
    expect(out).toMatch(/Nothing is sent from ~.secret, ~.gone: .* --never holds it back/);
    expect(out).toContain(
      '1 session of the onebrain-capture script goes on where it stopped: none of them had anything left to send.',
    );
    // Said each time: a run that failed may have marked them, and nobody would know.
    expect((await connect()).out).toMatch(/Nothing is sent from ~.secret, ~.gone: /);
  });

  it('says what stays marked when it fails, and again when it then works', async () => {
    script.excluded = () => ['a', 'b', 'c', 'd', 'e'].map((name) => join(home, name));
    script.runs = () => {
      throw new Error('boom');
    };
    const said = /Nothing is sent from ~.a, ~.b, ~.c and 2 more: /;
    expect((await connect([LINK])).failure).toMatch(said);
    expect(readMarks(home)?.folders.size).toBe(5);
    script.runs = () => false;
    const { code, out } = await connect([`${URL_}/join#another`]);
    expect(code).toBe(0);
    expect(out).toMatch(said);
  });

  it.each([
    ['settings', 'excluded'],
    ['state', 'adopt'],
  ] as const)('captures nothing while its %s cannot be read, and says why', async (_what, part) => {
    script[part] = () => {
      throw new ScriptStateUnreadable(new Error('locked'));
    };
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(hooksIn('.claude/settings.json').join()).toContain('recall --hook');
    expect(hooksIn('.claude/settings.json').join()).not.toContain('init hook');
    expect(out).toContain('cannot be read now (locked)');
    // Nobody can tell which folders it was told to leave out: their memories wait too, and no
    // sender brings them in by itself.
    expect(readUpkeep(home) === null).toBe(part === 'excluded');
    const sent = requests('/v1/workspaces/kenso/memories').length;
    expect(sent).toBe(part === 'excluded' ? 0 : 3);
    expect(read('.codex/config.toml')).toContain(`memories = ${part === 'excluded'} # on`);
  });
});

describe('who sees the sessions', () => {
  const init = '"/usr/bin/node" "/old/index.js" init hook claude-code --private';
  const withHook = () =>
    put(
      '.claude/settings.json',
      JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: init }] }] } }),
    );

  it('keeps them private where init did, in every folder, until the person says otherwise', async () => {
    withHook();
    const { out } = await connect([LINK]);
    for (const file of [
      '.claude/settings.json',
      '.claude-work/settings.json',
      '.codex/hooks.json',
    ]) {
      const captures = hooksIn(file).filter((text) => text.includes('init hook'));
      expect(captures.length, file).toBe(3);
      expect(
        captures.every((text) => text.endsWith(' --private')),
        file,
      ).toBe(true);
    }
    expect(read('.claude/settings.json')).not.toContain('/old/index.js');
    expect(out).toContain('Sessions stay private to you, as they were.');
    expect(out).not.toContain('from now on');

    const shared = await connect(['--share-captures']);
    expect(hooksIn('.claude/settings.json').join()).toContain('init hook claude-code --shared');
    expect(shared.out).toContain('from now on');
  });

  it.each(['PRIVATE=1', 'FOLDER=people/ana'])(
    'keeps them private where the onebrain-capture script did (%s)',
    async (setting) => {
      put('.config/onebrain-capture/capture.env', `ONEBRAIN_CAPTURE_${setting}\n`);
      await connect([LINK]);
      expect(hooksIn('.claude/settings.json').join()).toContain('init hook claude-code --private');
    },
  );

  it('says that private folders of another computer are not private here, where there may be one', async () => {
    const line =
      'Folders you marked private on another computer are not private here yet. Run onebrain private in them.';
    const others: string[] = [];
    routes['GET /v1/workspaces/kenso/status'] = () => {
      const ids = [readDevice(home)?.agentId, ...others];
      return { body: { ok: true, problems: [], machines: ids.map((id) => ({ id })) } };
    };
    let seen = ['private', 'workspace'];
    routes['GET /v1/workspaces/kenso/sources'] = ({ query }) => {
      expect(query.get('kind')).toBe('session');
      return { body: { data: seen.map((visibility) => ({ visibility })), nextCursor: null } };
    };
    expect(linesOf((await connect([LINK])).out)).not.toContain(line);
    others.push('agent-1'); // this machine's own key until now, which could not be ended
    expect(linesOf((await connect([`${LINK}2`])).out)).not.toContain(line);
    others.push('agent-of-the-laptop');
    expect(linesOf((await connect([`${LINK}3`])).out)).toContain(line);
    expect(linesOf((await connect()).out)).not.toContain(line); // it was said
    seen = ['workspace']; // no session there was ever private
    expect(linesOf((await connect([`${LINK}4`])).out)).not.toContain(line);
    seen = ['private'];
    routes[CONFIG] = () => ({ body: { captureFolder: null } }); // here all of them are private
    expect(linesOf((await connect([`${LINK}5`])).out)).not.toContain(line);
    routes[CONFIG] = () => ({ body: { captureFolder: 'sessions' } });
    for (const path of ['sources', 'status']) {
      routes[`GET /v1/workspaces/kenso/${path}`] = () => error(404, 'not_found');
      const { code, out } = await connect([`${LINK}-${path}`]);
      expect(code).toBe(0);
      expect(linesOf(out)).not.toContain(line);
    }
  });

  // The server answers null when there is no folder and when this person may not write it.
  it('says that they stay their own when the server names no folder for them', async () => {
    routes[CONFIG] = () => ({ body: { captureFolder: null } });
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(linesOf(out)).toContain(
      'Your sessions stay your own for now. Once there is a folder for them that you may write in, they are shared with your team. To keep a folder to yourself, run onebrain private in it.',
    );
    expect(out).not.toContain('What your sessions teach is shared');
    // They are shared as soon as there is one.
    expect(hooksIn('.claude/settings.json').join()).toContain('init hook claude-code --shared');
  });

  it.each([
    ['an error', () => error(503, 'unavailable')],
    [
      'no answer',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])(
    'claims nothing when the server gives %s, and names onebrain private',
    async (_what, reply) => {
      routes[CONFIG] = reply;
      const { code, out } = await connect([LINK]);
      expect(code).toBe(0);
      expect(out).toContain('This machine is connected');
      expect(linesOf(out)).toContain('To keep a folder to yourself, run onebrain private in it.');
      expect(out).not.toMatch(/shared with your team|stay your own|stay private/);
    },
  );

  it('--no-share-captures keeps them private on a new machine', async () => {
    await connect([LINK, '--no-share-captures']);
    expect(hooksIn('.claude/settings.json').join()).toContain('init hook claude-code --private');
  });
});

describe('when a step fails', () => {
  it('puts everything back, revokes the key and says what to do', async () => {
    const before = snapshot();
    script.runs = () => {
      expect(read('.claude/settings.json')).toContain('recall --hook'); // much was done by then
      throw new Error('boom');
    };
    const { code, failure, out } = await connect([LINK]);
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(snapshot()).toEqual(before);
    expect(readDevice(home)).toBeNull();
    expect(keys.size).toBe(0);
    expect(failure).toMatch(/^This machine could not be connected\. /);
    expect(failure).toContain('What was changed is put back.');
    expect(failure).toContain('The link is used up: ask for a new one');
    expect(failure).not.toContain('boom'); // an error nobody wrote for a person may quote a file
  });

  it('says when the key could not be revoked', async () => {
    script.runs = () => {
      throw new Error('boom');
    };
    routes['DELETE /v1/device'] = () => error(500, 'internal');
    const { failure } = await connect([LINK]);
    expect(failure).toContain('Its key stays valid until an admin revokes it');
  });

  it('fails when nothing could be set up', async () => {
    home = mkdtempSync(join(tmpdir(), 'onebrain-connect-'));
    put('.cursor/mcp.json', '{ broken');
    put('.cursor/hooks.json', '{ broken');
    const { code, failure } = await connect([LINK]);
    expect(code).toBe(1);
    expect(failure).toContain('No AI client could be set up.');
    expect([keys.size, readDevice(home)]).toEqual([0, null]);
  });

  it('leaves a machine that was connected as it worked', async () => {
    await connect([LINK]);
    const whole = snapshot();
    const device = readDevice(home);
    script.runs = () => {
      throw new Error('boom');
    };
    const { code, failure } = await connect();
    expect(code).toBe(1);
    expect(failure).toContain('This machine stays connected');
    expect(snapshot()).toEqual(whole);
    expect(readDevice(home)).toEqual(device);
    expect(keys.has('ob_key_1')).toBe(true);
  });

  it('with the server down: goes on with the key it has, and puts back what is gone', async () => {
    await connect([LINK]);
    const whole = snapshot();
    put('.claude-work/settings.json', '{ "env": { "A": "1" } }\n');
    for (const route of Object.keys(routes)) {
      routes[route] = () => {
        throw new TypeError('fetch failed');
      };
    }
    const { code, out } = await connect();
    expect(code).toBe(0);
    expect(snapshot()).toEqual(whole);
    expect(out).toContain('The server cannot be reached. This machine stays connected');
    expect(linesOf(out)).toContain('To keep a folder to yourself, run onebrain private in it.');
    expect(out).not.toContain('Not connected');
    expect(readDevice(home)?.key).toBe('ob_key_1');

    // A link cannot be used then, and nothing is lost by trying.
    const linked = await connect([`${URL_}/join#another`]);
    expect(linked.code).toBe(1);
    expect(linked.failure).toBe(
      'Nothing was changed: this machine keeps the connection it had. The server cannot be reached.',
    );
    expect(snapshot()).toEqual(whole);
  });

  it('two links at once leave one key that works, and it is the one kept here', async () => {
    const about = routes['GET /v1/me'] as (call: FakeCall) => FakeReply;
    let second: Awaited<ReturnType<typeof connect>> | null = null;
    routes['GET /v1/me'] = async (call) => {
      // The other one runs from its start to its end while the first has its key and not saved it.
      routes['GET /v1/me'] = about;
      second = await connect([`${URL_}/join#another`]);
      return about(call);
    };
    const first = await connect([LINK]);
    expect([first.code, second]).toEqual([0, expect.objectContaining({ code: 0 })]);
    expect([...keys]).toEqual([readDevice(home)?.key]);
  });
});

describe('the link', () => {
  it.each([
    ['no link', 'hello', 'That is not a connect link.'],
    ['one without its secret', `${URL_}/join`, 'That is not a connect link.'],
    ['another page', `${URL_}/admin#${SECRET}`, 'That is not a connect link.'],
    ['plain HTTP', `http://brain.test/join#${SECRET}`, 'must start with https://'],
  ])('refuses %s before it asks anyone', async (_what, link, why) => {
    const { code, failure } = await connect([link]);
    expect(code).toBe(2);
    expect(failure).toContain(why);
    expect(failure).not.toContain(SECRET);
    expect(calls).toEqual([]);
  });

  it('that is cut off says so, and that a connected machine stays connected', async () => {
    const join = routes['POST /v1/join'] as (call: FakeCall) => FakeReply;
    routes['POST /v1/join'] = (call) =>
      (call.body as { secret: string }).secret.length < 43
        ? error(404, 'invite_not_valid')
        : join(call);
    const cut = LINK.slice(0, -5);
    expect(await connect([cut])).toMatchObject({
      code: 2,
      failure:
        'Not connected, and nothing was changed. This connect link is not whole: copy all of it, up to its end.',
    });
    await connect([LINK]);
    const { key } = readDevice(home) ?? {};
    const still = 'Nothing was changed: this machine keeps the connection it had.';
    expect((await connect([cut])).failure).toBe(
      `${still} This connect link is not whole: copy all of it, up to its end.`,
    );
    expect((await connect([`${URL_}/join`])).failure).toContain(`${still} That is not a connect`);
    expect(readDevice(home)?.key).toBe(key);
    expect((await connect([LINK])).code).toBe(0); // a whole one that was used goes on as before
  });

  it('takes one link, and no --workspace beside it', async () => {
    expect((await connect([LINK, LINK])).code).toBe(2);
    expect((await connect([LINK], {}, 'other')).code).toBe(2);
    expect(calls).toEqual([]);
  });

  it('that is used up, on a machine that is not connected: says so and changes nothing', async () => {
    const before = snapshot();
    routes['POST /v1/join'] = () => error(404, 'invite_not_valid');
    const { code, failure } = await connect([LINK]);
    expect(code).toBe(1);
    expect(failure).toContain('does not work any more');
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(home, '.config/onebrain/device.json'))).toBe(false);
  });

  it('is never sent on to another host that the server names', async () => {
    vi.unstubAllGlobals(); // Node's own fetch, over real HTTP
    const got: string[] = [];
    const listen = async (server: Server) => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const other = createServer(async (req, res) => {
      let text = '';
      for await (const chunk of req) text += chunk;
      got.push(text);
      res.end('{}');
    });
    const to = await listen(other);
    // 307 and 308 send the same body on.
    const asked = createServer((_req, res) => {
      res.writeHead(307, { location: `${to}/v1/join` }).end();
    });
    try {
      const { code, failure } = await connect([`${await listen(asked)}/join#${SECRET}`]);
      expect(got).toEqual([]);
      expect(code).toBe(1);
      expect(failure).toContain('Not connected, and nothing was changed.');
      expect(failure).not.toContain(SECRET);
    } finally {
      for (const server of [asked, other]) {
        server.closeAllConnections();
        server.close();
      }
    }
  });

  it('to a server that has none: names the way in', async () => {
    routes['POST /v1/join'] = () => error(404, 'not_found');
    expect((await connect([LINK])).failure).toContain(`Run: ONEBRAIN_URL=${URL_} onebrain connect`);
  });

  it('to something that is no One Brain, or does not answer: says so', async () => {
    routes['POST /v1/join'] = () => ({ text: '<html>', contentType: 'text/html' });
    expect((await connect([LINK])).failure).toContain('did not answer as One Brain does');
    routes['POST /v1/join'] = () => {
      throw new TypeError('fetch failed');
    };
    expect((await connect([LINK])).failure).toContain('The server cannot be reached.');
  });

  it('of another workspace: the new key takes the place of the old one, which ends', async () => {
    await connect([LINK]);
    routes['POST /v1/join'] = () => {
      keys.add('ob_other');
      return { body: { workspace: 'other', key: 'ob_other', agentId: 'agent-9' } };
    };
    routes['POST /v1/workspaces/other/memories'] = () => ({ status: 201, body: { id: 'm' } });
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toContain('(workspace other)');
    expect(readDevice(home)).toMatchObject({ workspace: 'other', key: 'ob_other' });
    expect([...keys]).toEqual(['ob_other']);
  });

  it('on a machine with a key that somebody put there: that one never ends', async () => {
    keys.add('ob_shared');
    saveDevice(home, { url: URL_, workspace: 'kenso', key: 'ob_shared', agentId: 'team' });
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(readDevice(home)).toMatchObject({ key: 'ob_key_1', own: true });
    expect([...keys]).toEqual(['ob_shared', 'ob_key_1']);
    expect(out).toMatch(/The key that was here before was not made for this machine, .* an admin/);
  });
});

describe('without a link', () => {
  const env = { ONEBRAIN_URL: URL_ };
  const login = {
    url: URL_,
    issuer: 'https://issuer.test',
    clientId: 'cli',
    audience: null,
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const signedIn = () => createCredentialStore({ home, env: {} }).save(login);
  beforeEach(() => {
    Object.assign(routes, {
      'GET /.well-known/oauth-protected-resource/mcp': () => ({
        body: { authorization_servers: ['https://issuer.test'], onebrain_cli_client_id: 'cli' },
      }),
      'GET /.well-known/openid-configuration': () => ({
        body: {
          device_authorization_endpoint: 'https://issuer.test/device',
          token_endpoint: 'https://issuer.test/token',
        },
      }),
      'POST /device': () => ({
        body: {
          device_code: 'dc',
          user_code: 'AB-CD',
          verification_uri: 'https://i.test/go',
          interval: 0,
        },
      }),
      'POST /token': () => ({ body: { access_token: 'at-9', expires_in: 3600 } }),
    });
  });

  it('signs in with the browser and asks for a key, and keeps no sign-in', async () => {
    const { code, err, failure } = await connect([], env);
    expect([failure, code]).toEqual(['', 0]);
    expect(err).toBe('Open https://i.test/go and confirm the code AB-CD.\n');
    const [asked] = requests('/v1/device').filter((call) => call.method === 'POST');
    expect(asked && keyOf(asked)).toBe('at-9');
    expect(asked?.body).toEqual({ machine: hostname().replace(/\.local$/, '') });
    expect(readDevice(home)).toMatchObject({ url: URL_, key: 'ob_key_1' });
    expect(existsSync(join(home, '.config/onebrain/credentials.json'))).toBe(false);
  });

  it('asks for the workspace the person names', async () => {
    const chosen = vi.fn();
    routes['PUT /v1/me/workspace'] = (call) => {
      chosen(call.body);
      return { body: { workspace: 'kenso' } };
    };
    await connect([], env, 'kenso');
    expect(chosen).toHaveBeenCalledWith({ workspace: 'kenso' });
  });

  it('uses the login that is saved here', async () => {
    await signedIn();
    const { code, err } = await connect([], env);
    expect([code, err]).toEqual([0, '']);
  });

  it('tells a sign-in service that is down from a login that expired', async () => {
    await signedIn();
    const newKey = routes['POST /v1/device'] as (call: FakeCall) => FakeReply;
    routes['POST /v1/device'] = (call) =>
      keyOf(call) === 'at-1' ? error(401, 'unauthorized') : newKey(call);
    const answer = routes['POST /token'] as () => FakeReply;
    routes['POST /token'] = () => ({ status: 502, text: 'bad gateway' });
    const down = await connect([], env);
    expect(down.code).toBe(1);
    expect(down.failure).toContain(
      'The sign-in service at issuer.test does not work now (HTTP 502)',
    );
    expect(down.failure).toContain('nothing was changed');
    expect(down.err).toBe(''); // it asked nobody to sign in again

    let refreshed = false;
    routes['POST /token'] = (call) => {
      if (!String(call.body).includes('refresh_token')) return answer();
      refreshed = true;
      return { status: 400, body: { error: 'invalid_grant' } };
    };
    const expired = await connect([], env);
    expect([expired.failure, refreshed]).toEqual(['', true]);
    expect(expired.err).toContain('confirm the code');
  });

  it('on a server with links only: says to ask for one', async () => {
    routes['GET /.well-known/oauth-protected-resource/mcp'] = () => error(404, 'not_found');
    const { code, failure } = await connect([], env);
    expect(code).toBe(2);
    expect(failure).toContain('Ask an admin for one, then run: onebrain connect <link>');
  });

  it('with a key that was revoked: signs in anew', async () => {
    await connect([], env);
    keys.clear();
    const { code } = await connect();
    expect(code).toBe(0);
    expect(keys.has(readDevice(home)?.key ?? '')).toBe(true);
  });
});

/** What connect says of a new beginning, with the number of sessions when there are any. */
const NOT_SENT = 'What was said before now on this machine is not sent.';

describe('sessions that wait under the earlier sign-in', () => {
  const noted = (at: Partial<Device> | { person: string }) => {
    const path = join(home, 'one.jsonl');
    writeFileSync(path, '{"n":1}\n');
    if ('url' in at) saveDevice(home, at as Device);
    else writeConfig(home, { url: URL_, workspace: 'kenso', ...at });
    const target = targetOf({ env: {}, home }).id;
    registerSession(home, {
      client: 'claude-code',
      sessionId: 's',
      path,
      cwd: home,
      folders: [home],
      target,
      private: false,
      never: false,
      ended: true,
    });
    return { path, target };
  };

  it('go on with the new key when it is the same person', async () => {
    const { path, target } = noted({ person: 'person-1' });
    const { out } = await connect([LINK]);
    const now = readSession(home, path)?.target;
    expect(now).toBe(targetOf({ env: {}, home }).id);
    expect(now).not.toBe(target);
    expect(out).not.toContain(NOT_SENT);
  });

  it.each([
    ['another person', { person: 'person-2' }],
    ['another workspace', { person: 'person-1', workspace: 'side' }],
  ])('stay where they are for %s, and it says so', async (_what, config) => {
    const { path, target } = noted(config);
    const { out } = await connect([LINK]);
    expect(readSession(home, path)?.target).toBe(target);
    expect(out).toContain(`${NOT_SENT} That holds for 1 session.`);
    expect(captureStatus(home).waiting).toBe(0);
  });

  it('counts none that has nothing left to send', async () => {
    const { path } = noted({ person: 'person-2' });
    const state = readSession(home, path);
    if (state) saveSession(home, { ...state, offset: 8 });
    expect((await connect([LINK])).out).not.toContain('goes up');
    expect(captureStatus(home).waiting).toBe(0);
  });
});

describe('what sessions said while this machine was off its team', () => {
  const SOURCES = 'POST /v1/workspaces/kenso/sources';
  const NEXT = `${URL_}/join#c2Vjb25kLWxpbmstb2YtdGhlLXNhbWUtcGVyc29u`;
  /** What the server got, and whether only its person sees it. */
  let got: { text: string; visibility: unknown }[] = [];
  beforeEach(() => {
    got = [];
    routes[SOURCES] = (call) => {
      if (!keys.has(keyOf(call))) return error(401, 'unauthorized');
      const file = call.form?.get('content') as Blob;
      return file.text().then((text) => {
        got.push({ text, visibility: call.form?.get('visibility') });
        return { status: 201, body: { id: 's', folder: 'sessions' } };
      });
    };
  });
  const pathOf = (id: string) => join(home, `.claude/projects/-work-shop/${id}.jsonl`);
  /** The session says something now, and no two moments of a test are the same. */
  const say = async (id: string, words: string) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const message = { role: 'user', content: words };
    const record = { type: 'user', timestamp: new Date().toISOString(), message };
    appendFileSync(pathOf(id), `${JSON.stringify(record)}\n`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  /** Its hook runs. */
  const note = (id: string) =>
    registerSession(home, {
      client: 'claude-code',
      sessionId: id,
      path: pathOf(id),
      cwd: home,
      folders: [home],
      target: targetOf({ env: {}, home }).id,
      private: false,
      never: false,
      ended: true,
    });
  /** The sender runs, until it has nothing to do at once. */
  const send = () => {
    const { io } = testIo({ home });
    const client: Io['client'] = (options) => getClient({ ...options, env: io.env, home });
    const sleep = () => Promise.reject(new Error('done'));
    return syncCaptures({ ...io, client }, { sleep });
  };
  const saidThere = () =>
    got.map(({ text }) => [...text.matchAll(/"content":"([^"]*)"/g)].map(([, one]) => one));

  it('is never sent when its key was refused, and the report says how many there were', async () => {
    await connect([LINK]);
    await say('open', 'on the team');
    note('open');
    await send();
    keys.clear(); // an admin removed the person
    await say('open', 'elsewhere, in an open session');
    await say('new', 'elsewhere, in a new one');
    note('open');
    note('new');
    await send();
    const { code, out } = await connect([NEXT]);
    expect(code).toBe(0);
    expect(out).toContain(`${NOT_SENT} That holds for 2 sessions.`);
    await say('open', 'back');
    await say('later', 'on the team again');
    note('open');
    note('later');
    await send();
    await send();
    const seen = got.map(({ visibility }, n) => [visibility, ...(saidThere()[n] ?? [])]);
    expect(seen).toHaveLength(3);
    expect(seen).toEqual(
      expect.arrayContaining([
        [null, 'on the team'],
        [null, 'back'],
        [null, 'on the team again'],
      ]),
    );
    expect((await connect()).out).not.toContain(NOT_SENT);
  });

  it('is never sent after onebrain disconnect, though no hook noted it', async () => {
    await connect([LINK]);
    await say('one', 'on the team');
    note('one');
    await disconnect(testIo({ home, env: {} }).io);
    await say('one', 'elsewhere');
    await say('two', 'elsewhere too');
    expect((await connect([NEXT])).out).toContain('That holds for 2 sessions.');
    await say('two', 'back');
    note('one');
    note('two');
    await send();
    expect(saidThere()).toEqual([['on the team'], ['back']]);
  });

  it('is never sent from the refusal on, when onebrain disconnect came later', async () => {
    await connect([LINK]);
    await say('one', 'on the team');
    note('one');
    await send();
    keys.clear();
    await say('one', 'elsewhere');
    note('one');
    await disconnect(testIo({ home, env: {} }).io);
    expect((await connect([NEXT])).out).toContain('That holds for 1 session.');
    note('one');
    await send();
    expect(saidThere()).toEqual([['on the team']]);
  });

  it('stays off when the connect after it fails, and the next one works', async () => {
    await connect([LINK]);
    keys.clear();
    await say('one', 'elsewhere');
    note('one');
    script.runs = () => {
      throw new Error('boom');
    };
    expect((await connect([NEXT])).code).toBe(1);
    script.runs = () => false;
    expect((await connect([`${NEXT}-2`])).out).toContain('That holds for 1 session.');
    await send();
    expect(got).toEqual([]);
  });

  it('arrives when only the server was down, also with a new link', async () => {
    await connect([LINK]);
    const { [SOURCES]: works } = routes;
    routes[SOURCES] = () => ({ status: 503 });
    await say('one', 'while it was down');
    note('one');
    await send();
    routes[SOURCES] = works as (typeof routes)[string];
    expect((await connect([NEXT])).out).not.toContain(NOT_SENT);
    note('one');
    updateSession(home, pathOf('one'), { retryAt: null });
    await send();
    expect(saidThere()).toEqual([['while it was down']]);
  });
});

describe('what else the report says', () => {
  it('names a variable that goes before the key', async () => {
    const { out } = await connect([LINK], { ONEBRAIN_API_KEY: 'ob_old', ONEBRAIN_URL: `${URL_}/` });
    expect(out).toContain('ONEBRAIN_API_KEY is set here and goes before');
    expect(out).not.toContain('ONEBRAIN_URL is set');
    expect(out).not.toContain('ob_old');
    const both = await connect([], { ONEBRAIN_API_KEY: 'ob_old', ONEBRAIN_TOKEN: 'x' });
    expect(both.out).toContain('ONEBRAIN_API_KEY and ONEBRAIN_TOKEN are set here and go before');
  });

  it('says so when Node is in a folder that the system empties', async () => {
    const usual = process.execPath;
    put('node', '');
    process.execPath = join(home, 'node');
    try {
      const { out } = await connect([LINK]);
      expect(out).toContain('Node runs from a temporary folder (');
      expect(out).toContain('Install Node for good, then run onebrain connect again.');
    } finally {
      process.execPath = usual;
    }
    expect((await connect()).out).not.toContain('temporary folder');
  });

  it('stays short, and names three, when every one of 150 folders has a broken file', async () => {
    for (let n = 0; n < 150; n += 1) put(`.claude-a${n}/settings.json`, '{ broken');
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out.match(/is not valid JSON/g)).toHaveLength(3);
    expect(out).toContain('147 more settings files could not be changed either');
    expect(out).toContain('  Claude Code: 3 folders, ');
    expect(linesOf(out).length).toBeLessThanOrEqual(15);
  }, 60_000);
});

it.skipIf(windows)(
  'says nothing of sharing, and names the file once, when 151 folders share a broken one',
  async () => {
    home = mkdtempSync(join(tmpdir(), 'onebrain-connect-'));
    put('.claude/settings.json', '{ broken');
    for (let n = 0; n < 150; n += 1) {
      put(`.claude-a${n}/.claude.json`, '{}');
      symlinkSync(join(home, '.claude/settings.json'), join(home, `.claude-a${n}/settings.json`));
    }
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    // No hook went in anywhere, so nothing captures a session.
    expect(out).not.toMatch(/shared with your team|stay private/);
    expect(out).toContain('  Claude Code: not set up, its own memory stays on.');
    expect(out.match(/settings\.json/g)).toHaveLength(1);
    expect(out).toContain('run onebrain connect again');
    expect(out).not.toContain('onebrain init');
    expect(linesOf(out).length).toBeLessThanOrEqual(15);
  },
  60_000,
);

// One settings file for 150 folders, as a person with many accounts has them.
it.skipIf(windows)(
  'sets up 150 folders that share one settings file',
  async () => {
    for (let n = 0; n < 150; n += 1) {
      put(`.claude-a${n}/.claude.json`, `{"n":${n}}`);
      symlinkSync(join(home, '.claude/settings.json'), join(home, `.claude-a${n}/settings.json`));
    }
    const before = snapshot();
    const { code, out } = await connect([LINK]);
    expect(code).toBe(0);
    expect(out).toContain('  Claude Code: 153 folders');
    expect(hooksIn('.claude/settings.json')).toHaveLength(12);
    undoAll(home);
    expect(snapshot()).toEqual(before);
  },
  60_000,
);
