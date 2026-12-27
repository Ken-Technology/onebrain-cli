import { type SpawnOptions, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Command } from '../src/client.ts';
import { loadCommand, loadCommands, main } from '../src/main.ts';
import { homeVars, testIo } from './helpers.ts';

const fixtures = new URL('./fixtures/commands/', import.meta.url);

describe('command loader', () => {
  it('loads top-level command files and skips folders', async () => {
    const names = (await loadCommands(fixtures)).map((c) => c.name);
    expect(names).toEqual(['fail', 'hello']);
  });

  it('runs a command, strips the global --workspace flag and maps errors to exit codes', async () => {
    const commands = await loadCommands(fixtures);
    const t = testIo();
    expect(await main(['hello', '--workspace', 'x', 'ana'], t.io, commands)).toBe(0);
    expect(t.stdout()).toBe('hello ana\n');
    expect(await main(['fail'], t.io, commands)).toBe(1);
    expect(t.stderr()).toContain('error: not_found: No such file');
    expect(await main(['nope'], t.io, commands)).toBe(2);
    expect(await main(['hello', '--help'], t.io, commands)).toBe(0);
    expect(t.stdout()).toContain('Usage: onebrain hello <name>');
  });

  it("says it cannot reach the API only for fetch's own TypeError, fetch failed, and throws any other", async () => {
    const throwing = (error: Error) =>
      ({
        name: 'net',
        describe: 'Throws\n\nUsage: onebrain net',
        run: async () => {
          throw error;
        },
      }) satisfies Command;
    const t = testIo();
    const unreachable = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    expect(await main(['net'], t.io, [throwing(unreachable)])).toBe(1);
    expect(t.stderr()).toBe('error: cannot reach the One Brain API (ECONNREFUSED)\n');

    const ours = new TypeError("Cannot read properties of undefined (reading 'slug')");
    await expect(main(['net'], testIo().io, [throwing(ours)])).rejects.toBe(ours);

    // A URL that does not parse is a setting to fix, not a crash. The API's own is named by
    // apiUrl before any request; this is any other, such as an issuer's.
    const badUrl = (() => {
      try {
        return new Request('not a url/token');
      } catch (error) {
        return error as TypeError;
      }
    })() as TypeError;
    const bad = testIo();
    expect(await main(['net'], bad.io, [throwing(badUrl)])).toBe(1);
    expect(bad.stderr()).toBe('error: not a valid URL (not a url/token)\n');
  });
});

describe('loadCommand', () => {
  const dir = new URL('../src/commands/', import.meta.url);
  const names = readdirSync(dir)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => file.slice(0, -'.ts'.length));

  it('finds each command by its file: every file is named after its command', async () => {
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect((await loadCommand(name))?.name).toBe(name);
  });

  it('imports only the file of the command', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'onebrain-commands-'));
    writeFileSync(
      join(folder, 'recall.ts'),
      "export default { name: 'recall', describe: 'Recalls', run: async () => 0 };\n",
    );
    writeFileSync(join(folder, 'admin.ts'), "throw new Error('admin was imported');\n");
    const url = pathToFileURL(`${folder}/`);
    expect((await loadCommand('recall', url))?.name).toBe('recall');
    await expect(loadCommands(url)).rejects.toThrow('admin was imported');
  });

  it('answers null for a name no file has, a folder, and a path', async () => {
    for (const name of ['nope', '', 'Hello', 'nested', 'nested/ignored', './hello', 'hello.ts']) {
      expect(await loadCommand(name, fixtures), name).toBeNull();
    }
  });

  it('refuses a file that exports no command', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'onebrain-commands-'));
    writeFileSync(join(folder, 'empty.ts'), 'export default {};\n');
    await expect(loadCommand('empty', pathToFileURL(`${folder}/`))).rejects.toThrow(
      'empty.ts does not export a command',
    );
  });
});

describe('the onebrain program', () => {
  const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));

  /** Runs the CLI, and answers the command files Node loaded: V8's coverage names every script. */
  function start(args: string[]) {
    const home = mkdtempSync(join(tmpdir(), 'onebrain-start-'));
    const coverage = join(home, 'coverage');
    mkdirSync(coverage);
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      input: JSON.stringify({ prompt: 'When does Acme renew?' }),
      env: {
        ...homeVars(home),
        PATH: '',
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ONEBRAIN_URL: 'http://127.0.0.1:9',
        NODE_V8_COVERAGE: coverage,
      },
    });
    const loaded = readdirSync(coverage).flatMap((file) =>
      (
        JSON.parse(readFileSync(join(coverage, file), 'utf8')) as { result: { url: string }[] }
      ).result.flatMap(({ url }) => /\/src\/commands\/([\w-]+)\.ts$/.exec(url)?.[1] ?? []),
    );
    return { ...result, loaded: loaded.sort() };
  }

  /** Runs the CLI with its stdout given, or null for one whose reader is gone before the first word. */
  const into = (stdout: number | 'ignore' | null, args: string[]) =>
    new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const options: SpawnOptions = {
        stdio: ['ignore', stdout ?? 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...homeVars(mkdtempSync(join(tmpdir(), 'onebrain-start-'))),
          ONEBRAIN_URL: 'http://127.0.0.1:9',
          ONEBRAIN_API_KEY: 'none',
          ONEBRAIN_WORKSPACE: 'kenso',
        },
      };
      const child = spawn(process.execPath, [cli, ...args], options);
      child.stdout?.destroy();
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', reject).on('close', (code) => resolve({ code, stderr }));
    });

  it('ends quietly when the reader of its output is gone', async () => {
    for (const args of [['help'], ['message', '--help']]) {
      expect(await into(null, args)).toEqual({ code: 0, stderr: '' });
    }
  });

  it('still says what went wrong, and with its exit code, when nobody reads its output', async () => {
    // It prints a heading for each before it says that the server cannot be reached.
    const { code, stderr } = await into(null, ['read', 'a.md', 'b.md']);
    expect(stderr).toContain('error: cannot reach the One Brain API');
    expect(stderr).not.toContain('EPIPE');
    expect(code).toBe(1);
  });

  it.runIf(existsSync('/dev/full'))('hides no other error of its output', async () => {
    const full = openSync('/dev/full', 'w');
    try {
      const { code, stderr } = await into(full, ['help']);
      expect(stderr).toContain('ENOSPC');
      expect(code).not.toBe(0);
    } finally {
      closeSync(full);
    }
  });

  // Each in a process of its own: loaded after another one, a circle of imports does not show.
  it('starts every command alone', async () => {
    const names = (await loadCommands()).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(['connect', 'disconnect', 'init', 'mcp']));
    const runs = await Promise.all(names.map((name) => into('ignore', [name, '--help'])));
    expect(runs.map((run, i) => [names[i], run])).toEqual(
      names.map((name) => [name, { code: 0, stderr: '' }]),
    );
  });

  it('loads no other command to run one', () => {
    for (const name of ['recall', 'context']) {
      const run = start([name, '--hook', 'claude-code']);
      expect(run).toMatchObject({ status: 0, stdout: '', stderr: '', loaded: [name] });
    }
  });

  it('lists every command for help and for no name, and answers an unknown name as before', async () => {
    const commands = await loadCommands();
    const all = commands.filter((command) => !command.hidden).map((command) => command.name);
    for (const args of [[], ['help'], ['--help']]) {
      const { status, stdout } = start(args);
      expect(status).toBe(0);
      for (const name of all) expect(stdout).toContain(`\n  ${name} `);
    }
    const unknown = start(['nope']);
    expect(unknown).toMatchObject({
      status: 2,
      stdout: '',
      stderr: 'error: unknown command nope\n',
    });
  });
});
