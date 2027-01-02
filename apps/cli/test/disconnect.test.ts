// DEV-32628: `onebrain disconnect` puts every settings file back as it was, ends this machine's key
// and leaves nothing behind that would start One Brain again.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { messageSettings } from '../src/agents/claude-code.ts';
import { END, START } from '../src/agents/files.ts';
import { findFolders } from '../src/agents/folders.ts';
import { type ClientName, clients } from '../src/agents/index.ts';
import { hasLedger, useLedger } from '../src/agents/ledger.ts';
import { beginHere } from '../src/capture/connection.ts';
import { setMark, whyPrivate } from '../src/capture/private.ts';
import { readSessions, registerSession, startOf, takeLock } from '../src/capture/state.ts';
import { senderLock, targetOf } from '../src/capture/target.ts';
import { disconnect, STEPS } from '../src/commands/disconnect.ts';
import { contextHooks, hookCommand } from '../src/commands/init.ts';
import { switchOff } from '../src/connect/memories.ts';
import { readDevice, saveDevice } from '../src/device.ts';
import {
  type FakeCall,
  type FakeReply,
  type FakeRoutes,
  homeVars,
  serveFake,
  testIo,
} from './helpers.ts';

const CLI = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const DISCONNECT = new URL('../src/commands/disconnect.ts', import.meta.url).href;
const CLIENT = new URL('../src/client.ts', import.meta.url).href;
const LEDGER = new URL('../src/agents/ledger.ts', import.meta.url).href;
const FILES = new URL('../src/agents/files.ts', import.meta.url).href;
const DEVICE = 'DELETE /v1/device';
const SOURCES = 'POST /v1/workspaces/kenso/sources';
const KEY = ['ob', 'a1B2c3D4e5F6', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp'].join('_');
const DAY = 24 * 60 * 60 * 1000;
const posix = process.platform !== 'win32';
const root = process.getuid?.() === 0;

const text = (path: string) => readFileSync(path, 'utf8');
const put = (path: string, content: string, mode = 0o644) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
};
const said = (words: string) =>
  `${JSON.stringify({ type: 'user', sessionId: 's', message: { role: 'user', content: words } })}\n`;
async function until(what: string, done: () => boolean, limitMs = 20_000) {
  for (const end = Date.now() + limitMs; !done(); ) {
    if (Date.now() > end) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Odd formatting on purpose, and files that are not there before: ~/.codex/hooks.json and Cursor's two.
const BEFORE = {
  '.claude.json': '{\n\t"theme":   "dark" ,\n  "mcpServers": {"other": {"url": "x"}}   \n}  \t',
  '.claude/settings.json': '{ "env": {"TOKEN": "s3cret"},\t"hooks": {"Stop": []}}\n\n  ',
  '.claude-work/settings.json': '{"autoMemoryEnabled": true}',
  '.claude-work/.claude.json': '{}',
  '.codex/config.toml':
    'model = "gpt-5"   \n\n[features]\nmemories = true # mine\n\n[mcp_servers.other]\ncommand = "x"\t\t',
  '.cursor/cli.json': '{}',
  '.gemini/settings.json': '{\r\n  "theme": "x"\r\n}',
};

// The tests run side by side, as each waits for processes of its own: all is stopped at the end.
const servers: (() => Promise<void>)[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  // Through the child, which knows that it ended: its id may be another process's by now.
  for (const child of children) child.kill('SIGKILL');
  for (const stop of servers) await stop();
});

/** A machine as onebrain connect leaves it, with all four harnesses and three Claude Code folders. */
async function connected(
  routes: FakeRoutes = {},
  before: Record<string, string> = BEFORE,
  /** What was done to this home before connect ran, with the copy of the command that is there. */
  earlier: (home: string, cli: string) => void = () => {},
) {
  const calls: FakeCall[] = [];
  const record =
    (answer: (call: FakeCall) => FakeReply | Promise<FakeReply>) => (call: FakeCall) => {
      calls.push(call);
      return answer(call);
    };
  const server = await serveFake(
    Object.fromEntries(
      Object.entries({
        [DEVICE]: () => ({ status: 204 }),
        [SOURCES]: () => ({ status: 201, body: { id: 's', folder: 'team/sessions' } }),
        ...routes,
      }).map(([route, answer]) => [route, record(answer)]),
    ),
  );
  servers.push(server.stop);
  const t = testIo();
  const { home } = t;
  for (const [name, content] of Object.entries(before)) put(join(home, name), content, 0o600);
  // As on a machine with many config folders: another folder whose settings are the first one's.
  mkdirSync(join(home, '.claude-link'));
  if (posix && before['.claude/settings.json']) {
    symlinkSync(join(home, '.claude/settings.json'), join(home, '.claude-link/settings.json'));
  }
  const config = join(home, '.config/onebrain');
  const installed = join(home, '.local/share/onebrain/cli');
  const cli = join(installed, 'dist/index.js');
  put(cli, "throw new Error('the installed copy ran');\n");
  put(join(installed, 'package.json'), '{"name":"@useonebrain/cli","type":"module"}');
  earlier(home, cli);
  const device = { url: server.url, workspace: 'kenso', key: KEY, agentId: 'agent-1', own: true };
  saveDevice(home, { ...device, person: 'person-1' });
  beginHere({ home, env: {}, workspace: null });
  useLedger(home);
  const hooks: string[] = [];
  for (const folder of findFolders(home, {})) {
    const { client, env, ownsHooks } = folder;
    const agent = clients[client];
    agent.registerStdioMcp(
      home,
      { name: 'onebrain', command: process.execPath, args: [cli, 'mcp'] },
      env,
    );
    switchOff(folder, home);
    if (!ownsHooks) continue;
    const command = (words: string) =>
      hookCommand(client, words, process.platform, process.execPath, cli);
    const context = contextHooks(client, process.platform, process.execPath, cli);
    agent.installContextHooks?.(home, context, env);
    const capture = command(`init hook ${client} --shared`);
    agent.installCaptureHooks(home, capture, env);
    agent.installMessageHooks?.(home, process.execPath, cli, env);
    hooks.push(context.start, context.prompt, capture);
  }
  put(join(config, 'private.json'), '{"folders":{"/work/own":"private"}}', 0o600);
  // A session that got its address: the hooks look into its folder.
  put(join(config, 'mail/claude-code/s-0/card.json'), '{"address":"k7f2","agents":{}}', 0o600);
  put(join(config, 'mail/claude-code/s-0/in/1-m.json'), '{}', 0o600);
  const env = { ...homeVars(home), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  /** Notes a session as its hook did, with --shared: private when its folder is marked. */
  const note = (
    id: string,
    words: string,
    { target = targetOf({ env: {}, home }).id, cwd = home, append = false } = {},
  ) => {
    const path = join(home, '.claude/projects/-home', `${id}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    (append ? appendFileSync : writeFileSync)(path, said(words));
    const why = whyPrivate(cwd, home);
    registerSession(home, {
      client: 'claude-code',
      sessionId: id,
      path,
      cwd,
      folders: [cwd],
      private: why !== null,
      never: why?.mark === 'never',
      target,
    });
    return path;
  };
  return {
    ...t,
    calls,
    url: server.url,
    stopServer: server.stop,
    config,
    installed,
    cli,
    hooks,
    env,
    note,
    path: (name: string) => join(home, name),
    refs: () =>
      calls.filter(({ form }) => form !== null).map(({ form }) => form?.get('externalRef')),
    /** `onebrain disconnect` as a process of its own. */
    run: (more: Record<string, string> = {}) => start(['disconnect'], { ...env, ...more }).ended,
    /** The same, ended at once after a step, as a kill or a crash would. */
    killedAfter: (step: string) => killedAfter(step, env),
    /** The same, ended in the middle of the settings files: the ledger is gone, its copies are not. */
    killedWithoutLedger: () =>
      killed(
        env,
        `${KILLED_AT('rmSync', 'after')}
        ${DISCONNECTS}
        process.exitCode = await disconnect(io);`,
      ),
    /** A connect that changes a settings file, ended when it has the copy and no ledger yet. */
    connectKilled: (path: string) =>
      killed(
        env,
        `${KILLED_AT('renameSync', 'before')}
        const { useLedger } = await import(${JSON.stringify(LEDGER)});
        const { updateJson } = await import(${JSON.stringify(FILES)});
        useLedger(${JSON.stringify(home)});
        updateJson(${JSON.stringify(path)}, (doc) => { doc.ours = true; });`,
      ),
  };
}

/** `disconnect` and its `io`, for a process of its own. */
const DISCONNECTS = `
  const { homedir } = await import('node:os');
  const { disconnect } = await import(${JSON.stringify(DISCONNECT)});
  const { getClient } = await import(${JSON.stringify(CLIENT)});
  const io = {
    stdout: (out) => process.stdout.write(out),
    stderr: (out) => process.stderr.write(out),
    readStdin: async () => null,
    env: process.env,
    home: homedir(),
    cwd: process.cwd(),
    workspace: null,
    client: (options) => getClient(options),
  };`;
/** Ends the process right before or after a function of node:fs is called on the ledger. */
const KILLED_AT = (name: 'rmSync' | 'renameSync', when: 'before' | 'after') => `
  const { default: fs } = await import('node:fs');
  const real = fs.${name};
  fs.${name} = (...args) => {
    const isLedger = args.some((arg) => /[\\/]connect.json$/.test(String(arg)));
    if (isLedger && ${when === 'before'}) process.kill(process.pid, 'SIGKILL');
    real(...args);
    if (isLedger) process.kill(process.pid, 'SIGKILL');
  };
  (await import('node:module')).syncBuiltinESMExports();`;

/** `onebrain disconnect` as a process of its own that ends itself after a step. */
const killedAfter = (step: string, env: Record<string, string | undefined>) =>
  killed(
    env,
    `${DISCONNECTS}
    const after = (step) => step === ${JSON.stringify(step)} && process.kill(process.pid, 'SIGKILL');
    process.exitCode = await disconnect(io, { after });`,
  );

/** Runs `code` in a process of its own, and answers the signal that ended it. */
function killed(env: Record<string, string | undefined>, code: string) {
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], {
    env,
  });
  children.push(child);
  child.stdin.end();
  return new Promise<string | null>((resolve) => child.on('close', (_, signal) => resolve(signal)));
}

function start(args: string[], env: Record<string, string | undefined>, stdin = '') {
  const child = spawn(process.execPath, ['--no-warnings', CLI, ...args], { env });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (err += chunk));
  child.stdin.end(stdin);
  const ended = new Promise<{ code: number | null; out: string; err: string }>(
    (resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    },
  );
  return { pid: child.pid as number, ended };
}

/** What a harness gets when it runs a hook's command: through its shell, with the hook's input. */
function runHook(command: string, stdin: string) {
  const child = spawn(command, { shell: posix ? true : 'powershell.exe' });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (out += chunk));
  child.stdin.on('error', (error: Error) => (out += error.message));
  child.stdin.end(stdin);
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
}

/** Every settings file of the test, or null where there is none. */
const snapshot = (home: string, before: Record<string, string> = BEFORE) =>
  Object.fromEntries(
    [...Object.keys(before), '.codex/hooks.json', '.cursor/hooks.json', '.cursor/mcp.json'].map(
      (name) => [name, existsSync(join(home, name)) ? text(join(home, name)) : null],
    ),
  );
/** Copies of a file that a write left beside it. */
const leftovers = (home: string) =>
  readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((name) =>
    /onebrain-(backup|tmp)$/.test(name),
  );
const expectAsBefore = (home: string, before: Record<string, string> = BEFORE) => {
  for (const [name, content] of Object.entries(before)) {
    expect(text(join(home, name)), name).toBe(content);
  }
  for (const name of ['.codex/hooks.json', '.cursor/hooks.json', '.cursor/mcp.json']) {
    if (!(name in before)) expect(existsSync(join(home, name)), name).toBe(false);
  }
};
/** What capture keeps here, but the notes of sessions. */
const captureFiles = (config: string) => [
  ...readdirSync(config).filter((name) => /^(capture|script-adopted)/.test(name)),
  ...(existsSync(join(config, 'sessions')) ? readdirSync(join(config, 'sessions')) : [])
    .filter((name) => !isNote(join(config, 'sessions', name)))
    .map((name) => join('sessions', name)),
];
const isNote = (file: string) => {
  try {
    return JSON.parse(text(file)).note === true;
  } catch {
    return false;
  }
};
/** The notes that stay of sessions, with what each holds. */
const notesOf = (config: string): Record<string, unknown>[] =>
  existsSync(join(config, 'sessions'))
    ? readdirSync(join(config, 'sessions')).map((name) =>
        JSON.parse(text(join(config, 'sessions', name))),
      )
    : [];

describe.concurrent('onebrain disconnect', () => {
  it('puts every settings file of four harnesses back byte for byte, ends the key and removes what it installed', async () => {
    const m = await connected();
    const during = Object.keys(BEFORE).filter(
      (name) => text(m.path(name)) !== BEFORE[name as never],
    );
    expect(during).toHaveLength(Object.keys(BEFORE).length - 1); // all but Cursor's cli.json
    m.note('s1', 'one');
    put(join(m.config, 'script-adopted.json'), '{}');
    put(join(m.config, 'harness-memories.json'), '{}');

    // The keys of this shell are somebody else's: they are neither used nor ended.
    const { code, out, err } = await m.run({
      ONEBRAIN_API_KEY: 'ob_other',
      ONEBRAIN_URL: 'http://127.0.0.1:9',
    });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expectAsBefore(m.home);
    if (posix) {
      expect(statSync(m.path('.claude/settings.json')).mode & 0o777).toBe(0o600);
      expect(statSync(m.path('.claude-link/settings.json')).isFile()).toBe(true);
    }
    // What waited went first, then the key ended.
    expect(m.calls.map((call) => `${call.method} ${call.path}`)).toEqual([SOURCES, DEVICE]);
    expect(new Set(m.calls.map((call) => call.headers.get('authorization')))).toEqual(
      new Set([`Bearer ${KEY}`]),
    );
    expect(readDevice(m.home)).toBeNull();
    expect(hasLedger(m.home)).toBe(false);
    // The private folders stay marked, what One Brain took in stays known, and so does how far
    // each session went, without its path, folder or text.
    expect(readdirSync(m.config).sort()).toEqual([
      'connections', // up to where each session was said to the team
      'harness-memories.json',
      'private.json',
      'script-adopted.json', // or the next connect takes the script's sessions once more
      'sessions',
    ]);
    const notes = notesOf(m.config);
    expect(notes).toEqual([expect.objectContaining({ note: true, sessionId: 's1', parts: 1 })]);
    expect(JSON.stringify(notes)).not.toMatch(/one|jsonl|onebrain-home/);
    const ended = readdirSync(join(m.config, 'connections'));
    expect(ended).toEqual([expect.stringMatching(/^[0-9a-f]+\.over\.json$/)]);
    expect(readFileSync(join(m.config, 'connections', ended[0] ?? ''), 'utf8')).not.toMatch(
      /jsonl|onebrain-home|projects/,
    );
    expect(out).toMatch(
      /^A note of 1 session stays in ~[\\/]\.config[\\/]onebrain[\\/]sessions: /m,
    );

    const lines = out.trimEnd().split('\n');
    const labels = ['Claude Code', 'Codex', 'Cursor', 'Gemini CLI'];
    expect(lines.slice(0, 4).map((line) => line.split(':')[0])).toEqual(labels);
    for (const label of labels) {
      expect(
        lines.filter((line) => line.startsWith(`${label}:`)),
        label,
      ).toHaveLength(1);
    }
    expect(out).toMatch(/^Codex: 2 settings files are as they were\.$/m);
    expect(out).toMatch(/^Gemini CLI: 1 settings file is as it was\.$/m);
    expect(out).toContain("This machine's key is revoked.");
    expect(out).toContain('Memories stay on the server.');
    expect(out).not.toContain('changed by someone else');
    expect(out + err).not.toContain(KEY);
  });

  it('never ends a key that connect did not get for this machine, and says who can', async () => {
    const ME = 'GET /v1/me';
    const m = await connected({ [ME]: () => ({ body: { actsFor: { id: 'person-1' } } }) });
    // As a setup script puts one there, the same on ten machines. It does not say whose it is.
    saveDevice(m.home, { url: m.url, workspace: 'kenso', key: KEY, agentId: 'agent-1' });
    m.note('s1', 'one');
    const { code, out, err } = await m.run({ ONEBRAIN_API_KEY: 'ob_other' });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(m.calls.map((call) => `${call.method} ${call.path}`)).toEqual([ME, SOURCES]);
    expect(out).toMatch(
      /^The key in ~[\\/]\.config[\\/]onebrain[\\/]device\.json was not made for this machine, .* stays valid until an admin revokes it/m,
    );
    expect(out).toMatch(/^The key in ONEBRAIN_API_KEY .* stays valid until an admin revokes it/m);
    expect(out).not.toContain('is revoked');
    expect(out).toContain('This machine is disconnected.');
    expect(readDevice(m.home)).toBeNull();
    expectAsBefore(m.home);
  });

  it('leaves nothing of what the machine did by itself, nor of an update that was cut off', async () => {
    const m = await connected();
    for (const name of ['upkeep.json', 'upkeep.lock', 'cli.lock']) put(join(m.config, name), '{}');
    const share = dirname(m.installed);
    for (const name of ['cli.123.new', 'cli.123.old', 'cli-of-mine'])
      put(join(share, name, 'x'), '');
    const { code, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
    expect(readdirSync(share).sort()).toEqual(['cli', 'cli-of-mine']);
  });

  it('says so and exits 0 when it runs twice, or was never connected', async () => {
    const m = await connected();
    expect((await m.run()).code).toBe(0);
    m.calls.length = 0;
    expect(await m.run()).toEqual({ code: 0, out: 'This machine is not connected.\n', err: '' });
    expect(m.calls).toEqual([]);

    // Sessions that are noted are no connection where no hook of ours is.
    const other = testIo();
    registerSession(other.home, {
      client: 'codex',
      sessionId: 's',
      path: join(other.home, 's.jsonl'),
      cwd: null,
      private: true,
    });
    expect(await disconnect(other.io)).toBe(0);
    expect(other.stdout()).toBe('This machine is not connected.\n');
    expect(readSessions(other.home)).toHaveLength(1);
  });

  it('takes out only our part of a file that someone changed since, and says so', async () => {
    const m = await connected();
    const settings = m.path('.claude/settings.json');
    const doc = JSON.parse(text(settings));
    doc.model = 'opus';
    writeFileSync(settings, JSON.stringify(doc));

    const { code, out } = await m.run();
    expect(code).toBe(0);
    expect(JSON.parse(text(settings))).toEqual({
      env: { TOKEN: 's3cret' },
      hooks: { Stop: [] },
      model: 'opus',
    });
    expect(out).toMatch(
      /^Claude Code: .*settings\.json was changed by someone else since, so only our part was taken out/m,
    );
    expect(out).not.toMatch(/^Codex: .*someone else/m);
  });

  it('with no connection puts everything back, and says that the key stays valid', async () => {
    const m = await connected();
    await m.stopServer();
    const { code, out, err } = await m.run();
    expect(code).toBe(1);
    expectAsBefore(m.home);
    expect(err).toMatch(/key.*agent-1.*cannot be reached.*valid until an admin revokes it/);
    expect(out).not.toContain('is revoked');
    expect([readDevice(m.home), hasLedger(m.home), captureFiles(m.config)]).toEqual([
      null,
      false,
      [],
    ]);
    expect(out + err).not.toContain(KEY);
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });

  it.each([
    [
      'a key an admin revoked before',
      { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } },
      0,
    ],
    [
      'a server that fails',
      { status: 500, body: { error: { code: 'internal', message: 'no' } } },
      1,
    ],
    ['another server at the address', { status: 200, body: {} }, 1],
    ['a login page in the way', { status: 200, text: '<html>', contentType: 'text/html' }, 1],
  ])('knows %s from a key that ended', async (_, reply: FakeReply, exit) => {
    const m = await connected({ [DEVICE]: () => reply });
    const { code, out, err } = await m.run();
    expect(code).toBe(exit);
    expect(/valid until an admin revokes it/.test(err)).toBe(exit === 1);
    expect(out).not.toContain("This machine's key is revoked.");
    expectAsBefore(m.home);
  });

  it('goes on when one file cannot be put back, names it, and finishes it the next time', async () => {
    const m = await connected();
    const broken = m.path('.cursor/mcp.json');
    const ours = text(broken);
    writeFileSync(broken, `${ours} oops`);

    const first = await m.run();
    expect(first.code).toBe(1);
    expect(first.err).toMatch(/\.cursor[\\/]mcp\.json.*no longer a JSON object/);
    expect(first.err).toMatch(/again/);
    expect(first.out).toMatch(/^Gemini CLI: 1 settings file is as it was\.$/m);
    expect(text(broken)).toBe(`${ours} oops`);
    expect(existsSync(m.path('.cursor/hooks.json'))).toBe(false);
    expect(m.calls.map((call) => call.path)).toEqual(['/v1/device']);
    expect([readDevice(m.home), hasLedger(m.home)]).toEqual([null, true]);
    // Until then a hook that is still in a settings file finds the stub, however long that takes.
    const old = new Date(Date.now() - 30 * DAY);
    utimesSync(m.cli, old, old);
    expect(text(m.cli)).toContain('Infinity');

    writeFileSync(broken, ours);
    const second = await m.run();
    expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: '' });
    expectAsBefore(m.home);
    expect(hasLedger(m.home)).toBe(false);
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });

  /** Where each client has its hooks, and an event of ours in it. */
  const HOOK_FILES = {
    '.claude/settings.json': 'Stop',
    '.codex/hooks.json': 'Stop',
    '.cursor/hooks.json': 'stop',
    '.gemini/settings.json': 'AfterAgent',
  };
  it.each([
    ['no ledger', (ledger: string) => rmSync(ledger)],
    ['a damaged one', (ledger: string) => writeFileSync(ledger, '{ "files": ')],
  ])('takes the message hooks out by their mark with %s', async (_, lose) => {
    const m = await connected();
    const own = { hooks: [{ type: 'command', command: 'echo mine' }] };
    const { hooks } = JSON.parse(text(m.path('.claude/settings.json')));
    expect(hooks.PostToolUse.map((group: { matcher?: string }) => group.matcher)).toEqual([
      undefined,
      'TaskStop',
      'Edit|Write|MultiEdit|NotebookEdit',
      'Bash',
      '.*',
    ]);
    expect(hooks.PostToolUseFailure).toHaveLength(3);
    if (posix) {
      const cursor = JSON.parse(text(m.path('.cursor/hooks.json'))).hooks;
      expect(cursor.postToolUseFailure).toHaveLength(1);
    }
    for (const [file, event] of Object.entries(HOOK_FILES)) {
      const doc = JSON.parse(text(m.path(file)));
      if (posix) expect(text(m.path(file)), file).toContain('/onebrain/mail/');
      doc.hooks[event] = [own, ...(doc.hooks[event] ?? [])];
      writeFileSync(m.path(file), JSON.stringify(doc));
    }
    lose(join(m.config, 'connect.json'));
    await m.run();
    for (const [file, event] of Object.entries(HOOK_FILES)) {
      expect(JSON.parse(text(m.path(file))).hooks, file).toEqual({ [event]: [own] });
    }
    expect(text(m.path('.claude-work/settings.json'))).not.toContain('/onebrain/mail/');
  });

  it("gives back every byte of a person's own hooks beside ours", async () => {
    const mine = (event: string) =>
      `{ "hooks" : {"${event}":[{"command":  "echo mine","hooks":[{"type":"command","command":"echo 1"}]}],\n\t"Other": []} }  \n\n`;
    const files = Object.entries(HOOK_FILES).map(([file, event]) => [file, mine(event)]);
    const before = { ...BEFORE, ...Object.fromEntries(files) };
    const m = await connected({}, before);
    for (const file of Object.keys(HOOK_FILES)) expect(text(m.path(file))).not.toBe(before[file]);
    expect((await m.run()).code).toBe(0);
    expectAsBefore(m.home, before);
  });

  it('refuses words it does not know, and changes nothing', async () => {
    const m = await connected();
    const { code, err } = await start(['disconnect', 'now'], m.env).ended;
    expect({ code, err }).toEqual({ code: 2, err: 'Usage: onebrain disconnect\n' });
    expect(hasLedger(m.home)).toBe(true);
  });

  it('runs once at a time: a second run waits for the first, then finds nothing left', async () => {
    const m = await connected();
    const runs = await Promise.all([m.run(), m.run()]);
    expect(runs.map(({ code, err }) => ({ code, err }))).toEqual([
      { code: 0, err: '' },
      { code: 0, err: '' },
    ]);
    expect(runs.filter(({ out }) => out === 'This machine is not connected.\n')).toHaveLength(1);
    expect(runs.filter(({ out }) => out.includes("This machine's key is revoked."))).toHaveLength(
      1,
    );
    expect(m.calls.map((call) => call.method)).toEqual(['DELETE']);
    expectAsBefore(m.home);
  });

  it('goes on past an entry in a settings file that is of no shape it knows', async () => {
    const m = await connected();
    const settings = m.path('.gemini/settings.json');
    const doc = JSON.parse(text(settings));
    doc.hooks.SessionEnd.push(null);
    writeFileSync(settings, JSON.stringify(doc));
    const { code, out, err } = await m.run();
    expect(err).not.toMatch(/Error|\n\s+at /);
    expect(out).toContain("This machine's key is revoked.");
    expect(readDevice(m.home)).toBeNull();
    const { '.gemini/settings.json': _, ...others } = BEFORE;
    expectAsBefore(m.home, others);
    // Our part is out of it, and what we do not know stays.
    expect(text(settings)).not.toContain(m.installed);
    expect(JSON.parse(text(settings)).hooks.SessionEnd).toEqual([null]);
    expect(out).toMatch(/^Gemini CLI: .*settings\.json was changed by someone else since/m);
    expect(code).toBe(0);
  });
});

describe.concurrent('a settings file the ledger alone cannot mend', () => {
  /** config.toml as Codex writes it when it drops our marker lines, with a table of its own after ours. */
  const rewritten = (path: string) => {
    const lines = text(path)
      .split('\n')
      .filter((line) => ![START, END].includes(line));
    writeFileSync(path, `${lines.join('\n')}\n[projects."/work"]\ntrust_level = "trusted"\n`);
  };

  it('finds our Codex server by its name when the marker lines are gone', async () => {
    const m = await connected();
    const config = m.path('.codex/config.toml');
    rewritten(config);
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(text(config)).not.toMatch(/onebrain/);
    expect(text(config)).toContain('memories = true # mine');
    expect(text(config)).toContain('[mcp_servers.other]\ncommand = "x"');
    expect(text(config)).toMatch(/\n\[projects\."\/work"\]\ntrust_level = "trusted"\n$/);
    if (posix) expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(config))).toEqual(['config.toml']);
    expect(out).toMatch(/^Codex: .*config\.toml was changed by someone else since/m);
  });

  it("leaves a person's own table of that name, and says that it stays", async () => {
    const m = await connected();
    const config = m.path('.codex/config.toml');
    const own = '[mcp_servers.onebrain]\ncommand = "npx"\nargs = ["my-own-bridge"]\n';
    writeFileSync(config, `model = "gpt-5"\n\n${own}`);
    const { code, out } = await m.run();
    expect(code).toBe(0);
    expect(text(config)).toContain(own);
    expect(out).toMatch(/^Codex: .*\[mcp_servers\.onebrain\].*stays/m);
  });

  it.each(['{ "files": ', '{"version":1,"files":null}'])(
    'with a damaged ledger (%s) takes our hooks and servers out by name, and names what it cannot know',
    async (damage) => {
      const m = await connected();
      const ledger = join(m.config, 'connect.json');
      writeFileSync(ledger, damage);
      // Cut off: it still starts the copy, and cannot be read as JSON.
      const hooks = m.path('.cursor/hooks.json');
      writeFileSync(hooks, text(hooks).slice(0, -8));
      const { code, out, err } = await m.run();
      expect(code).toBe(1);
      for (const name of [
        '.claude.json',
        '.claude/settings.json',
        '.claude-work/settings.json',
        '.codex/hooks.json',
        '.codex/config.toml',
        '.gemini/settings.json',
        '.cursor/mcp.json',
      ]) {
        expect(text(m.path(name)), name).not.toContain(m.installed);
      }
      for (const label of ['Claude Code', 'Codex', 'Gemini CLI'])
        expect(out).toContain(`${label}: `);
      expect(err).toMatch(/\.cursor[\\/]hooks\.json is not valid JSON/);
      // It holds the only copy of what was there: it is left, and named with what may be off still.
      expect(err).toMatch(/connect\.json.*autoMemoryEnabled.*memories/);
      expect(text(ledger)).toBe(damage);
      expect(m.calls.map((call) => call.path)).toEqual(['/v1/device']);
      expect(readDevice(m.home)).toBeNull();
    },
  );

  /** What onebrain init had written before connect: its three hooks, and a server of the same name. */
  const init = (client: ClientName, words: string) => [
    { hooks: [{ type: 'command', command: hookCommand(client, words) }] },
  ];
  const brief = (client: ClientName) => ({
    SessionStart: init(client, `context --hook ${client}`),
    UserPromptSubmit: init(client, `recall --hook ${client}`),
  });
  const session = (client: ClientName) => ({
    SessionEnd: init(client, `init hook ${client} --private`),
  });
  const gemini = { mcpServers: { onebrain: { command: 'onebrain', args: ['mcp'] } } };
  const withInit = () => ({
    ...BEFORE,
    '.claude/settings.json': JSON.stringify({
      hooks: { ...session('claude-code'), ...brief('claude-code') },
    }),
    '.gemini/settings.json': JSON.stringify({
      hooks: { ...brief('gemini'), ...session('gemini') },
      ...gemini,
    }),
  });
  /** The same without the hook at a session's end, which goes whatever put it there. */
  const withoutSessions = () => ({
    ...BEFORE,
    '.claude/settings.json': `${JSON.stringify({ hooks: brief('claude-code') }, null, 2)}\n`,
    '.gemini/settings.json': `${JSON.stringify({ hooks: brief('gemini'), ...gemini }, null, 2)}\n`,
  });
  const STAYS = 'the brief and recall hooks that onebrain init wrote stay';

  it('takes the session hook of onebrain init out of what it gives back, and says what stays', async () => {
    const m = await connected({}, withInit());
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expectAsBefore(m.home, withoutSessions());
    // Its only settings file is not as it was, and nobody else changed it.
    expect(out).toMatch(
      new RegExp(
        `^Gemini CLI: our part was taken out of ~.\\.gemini.settings\\.json; ${STAYS}\\.$`,
        'm',
      ),
    );
    expect(out).not.toContain('someone else');
    // Those that are open started the copy's hooks, so one line on them is enough.
    expect(out.match(/Restart the sessions/g)).toHaveLength(1);
  });

  it.skipIf(!posix || root)(
    'keeps what else onebrain init wrote when a run finishes what an earlier one left',
    async () => {
      const m = await connected({}, withInit());
      chmodSync(m.installed, 0o500);
      try {
        const first = await m.run();
        expect(first.code).toBe(1);
        expect(first.err).toMatch(/again/);
      } finally {
        chmodSync(m.installed, 0o700);
      }
      expectAsBefore(m.home, withoutSessions());
      const second = await m.run();
      expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: '' });
      expectAsBefore(m.home, withoutSessions());
      expect(second.out).toContain(`\nGemini CLI: ${STAYS}.\n`);
    },
  );

  it('keeps what else onebrain init wrote on a machine with a key and no ledger', async () => {
    const before = withInit();
    const m = await connected({}, before);
    // Every file as it was before connect, and the ledger lost.
    for (const [name, content] of Object.entries(before)) writeFileSync(m.path(name), content);
    for (const name of [
      '.codex/hooks.json',
      '.cursor/hooks.json',
      '.cursor/mcp.json',
      '.claude-link/.claude.json',
    ]) {
      rmSync(m.path(name));
    }
    rmSync(join(m.config, 'connect.json'));
    const { code, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expectAsBefore(m.home, withoutSessions());
  });

  // DEV-38040: on a machine whose settings a sync writes, that is `onebrain mail --settings
  // claude-code --context` put into the file, and then nobody ran connect.
  it.skipIf(!posix)(
    'leaves nothing of the brief and the recall that a sync had put in, with a connect after it or without',
    async () => {
      const own = { hooks: [{ type: 'command', command: 'echo mine' }] };
      const synced = (home: string, cli: string) => {
        const context = contextHooks('claude-code', process.platform, process.execPath, cli);
        const { hooks } = messageSettings(process.execPath, cli, context);
        const doc = { model: 'opus', hooks: { ...hooks, Stop: [own] } };
        put(join(home, '.claude/settings.json'), `${JSON.stringify(doc, null, 2)}\n`, 0o600);
        expect(text(join(home, '.claude/settings.json'))).toMatch(
          / context --hook .* recall --hook /s,
        );
      };
      const without = `${JSON.stringify({ model: 'opus', hooks: { Stop: [own] } }, null, 2)}\n`;
      const after = await connected({}, BEFORE, synced);
      const first = await after.run();
      expect({ code: first.code, err: first.err }).toEqual({ code: 0, err: '' });
      expect(text(after.path('.claude/settings.json'))).toBe(without);

      const never = await connected();
      for (const [name, content] of Object.entries(BEFORE)) put(never.path(name), content, 0o600);
      for (const name of ['.codex/hooks.json', '.cursor/hooks.json', '.cursor/mcp.json']) {
        rmSync(never.path(name));
      }
      rmSync(join(never.config, 'connect.json'));
      rmSync(join(never.config, 'connect-originals'), { recursive: true });
      synced(never.home, never.cli);
      await never.run();
      expect(text(never.path('.claude/settings.json'))).toBe(without);
    },
  );

  it('takes out hooks of ours that a lost ledger left in what the next one kept', async () => {
    const m = await connected();
    const settings = m.path('.gemini/settings.json');
    // The ledger's entry for it, as a second connect makes it from a file that has our part already.
    const ledger = join(m.config, 'connect.json');
    const doc = JSON.parse(text(ledger));
    const entry = Object.entries(doc.files).find(([path]) =>
      path.endsWith('.gemini/settings.json'),
    );
    const original = createHash('sha256').update(readFileSync(settings)).digest('hex');
    put(join(m.config, 'connect-originals', original), text(settings), 0o600);
    (entry?.[1] as { original: string }).original = original;
    writeFileSync(ledger, JSON.stringify(doc));
    const { code, out } = await m.run();
    expect(code).toBe(0);
    expect(text(settings)).not.toContain('onebrain');
    expect(out).toMatch(/^Gemini CLI: .*our part was taken out of/m);
    expect(out).not.toContain('onebrain init');
  });

  it.skipIf(!posix || root)('names what it may not delete, and does the rest', async () => {
    const m = await connected();
    chmodSync(m.installed, 0o500);
    try {
      const { code, err } = await m.run();
      expect(code).toBe(1);
      expect(err).toMatch(/onebrain\/cli.*EACCES/);
      expectAsBefore(m.home);
      expect([readDevice(m.home), captureFiles(m.config)]).toEqual([null, []]);
      // Whatever a hook starts is the stub already.
      expect(text(m.cli)).toMatch(/^\/\/ onebrain was disconnected/);
    } finally {
      chmodSync(m.installed, 0o700);
    }
    // It is still there, so the machine is not done with.
    expect((await m.run()).code).toBe(0);
    expect(text(m.cli)).toMatch(/^\/\/ onebrain was disconnected/);
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });
});

describe.concurrent('a hook of a session that was open', () => {
  const input = JSON.stringify({
    session_id: 's',
    transcript_path: '/t',
    prompt: 'x'.repeat(200_000),
  });

  it('finds a stub that says nothing, takes its input and exits 0', async () => {
    const m = await connected();
    expect((await m.run()).code).toBe(0);
    expect(new Set(m.hooks).size).toBeGreaterThanOrEqual(8);
    await Promise.all(
      [...new Set(m.hooks)].map(async (command) =>
        expect(await runHook(command, input), command).toEqual({ code: 0, out: '' }),
      ),
    );
    // Only the stub is there: nothing that sends, and nothing of the capture state came back.
    expect(readdirSync(m.installed, { recursive: true }).sort()).toEqual([
      'dist',
      join('dist', 'index.js'),
    ]);
    expect(captureFiles(m.config)).toEqual([]);
  });

  it('ends at once as an MCP server, though its input stays open', async () => {
    const m = await connected();
    await m.run();
    const child = spawn(process.execPath, [m.cli, 'mcp']);
    children.push(child);
    expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0);
  });

  it('is served for 7 days: after that the stub deletes itself, and only itself', async () => {
    const m = await connected();
    await m.run();
    const ends = Number(/(\d{13})/.exec(text(m.cli))?.[1]);
    expect(Math.abs(ends - Date.now() - 7 * DAY)).toBeLessThan(60_000);
    writeFileSync(m.cli, text(m.cli).replace(String(ends), '1'));
    const neighbour = join(dirname(m.installed), 'other');
    writeFileSync(neighbour, '');
    expect(await runHook(m.hooks[0] as string, input)).toEqual({ code: 0, out: '' });
    expect([existsSync(m.installed), existsSync(neighbour)]).toEqual([false, true]);
  });
});

describe.runIf(posix).concurrent('the mail of sessions that are open', () => {
  /** A message hook as it stands in ~/.claude/settings.json, and as an open session runs it. */
  function messageHook(
    m: Awaited<ReturnType<typeof connected>>,
    event: string,
    session: string,
    matcher?: string,
  ) {
    const groups = JSON.parse(text(m.path('.claude/settings.json'))).hooks[event];
    const { command } = groups
      .filter((group: { matcher?: string }) => group.matcher === matcher)
      .flatMap((group: { hooks: { command: string }[] }) => group.hooks)
      .findLast((hook: { command: string }) => hook.command.includes('/onebrain/mail/'));
    return () => {
      const child = spawn('/bin/sh', ['-c', command], {
        env: { ...m.env, CLAUDE_CODE_SESSION_ID: session, CLAUDE_CODE_ENTRYPOINT: 'cli' },
      });
      children.push(child);
      let out = '';
      let over = false;
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (out += chunk));
      child.stdin.on('error', () => {}); // it may end without reading
      child.stdin.end(JSON.stringify({ session_id: session }));
      const ended = new Promise((resolve) =>
        child.on('close', (code) => {
          over = true;
          resolve({ code, out });
        }),
      );
      return { ended, isOver: () => over };
    };
  }

  it('goes, and the process that waits for an idle one ends', async () => {
    const m = await connected();
    const dir = join(m.config, 'mail/claude-code/s-1');
    mkdirSync(dir);
    execFileSync('mkfifo', [join(dir, 'wake')]);
    const waiting = messageHook(m, 'Stop', 's-1')();
    await until('the wait', () => existsSync(join(dir, 'state')));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(waiting.isOver()).toBe(false);

    const { code, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(await waiting.ended).toEqual({ code: 0, out: '' });
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
  });

  it('is not made again by a hook that runs after it', async () => {
    const m = await connected();
    const hooks = [
      'PostToolUse',
      'PostToolUseFailure',
      'UserPromptSubmit',
      'Stop',
      'SessionEnd',
    ].map((event) => messageHook(m, event, 's-0'));
    hooks.push(messageHook(m, 'PostToolUse', 's-0', 'Edit|Write|MultiEdit|NotebookEdit'));
    expect((await m.run()).code).toBe(0);
    for (const hook of hooks) expect(await hook().ended).toEqual({ code: 0, out: '' });
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
  });

  it.each([
    ['codex', '.codex/hooks.json'],
    ['cursor', '.cursor/hooks.json'],
    ['gemini', '.gemini/settings.json'],
  ])('is not made again by a hook of %s that runs after it', async (client, file) => {
    const m = await connected();
    const entries: { command: string; hooks?: { command: string }[] }[] = Object.values(
      JSON.parse(text(m.path(file))).hooks as object,
    ).flat();
    const commands = entries
      .flatMap((entry) => entry.hooks ?? [entry])
      .map(({ command }) => command)
      .filter((command) => command.includes(`/onebrain/mail/${client}/`));
    expect(commands.length).toBeGreaterThanOrEqual(4);
    expect((await m.run()).code).toBe(0);
    for (const command of commands) {
      const child = spawn('/bin/sh', ['-c', command], {
        env: { ...m.env, GEMINI_SESSION_ID: 's-0' },
      });
      children.push(child);
      let out = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => (out += chunk));
      child.stdin.on('error', () => {}); // it may end without reading
      child.stdin.end(JSON.stringify({ session_id: 's-0', conversation_id: 's-0', prompt: 'Hi' }));
      expect([await new Promise((resolve) => child.on('close', resolve)), out]).toEqual([0, '']);
    }
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
  });

  it.skipIf(root)('is named when it cannot be removed, and the rest is done', async () => {
    const m = await connected();
    m.note('s1', 'one');
    const closed = join(m.config, 'mail/claude-code');
    chmodSync(closed, 0o500);
    try {
      const { code, out, err } = await m.run();
      expect(code).toBe(1);
      expect(err).toMatch(/- ~\/\.config\/onebrain\/mail: \w+ failed: EACCES\.$/m);
      expect(err).toContain('run onebrain disconnect again');
      expect(out).toContain("This machine's key is revoked.");
      expectAsBefore(m.home);
      expect([hasLedger(m.home), captureFiles(m.config)]).toEqual([false, []]);
    } finally {
      chmodSync(closed, 0o700);
    }
    const { code, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json', 'sessions']);
  });
});

describe.concurrent('what waits to be sent', () => {
  it('sends a session that is still being written, all of it and at once', async () => {
    const m = await connected();
    appendFileSync(
      m.note('s1', 'one'),
      '{"type":"user","message":{"role":"user","content":"last"}}',
    );
    const { code, out } = await m.run();
    expect(code).toBe(0);
    expect(m.refs()).toEqual(['claude-code:s1']);
    const sent = m.calls[0]?.form?.get('content') ?? '';
    expect(await new Response(sent).text()).toContain('last');
    expect(out).not.toMatch(/not sent/);
  });

  it('never sends the session of another sign-in with this key, and says that it was not sent', async () => {
    const m = await connected();
    m.note('mine', 'one');
    m.note('theirs', 'two', {
      target: targetOf({ env: { ONEBRAIN_API_KEY: 'ob_other' }, home: m.home }).id,
    });
    const { code, out } = await m.run({ ONEBRAIN_API_KEY: 'ob_other' });
    expect(code).toBe(0);
    expect(m.refs()).toEqual(['claude-code:mine']);
    expect(out).toMatch(/^1 session was not sent/m);
  });

  it('tries a server that is busy again, and gives up on one that stays so', async () => {
    let refusals = 1;
    const m = await connected({
      [SOURCES]: () =>
        refusals-- > 0
          ? { status: 503, body: { error: { code: 'busy', message: 'busy' } } }
          : { status: 201, body: { id: 's', folder: null } },
    });
    m.note('s1', 'one');
    expect((await m.run()).out).not.toMatch(/not sent/);
    expect(m.refs()).toEqual(['claude-code:s1', 'claude-code:s1']);
  });

  it('sends for 20 seconds at most', async () => {
    const m = await connected({ [SOURCES]: () => new Promise<FakeReply>(() => {}) });
    m.note('s1', 'one');
    const before = Date.now();
    const { code, out } = await m.run();
    const took = Date.now() - before;
    expect(code).toBe(0);
    expect(out).toMatch(/^1 session was not sent/m);
    // Room for a loaded machine to start the process, and far from a limit of minutes.
    expect(took).toBeGreaterThan(19_000);
    expect(took).toBeLessThan(35_000);
  }, 50_000);

  it('stops at its limit, though the server never answers', async () => {
    const m = await connected({ [SOURCES]: () => new Promise<FakeReply>(() => {}) });
    m.note('s1', 'one');
    m.note('s2', 'two');
    const before = Date.now();
    expect(await disconnect(m.io, { sendMs: 700 })).toBe(0);
    expect(Date.now() - before).toBeLessThan(6_000);
    expect(m.stdout()).toMatch(/^2 sessions were not sent/m);
    expect(m.calls.at(-1)?.method).toBe('DELETE');
    expect(captureFiles(m.config)).toEqual([]);
    expectAsBefore(m.home);
  });
});

describe.concurrent('a sender that runs', () => {
  const senderOf = (m: { home: string }) => senderLock(m.home, targetOf({ env: {}, home: m.home }));
  const holderPid = (m: { home: string }) => {
    try {
      return JSON.parse(text(senderOf(m))).pid as number;
    } catch {
      return null; // it changes hands just now
    }
  };
  const isGone = (pid: number, started: string | null) => {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    return startOf(pid) !== started;
  };
  /** `onebrain capture --sync`, once it holds its lock. */
  async function sender(m: Awaited<ReturnType<typeof connected>>) {
    const { pid, ended } = start(['capture', '--sync'], m.env);
    await until('the sender', () => existsSync(senderOf(m)));
    const started = startOf(pid);
    return { pid, ended, gone: () => isGone(pid, started) };
  }

  it('ends after the part it is sending, which goes once', async () => {
    let answer = () => {};
    const m = await connected({
      [SOURCES]: () =>
        new Promise<FakeReply>((resolve) => {
          answer = () => resolve({ status: 201, body: { id: 's', folder: null } });
        }),
    });
    const path = m.note('s1', 'one');
    utimesSync(path, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
    const running = await sender(m);
    await until('the part', () => m.calls.length === 1);

    const done = m.run();
    // It has the lock by now, and still waits for the part.
    await until('the takeover', () => holderPid(m) !== running.pid);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(running.gone()).toBe(false);
    expect(m.calls).toHaveLength(1);
    answer();
    const { code, out } = await done;
    expect(code).toBe(0);
    expect(out).not.toMatch(/not sent/);
    expect(running.gone()).toBe(true);
    expect(m.calls.map((call) => call.method)).toEqual(['POST', 'DELETE']);
    expect(captureFiles(m.config)).toEqual([]);
  });

  it('is ended at once when it only looks for more, and writes nothing after', async () => {
    const m = await connected();
    const running = await sender(m);
    const before = Date.now();
    expect((await m.run()).code).toBe(0);
    expect(running.gone()).toBe(true);
    // Not the 20 seconds a sender that sends a part is given, with room for a loaded machine.
    expect(Date.now() - before).toBeLessThan(15_000);
    expect(captureFiles(m.config)).toEqual([]);
  });

  it('ends a sender that a hook started while it was at work', async () => {
    let answer = () => {};
    const m = await connected({
      [DEVICE]: () =>
        new Promise<FakeReply>((resolve) => {
          answer = () => resolve({ status: 204 });
        }),
    });
    const done = m.run();
    await until('the request', () => m.calls.length === 1);
    // Of another sign-in: its lock was not there when the senders were stopped.
    const other = { ONEBRAIN_API_KEY: 'ob_other' };
    const { pid } = start(['capture', '--sync'], { ...m.env, ...other });
    await until('the sender', () =>
      existsSync(senderLock(m.home, targetOf({ env: other, home: m.home }))),
    );
    const started = startOf(pid);
    answer();
    expect((await done).code).toBe(0);
    expect(isGone(pid, started)).toBe(true);
  });

  it('is ended for every sign-in, not only for this key', async () => {
    const m = await connected();
    const { pid } = start(['capture', '--sync'], { ...m.env, ONEBRAIN_API_KEY: 'ob_other' });
    const lock = senderLock(
      m.home,
      targetOf({ env: { ONEBRAIN_API_KEY: 'ob_other' }, home: m.home }),
    );
    await until('the sender', () => existsSync(lock));
    const started = startOf(pid);
    expect((await m.run()).code).toBe(0);
    expect(isGone(pid, started)).toBe(true);
  });

  it.skipIf(!posix)('never ends a process that only got the id of a sender that died', async () => {
    const m = await connected();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    children.push(other);
    writeFileSync(senderOf(m), JSON.stringify({ pid: other.pid, started: 'boot/1', id: 'x' }));
    expect((await m.run()).code).toBe(0);
    expect(isGone(other.pid as number, startOf(other.pid as number))).toBe(false);
  });

  it('is not started again by a hook while disconnect is at it', async () => {
    let answer = () => {};
    const m = await connected({
      [DEVICE]: () =>
        new Promise<FakeReply>((resolve) => {
          answer = () => resolve({ status: 204 });
        }),
    });
    targetOf({ env: {}, home: m.home });
    writeFileSync(senderOf(m), ''); // an earlier sender's, so its lock is known
    const done = m.run();
    await until('the request', () => m.calls.length === 1);
    expect(takeLock(senderOf(m))).toBeNull();
    answer();
    expect((await done).code).toBe(0);
    expect(captureFiles(m.config)).toEqual([]);
  });
});

describe.concurrent('a note of each session', () => {
  it('keeps one that was private so after connecting again, and sends nothing of it twice', async () => {
    const m = await connected();
    const work = m.path('work');
    const hidden = m.path('hidden');
    mkdirSync(work);
    mkdirSync(hidden);
    setMark(m.home, work, 'private');
    setMark(m.home, hidden, 'never');
    m.note('s1', 'one', { cwd: work });
    m.note('s2', 'secret', { cwd: hidden });
    expect((await m.run()).code).toBe(0);
    const notes = notesOf(m.config).sort((a, b) =>
      String(a.sessionId).localeCompare(String(b.sessionId)),
    );
    expect(notes).toEqual([
      expect.objectContaining({ note: true, sessionId: 's1', private: true, parts: 1 }),
      expect.objectContaining({
        note: true,
        sessionId: 's2',
        private: true,
        never: true,
        parts: 0,
      }),
    ]);
    for (const note of notes) {
      for (const field of ['path', 'cwd', 'folders', 'target'])
        expect(note).not.toHaveProperty(field);
    }
    const said = readdirSync(join(m.config, 'sessions')).map((name) =>
      text(join(m.config, 'sessions', name)),
    );
    expect(said.join('\n')).not.toMatch(/work|hidden|secret|"one"|jsonl|onebrain-home/);

    // Its folder is shared again, the machine is connected again, and the session goes on.
    setMark(m.home, work, null);
    saveDevice(m.home, {
      url: m.url,
      workspace: 'kenso',
      key: KEY,
      agentId: 'agent-1',
      person: 'person-1',
    });
    beginHere({ home: m.home, env: {}, workspace: null });
    m.note('s1', 'two', { cwd: work, append: true });
    expect((await m.run()).code).toBe(0);
    const parts = m.calls.filter(({ form }) => form !== null);
    // The second part of the same session: the note kept its count.
    expect(parts.map(({ form }) => form?.get('externalRef'))).toEqual([
      'claude-code:s1',
      'claude-code:s1#part-2',
    ]);
    expect(parts.map(({ form }) => form?.get('visibility'))).toEqual(['private', 'private']);
    const [first, second] = await Promise.all(
      parts.map(({ form }) => new Response(form?.get('content') ?? '').text()),
    );
    expect(
      [first, second].map((content) => [content?.includes('one'), content?.includes('two')]),
    ).toEqual([
      [true, false],
      [false, true],
    ]);
  });
});

describe.concurrent('a run that ended between two steps', () => {
  it.each(STEPS)('is finished by the next run, after "%s"', async (step) => {
    const m = await connected();
    m.note('s1', 'one');
    expect(await m.killedAfter(step)).toBe('SIGKILL');
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).not.toMatch(/someone else|not there any more|taken out/);
    expectAsBefore(m.home);
    expect([readDevice(m.home), hasLedger(m.home), captureFiles(m.config)]).toEqual([
      null,
      false,
      [],
    ]);
    expect(notesOf(m.config)).toEqual([expect.objectContaining({ sessionId: 's1', parts: 1 })]);
    expect(text(m.cli)).toMatch(/^\/\/ onebrain was disconnected/);
    expect(m.refs()).toEqual(['claude-code:s1']);
    expect(leftovers(m.home)).toEqual([]);
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });
});

describe.concurrent('the copies of settings files', () => {
  const copies = (m: Awaited<ReturnType<typeof connected>>) => {
    const dir = join(m.config, 'connect-originals');
    return existsSync(dir) ? readdirSync(dir).sort() : null;
  };
  /** The lock of a killed run counts for 30 seconds: here they are over. */
  const later = (m: Awaited<ReturnType<typeof connected>>) => {
    const lock = join(m.config, 'connect.lock');
    const { pid } = JSON.parse(text(lock));
    writeFileSync(lock, JSON.stringify({ pid, at: new Date(Date.now() - 60_000).toISOString() }));
  };

  it('go with the next run when one was killed right after its ledger went', async () => {
    const m = await connected();
    expect(await m.killedWithoutLedger()).toBe('SIGKILL');
    expect([hasLedger(m.home), copies(m)?.length]).toEqual([false, 6]);
    later(m);
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toContain('This machine is disconnected.');
    expectAsBefore(m.home);
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
  });

  it('go too when a connect was killed before it had a ledger', async () => {
    const m = await connected();
    expect((await m.run()).code).toBe(0);
    // It saves its key first.
    saveDevice(m.home, { url: m.url, workspace: 'kenso', key: KEY, agentId: 'agent-2' });
    expect(await m.connectKilled(m.path('.claude/settings.json'))).toBe('SIGKILL');
    expect([hasLedger(m.home), copies(m)?.length]).toEqual([false, 1]);
    later(m);
    const { code, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expectAsBefore(m.home);
    expect(readdirSync(m.config).sort()).toEqual(['connections', 'private.json']);
  });

  it('stay while a ledger is there, also one that is damaged', async () => {
    const m = await connected();
    const all = copies(m);
    writeFileSync(join(m.config, 'connect.json'), '{ "files": ');
    for (const _ of ['first', 'second']) {
      expect((await m.run()).code).toBe(1);
      expect(copies(m)).toEqual(all);
    }
  });

  it('stay for a look when the ledger is lost, and go with the run after, ours alone', async () => {
    const m = await connected();
    const all = copies(m);
    rmSync(join(m.config, 'connect.json'));
    const first = await m.run();
    expect(first.code).toBe(1);
    expect(first.err).toMatch(/connect\.json is gone.*connect-originals/);
    expect(copies(m)).toEqual(all);

    put(join(m.config, 'connect-originals/mine.txt'), 'my own');
    const second = await m.run();
    expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: '' });
    expect(second.out).toMatch(/^This machine is not connected\.\n.*copies.*deleted/);
    expect(copies(m)).toEqual(['mine.txt']);
    rmSync(join(m.config, 'connect-originals/mine.txt'));
    expect((await m.run()).out).toBe('This machine is not connected.\n');
    expect(copies(m)).toBeNull();
  });
});

/**
 * A machine where `onebrain capture on` ran and connect never did, with its key in ONEBRAIN_API_KEY.
 * `copy`: its hooks start the installed copy, as after npx, and not a CLI that npm installed.
 */
function captured({ copy = false } = {}) {
  const { home } = testIo();
  const cli = join(
    home,
    copy ? '.local/share/onebrain/cli/dist/index.js' : 'npm/onebrain/index.js',
  );
  const config = join(home, '.config/onebrain');
  const ours = (client: ClientName) => ({
    command: hookCommand(
      client,
      `init hook ${client} --shared`,
      process.platform,
      process.execPath,
      cli,
    ),
    timeout: 3,
  });
  const own = { type: 'command', command: 'say done' };
  const group = (client: ClientName) => [{ hooks: [{ type: 'command', ...ours(client) }] }];
  const events = (client: ClientName) => ({
    SessionStart: group(client),
    SessionEnd: group(client),
  });
  const files: Record<string, unknown> = {
    '.claude/settings.json': {
      model: 'opus',
      hooks: { ...events('claude-code'), Stop: [{ hooks: [own] }, ...group('claude-code')] },
    },
    '.codex/hooks.json': { hooks: events('codex') },
    '.cursor/hooks.json': { version: 1, hooks: { stop: [ours('cursor'), { command: 'mine' }] } },
    '.gemini/settings.json': { ui: {}, hooks: events('gemini') },
  };
  for (const [name, doc] of Object.entries(files)) put(join(home, name), JSON.stringify(doc));
  if (copy) put(cli, "throw new Error('the copy ran');\n");
  const env = {
    ...homeVars(home),
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ONEBRAIN_API_KEY: 'ob_env_key',
  };
  registerSession(home, {
    client: 'codex',
    sessionId: 's1',
    path: join(home, 's1.jsonl'),
    cwd: null,
    private: false,
    target: targetOf({ env, home }).id,
  });
  return {
    home,
    config,
    path: (name: string) => join(home, name),
    run: () => start(['disconnect'], env).ended,
    killedAfter: (step: string) => killedAfter(step, env),
    /** The four files, read. */
    docs: () => Object.keys(files).map((name) => JSON.parse(text(join(home, name)))),
  };
}
/** Those files with nothing of ours. */
const CLEAN = [
  { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } },
  { hooks: {} },
  { version: 1, hooks: { stop: [{ command: 'mine' }] } },
  { ui: {}, hooks: {} },
];

describe.concurrent('a machine with onebrain capture on and no connect', () => {
  it.each(STEPS)('is finished by the next run when one ended after "%s"', async (step) => {
    const m = captured();
    expect(await m.killedAfter(step)).toBe('SIGKILL');
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toContain('This machine is disconnected.');
    expect(m.docs()).toEqual(CLEAN);
    expect(captureFiles(m.config)).toEqual([]);
    expect(existsSync(join(m.config, 'disconnect.lock'))).toBe(false);
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });

  it('misses no record of connect where the hooks start the installed copy', async () => {
    const m = captured({ copy: true });
    const { code, out, err } = await m.run();
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(m.docs()).toEqual(CLEAN);
    expect(out).toContain('their hooks now start a small file');
    expect((await m.run()).out).toBe('This machine is not connected.\n');
  });

  it('names a file with a hook of ours that it cannot change, and finishes it the next time', async () => {
    const m = captured();
    const settings = m.path('.gemini/settings.json');
    const whole = text(settings);
    writeFileSync(settings, whole.slice(0, -1));
    writeFileSync(m.path('.codex/hooks.json'), '{ not json, and nothing of ours');
    const first = await m.run();
    expect(first.code).toBe(1);
    expect(first.err.match(/is not valid JSON/g)).toHaveLength(1);
    expect(first.err).toMatch(/- ~.\.gemini.settings\.json: .*is not valid JSON/);
    expect(first.err).toContain('run onebrain disconnect again');
    expect(first.out).not.toContain('This machine is disconnected.');
    expect(JSON.parse(text(m.path('.claude/settings.json')))).toEqual(CLEAN[0]);

    writeFileSync(settings, whole);
    const second = await m.run();
    expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: '' });
    expect(JSON.parse(text(settings))).toEqual(CLEAN[3]);
  });
});

describe.runIf(posix && !root)('a first run that something stood in the way of', () => {
  it.concurrent.each([
    '.',
    '.claude',
    '.claude-work',
    '.claude/settings.json',
    '.codex',
    '.cursor',
    '.gemini',
    '.config/onebrain',
    '.config/onebrain/connect.json',
    '.config/onebrain/sessions',
    '.config/onebrain/mail',
    '.local/share/onebrain',
    '.local/share/onebrain/cli',
    '.local/share/onebrain/cli/dist',
  ])('closed: %s. The ledger puts back what it holds, and the next run finishes', async (name) => {
    const m = await connected();
    m.note('s1', 'one');
    const during = snapshot(m.home);
    const path = m.path(name);
    const { mode } = statSync(path);
    chmodSync(path, statSync(path).isDirectory() ? 0o500 : 0o000);
    let first: { code: number | null; err: string };
    try {
      first = await m.run();
    } finally {
      chmodSync(path, mode & 0o7777);
    }
    // Each file is as it was, or still as connect left it for the ledger: never taken out by name.
    const now = snapshot(m.home);
    for (const [file, content] of Object.entries(now)) {
      expect([BEFORE[file as never] ?? null, during[file]], file).toContain(content);
    }
    if (first.code !== 0) expect(first.err).toMatch(/run onebrain disconnect again/);
    else expectAsBefore(m.home);

    const second = await m.run();
    expect({ code: second.code, err: second.err }).toEqual({ code: 0, err: '' });
    expect(second.out).not.toContain('someone else');
    expectAsBefore(m.home);
    expect([readDevice(m.home), hasLedger(m.home), captureFiles(m.config)]).toEqual([
      null,
      false,
      [],
    ]);
    expect(notesOf(m.config)).toEqual([expect.objectContaining({ sessionId: 's1' })]);
    expect(leftovers(m.home)).toEqual([]);
  });
});
