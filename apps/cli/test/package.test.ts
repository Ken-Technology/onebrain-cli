import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCommands } from '../src/index.ts';

// What npm gets: the CLI as `pnpm pack` builds it (prepack runs the build), installed into a fresh
// project with plain npm next to the packed SDK, and started through the onebrain command the way
// `npx @useonebrain/cli` starts it. Node strips no types under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so the package has to hold JavaScript. The install
// is offline: the SDK's dependencies are packed from this checkout's node_modules too.

const cli = fileURLToPath(new URL('..', import.meta.url));
const repo = join(cli, '../..');
const sdk = join(repo, 'packages/sdk');
const run = (command: string, args: string[], cwd: string) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_UPDATE_NOTIFIER: '1' },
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
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));

let temp = '';
let installed = '';
let app = '';
let home = '';

/** Runs the installed onebrain command, as a shell finds it on PATH, with a home of its own. */
const onebrain = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(join(app, 'node_modules/.bin/onebrain'), args, {
    cwd: app,
    encoding: 'utf8',
    env: {
      // This Node first, so the command's #!/usr/bin/env node finds the Node that runs the tests.
      PATH: [dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
      HOME: home,
      ...env,
    },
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

  app = join(temp, 'app');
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
        url: expect.stringContaining('Ken-Technology/onebrain-cli'),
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
    // Every relative import names a .js file that is there.
    for (const file of files.filter((one) => one.endsWith('.js'))) {
      const text = readFileSync(join(installed, file), 'utf8');
      for (const [, spec] of text.matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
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
      expect(result.stdout).toContain(`\n  ${command.name} `);
    }
    const search = onebrain(['search', '--help']);
    expect(search.status).toBe(0);
    expect(search.stdout).toContain('Usage: onebrain search <query...>');
  });

  it('sends a request through the packed SDK, and says when the API cannot be reached', async () => {
    // A port nothing listens on: taken, then let go.
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, '127.0.0.1', () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    const result = onebrain(['search', 'renewal'], {
      ONEBRAIN_URL: `http://127.0.0.1:${port}`,
      ONEBRAIN_TOKEN: 'test-token',
      ONEBRAIN_WORKSPACE: 'acme',
    });
    expect(result.stderr).toBe('error: cannot reach the One Brain API (ECONNREFUSED)\n');
    expect(result.status).toBe(1);
  });

  it('falls back to the hosted API, the SDK default, when neither ONEBRAIN_URL nor a saved login names one, and ONEBRAIN_URL still wins (DEV-19120)', () => {
    const script = [
      'const { apiUrl } = await import(process.argv[1]);',
      'const home = process.argv[2];',
      "const set = apiUrl({ ONEBRAIN_URL: 'http://127.0.0.1:8787/' }, home);",
      'console.log(JSON.stringify({ unset: apiUrl({}, home), set }));',
    ].join(' ');
    const fresh = mkdtempSync(join(temp, 'home-'));
    const out = JSON.parse(
      run(
        process.execPath,
        ['--input-type=module', '-e', script, join(installed, 'dist/client.js'), fresh],
        app,
      ),
    ) as { unset: string; set: string };
    expect(out).toEqual({ unset: 'https://api.useonebrain.com', set: 'http://127.0.0.1:8787' });
    const help = onebrain(['login', '--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('else to\nhttps://api.useonebrain.com.');
    expect(help.stdout).not.toContain('localhost');
  });

  it('points the hooks and the background jobs at the built entry', () => {
    const script =
      'const m = await import(process.argv[1]); console.log(JSON.stringify({ cli: m.CLI }));';
    const out = JSON.parse(
      run(
        process.execPath,
        ['--input-type=module', '-e', script, join(installed, 'dist/fail-open.js')],
        app,
      ),
    ) as { cli: string };
    expect(out.cli).toBe(join(realpathSync(installed), 'dist/index.js'));
  });
});
