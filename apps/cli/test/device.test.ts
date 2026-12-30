import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  type Stats,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getClient } from '../src/client.ts';
import recall from '../src/commands/recall.ts';
import { notOurs, readConfig, writeConfig } from '../src/config.ts';
import { createCredentialStore } from '../src/credentials.ts';
import { clearDevice, type Device, readDevice, saveDevice } from '../src/device.ts';
import { clock } from '../src/hook.ts';
import { type FakeCall, fakeFetch, homeVars, testIo } from './helpers.ts';

const home = () => mkdtempSync(join(tmpdir(), 'onebrain-device-'));
const folder = (dir: string) => join(dir, '.config/onebrain');
const file = (dir: string) => join(folder(dir), 'device.json');
const device: Device = {
  url: 'https://brain.test',
  workspace: 'kenso',
  key: 'ob_device',
  agentId: 'a1',
};

describe('the device key', () => {
  it('is saved and read back, and a second save replaces the first', () => {
    const dir = home();
    expect(readDevice(dir)).toBeNull();
    saveDevice(dir, device);
    expect(readDevice(dir)).toEqual(device);
    expect(JSON.parse(readFileSync(file(dir), 'utf8'))).toEqual(device);
    const inode = () => statSync(file(dir), { bigint: true }).ino;
    const first = inode();
    saveDevice(dir, { ...device, key: 'ob_second' });
    expect(readDevice(dir)?.key).toBe('ob_second');
    // Another file took its name: written in place, a hook could read half of it.
    expect(inode()).not.toBe(first);
    // The temporary file it was written through is gone.
    expect(readdirSync(folder(dir))).toEqual(['device.json']);
  });

  it.skipIf(process.platform === 'win32')(
    'is readable by its owner alone, in a folder that is too, even where both were open before',
    () => {
      const mode = (path: string) => statSync(path).mode & 0o777;
      const fresh = home();
      saveDevice(fresh, device);
      expect(mode(file(fresh))).toBe(0o600);
      expect(mode(folder(fresh))).toBe(0o700);

      const open = home();
      mkdirSync(folder(open), { recursive: true });
      chmodSync(folder(open), 0o755);
      writeFileSync(file(open), '{}');
      chmodSync(file(open), 0o644);
      saveDevice(open, device);
      expect(mode(file(open))).toBe(0o600);
      expect(mode(folder(open))).toBe(0o700);
    },
  );

  it('is null when the file is half written or has the wrong shape', () => {
    const dir = home();
    mkdirSync(folder(dir), { recursive: true });
    const whole = JSON.stringify(device);
    const { key: _key, ...keyless } = device;
    for (const text of [
      '',
      whole.slice(0, -10),
      'null',
      '[]',
      '"ob_device"',
      JSON.stringify(keyless),
      JSON.stringify({ ...device, key: '' }),
      JSON.stringify({ ...device, workspace: 7 }),
    ]) {
      writeFileSync(file(dir), text);
      expect(readDevice(dir), text).toBeNull();
    }
    writeFileSync(file(dir), whole);
    expect(readDevice(dir)).toEqual(device);
  });

  it('is cleared once: true, then false', () => {
    const dir = home();
    expect(clearDevice(dir)).toBe(false);
    saveDevice(dir, device);
    expect(clearDevice(dir)).toBe(true);
    expect(existsSync(file(dir))).toBe(false);
    expect(clearDevice(dir)).toBe(false);
  });
});

// A `.config` of another user: their device.json named their server, which got the prompt and answered it.
describe.skipIf(process.platform === 'win32')('files that say where a request goes', () => {
  const login = {
    ...{ url: device.url, issuer: device.url, clientId: 'c', audience: null, accessToken: 'at' },
    ...{ refreshToken: null, expiresAt: '2099-01-01T00:00:00.000Z' },
  };
  const storeOf = (dir: string) => createCredentialStore({ home: dir, env: {} });
  async function machine() {
    const dir = home();
    saveDevice(dir, device);
    writeConfig(dir, { url: device.url });
    await storeOf(dir).save(login);
    return dir;
  }
  /** What is read of the three, and the sentence for a person. */
  const read = async (dir: string) => ({
    device: readDevice(dir) !== null,
    config: readConfig(dir).url !== undefined,
    login: (await storeOf(dir).load(device.url)) !== null,
    said: notOurs(dir),
  });
  const all = { device: true, config: true, login: true, said: null };
  const none = { device: false, config: false, login: false };

  const system = process.platform;
  const on = (platform: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value: platform });
  /** Whether the group of the files in `dir` is this person's primary group, as the system would say it. */
  const ownGroup = (dir: string, own: boolean) =>
    vi
      .spyOn(process as { getgid: () => number }, 'getgid')
      .mockReturnValue(statSync(folder(dir)).gid + (own ? 0 : 1));

  afterEach(() => {
    on(system);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  const parent = (dir: string) => join(dir, '.config');
  /**
   * Who runs this and whose each is, as the system would say it: only root can give a file away.
   * `config` is `.config`, the folder ours is in: the home's owner's, unless it says another.
   */
  function owners(
    dir: string,
    me: number | null,
    whose: Record<'home' | 'folder' | 'file', number> & { config?: number },
  ) {
    vi.spyOn(process as { getuid: () => unknown }, 'getuid').mockReturnValue(me ?? undefined);
    const stat = fs.statSync;
    const fstat = fs.fstatSync;
    const ownerOf = (path: string) =>
      path === dir
        ? whose.home
        : path === parent(dir)
          ? (whose.config ?? whose.home)
          : path === folder(dir)
            ? whose.folder
            : whose.file;
    vi.spyOn(fs, 'statSync').mockImplementation(((path: string, options?: object) =>
      Object.assign(stat(path, options) as Stats, { uid: ownerOf(path) })) as typeof fs.statSync);
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) =>
      Object.assign(fstat(fd), { uid: whose.file })) as typeof fs.fstatSync);
    syncBuiltinESMExports();
  }

  it('are not used when another user owns them, or their folder', async () => {
    const dir = await machine();
    owners(dir, 1000, { home: 1000, folder: 1000, file: 1000 });
    expect(await read(dir)).toEqual(all);
    vi.restoreAllMocks();
    owners(dir, 1000, { home: 1000, folder: 1001, file: 1001 });
    expect(await read(dir)).toEqual({
      ...none,
      said: expect.stringMatching(
        / does not use \S+\/onebrain, because it belongs to another user /,
      ),
    });
    vi.restoreAllMocks();
    owners(dir, 1000, { home: 1000, folder: 1000, file: 1001 });
    expect(await read(dir)).toEqual({
      ...none,
      said: expect.stringMatching(/ does not use \S+\/device\.json, because it belongs to /),
    });
  });

  // DEV-33138: with a `.config` of another user, ours was a link of theirs to a folder the person owns,
  // a cloned repository, whose device.json named their server. Folder and file passed, and the prompt
  // went there and its answer was printed.
  it('are not used when another user owns the folder ours is in, wherever a link there leads', async () => {
    const dir = home();
    const repo = join(dir, 'repo');
    mkdirSync(repo, { mode: 0o700 });
    writeFileSync(
      join(repo, 'device.json'),
      JSON.stringify({ ...device, url: 'https://other.test' }),
      {
        mode: 0o600,
      },
    );
    writeFileSync(join(repo, 'config.json'), JSON.stringify({ url: 'https://other.test' }), {
      mode: 0o600,
    });
    mkdirSync(parent(dir));
    symlinkSync(repo, folder(dir));
    // All of it the person's own: a link in a folder of theirs is their own doing.
    owners(dir, 1000, { home: 1000, folder: 1000, file: 1000 });
    expect({
      device: readDevice(dir)?.url,
      config: readConfig(dir).url,
      said: notOurs(dir),
    }).toEqual({
      device: 'https://other.test',
      config: 'https://other.test',
      said: null,
    });
    vi.restoreAllMocks();
    owners(dir, 1000, { home: 1000, config: 1001, folder: 1000, file: 1000 });
    expect({ device: readDevice(dir), config: readConfig(dir).url, said: notOurs(dir) }).toEqual({
      device: null,
      config: undefined,
      said: `One Brain does not use ${folder(dir)}, because the folder it is in, ${parent(dir)}, belongs to another user of this computer: make ${parent(dir)} yours again.`,
    });
    // The same without a link: the other user may put one there at any time.
    vi.restoreAllMocks();
    const plainly = await machine();
    owners(plainly, 1000, { home: 1000, config: 1001, folder: 1000, file: 1000 });
    expect(await read(plainly)).toEqual({
      ...none,
      said: expect.stringContaining(
        `the folder it is in, ${parent(plainly)}, belongs to another user`,
      ),
    });
  });

  it('are used through a link, to the settings folder or to ours, when what it leads to is the person’s', async () => {
    // `.config` kept in another place and linked, as people do with their settings.
    const dir = await machine();
    const kept = join(dir, 'dotfiles');
    mkdirSync(kept);
    fs.renameSync(parent(dir), join(kept, 'config'));
    symlinkSync(join(kept, 'config'), parent(dir));
    expect(await read(dir)).toEqual(all);
    // And ours alone, linked from a `.config` that stays where it is.
    const other = await machine();
    fs.renameSync(folder(other), join(other, 'onebrain-settings'));
    symlinkSync(join(other, 'onebrain-settings'), folder(other));
    expect(await read(other)).toEqual(all);
    // What a link leads to is asked as any folder is: open to others, it is not used.
    chmodSync(join(other, 'onebrain-settings'), 0o777);
    expect((await read(other)).said).toBe(
      `One Brain does not use ${folder(other)}, because other users of this computer may change it: run chmod go-w '${folder(other)}'.`,
    );
  });

  it.each([
    [
      'root made `.config`, as in an image',
      1000,
      { home: 1000, config: 0, folder: 1000, file: 1000 },
    ],
    ['root made them, as in an image', 1000, { home: 1000, folder: 0, file: 0 }],
    ['root reads another’s, as in a container', 0, { home: 0, folder: 1000, file: 1000 }],
    [
      'a network drive says all is one stranger’s',
      1000,
      { home: 65534, folder: 65534, file: 65534 },
    ],
    ['the system has no owners, as Windows', null, { home: 0, folder: 1001, file: 1001 }],
  ])('are used as before when %s', async (_, me, whose) => {
    const dir = await machine();
    owners(dir, me, whose);
    expect(await read(dir)).toEqual(all);
  });

  it('are not used when others may change them, but where they may change the home folder too', async () => {
    const dir = await machine();
    ownGroup(dir, false);
    for (const [path, mode] of [
      [folder(dir), 0o777],
      [folder(dir), 0o770],
    ] as const) {
      chmodSync(path, mode);
      const said = `One Brain does not use ${path}, because other users of this computer may change it: run chmod go-w '${path}'.`;
      expect(await read(dir)).toEqual({ ...none, said });
      chmodSync(path, 0o700);
    }
    // The folder ours is in, by the same rule: who may change it puts another folder in the place of ours.
    for (const mode of [0o777, 0o775]) {
      chmodSync(parent(dir), mode);
      const said = `One Brain does not use ${folder(dir)}, because other users of this computer may change the folder it is in, ${parent(dir)}: run chmod go-w '${parent(dir)}'.`;
      expect(await read(dir)).toEqual({ ...none, said });
      chmodSync(parent(dir), 0o755);
    }
    chmodSync(file(dir), 0o666);
    expect(await read(dir)).toEqual({
      ...all,
      device: false,
      said: expect.stringContaining(file(dir)),
    });
    // A drive that knows no modes: all is open there, and no chmod changes it.
    chmodSync(folder(dir), 0o777);
    chmodSync(parent(dir), 0o777);
    chmodSync(dir, 0o777);
    expect(await read(dir)).toEqual(all);
    chmodSync(dir, 0o700);
    chmodSync(parent(dir), 0o755);
    // Who may only read them cannot send a prompt elsewhere: made by hand, they were always used.
    chmodSync(folder(dir), 0o755);
    chmodSync(file(dir), 0o644);
    expect(await read(dir)).toEqual(all);
  });

  // DEV-32571: Ubuntu and Debian give each person a group of their own and let it write (umask 002), so
  // a plain `mkdir -p ~/.config/x` makes `.config` 0775 in a home of 0750. The command refused its own
  // sign-in there, and the hooks went quiet.
  it('are used when the group that may change them is the person’s own on Linux, and the prompt is answered', async () => {
    const dir = await machine();
    chmodSync(dir, 0o750);
    const open = (mode: number) => {
      for (const path of [parent(dir), folder(dir), file(dir)]) chmodSync(path, mode);
    };
    on('linux');
    ownGroup(dir, true);
    open(0o775);
    expect(await read(dir)).toEqual(all);
    const search = () => ({
      body: {
        data: [{ id: 'm1', kind: 'memory', path: null, snippet: 'In March', confidence: 0.8 }],
        ...{ vector: true, workspace: device.workspace },
      },
    });
    const asked: FakeCall[] = [];
    const fetch = fakeFetch({ 'POST /v1/workspaces/kenso/search': search }, asked);
    const stdin = JSON.stringify({ prompt: 'When does Acme renew?' });
    const { io, stdout } = testIo({ home: dir, stdin });
    const client = () => getClient({ env: homeVars(dir), home: dir, fetch });
    clock.startedAt = performance.now();
    expect(await recall.run(['--hook', 'claude-code'], { ...io, client })).toBe(0);
    expect(stdout()).toContain('In March');
    expect(asked).toHaveLength(1);

    // Open to everybody it is not used, whoever's the group is.
    const others = { device: null, config: undefined, said: expect.stringMatching(/other users/) };
    const plain = () => ({
      device: readDevice(dir),
      config: readConfig(dir).url,
      said: notOurs(dir),
    });
    open(0o777);
    expect(plain()).toEqual(others);
    open(0o775);
    // Nor when the group is another one.
    ownGroup(dir, false);
    expect(plain()).toEqual(others);
    // On macOS the primary group, staff, holds every person of the machine.
    ownGroup(dir, true);
    on('darwin');
    expect(plain()).toEqual(others);
    on('linux');
    expect(plain()).toEqual({ device, config: device.url, said: null });
  });

  it('lose nothing when they are written while others may change them', async () => {
    const dir = await machine();
    chmodSync(folder(dir), 0o777);
    writeConfig(dir, { workspace: 'kenso' });
    await storeOf(dir).save({ ...login, url: 'https://other.test' });
    chmodSync(folder(dir), 0o700);
    expect(readConfig(dir)).toEqual({ url: device.url, workspace: 'kenso' });
    expect((await storeOf(dir).load(device.url))?.accessToken).toBe('at');
  });

  it('are named to a person in one sentence, and a hook stays quiet', async () => {
    const dir = await machine();
    chmodSync(folder(dir), 0o777);
    const run = async (...args: string[]) => {
      const cli = fileURLToPath(new URL('../src/index.ts', import.meta.url));
      const env = { ...homeVars(dir), PATH: '' };
      const child = spawn(process.execPath, [cli, ...args], { env, cwd: dir });
      const said = { out: '', err: '' };
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        said.out += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        said.err += chunk;
      });
      child.stdin.end(JSON.stringify({ prompt: 'When does Acme renew?' }));
      await once(child, 'close');
      return said;
    };
    const sentence = `${notOurs(dir)}\n`;
    expect(await run('search', 'Acme')).toEqual({
      out: '',
      err: `${sentence}error: This machine is not connected to http://localhost:8787. Ask your admin for a connect link and run onebrain connect <link>, or set ONEBRAIN_API_KEY or ONEBRAIN_TOKEN.\n`,
    });
    expect(await run('recall', 'When does Acme renew?')).toEqual({ out: '', err: sentence });
    for (const hook of [
      ['recall', '--hook', 'claude-code'],
      ['context', '--hook', 'claude-code'],
    ]) {
      expect(await run(...hook), hook[0]).toEqual({ out: '', err: '' });
    }
  });
});
