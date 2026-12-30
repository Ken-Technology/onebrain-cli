import { type ChildProcess, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { Io } from '../../src/client.ts';
import server from '../../src/commands/server.ts';
import { main } from '../../src/main.ts';
import { restore } from '../../src/server/restore.ts';
import type { Named } from '../../src/server/servers.ts';
import { type Around, up } from '../../src/server/up.ts';
import { type Answer, CONTROL, FAKE, GB, WELL } from './fake-docker.ts';

// What the tests of `onebrain server restore` stand on: a home folder, a `docker` that keeps volumes
// and else only writes down how it was called, and backups with the recovery bundle that `server up`
// made. A test reads these names as they are at that moment, and changes the ones that `give` takes.

// Each restore starts some 40 processes, and a test runs up to ten: a busy machine needs its time.
vi.setConfig({ testTimeout: 120_000 });

export const NOW = Date.UTC(2026, 11, 25, 10, 15);
export const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour) / 1000;
export const copy = (day: number, line = 1, hour = 2) => ({
  label: `202612${day}-0${hour}0000F`,
  archive: { start: `0000000${line}0000000000000004` },
  timestamp: { start: at(day, hour) - 60, stop: at(day, hour) },
  type: 'full',
});
export const info = (more = {}) => ({
  out: JSON.stringify([
    {
      backup: [copy(23), copy(24), copy(25)],
      repo: [{ status: { code: 0, message: 'ok' } }],
      ...more,
    },
  ]),
});
/** What repo-ls prints: each piece of the stream with its checksum, and where each line begins. */
export const stream = (...pieces: string[]): Answer => ({
  out: [
    '17-1',
    ...pieces.map((piece) =>
      piece.length === 8
        ? `17-1/${piece}.history`
        : `17-1/${piece.slice(0, 16)}/${piece}-895e1abebddaf14a3dff5fe50b1129f35afc717d.zst`,
    ),
    '17-1/0000000100000000/000000010000000000000004.00000028.backup',
    'archive.info',
  ].join('\n'),
});
export const FIRST_LINE = ['000000010000000000000029', '00000001000000000000002A'];
export const LAST = Date.UTC(2026, 11, 25, 10, 14, 3);
export const reached = (piece: string): Answer => ({ out: `f|${LAST}|${piece}\n` });
const GOOD: [string, Answer][] = [
  ['pgbackrest .* info$', info()],
  ['repo-ls', stream(...FIRST_LINE)],
  ['pg_is_in_recovery', reached('00000002000000000000002A')],
];

export let home: string;
export let bin: string;
export let out: string;
export let err: string;
export let env: Record<string, string | undefined>;
let stdin: string | null | (() => Promise<string>);
export let around: Around;
export let from: string;
export let key: string;

/** What a test puts in the place of what `run` is given. */
export function give(other: {
  from?: string;
  key?: string;
  stdin?: string | (() => Promise<string>);
}): void {
  from = other.from ?? from;
  key = other.key ?? key;
  stdin = other.stdin ?? stdin;
}
export const answers = (...more: [string, Answer][]) =>
  writeFileSync(join(bin, 'answers.json'), JSON.stringify([...more, ...GOOD, ...WELL]));
const io = (): Io => ({
  stdout: (text) => {
    out += text;
  },
  stderr: (text) => {
    err += text;
  },
  readStdin: async () => (typeof stdin === 'function' ? stdin() : stdin),
  env,
  home,
  cwd: home,
  client: () => Promise.reject(new Error('the server command calls no API')),
});
export const command = (name: 'up' | 'restore' | 'link' | 'status' | 'down', ...args: string[]) => {
  out = '';
  err = '';
  const run = (all: string[], to: Io) =>
    name === 'up' || name === 'restore'
      ? (name === 'up' ? up : restore)(all.slice(1), to, around)
      : server.run(all, to);
  return main(['server', name, ...args], io(), [{ ...server, run }]);
};
export const run = (...args: string[]) =>
  command('restore', `--from=${from}`, `--recovery-key=${key}`, ...args);
export const dir = () => join(home, '.onebrain-server');
export const contents = (folder = dir()) =>
  Object.fromEntries(
    readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [name, readFileSync(join(folder, name), 'utf8')]),
  );
const ONE_OFFS = 'ps --all --quiet --filter label=com.docker.compose.oneoff=True';
/** Every call since the last look, without the part that names the server's files. */
export function calls(): string[] {
  const path = join(bin, 'calls.jsonl');
  if (!existsSync(path)) return [];
  const made = readFileSync(path, 'utf8').trim().split('\n');
  rmSync(path);
  const lines = made.map((line) => (JSON.parse(line) as { args: string[] }).args.join(' '));
  // Before each `down` one looks for what `compose run` left. A test that is about that finds `rm`.
  return lines
    .filter((line) => !line.startsWith(ONE_OFFS))
    .map((line) =>
      line
        .replace(/^compose --project-directory \S+ --file \S+ /, '')
        .replace(/ -e fetch.*/, ' -e ...')
        .replace(/^run .* -euc cd \S+\n[\s\S]* restore restored-\w+ /, 'restore a copy: ')
        .replace(/\{\n {2}"about"[\s\S]*/, '<bundle>')
        .replace(/ -c (select|begin)[\s\S]*/, ' -c $1'),
    );
}
const volumes = () => join(bin, 'volumes');
const list = (path: string) => (existsSync(path) ? readdirSync(path).sort() : []);
/** The volumes that the lock left (server/lock.ts), by name. */
export const locks = () => list(volumes()).filter((name) => name.startsWith('onebrain_run'));
/** What is in the volume of the data, or null when there is none. */
export const volume = () =>
  list(volumes()).includes('onebrain_pgdata') ? list(join(volumes(), 'onebrain_pgdata')) : null;
/** A file of that volume. */
export const inVolume = (...path: string[]) =>
  readFileSync(join(volumes(), 'onebrain_pgdata', ...path), 'utf8');
/** What the file there says of the server that runs here. */
export const named = () =>
  volume()?.includes('server.json') ? (JSON.parse(inVolume('server.json')) as Named) : null;
/** What restores put into a folder: the files of each server that they made. */
export const places = (folder = dir()) =>
  list(folder).filter((name) => name.startsWith('restored-'));
/** The folder with the files of the server that a restore made. */
export const restored = () => named()?.files ?? 'no restored server is named';
/** What ends everything of a restore that is not finished. */
export const HALT = 'compose --project-name onebrain-restore down --volumes --remove-orphans';
/**
 * Data of a server in the volume, as Postgres 17 leaves it when it stops. `next` is the piece of the stream
 * that it was about to begin, and 7 is the `id` of the database in the backups.
 */
export function holdData(
  name = 'pgdata',
  { line = 1, stopped = 'Fri Dec 25 10:12:13 2026', next = '', id = 7 } = {},
) {
  const data = join(volumes(), 'onebrain_pgdata', name);
  mkdirSync(data, { recursive: true });
  const label = join(volumes(), 'onebrain_pgdata.label');
  if (!existsSync(label)) writeFileSync(label, '\n');
  writeFileSync(join(data, 'PG_VERSION'), '17');
  writeFileSync(
    join(data, 'control'),
    `${next && `Database system identifier:           ${id}\nLatest checkpoint's REDO WAL file:    ${next}\n`}Latest checkpoint's TimeLineID:       ${line}\nTime of latest checkpoint:            ${stopped}\n`,
  );
}
/** A server in `folder`, whose data is here. It runs. */
export function holdServer(folder = dir()): [string, Answer][] {
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of Object.entries(made?.files ?? {})) {
    writeFileSync(join(folder, name), text);
  }
  holdData();
  return [['^ps --all --format', { out: `running ${folder}\n` }]];
}
const started = new Set<ChildProcess>();
// Whatever became of the test: one that failed did not come to the end of what it started.
afterEach(async () => {
  for (const child of started) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const ended = new Promise((done) => child.once('close', done));
    child.kill('SIGKILL');
    await ended;
  }
  started.clear();
});
/** A restore in a process of its own, at the moment that Docker is asked for `at` and hangs. */
export async function hangingRestore(
  at: string,
  held: [string, Answer][],
  ...args: string[]
): Promise<{
  process: ChildProcess;
  waitsFor: number;
  end: (signal: NodeJS.Signals) => Promise<string>;
}> {
  calls(); // what an earlier one asked is not this one's
  answers([at, { hangs: true, once: true }], ...held);
  const entry = fileURLToPath(new URL('./onebrain-server.ts', import.meta.url));
  const given = ['--from', from, '--recovery-key', key, '--replace', ...args];
  const child = spawn(process.execPath, [entry, 'restore', ...given], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.add(child);
  let said = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (part) => {
      said += part;
    });
  }
  const ended = new Promise((done) => child.once('close', done));
  const path = join(bin, 'calls.jsonl');
  const asked = () =>
    (existsSync(path) ? readFileSync(path, 'utf8') : '')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as { args: string[]; pid: number })
      .find(({ args }) => new RegExp(at).test(args.join(' ')));
  await vi.waitFor(() => expect(asked(), said).toBeTruthy(), { timeout: 60_000 });
  return {
    process: child,
    /** The `docker` that hangs. */
    waitsFor: asked()?.pid as number,
    end: async (signal) => {
      child.kill(signal);
      await ended;
      return said;
    },
  };
}
export const LOOK = ['--output=json info', '--recurse repo-ls archive/onebrain'].map(
  (what) =>
    `run --rm --no-deps --no-TTY --entrypoint pgbackrest postgres --stanza=onebrain ${what}`,
);
/** The bundle that the last command put beside the backups. */
export const sealed = () =>
  readFileSync(join(bin, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .flatMap((line) => (JSON.parse(line) as { args: string[] }).args)
    .findLast((arg) => arg.startsWith('{\n  "about"')) as string;

export let made: { bundle: string; files: Record<string, string>; key: string } | undefined;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'onebrain-restore-'));
  bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), FAKE);
  chmodSync(join(bin, 'docker'), 0o755);
  mkdirSync(join(bin, 'tools'));
  writeFileSync(join(bin, 'tools', 'pg_controldata'), CONTROL);
  chmodSync(join(bin, 'tools', 'pg_controldata'), 0o755);
  answers();
  stdin = null;
  env = { PATH: bin, HOME: home };
  let now = NOW;
  around = {
    ask: null,
    platform: 'linux',
    freeMemory: () => 5 * GB,
    freeDisk: () => 50 * GB,
    answers: async () => true,
    fetch: () => Promise.reject(new Error('no bucket here')),
    sleep: async (ms) => {
      now += ms * 100;
    },
    now: () => now,
  };
  if (process.platform === 'win32') return;
  // The old server, once for them all: a new recovery key takes seconds.
  if (!made) {
    writeFileSync(join(home, 'model.txt'), 'sk-of-the-model');
    const old = join(home, 'old');
    const flags = ['--dir', old, '--email', 'boss@acme.test', '--team', 'Acme Inc'];
    const more = ['--domain', 'brain.acme.test', '--model', 'melious', '--model-key', 'model.txt'];
    expect(await command('up', ...flags, ...more, '--recovery-key-file', 'k.pem'), err).toBe(0);
    made = {
      bundle: sealed(),
      files: contents(old),
      key: readFileSync(join(home, 'k.pem'), 'utf8'),
    };
    calls();
  }
  from = join(home, 'copied');
  mkdirSync(from);
  writeFileSync(join(from, 'onebrain-recovery.json'), made.bundle);
  key = join(home, 'recovery.pem');
  writeFileSync(key, made.key);
});
