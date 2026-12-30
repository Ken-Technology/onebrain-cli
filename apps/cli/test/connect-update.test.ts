// DEV-32629: what a connected machine does by itself beside the sender: it updates its CLI, and
// brings in the memories connect had no time for.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import capture from '../src/commands/capture.ts';
import { installDir } from '../src/config.ts';
import { versionIn } from '../src/connect/install.ts';
import { besideSender, readUpkeep, saveUpkeep, upkeep } from '../src/connect/update.ts';
import { saveDevice } from '../src/device.ts';
import { type FakeCall, type FakeRoutes, fakeFetch, testIo } from './helpers.ts';

const started = vi.hoisted(() => vi.fn());
vi.mock('../src/commands/init.ts', async (original) => ({
  ...(await original<typeof import('../src/commands/init.ts')>()),
  senderOf: () => started,
}));

const windows = process.platform === 'win32';
const HOUR = 60 * 60 * 1000;
let home = '';
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'onebrain-update-')));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const packageOf = (folder: string) => join(folder, 'node_modules/@useonebrain/cli');
/** A version of the CLI as npm lays it out. */
function build(folder: string, version: string, code = 'process.exit(0)') {
  put(join(packageOf(folder), 'package.json'), JSON.stringify({ version }));
  put(join(packageOf(folder), 'dist/index.js'), code);
  return folder;
}
const beside = () => readdirSync(dirname(installDir(home)));

describe('what a connected machine does by itself', () => {
  let calls: FakeCall[] = [];
  let routes: FakeRoutes = {};
  const asked = () => calls.filter((call) => call.path === '/v1/device').length;
  const saved = () => calls.filter((call) => call.method === 'POST').length;
  const npmLog = () => join(home, 'npm.log');
  /** An npm that puts a version in the folder it runs in, as `npm install` does. */
  const fakeNpm = (code = 'process.exit(0)') => {
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    const file = join(bin, 'npm');
    const script = [
      `#!${process.execPath}`,
      "const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');",
      `appendFileSync(${JSON.stringify(npmLog())}, process.argv.slice(2).join(' ') + '\\n');`,
      "const version = process.argv.at(-1).split('@').at(-1);",
      "mkdirSync('node_modules/@useonebrain/cli/dist', { recursive: true });",
      "writeFileSync('node_modules/@useonebrain/cli/package.json', JSON.stringify({ version }));",
      `writeFileSync('node_modules/@useonebrain/cli/dist/index.js', ${JSON.stringify(code)});`,
    ];
    writeFileSync(file, script.join('\n'));
    chmodSync(file, 0o755);
    vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
  };
  const run = (now = Date.now()) => {
    const t = testIo({ home });
    return upkeep(t.io, now).then((updated) => ({ updated, said: t.stderr() }));
  };

  beforeEach(() => {
    calls = [];
    routes = {
      'GET /v1/device': () => ({ body: { workspace: 'kenso', cliVersion: '0.2.0' } }),
      'POST /v1/workspaces/kenso/memories': () => ({ status: 201, body: { id: 'm' } }),
    };
    vi.stubGlobal('fetch', fakeFetch(routes, calls));
    saveDevice(home, { url: 'https://brain.test', workspace: 'kenso', key: 'ob_k', agentId: 'a' });
    build(installDir(home), '0.1.0');
  });

  it('nothing before connect has finished, or without this machine’s own key', async () => {
    expect((await run()).updated).toBe(false);
    saveUpkeep(home, { update: true, pending: [] });
    const { io } = testIo({ home, env: { ONEBRAIN_API_KEY: 'ob_other' } });
    expect(await upkeep(io)).toBe(false);
    expect(calls).toEqual([]);
  });

  it.skipIf(windows)('installs the version the server wants, once a day', async () => {
    fakeNpm();
    saveUpkeep(home, { update: true, pending: [] });
    const now = Date.now();
    expect(await run(now)).toEqual({ updated: true, said: 'update: 0.2.0 is in place\n' });
    expect(versionIn(installDir(home))).toBe('0.2.0');
    expect(beside()).toEqual(['cli']);
    const log = readFileSync(npmLog(), 'utf8');
    expect(log).toMatch(/^install --ignore-scripts .* @useonebrain\/cli@0\.2\.0\n$/);

    expect((await run(now + 23 * HOUR)).updated).toBe(false);
    expect(asked()).toBe(1);
    expect((await run(now + 25 * HOUR)).updated).toBe(false); // it has that one by now
    expect(asked()).toBe(2);
    expect(readFileSync(npmLog(), 'utf8')).toBe(log);
  });

  it.skipIf(windows)('keeps the version in use when the new one does not start', async () => {
    fakeNpm('process.exit(1)');
    saveUpkeep(home, { update: true, pending: [] });
    const { updated, said } = await run();
    expect(updated).toBe(false);
    expect(said).toMatch(/^update: failed \(\w+\)\n$/);
    expect(versionIn(installDir(home))).toBe('0.1.0');
    expect(beside()).toEqual(['cli']);
  });

  it.skipIf(windows)(
    'goes on with the version in use when npm does not have the new one',
    async () => {
      const bin = join(home, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'npm'), `#!${process.execPath}\nprocess.exit(1);`, { mode: 0o755 });
      vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
      saveUpkeep(home, { update: true, pending: [] });
      const now = Date.now();
      // A line for capture.log, and nothing in the person's session.
      expect(await run(now)).toEqual({ updated: false, said: 'update: failed (npm_1)\n' });
      expect(versionIn(installDir(home))).toBe('0.1.0');
      expect(beside()).toEqual(['cli']);
      // Not again before a day has passed.
      expect(await run(now + 23 * HOUR)).toEqual({ updated: false, said: '' });
      expect(asked()).toBe(1);
    },
  );

  it.skipIf(windows)('gives npm no word of the server that is no version', async () => {
    fakeNpm();
    saveUpkeep(home, { update: true, pending: [] });
    routes['GET /v1/device'] = () => ({ body: { cliVersion: '9.0.0; touch x' } });
    expect((await run()).updated).toBe(false);
    expect([asked(), existsSync(npmLog())]).toEqual([1, false]);
  });

  it('asks for no version after --no-update', async () => {
    saveUpkeep(home, { update: false, pending: [] });
    await run();
    expect(asked()).toBe(0);
  });

  it('brings in the memories connect had no time for, every 10 minutes until they are in', async () => {
    put(join(home, '.codex/config.toml'), '[features]\nmemories = true\n');
    put(join(home, '.codex/memories/one.md'), 'The API listens on port 4000.\n');
    const now = Date.now();
    const at = new Date(now).toISOString();
    saveUpkeep(home, { update: false, pending: ['codex'], memoriesAt: at });
    await run(now + HOUR / 10);
    expect(saved()).toBe(0);

    routes['POST /v1/workspaces/kenso/memories'] = () => ({
      status: 403,
      body: { error: { code: 'forbidden', message: 'No' } },
    });
    await run(now + HOUR);
    expect(saved()).toBe(1);
    expect(readUpkeep(home)?.pending).toEqual(['codex']);

    routes['POST /v1/workspaces/kenso/memories'] = () => ({ status: 201, body: { id: 'm' } });
    const { said } = await run(now + 2 * HOUR);
    expect(said).toBe('memories: 1 from codex, 0 to come\n');
    expect(readUpkeep(home)?.pending).toEqual([]);
    expect(readFileSync(join(home, '.codex/config.toml'), 'utf8')).toContain('memories = false');
  });

  it('leaves the own memory on in a folder connect could not set up', async () => {
    for (const name of ['.codex', '.codex-b']) {
      put(join(home, name, 'config.toml'), '[features]\nmemories = true\n');
      put(join(home, name, 'memories/one.md'), `Kept in ${name}.\n`);
    }
    saveUpkeep(home, { update: false, pending: ['codex'], keepOn: [join(home, '.codex-b')] });
    await run();
    expect(saved()).toBe(2);
    const config = (name: string) => readFileSync(join(home, name, 'config.toml'), 'utf8');
    expect([config('.codex'), config('.codex-b')]).toEqual([
      '[features]\nmemories = false\n',
      '[features]\nmemories = true\n',
    ]);
  });

  it.skipIf(windows)(
    'runs beside capture --sync, and a sender of the new version goes on',
    async () => {
      fakeNpm();
      saveUpkeep(home, { update: true, pending: [] });
      const { io } = testIo({ home });
      // It would stay to wait for more of a session.
      expect(await capture.run(['--sync'], io)).toBe(1);
      expect(versionIn(installDir(home))).toBe('0.2.0');
      expect(started).toHaveBeenCalledOnce();
    },
  );

  it('is done by one process at a time', async () => {
    saveUpkeep(home, { update: true, pending: [] });
    let inside = 0;
    routes['GET /v1/device'] = async () => {
      inside += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { body: { cliVersion: '0.1.0' } };
    };
    await Promise.all([run(), run()]);
    expect(inside).toBe(1);
  });
});

describe('beside the sender', () => {
  it('ends it between two parts once another version is in place, for that one to go on', async () => {
    const { io } = testIo({ home });
    let done = (_updated: boolean) => {};
    const beside = besideSender(
      io,
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    await beside.sleep(1);
    done(true);
    await new Promise((resolve) => setTimeout(resolve, 1));
    await expect(beside.sleep(1)).rejects.toMatchObject({ code: 'updated' });
    expect(await beside.end()).toBe(true);
  });

  it('does nothing while the sender is at rest, and goes on after it', async () => {
    vi.useFakeTimers();
    let turns = 0;
    const beside = besideSender(testIo({ home }).io, async () => {
      turns++;
      return false;
    });
    const wait = async (atRest: boolean) => {
      const over = beside.sleep(60_000, atRest);
      await vi.advanceTimersByTimeAsync(60_000);
      await over;
    };
    await wait(false);
    const worked = turns;
    expect(worked).toBe(2);
    for (let i = 0; i < 5; i++) await wait(true);
    expect(turns).toBe(worked);
    await wait(false);
    expect(turns).toBe(worked + 2);
    await beside.end();
  });

  it('looks again each minute, and waits at the end for what is under way', async () => {
    vi.useFakeTimers();
    const { io } = testIo({ home });
    let turns = 0;
    const beside = besideSender(io, async () => {
      turns += 1;
      await new Promise((resolve) => setTimeout(resolve, 90_000));
      return false;
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(turns).toBe(1); // the first is still at it
    await vi.advanceTimersByTimeAsync(60_000);
    expect(turns).toBe(2);
    const end = beside.end();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await end).toBe(false);
    expect(turns).toBe(2);
  });
});
