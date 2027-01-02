import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { loadCommands } from '../src/main.ts';
import { KEEP } from '../src/recall-line.ts';
import { serveFake } from './helpers.ts';
import { packedMachine } from './support/packed-machine.ts';

// What npm gets: the CLI as `pnpm pack` builds it (prepack runs the build), installed into a fresh
// project with plain npm next to the packed SDK, and started through the onebrain command the way
// `npx @useonebrain/cli` starts it. Node strips no types under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so the package has to hold JavaScript. The install
// is offline: the SDK's dependencies are packed from this checkout's node_modules too.
//
// On Windows too (DEV-18922): there npm and pnpm are .cmd files, which only a shell starts, and the
// onebrain command is npm's onebrain.cmd shim. The project's folder has a space and a quote in its
// name, as a person's folders may.

const windows = process.platform === 'win32';
/** One argument for cmd.exe: Node joins a shell command's arguments as they are. */
const forCmd = (arg: string) => (/[\s"']/.test(arg) ? `"${arg}"` : arg);

const cli = fileURLToPath(new URL('..', import.meta.url));
const repo = join(cli, '../..');
const sdk = join(repo, 'packages/sdk');
const run = (command: string, args: string[], cwd: string) => {
  const shell = windows && (command === 'npm' || command === 'pnpm');
  const result = spawnSync(command, shell ? args.map(forCmd) : args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
    shell,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')}: ${result.status}\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
};
/** Where a package is, from `from`, as Node finds it: node_modules here, then in each folder above. */
const packageDir = (from: string, name: string): string => {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`${name} is not installed above ${from}`);
  }
};
type Manifest = Record<string, unknown> & { dependencies?: Record<string, string> };
const manifest = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
/** Every file under dir, relative to it. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .split(sep)
        .join('/'),
    );

let temp = '';
let installed = '';
let app = '';
let home = '';

/** The environment a command of the test runs in: this Node first on PATH, and a home of its own. */
const envOf = (homeDir: string, env: Record<string, string> = {}) => ({
  // This Node first, so the command's #!/usr/bin/env node (or the .cmd shim) finds the Node that
  // runs the tests.
  PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
  HOME: homeDir,
  USERPROFILE: homeDir,
  // Windows opens no socket without it.
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  ...env,
});

/** Runs the installed onebrain command, as a shell finds it on PATH, with a home of its own. */
const onebrain = (args: string[], env: Record<string, string> = {}, homeDir = home) =>
  windows
    ? spawnSync(forCmd(join(app, 'node_modules/.bin/onebrain.cmd')), args.map(forCmd), {
        cwd: app,
        encoding: 'utf8',
        env: envOf(homeDir, env),
        shell: true,
      })
    : spawnSync(join(app, 'node_modules/.bin/onebrain'), args, {
        cwd: app,
        encoding: 'utf8',
        env: envOf(homeDir, env),
      });

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'onebrain-cli-pack-'));
  // The CLI by its folder, whatever its name, and the SDK it depends on.
  run('pnpm', ['pack', '--pack-destination', temp], cli);
  run('pnpm', ['--filter', '@useonebrain/sdk', 'pack', '--pack-destination', temp], repo);
  const tarballs = readdirSync(temp)
    .filter((file) => file.endsWith('.tgz'))
    .map((file) => join(temp, file));

  // The SDK's dependencies, and theirs, packed from node_modules, so npm needs no registry. Each
  // from a copy: pnpm's store hard-links equal files, npm packs a hard link as a link entry, and
  // npm's install leaves link entries out.
  const queue = Object.keys(manifest(sdk).dependencies ?? {}).map((dep) => packageDir(sdk, dep));
  for (const [index, dir] of queue.entries()) {
    const copy = join(temp, 'deps', String(index));
    cpSync(dir, copy, {
      recursive: true,
      filter: (path) => !path.slice(dir.length).includes('node_modules'),
    });
    const file = run(
      'npm',
      ['pack', '--ignore-scripts', '--silent', '--pack-destination', temp, copy],
      temp,
    )
      .trim()
      .split('\n')
      .at(-1);
    tarballs.push(join(temp, file ?? ''));
    for (const dep of Object.keys(manifest(dir).dependencies ?? {}))
      queue.push(packageDir(dir, dep));
  }

  app = join(temp, "app o'brien");
  home = join(temp, 'home');
  mkdirSync(app);
  mkdirSync(home);
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'app', private: true, type: 'module' }),
  );
  run(
    'npm',
    [
      'install',
      '--offline',
      '--cache',
      join(temp, 'cache'),
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      ...tarballs,
    ],
    app,
  );
  installed = join(app, 'node_modules/@useonebrain/cli');
}, 180_000);

afterAll(() => {
  if (temp) rmSync(temp, { recursive: true, force: true });
});

describe('the npm package', () => {
  it('is @useonebrain/cli: public, MIT, at the SDK version, with the onebrain command on the built entry', () => {
    const packed = manifest(installed);
    const version = manifest(sdk).version;
    expect(packed).toMatchObject({
      name: '@useonebrain/cli',
      version,
      license: 'MIT',
      type: 'module',
      bin: { onebrain: './dist/index.js' },
      repository: {
        url: expect.stringContaining('Ken-Technology/onebrain.git'),
        directory: 'apps/cli',
      },
      engines: { node: expect.any(String) },
    });
    expect(packed.private).toBeUndefined();
    // The SDK it was built against, or a later patch of it.
    expect(packed.dependencies).toEqual({ '@useonebrain/sdk': `^${version}` });
  });

  it('holds the built JavaScript, the README and the license, and no TypeScript', () => {
    const files = walk(installed).sort();
    expect(files).toEqual(
      expect.arrayContaining([
        'LICENSE',
        'README.md',
        'package.json',
        'dist/index.js',
        'dist/fail-open.js',
        'dist/commands/search.js',
      ]),
    );
    expect(
      files.filter((file) => !/^(dist\/[\w/-]+\.js|LICENSE|README\.md|package\.json)$/.test(file)),
    ).toEqual([]);
    expect(readFileSync(join(installed, 'dist/index.js'), 'utf8')).toMatch(
      /^#!\/usr\/bin\/env node\n/,
    );
    // DEV-33138: an import of one makes all that it exports, and a prompt waits for that.
    expect(readFileSync(join(installed, 'dist/index.js'), 'utf8')).not.toMatch(
      /^import .*["']node:/m,
    );
    // Every relative import names a .js file that is there, and so does every import() of one.
    for (const file of files.filter((one) => one.endsWith('.js'))) {
      const text = readFileSync(join(installed, file), 'utf8');
      for (const [, spec] of text.matchAll(
        /\b(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g,
      )) {
        expect(spec, file).toMatch(/\.js$/);
        expect(existsSync(join(installed, dirname(file), spec ?? '')), `${file}: ${spec}`).toBe(
          true,
        );
      }
    }
  });

  it('starts from node_modules on plain Node and lists every command', async () => {
    const result = onebrain(['--help']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^Usage: onebrain <command> \[args\]\n/);
    for (const command of await loadCommands()) {
      if (command.hidden) continue;
      expect(result.stdout).toContain(`\n  ${command.name} `);
    }
    const search = onebrain(['search', '--help']);
    expect(search.status).toBe(0);
    expect(search.stdout).toContain('Usage: onebrain search <query...>');
  });

  it('sends a request through the packed SDK, and says when the API cannot be reached', async () => {
    // A port nothing listens on, and none the system hands out: one just let go may be another process's by then.
    const result = onebrain(['search', 'renewal'], {
      ONEBRAIN_URL: 'http://127.0.0.1:2',
      ONEBRAIN_TOKEN: 'test-token',
      ONEBRAIN_WORKSPACE: 'acme',
    });
    expect(result.stderr).toBe('error: cannot reach the One Brain API (ECONNREFUSED)\n');
    expect(result.status).toBe(1);
  });

  it('knows no server by itself: every command says what to do and asks none, also with a key', () => {
    const noServer =
      'This machine is not connected to a One Brain server. Ask your admin for a connect link and run onebrain connect <link>, or set ONEBRAIN_URL.\n';
    // Whatever asks a server ends there, and says which.
    const guard = join(temp, 'no-requests.mjs');
    writeFileSync(
      guard,
      'globalThis.fetch = (to) => { process.stderr.write(String(to.url ?? to)); process.exit(9); };',
    );
    const NODE_OPTIONS = `--import=${pathToFileURL(guard)}`;
    const fresh = () => mkdtempSync(join(temp, 'home-'));
    for (const args of [
      ['search', 'renewal'],
      ['connect'],
      ['login'],
      ['whoami'],
      ['read', 'a.md'],
    ]) {
      const { stdout, stderr, status } = onebrain(args, { NODE_OPTIONS }, fresh());
      expect({ stdout, stderr, status }, args[0]).toEqual({
        stdout: '',
        stderr: `error: ${args[0] === 'connect' ? 'Not connected, and nothing was changed. ' : ''}${noServer}`,
        status: 1,
      });
    }
    const keyed = { NODE_OPTIONS, ONEBRAIN_API_KEY: 'ob_key' };
    expect(onebrain(['search', 'renewal'], keyed, fresh()).stderr).toBe(`error: ${noServer}`);
    expect(onebrain(['status'], keyed, fresh()).stdout).toContain(noServer);
    expect(onebrain(['login', '--help']).stdout).not.toMatch(/useonebrain|localhost/);
  });

  it('goes on with the server a machine that works has named: in its key file, or in its saved sign-in', async () => {
    const bearers: (string | null)[] = [];
    const server = await serveFake({
      'POST /v1/workspaces/acme/search': ({ headers }) => {
        bearers.push(headers.get('authorization'));
        return { body: { workspace: 'acme', data: [] } };
      },
    });
    const folder = () => {
      const to = mkdtempSync(join(temp, 'home-'));
      mkdirSync(join(to, '.config/onebrain'), { recursive: true, mode: 0o700 });
      return to;
    };
    const put = (to: string, name: string, value: unknown) =>
      writeFileSync(join(to, '.config/onebrain', name), JSON.stringify(value), { mode: 0o600 });
    const connected = folder();
    put(connected, 'device.json', {
      url: server.url,
      workspace: 'acme',
      key: 'ob_key',
      agentId: 'a1',
    });
    const signedIn = folder();
    put(signedIn, 'config.json', { url: server.url, workspace: 'acme' });
    put(signedIn, 'credentials.json', {
      [server.url]: {
        url: server.url,
        issuer: 'https://login.example.com',
        clientId: 'cli',
        audience: null,
        accessToken: 'token',
        refreshToken: null,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    for (const to of [connected, signedIn]) {
      const cli = join(installed, 'dist/index.js');
      const child = spawn(process.execPath, [cli, 'search', 'renewal'], {
        cwd: app,
        env: envOf(to),
      });
      await once(child, 'close');
    }
    await server.stop();
    expect(bearers).toEqual(['Bearer ob_key', 'Bearer token']);
  });

  it('points the hooks and the background jobs at the built entry', () => {
    const script = [
      "const { pathToFileURL } = await import('node:url');",
      'const m = await import(pathToFileURL(process.argv[1]).href);',
      'console.log(JSON.stringify({ cli: m.CLI }));',
    ].join(' ');
    const out = JSON.parse(
      run(
        process.execPath,
        ['--input-type=module', '-e', script, join(installed, 'dist/fail-open.js')],
        app,
      ),
    ) as { cli: string };
    expect(out.cli).toBe(join(realpathSync(installed), 'dist/index.js'));
  });

  // DEV-33138: a person waits at every prompt for each file that recall loads.
  it('loads one file of its own for a prompt whose sign-in is known, and what masks it, and prints the same', async () => {
    const found = [{ kind: 'memory', id: 'm1', confidence: 0.9, snippet: 'The depot is in Oslo.' }];
    const server = await serveFake({
      'POST /v1/workspaces/acme/search': () => ({ body: { workspace: 'acme', data: found } }),
    });
    const coverage = mkdtempSync(join(temp, 'coverage-'));
    const env = envOf(mkdtempSync(join(temp, 'home-')), {
      ONEBRAIN_URL: server.url,
      ONEBRAIN_TOKEN: 'test-token',
      ONEBRAIN_WORKSPACE: 'acme',
      NODE_V8_COVERAGE: coverage,
    });
    const ask = (entry: string) =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, [entry, 'recall', '--hook', 'claude-code'], { env });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          out += chunk;
        });
        child.on('close', () => resolve(out));
        child.stdin.end(JSON.stringify({ prompt: 'where is the depot?' }));
      });
    try {
      const printed = await ask(join(installed, 'dist/index.js'));
      expect(printed).toContain('The depot is in Oslo.');
      const loaded = readdirSync(coverage).flatMap((file) =>
        (
          JSON.parse(readFileSync(join(coverage, file), 'utf8')) as { result: { url: string }[] }
        ).result.flatMap(({ url }) => (url.startsWith('file:') ? [url] : [])),
      );
      const masks = loaded.filter((url) => url.includes('/sdk/dist/redaction/'));
      expect(masks).not.toEqual([]);
      const own = loaded.filter((url) => !masks.includes(url)).map((url) => url.split('/').at(-1));
      expect(own).toEqual(['index.js']);
      expect(await ask(join(cli, 'src/index.ts'))).toBe(printed);
    } finally {
      await server.stop();
    }
  });

  // DEV-35179: the keeper is a file of its own in the package, and says nothing when it cannot start.
  it.skipIf(process.platform !== 'linux')(
    'starts its keeper once a prompt was answered',
    async () => {
      const found = [
        { kind: 'memory', id: 'm1', confidence: 0.9, snippet: 'The depot is in Oslo.' },
      ];
      const server = await serveFake({
        'POST /v1/workspaces/acme/search': () => ({ body: { workspace: 'acme', data: found } }),
        'GET /healthz': () => ({ body: {} }),
      });
      // Not in this file's own folder: a socket's path may have 103 characters.
      const own = mkdtempSync(join(dirname(inject('onebrainCliTestTemp')), 'ob-'));
      const folder = join(own, '.config/onebrain');
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const device = { url: server.url, workspace: 'acme', key: 'ob_key', agentId: 'a1' };
      writeFileSync(join(folder, 'device.json'), JSON.stringify(device), { mode: 0o600 });
      const keepers = () =>
        readdirSync('/proc').filter((pid) => {
          try {
            const of = (file: string) => readFileSync(`/proc/${pid}/${file}`, 'utf8').split('\0');
            return of('cmdline').includes(KEEP) && of('environ').includes(`HOME=${own}`);
          } catch {
            return false; // no process, or it just ended
          }
        });
      const entry = join(installed, 'dist/index.js');
      const isHeld = () => readdirSync(folder).some((name) => name.endsWith('.sock'));
      try {
        // Again when a busy machine held a hook up for longer than it waits: that one starts nothing.
        for (const end = Date.now() + 40_000; !isHeld() && Date.now() < end; ) {
          const child = spawn(process.execPath, [entry, 'recall', '--hook', 'claude-code'], {
            env: envOf(own),
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          child.stdin.end(JSON.stringify({ prompt: 'where is the depot?' }));
          await once(child, 'close');
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(isHeld()).toBe(true);
        expect(keepers()).toHaveLength(1);
      } finally {
        for (const pid of keepers()) process.kill(Number(pid), 'SIGKILL');
        await server.stop();
        rmSync(own, { recursive: true, force: true });
      }
    },
    60_000,
  );

  // DEV-32629: npx keeps the package in a cache that npm may empty. What connect writes must run
  // without it, and the copy must hold all the CLI needs.
  it('connect copies itself to a place that stays, and its hooks run when the first copy is gone', async () => {
    const own = mkdtempSync(join(temp, "connect home o'neil-"));
    mkdirSync(join(own, '.claude'));
    const server = await serveFake({
      'POST /v1/join': () => ({ body: { workspace: 'acme', key: 'ob_packed', agentId: 'a1' } }),
      'GET /v1/device': () => ({ body: { workspace: 'acme', agent: { id: 'a1' } } }),
      'GET /v1/me': () => ({ body: { actsFor: { id: 'p1' } } }),
      'POST /v1/workspaces/acme/search': () => ({
        body: {
          workspace: 'acme',
          data: [{ kind: 'memory', id: 'm1', confidence: 0.9, snippet: 'The depot is in Oslo.' }],
        },
      }),
    });
    /** Not in this thread's way, as the server above answers from it. */
    const start = (command: string, args: string[], stdin = '') =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(command, args, { cwd: own, env: envOf(own), windowsHide: true });
        const text = { stdout: '', stderr: '' };
        for (const name of ['stdout', 'stderr'] as const) {
          child[name].on('data', (chunk) => {
            text[name] += chunk;
          });
        }
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, ...text }));
        child.stdin.end(stdin);
      });
    const entry = join(app, 'node_modules/@useonebrain/cli/dist/index.js');
    const copy = join(own, '.local/share/onebrain/cli');
    const gone = `${app}.gone`;
    try {
      const done = await start(process.execPath, [entry, 'connect', `${server.url}/join#s`]);
      expect(done.stderr).toBe('');
      expect(done.status).toBe(0);
      // Nobody but the copy is left, with no version in its path.
      expect(readdirSync(join(copy, '..'))).toEqual(['cli']);
      const settings = readFileSync(join(own, '.claude/settings.json'), 'utf8');
      const { hooks } = JSON.parse(settings);
      const line: string = hooks.UserPromptSubmit[0].hooks[0].command;
      expect(line).toContain(join('node_modules/@useonebrain/cli/dist/index.js'));
      expect(line).not.toContain(app);

      renameSync(app, gone);
      const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'depot?' });
      const answer = windows
        ? await start('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], input)
        : await start('/bin/sh', ['-c', line], input);
      expect(answer.stdout).toContain('The depot is in Oslo.');

      // Again, by the copy itself: the line in the hooks stays as it is.
      const again = await start(process.execPath, [
        join(copy, 'node_modules/@useonebrain/cli/dist/index.js'),
        'connect',
      ]);
      expect([again.status, again.stderr]).toEqual([0, '']);
      expect(readFileSync(join(own, '.claude/settings.json'), 'utf8')).toBe(settings);
    } finally {
      if (existsSync(gone)) renameSync(gone, app);
      await server.stop();
    }
  }, 60_000);

  // DEV-32571: a client ends a hook that takes too long, and to list so many sessions does.
  describe.skipIf(windows)('with a key of the environment, among 30,000 old sessions', () => {
    let m: Awaited<ReturnType<typeof packedMachine>>;

    beforeAll(async () => {
      m = await packedMachine(join(temp, 'old home'), join(installed, 'dist/index.js'), envOf);
      for (let n = 0; n < 30_000; n++) {
        const dir = join(m.own, `.claude/projects/-old-${n % 100}`);
        if (n < 100) mkdirSync(dir);
        writeFileSync(join(dir, `old-${n}.jsonl`), m.lineOf('old'));
      }
      await m.init('ob_first');
    }, 120_000);
    afterAll(() => m?.stop());

    it('sends what is said from its first hook on, also of two at once, and nothing older', async () => {
      m.say('resumed', 'before');
      const ids = ['new', 'resumed'];
      await Promise.all(ids.map((id) => m.hook('ob_second', id, 'SessionStart')));
      for (const id of ids) m.say(id, `${id}: one`);
      for (const id of ids) await m.hook('ob_second', id, 'SessionEnd');
      await m.until('both', () => m.saidTo('ob_second').length >= 2);
      expect(m.saidTo('ob_second').sort()).toEqual(['new: one', 'resumed: one']);
    }, 120_000);

    it('sends nothing older when its sender is killed while it lists them', async () => {
      m.say('third', 'before');
      const [was, running] = [m.begun().length, m.senders()];
      await m.hook('ob_third', 'third', 'SessionStart');
      await m.until('its sender', () => m.asked.includes('ob_third'));
      const [sender = 0] = m.senders().filter((pid) => !running.includes(pid));
      process.kill(sender, 'SIGKILL');
      expect(m.begun()).toHaveLength(was);
      m.say('third', 'one');
      await m.hook('ob_third', 'third', 'SessionEnd');
      await m.until('it', () => m.saidTo('ob_third').length > 0);
      expect(m.begun()).toHaveLength(was + 1);
      m.say('third', 'two');
      await m.hook('ob_third', 'third', 'SessionEnd');
      await m.until('the rest', () => m.saidTo('ob_third').length > 1);
      expect(m.saidTo('ob_third')).toEqual(['one', 'two']);
    }, 120_000);

    it('sends a whole session, and of one that goes on what is said there, by the hooks of a machine onebrain init set up', async () => {
      m.say('old', 'before');
      await m.fire('ob_fourth', 'whole', 'SessionStart', { source: 'startup' });
      await m.fire('ob_fourth', 'old', 'SessionStart', { source: 'resume' });
      for (const id of ['whole', 'old']) m.say(id, `${id}: one`);
      await m.fire('ob_fourth', 'whole', 'SessionEnd');
      await m.fire('ob_fourth', 'old', 'SessionEnd');
      await m.until('both', () => m.saidTo('ob_fourth').length >= 2);
      expect(m.saidTo('ob_fourth').sort()).toEqual(['old: one', 'whole: one']);
    }, 120_000);
  });

  // DEV-32571: the image of a container holds the hooks, and it gets its key only when it runs.
  describe.skipIf(windows)('with a key that comes after onebrain init set the machine up', () => {
    let m: Awaited<ReturnType<typeof packedMachine>>;
    /** One session as Claude Code has it: a prompt is in its file once the hook for it ran. */
    const talk = async (key: string, id: string, source: string | null, words: string[]) => {
      if (source) expect(await m.fire(key, id, 'SessionStart', { source })).toBe('The brief\n');
      for (const one of words) {
        const prompt = `How do we deploy the shop, ${one}?`;
        expect(await m.fire(key, id, 'UserPromptSubmit', { prompt })).toBe('');
        m.say(id, one);
        m.say(id, `answer to ${one}`);
      }
      await m.fire(key, id, 'SessionEnd');
      await m.until(id, () => m.saidTo(key).includes(`answer to ${words.at(-1)}`));
      return m.saidTo(key);
    };
    const all = ['one', 'answer to one', 'two', 'answer to two'];

    beforeAll(async () => {
      m = await packedMachine(join(temp, 'image home'), join(installed, 'dist/index.js'), envOf);
      await m.init('');
    }, 60_000);
    afterAll(() => m?.stop());

    it('sends the whole first session', async () => {
      expect(await talk('ob_first', 'new', 'startup', ['one', 'two'])).toEqual(all);
    }, 60_000);

    it('sends of an older session that is resumed only what is said from then on', async () => {
      m.say('old', 'before');
      expect(await talk('ob_second', 'old', 'resume', ['one', 'two'])).toEqual(all);
    }, 60_000);

    it('begins at the first prompt where no hook ran at the start', async () => {
      m.say('late', 'before');
      expect(await talk('ob_third', 'late', null, ['one', 'two'])).toEqual(all);
    }, 60_000);

    // Claude Code writes the file of a session that it forked with the first prompt there, as that of a new one.
    it('sends nothing of the session a fork was copied from, where a prompt is its first hook', async () => {
      const key = 'ob_fork';
      await m.fire(key, 'whole', 'SessionStart', { source: 'startup' });
      const prompt = 'How do we deploy the shop?';
      expect(await m.fire(key, 'fork', 'UserPromptSubmit', { prompt })).toBe('');
      for (const words of ['said in the other one', 'one']) m.say('fork', words);
      m.say('whole', 'whole: one');
      for (const id of ['fork', 'whole']) await m.fire(key, id, 'SessionEnd');
      // By then its sender has looked at the fork too.
      await m.until('the new one', () => m.saidTo(key).includes('whole: one'));
      m.say('fork', 'two');
      await m.fire(key, 'fork', 'SessionEnd');
      await m.until('the rest', () => m.saidTo(key).includes('two'));
      expect(m.saidTo(key).sort()).toEqual(['two', 'whole: one']);
    }, 60_000);

    // The sender of a key lists every session file before it reads what the hooks noted: here it waits between
    // the two, as it does for seconds among many files.
    it('gives a key nothing that a session said under another one while its sender listed the files', async () => {
      expect(await talk('ob_c', 'moved', 'startup', ['c one'])).toEqual([
        'c one',
        'answer to c one',
      ]);
      const [listed, go] = [join(m.own, 'listed'), join(m.own, 'go')];
      const wait = join(temp, 'wait-after-listing.mjs');
      writeFileSync(
        wait,
        `import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const { readdirSync } = fs;
        const isThere = () => fs.existsSync(${JSON.stringify(go)});
        let isListed = false;
        fs.readdirSync = (path, ...rest) => {
          if (String(path).includes('projects')) isListed = true;
          else if (isListed && String(path).endsWith('capture-starts')) {
            fs.writeFileSync(${JSON.stringify(listed)}, '');
            for (const end = Date.now() + 60_000; !isThere() && Date.now() < end; ) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
          }
          return readdirSync(path, ...rest);
        };
        if (process.argv.includes('--sync')) syncBuiltinESMExports();`,
      );
      m.say('other', 'before');
      m.more.NODE_OPTIONS = `--import=${pathToFileURL(wait)}`;
      await m.fire('ob_a', 'other', 'SessionEnd');
      delete m.more.NODE_OPTIONS;
      await m.until('its sender to list the files', () => existsSync(listed));
      m.say('moved', 'c two');
      await m.fire('ob_a', 'moved', 'SessionStart', { source: 'resume' });
      m.say('moved', 'a one');
      await m.fire('ob_a', 'moved', 'SessionEnd');
      writeFileSync(go, '');
      await m.until('what was said under it', () => m.saidTo('ob_a').includes('a one'));
      expect(m.saidTo('ob_a')).toEqual(['a one']);
    }, 120_000);

    // One home with the keys of two teams, and a session that goes on under the other one.
    describe('a session that goes on under another key', () => {
      const prompt = { prompt: 'How do we deploy the shop?' };
      const said = (...words: string[]) => words.flatMap((one) => [one, `answer to ${one}`]);
      let image: typeof m;

      beforeEach(async () => {
        image = m;
        const own = mkdtempSync(join(temp, 'two keys '));
        m = await packedMachine(own, join(installed, 'dist/index.js'), envOf);
        await m.init('');
      }, 60_000);
      afterEach(async () => {
        await m.stop();
        m = image;
      });

      it('says nothing more to the key before, whether the next one has begun or not', async () => {
        const [a, b, c] = ['ob_a', 'ob_b', 'ob_c'];
        await talk(a, 'one', 'startup', ['a one']);
        await talk(a, 'two', 'startup', ['a two']);
        await talk(b, 'own', 'startup', ['b own']);
        await m.fire(b, 'one', 'SessionStart', { source: 'resume' });
        await m.fire(b, 'one', 'UserPromptSubmit', prompt);
        m.say('one', 'b one');
        await m.fire(c, 'two', 'SessionStart', { source: 'resume' });
        m.say('two', 'c one');
        // By then the sender of the first key has looked at every session.
        const first = said('a one', 'a two', 'a three');
        expect(await talk(a, 'three', 'startup', ['a three'])).toEqual(first);
        await m.fire(b, 'one', 'SessionEnd');
        await m.fire(c, 'two', 'SessionEnd');
        await m.until('what was said under them', () =>
          [b, c].every((key) => m.saidTo(key).some((words) => words.endsWith(' one'))),
        );
        expect([m.saidTo(b), m.saidTo(c)]).toEqual([[...said('b own'), 'b one'], ['c one']]);
        expect(m.saidTo(a)).toEqual(first);
      }, 120_000);

      it('says nothing more to the key before where the prompt is the first hook of the next one', async () => {
        const [a, b] = ['ob_a', 'ob_b'];
        await talk(a, 'one', 'startup', ['a one']);
        await talk(b, 'own', 'startup', ['b own']);
        await m.fire(b, 'one', 'UserPromptSubmit', prompt);
        m.say('one', 'b one');
        expect(await talk(a, 'two', 'startup', ['a two'])).toEqual(said('a one', 'a two'));
        // The hook that sends, as onebrain connect writes it at the end of each turn.
        await m.hook(b, 'one', 'SessionEnd');
        await m.until('what was said under it', () => m.saidTo(b).includes('b one'));
        expect(m.saidTo(a)).toEqual(said('a one', 'a two'));
      }, 120_000);

      // Its first key was alone here, so no hook noted it: nobody can tell whose its text is.
      it('gives the next key nothing of what it said under one where it never ended', async () => {
        const [a, c] = ['ob_a', 'ob_c'];
        await talk(c, 'own', 'startup', ['c own']);
        await m.fire(c, 'open', 'SessionStart', { source: 'startup' });
        await m.fire(c, 'open', 'UserPromptSubmit', prompt);
        m.say('open', 'c one');
        await talk(a, 'one', 'startup', ['a one']);
        m.say('open', 'c two');
        expect(await talk(a, 'open', 'resume', ['a two'])).toEqual(said('a one', 'a two'));
      }, 120_000);

      it('gives a key nothing of what waited for one that onebrain init ended', async () => {
        const [a, b] = ['ob_a', 'ob_b'];
        await talk(a, 'one', 'startup', ['a one']);
        await talk(b, 'own', 'startup', ['b own']);
        // Noted and not ended, as by the hook of onebrain connect: what it says waits half a minute.
        await m.hook(b, 'over', 'SessionStart');
        m.say('over', 'b one');
        await m.init(a);
        expect(await talk(a, 'over', 'resume', ['a two'])).toEqual(said('a one', 'a two'));
      }, 120_000);
    });

    it('begins nothing with capture off, and the brief comes as ever', async () => {
      await m.run(['capture', 'off'], 'ob_first');
      const source = { source: 'startup' };
      expect(await m.fire('ob_fourth', 'off', 'SessionStart', source)).toBe('The brief\n');
      expect(m.isNoted()).toBe(false);
    }, 60_000);
  });

  it.skipIf(windows)(
    'connects a machine that has only its key, and its hooks brief and send',
    async () => {
      const own = mkdtempSync(join(temp, 'only a key '));
      mkdirSync(join(own, '.claude'));
      const m = await packedMachine(own, join(installed, 'dist/index.js'), envOf);
      m.more.XDG_RUNTIME_DIR = join(own, 'no-systemd');
      try {
        expect(await m.run(['connect'], 'ob_key')).toContain('Session capture is on: Claude Code.');
        const source = { source: 'startup' };
        expect(await m.fire('ob_key', 'one', 'SessionStart', source)).toContain('The brief');
        m.say('one', 'keyed words');
        await m.fire('ob_key', 'one', 'SessionEnd');
        await m.until('it', () => m.saidTo('ob_key').includes('keyed words'));
      } finally {
        await m.stop();
      }
    },
    120_000,
  );

  // What `onebrain capture on` writes from where npm put the CLI, run as each client runs a hook, with a
  // session's hook input on stdin and the person's environment: the hook notes the session and starts
  // the sender in the background, which writes what stopped it (here 401, as nobody is signed in) to
  // capture.log in the home it was given. On Windows Claude Code (its hook names `shell: powershell`), Codex and
  // Cursor run a hook in PowerShell, each in its own way, and Gemini CLI's is not checked, so its
  // form is run where cmd.exe runs it; elsewhere sh runs them all. The paths have spaces and a quote
  // (the project's folder, the home's), and on Windows Node's own is usually under C:\Program Files.
  it('writes hooks that start the installed CLI, and each runs in the shell its client uses', async () => {
    const hooksHome = mkdtempSync(join(temp, "hooks home o'neil-"));
    for (const folder of ['.claude', '.codex', '.cursor', '.gemini']) {
      mkdirSync(join(hooksHome, folder));
    }
    const server = await packedMachine(hooksHome, join(installed, 'dist/index.js'), envOf);
    // No systemd of the account that runs the test, so no capture script of its is seen.
    server.more.XDG_RUNTIME_DIR = join(hooksHome, 'no-systemd');
    const out = await server.run(['capture', 'on'], 'ob_first').finally(() => server.stop());
    expect(out).toContain('Session capture is on');
    const env = { ONEBRAIN_URL: 'http://127.0.0.1:9' };
    type Hook = { command: string; shell?: string };
    const read = (file: string) => JSON.parse(readFileSync(join(hooksHome, file), 'utf8'));
    const nested = (file: string): Hook => read(file).hooks.SessionEnd[0].hooks[0];
    const hooks: [string, Hook][] = [
      ['claude-code', nested('.claude/settings.json')],
      ['codex', nested('.codex/hooks.json')],
      ['cursor', read('.cursor/hooks.json').hooks.sessionEnd[0]],
      ['gemini', nested('.gemini/settings.json')],
    ];
    // A client starts its hooks with the person's own environment, here pointed at this home and
    // with no One Brain login or server of the caller's.
    const own = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^ONEBRAIN_/i.test(name)),
    );
    const hookEnv = { ...own, HOME: hooksHome, USERPROFILE: hooksHome, ...env };
    const log = join(hooksHome, '.config/onebrain/capture.log');
    const logged = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
    const sessions = join(hooksHome, '.config/onebrain/sessions');
    const noted = () =>
      (existsSync(sessions) ? readdirSync(sessions) : [])
        .filter((file) => file.endsWith('.json'))
        .map((file) => JSON.parse(readFileSync(join(sessions, file), 'utf8')).sessionId as string);
    const powershell = (line: string, input?: string) =>
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', line], {
        cwd: hooksHome,
        encoding: 'utf8',
        env: hookEnv,
        ...(input === undefined ? {} : { input }),
      });
    const seen: Record<string, string> = {};
    for (const [n, [client, hook]] of hooks.entries()) {
      const transcript = join(hooksHome, `${client} session.jsonl`);
      writeFileSync(transcript, '{"type":"user"}\n');
      const input = JSON.stringify({
        session_id: `s-${client}`,
        transcript_path: transcript,
        hook_event_name: 'SessionEnd',
      });
      let ran: ReturnType<typeof spawnSync>;
      if (!windows) {
        ran = spawnSync('/bin/sh', ['-c', hook.command], {
          cwd: hooksHome,
          encoding: 'utf8',
          env: hookEnv,
          input,
        });
      } else if (client === 'claude-code') {
        ran = powershell(hook.command, input);
      } else if (client === 'codex') {
        // codex-rs hooks (command_runner.rs): the line, then its exit code made the shell's.
        ran = powershell(
          `${hook.command}\nif ($?) { exit 0 }\nif ($LASTEXITCODE) { exit $LASTEXITCODE }\nexit 1`,
          input,
        );
      } else if (client === 'cursor') {
        // Cursor's own wrapper: the input from a file, piped into the command.
        const payload = join(hooksHome, 'payload.json');
        writeFileSync(payload, input);
        const quoted = payload.replaceAll("'", "''");
        ran = powershell(
          `$OutputEncoding = [System.Text.Encoding]::UTF8; Get-Content -LiteralPath '${quoted}' -Raw | & { $input | ${hook.command} }`,
        );
      } else {
        ran = spawnSync(hook.command, {
          cwd: hooksHome,
          encoding: 'utf8',
          env: hookEnv,
          input,
          shell: true, // cmd.exe /d /s /c
        });
      }
      // The session id came from stdin. Each hook starts a sender of its own: the one before ended.
      const captured = () =>
        noted().includes(`s-${client}`) &&
        logged().split('capture --sync: stopped (401)\n').length === n + 2;
      const until = Date.now() + 20_000;
      while (Date.now() < until && !captured()) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      seen[client] = captured()
        ? `captured, shell ${hook.shell ?? 'none'}`
        : `exit ${ran.status}, stdout ${JSON.stringify(ran.stdout)}, stderr ${JSON.stringify(ran.stderr)}, noted ${noted()}, log ${JSON.stringify(logged())}`;
    }
    const ps = windows ? 'powershell' : 'none';
    expect(seen).toEqual({
      'claude-code': `captured, shell ${ps}`,
      codex: 'captured, shell none',
      cursor: 'captured, shell none',
      gemini: 'captured, shell none',
    });
  }, 180_000);
});
