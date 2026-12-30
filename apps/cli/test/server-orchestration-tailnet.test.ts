import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLDS } from '../src/server/orchestration.ts';
import { program } from '../src/server/program.ts';
import { FAKE } from './support/fake-docker.ts';
import { hostCalls, onHost, PYTHON } from './support/fake-host.ts';
import { BOX, leads, NAMED, noted, onNet } from './support/fake-tailscale.ts';
import {
  answers,
  around,
  bin,
  calls,
  command,
  dir,
  env,
  err,
  from,
  give,
  HALT,
  holdData,
  holdServer,
  home,
  out,
  restored,
  run,
  sealed,
} from './support/restore-bench.ts';

// What the tailnet has of `onebrain server up --with orchestration`: when its addresses go on and come
// off, and where each failure leaves them. The rest of that part is in server-orchestration.test.ts.

// One recovery key for them all: a new one takes seconds.
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  let made: unknown;
  const make = crypto.generateKeyPairSync as (...args: unknown[]) => unknown;
  const generateKeyPairSync = (...args: unknown[]) => {
    made ??= make(...args);
    return made;
  };
  return { ...crypto, generateKeyPairSync };
});

// How long each program of this machine may take, by its name.
const limits = vi.hoisted(() => new Map<string, number | undefined>());
vi.mock('../src/server/program.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/server/program.ts')>();
  const watched: typeof real.program = (file, env, limit) => {
    limits.set(file, limit);
    return real.program(file, env, limit);
  };
  return { ...real, program: watched };
});

const ME = ['--email', 'Boss@acme.test', '--team', 'Acme Inc'];
const WITH = [...ME, '--domain', BOX, '--with', 'orchestration'];
const APP = 'onebrain-orchestration.service';
const SOCKET = 'onebrain-orchestration.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const TIMER = 'onebrain-orchestration-collect.timer';
const COPY = 'onebrain-orchestration-copy.service';
/** What starts with the machine, as systemd is told of it. */
const ALL = `${TIMER} onebrain-orchestration-copy.timer onebrain-orchestration-share.socket onebrain-orchestration-share.service ${SOCKET} ${APP}`;
const part = (...path: string[]) => join(home, '.onebrain-orchestration', ...path);
const unit = (name = APP) => join(home, '.config/systemd/user', name);
const text = (path: string) => readFileSync(path, 'utf8');
const settings = () => JSON.parse(text(join(dir(), 'settings.json')));
const VERSION = JSON.parse(text(join(import.meta.dirname, '../package.json'))).version;
const PART = 'http://127.0.0.1:8766';
const SERVER = { 443: 'http://127.0.0.1:8787' };
/** Where the tailnet leads with the server and the part on it. */
const BOTH = { ...SERVER, 8446: PART, 8448: PART };
const to = (port: number) => `tailscale serve --bg --https=${port} ${PART}`;
const off = (port: number) => `tailscale serve --https=${port} --set-path=/ off`;
const isOff = (port: number) => `\nhttps://${BOX}:${port} is not on your tailnet until then.`;
const isOn = (port: number) =>
  `\nhttps://${BOX}:${port} leads to the orchestration part on your tailnet.`;
/** What systemd says of the app, whose port it goes on having. */
const FAILS: [string, { out: string; code: number }] = [
  `systemctl --user is-active ${APP}`,
  { out: 'activating\n', code: 3 },
];
/** The unit runs, and the kernel says that its port is not its own. */
const NOT_ITS_PORT: [string, { code: number }] = [`python3 -c ${HOLDS}`, { code: 1 }];
const MIGRATE = 'run --rm --no-deps --no-TTY migrate';
const NO_MIGRATION: [string, { code: number; err: string }] = [
  'migrate$',
  { code: 1, err: 'the migration did not run' },
];
const RESTART = `systemctl --user restart ${APP}`;
const STARTS = 'up --detach --no-deps --remove-orphans --force-recreate api worker';
const CADDY_STARTS = 'up --detach --no-deps --remove-orphans backup caddy';
/** What starts the server that ran before, when a change to it goes back. */
const BACK = 'up --detach --no-deps postgres api worker backup caddy';
const TAKING = 'this step failed: Taking the orchestration part off this machine\n';
const STOPS = [`systemctl --user disable --now ${ALL}`, `systemctl --user stop ${COLLECT} ${COPY}`];
const STOPPED = 'The orchestration part is stopped, and does not start with this machine any more.';
const UP = 'npx @useonebrain/cli server up';
/**
 * What `down` says of the agents' command when it stops the part: systemd lets go of the port that
 * the command sends to (server-orchestration-pages.test.ts).
 */
const NO_COMMAND =
  'Your agents have no command share-comments and no guide to it from this part now: systemd lets go of port 8765 of this machine as the part stops, and what agents write with the command would go to whatever program takes that port. What an earlier run gave them is taken away. The run that starts the part again gives them back.\n';
const DOWN = 'npx @useonebrain/cli server down';
/** What a command says last of the part's addresses when nothing of it has their port. */
const ADRIFT = `https://${BOX}:8446 and https://${BOX}:8448, of the orchestration part, are still on your tailnet, and nothing of it answers there now: they lead to a port of this machine that any program here can take. This takes them off: ${DOWN} (and this brings the part back: ${UP})`;
/** And of the server's own, when Docker does not say that Caddy has its port. */
const SERVER_ADRIFT = `https://${BOX} is still on your tailnet, and nothing of One Brain answers there now: it leads to port 8787 of this machine, which any program here can take. This takes it off: ${DOWN} (and this brings the server back: ${UP})`;
/** Docker stopped the server, and not `down`: Caddy has no port of this machine. */
const NO_CADDY: [string, { code: number; err: string }] = [
  ' port caddy 80$',
  { code: 1, err: 'no container found for service "caddy"' },
];
/** What systemd says of each unit of a part that does not run. */
const IDLE: [string, { out: string; code: number }] = [
  'systemctl --user is-active',
  { out: 'inactive\n', code: 3 },
];
/** A tailnet that remembers what it is told, among the calls of the other programs. */
const net = (answers = {}) => onNet(bin, answers, { keeps: true, among: true });
/** Throws unless all of these calls were made, each after the one before it. */
const inOrder = (made: string[], ...wanted: string[]) => {
  const places = wanted.map((call) => made.indexOf(call));
  for (const [n, call] of wanted.entries()) expect(places[n], call).toBeGreaterThan(-1);
  expect(places, wanted.join('\n')).toEqual([...places].sort((a, b) => a - b));
};
/** What of these calls told Tailscale something about the part. */
const told = (made: string[]) => made.filter((call) => /^tailscale serve .*--https=844/.test(call));
/** What a server's folder says that Tailscale was told, or null when it says nothing. */
const wrote = (folder = dir()) =>
  existsSync(join(folder, 'tailnet.json')) ? JSON.parse(text(join(folder, 'tailnet.json'))) : null;
const its = (port: number, domain = BOX) => ({ domain, port, to: PART });
const ITS = [its(8446), its(8448)];
const SERVERS = { domain: BOX, port: 443, to: SERVER[443] };
const UNSURE = (port: number) =>
  new RegExp(
    `Port ${port} of box\\..* leads to http://127\\.0\\.0\\.1:8766 on your tailnet, and nothing says that this server put it there: it is left as it is\\.`,
  );
/**
 * `up` in a process of its own, killed at the moment that it asks Tailscale or Docker for `at`. The
 * fakes do what they are asked first: the change is made, and the run never hears of it.
 */
const killedAt = async (at: string, ...args: string[]) => {
  const hangs = { hangs: true };
  const host = at.startsWith('systemctl ');
  if (at.startsWith('tailscale ')) net({ [at.slice(10)]: hangs });
  else if (host) onHost(bin, [at, hangs]);
  else answers([at, hangs], ['^create ', { out: 'made-id\n' }]);
  calls();
  // The stand-in of Tailscale or of systemd says when it hangs: by then it has done what it was asked.
  const hung = join(bin, host ? 'host.hangs' : 'tailscale.hangs');
  rmSync(hung, { force: true });
  const entry = fileURLToPath(new URL('./support/onebrain-up.ts', import.meta.url));
  const cut = spawn(process.execPath, [entry, ...args], { env, detached: true, stdio: 'ignore' });
  const ended = new Promise((done) => cut.once('exit', done));
  const lines = (path: string) => (existsSync(path) ? text(path) : '').split('\n').slice(0, -1);
  const asked = () =>
    host
      ? lines(hung).some((line) => line.startsWith(at))
      : at.startsWith('tailscale ')
        ? lines(hung).includes(at.slice(10))
        : lines(join(bin, 'calls.jsonl'))
            .map((line) => (JSON.parse(line) as { args: string[] }).args.join(' '))
            .some((call) => new RegExp(at).test(call));
  await vi.waitFor(() => expect(asked(), at).toBe(true), { timeout: 300_000, interval: 100 });
  process.kill(-(cut.pid as number), 'SIGKILL');
  await ended;
  net();
  onHost(bin);
  answers(['^create ', { out: 'made-id\n' }]);
  calls();
};

describe.skipIf(process.platform === 'win32')('the orchestration part on the tailnet', () => {
  beforeEach(() => {
    onHost(bin);
    answers(['^create ', { out: 'made-id\n' }]);
  });

  it('is told to Tailscale last: only once it has its port itself and answers there', async () => {
    net();
    // Its unit runs, and another program of this machine has the port and answers.
    onHost(bin, NOT_ITS_PORT);
    expect(await command('up', ...WITH)).toBe(1);
    expect(err).toContain('this step failed: Starting the orchestration part');
    expect(err).toContain('Another program answers at port 8766 of this machine.');
    expect(err).toContain(`${isOff(8446)}${isOff(8448)}`);
    expect(leads(bin)).toEqual(SERVER);
    onHost(bin);
    calls();
    expect(await command('up'), err).toBe(0);
    const first = calls();
    inOrder(first, RESTART, to(8446), to(8448));
    expect(told(first)).toEqual([to(8446), to(8448)]);
    expect(leads(bin)).toEqual(BOTH);
    // Again. Its port is nobody's while it starts, so its addresses are off before anything changes.
    expect(await command('up'), err).toBe(0);
    const again = calls();
    inOrder(again, off(8446), off(8448), 'systemctl --user daemon-reload', RESTART, to(8446));
    expect(told(again)).toEqual([off(8446), off(8448), to(8446), to(8448)]);
    expect(leads(bin)).toEqual(BOTH);
    // Tailscale takes one address and not the other: the run says which of the two is there.
    net({ [to(8448).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('up')).toBe(1);
    expect(err).toContain('serve config denied');
    expect(err).toContain(`${isOn(8446)}${isOff(8448)}`);
    expect(leads(bin)).toEqual({ ...SERVER, 8446: PART });
  });

  it('goes back on the tailnet with the one that ran before, and only once that one answers', async () => {
    net();
    const well = around.answers;
    expect(await command('up', ...WITH), err).toBe(0);
    const before = text(unit());
    around.answers = async (url) => !url.endsWith(':8766/') || text(unit()) === before;
    calls();
    expect(await command('up')).toBe(1);
    expect(err).toContain('The one that ran before is started again.');
    expect(err).toContain(`${isOn(8446)}${isOn(8448)}`);
    const back = calls();
    expect(told(back)).toEqual([off(8446), off(8448), to(8446), to(8448)]);
    expect(back.indexOf(to(8446))).toBeGreaterThan(back.lastIndexOf(RESTART));
    expect(leads(bin)).toEqual(BOTH);
    // Neither of the two answers.
    around.answers = async (url) => !url.endsWith(':8766/');
    expect(await command('up')).toBe(1);
    expect(err).toContain('The one that ran before does not answer either.');
    expect(err).toContain(`${isOff(8446)}${isOff(8448)}`);
    expect(leads(bin)).toEqual(SERVER);
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
  });

  it('takes off what leads to a port it lost, before the server changes and also when that fails', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    calls();
    // It runs well: a failed update of the server leaves it where it is.
    answers(NO_MIGRATION);
    expect(await command('up')).toBe(1);
    expect(err).toContain('is back, with the settings it had.');
    expect(err).toContain(`${isOn(8446)}${isOn(8448)}`);
    expect(told(calls())).toEqual([]);
    expect(leads(bin)).toEqual(BOTH);
    onHost(bin, ['systemctl --user is-active', { out: 'failed\n', code: 3 }]);
    expect(await command('up')).toBe(1);
    expect(err).toContain(
      `\nhttps://${BOX}:8446 is not on your tailnet. This puts it back: npx @useonebrain/cli server up`,
    );
    inOrder(calls(), off(8446), off(8448), MIGRATE);
    expect(leads(bin)).toEqual(SERVER);
  });

  it('leaves the tailnet before it stops, and runs on when Tailscale refuses that', async () => {
    net({ [off(8446).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('up', ...WITH), err).toBe(0);
    hostCalls(bin);
    calls();
    expect(await command('down')).toBe(1);
    expect(out).toContain('One Brain is stopped.');
    expect(err).toContain('The orchestration part was not stopped: ');
    expect(err).toContain('serve config denied');
    expect(err).toContain(`\nhttps://${BOX}:8446 leads to the orchestration part on your tailnet.`);
    expect(err).toContain('run this again: npx @useonebrain/cli server down');
    expect(calls()).toContain('down');
    expect(hostCalls(bin)).toEqual([]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Taking the orchestration part off this machine');
    expect(hostCalls(bin)).toEqual([]);
    expect(existsSync(unit())).toBe(true);
    net();
    calls();
    expect(await command('down'), err).toBe(0);
    expect(out).toContain('The orchestration part is stopped too, and off your tailnet.');
    inOrder(calls(), off(8446), off(8448), ...STOPS, 'down');
    expect(leads(bin)).toEqual({});
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
    // The server may take its port in the same run: it is off and stopped before anything of the
    // server changes for good, and before Caddy starts.
    calls();
    expect(await command('up', '--without', 'orchestration', '--port', '8766'), err).toBe(0);
    inOrder(calls(), off(8446), off(8448), ...STOPS, MIGRATE, STARTS);
    expect(leads(bin)).toEqual({ 443: PART });
  });

  const PUBLIC = [...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'];
  const ON = { 8446: PART, 8448: PART };
  const refuses = { code: 1, err: 'serve config denied\n' };
  const noBus = { code: 1, err: 'Failed to connect to bus\n' };
  it.each<[string, () => void, RegExp, Record<number, string>]>([
    [
      'Tailscale does not say what it serves',
      () => net({ 'serve status --json': { code: 1, err: 'failed to connect\n' } }),
      /Tailscale does not say what it serves\. Is it running\?\nfailed to connect/,
      ON,
    ],
    [
      'Tailscale does not say the name of this machine',
      () => net({ 'status --json': { out: '{}' } }),
      /Tailscale does not say which name this machine has on your tailnet/,
      ON,
    ],
    [
      'Tailscale keeps its first address',
      () => net({ [off(8446).slice(10)]: refuses }),
      /Tailscale did not take https:\/\/box\..*:8446 off your tailnet.*\nserve config denied/,
      ON,
    ],
    [
      'Tailscale keeps its second address',
      () => net({ [off(8448).slice(10)]: refuses }),
      /Tailscale did not take https:\/\/box\..*:8448 off your tailnet.*\nserve config denied/,
      { 8448: PART },
    ],
    [
      'systemd does not stop it',
      () => onHost(bin, ['systemctl --user disable', noBus]),
      /Failed to connect to bus/,
      {},
    ],
    [
      'systemd does not stop what reads for it',
      () => onHost(bin, [`systemctl --user stop ${COLLECT}`, noBus]),
      /Failed to connect to bus/,
      {},
    ],
  ])(
    'starts One Brain all the same when it cannot be taken off this machine: %s',
    async (_, breaks, says, left) => {
      net();
      expect(await command('up', ...PUBLIC), err).toBe(0);
      expect(leads(bin)).toEqual(ON);
      breaks();
      calls();
      expect(await command('up', '--without', 'orchestration')).toBe(1);
      // The server is brought to its end: migrated, started, with Caddy and its backups.
      inOrder(calls(), MIGRATE, STARTS, CADDY_STARTS);
      expect(out).toContain(`One Brain ${VERSION} runs at https://brain.acme.test.`);
      expect(err).toContain(TAKING);
      expect(err).toMatch(says);
      expect(err).toContain(
        'One Brain itself is up at https://brain.acme.test. Once that is mended, this takes the orchestration part off this machine: npx @useonebrain/cli server up --without orchestration\n',
      );
      // What is left of it, and that the next run still knows what to take off.
      expect(leads(bin)).toEqual(left);
      for (const port of [8446, 8448]) {
        // Where each address stands, unless Tailscale does not say.
        if (says.source.includes('what it serves')) expect(err).not.toContain(`:${port} `);
        else {
          expect(err).toContain(
            port in left
              ? `\nhttps://${BOX}:${port} leads to the orchestration part on your tailnet.`
              : `\nhttps://${BOX}:${port} is not on your tailnet.`,
          );
        }
      }
      expect(settings().orchestration).toMatchObject({ owner: 'boss@acme.test' });
      net();
      onHost(bin);
      expect(await command('up', '--without', 'orchestration'), err).toBe(0);
      expect(leads(bin)).toEqual({});
      expect(existsSync(unit())).toBe(false);
      expect(settings().orchestration).toBeUndefined();
      expect(wrote()).toBeNull();
    },
    600_000,
  );

  it('starts a One Brain that was stopped though it cannot be taken off, and says each thing that failed', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    expect(await command('down'), err).toBe(0);
    onHost(bin, ['systemctl --user disable', noBus]);
    calls();
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    inOrder(
      calls(),
      MIGRATE,
      STARTS,
      CADDY_STARTS,
      'tailscale serve --bg --https=443 http://127.0.0.1:8787',
    );
    expect(out).toContain(`One Brain ${VERSION} runs at https://${BOX}.`);
    expect(err).toContain(`${TAKING}Failed to connect to bus`);
    expect(err).toContain(`One Brain itself is up at https://${BOX}.`);
    expect(leads(bin)).toEqual(SERVER);
    expect(existsSync(unit())).toBe(true);
    expect(settings().orchestration).toMatchObject({ owner: 'boss@acme.test' });
    // A step of the server that fails after it: the run says that one, and this one too.
    answers(['--force-recreate', { code: 1, err: 'no space left on device' }]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Starting One Brain\n');
    expect(err).toContain('no space left on device');
    expect(err).toContain(`\n\nAnd before it, ${TAKING}Failed to connect to bus`);
    onHost(bin);
    answers();
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(existsSync(unit())).toBe(false);
    expect(leads(bin)).toEqual(SERVER);
  }, 600_000);

  it('has the server back that ran when it stays and the server was to take its port', async () => {
    const taken = ['up', '--without', 'orchestration', '--port', '8766'] as const;
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    const before = settings();
    // Tailscale keeps one of its addresses, which leads to that port.
    net({ [off(8446).slice(10)]: refuses });
    calls();
    expect(await command(...taken)).toBe(1);
    expect(err).toContain(`${TAKING}Tailscale did not take https://${BOX}:8446 off your tailnet`);
    expect(err).toMatch(/Version .* is back, with the settings it had\./);
    expect(err).toContain(`\nhttps://${BOX} leads to it on your tailnet.`);
    expect(err).toContain(`${isOn(8446)}${isOn(8448)}`);
    const refused = calls();
    expect(refused).not.toContain(MIGRATE);
    expect(refused).not.toContain(STARTS);
    expect(refused).toContain(BACK);
    expect(settings()).toEqual(before);
    expect(leads(bin)).toEqual(BOTH);
    // The same for a server that was stopped: the one that ran is started, at the port it had.
    net();
    expect(await command('down'), err).toBe(0);
    onHost(bin, ['systemctl --user disable', noBus]);
    calls();
    expect(await command(...taken)).toBe(1);
    expect(err).toContain(`${TAKING}Failed to connect to bus`);
    expect(err).toMatch(/Version .* is back, with the settings it had\./);
    const stopped = calls();
    expect(stopped).not.toContain(MIGRATE);
    inOrder(stopped, BACK, 'tailscale serve --bg --https=443 http://127.0.0.1:8787');
    expect(settings()).toEqual(before);
    expect(leads(bin)).toEqual(SERVER);
    onHost(bin);
    expect(await command(...taken), err).toBe(0);
    expect(leads(bin)).toEqual({ 443: PART });
    expect(settings()).toMatchObject({ port: 8766 });
    expect(settings().orchestration).toBeUndefined();
  }, 600_000);

  it.each([
    ['with one address off', `tailscale ${off(8446).slice(10)}`, { 8448: PART }],
    ['with both off, as systemd stops it', 'systemctl --user disable --now', {}],
    ['with its units gone', 'systemctl --user daemon-reload', {}],
  ])(
    'is taken off by the same command after one that was cut off %s',
    async (_, at, left) => {
      net();
      expect(await command('up', ...PUBLIC), err).toBe(0);
      await killedAt(at, '--without', 'orchestration');
      expect(leads(bin)).toEqual(left);
      expect(settings().orchestration).toMatchObject({ owner: 'boss@acme.test' });
      expect(await command('up', '--without', 'orchestration'), err).toBe(0);
      inOrder(calls(), MIGRATE, STARTS, CADDY_STARTS);
      expect(leads(bin)).toEqual({});
      expect(existsSync(unit())).toBe(false);
      expect(settings().orchestration).toBeUndefined();
      expect(wrote()).toBeNull();
    },
    600_000,
  );

  it('never takes the address of another program', async () => {
    net();
    expect(await command('up', ...WITH, '--recovery-key-file', 'mine.pem'), err).toBe(0);
    const theirs = { ...SERVER, 8446: 'http://127.0.0.1:3000' };
    leads(bin, { ...theirs, 8448: PART });
    calls();
    expect(await command('up')).toBe(1);
    expect(err).toMatch(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:3000 already/);
    expect(told(calls())).toEqual([]);
    // Nor when it is taken off this machine: of the two addresses only its own goes.
    onHost(bin, ['systemctl --user is-active', { out: 'failed\n', code: 3 }]);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(told(calls())).toEqual([off(8448)]);
    expect(leads(bin)).toEqual(theirs);
    // A server that was restored on another machine of the same name: its settings know of the part,
    // which never ran here, so what leads to that port is not its own. Nothing here wrote it down.
    onHost(bin);
    leads(bin, {});
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
    give({ key: join(home, 'mine.pem') });
    rmSync(join(home, '.config'), { recursive: true });
    rmSync(part(), { recursive: true });
    rmSync(join(dir(), 'tailnet.json'));
    leads(bin, { 8446: PART });
    calls();
    expect(await run('--replace'), err).toBe(0);
    expect(await command('up')).toBe(1);
    expect(err).toMatch(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:8766 already/);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(told(calls())).toEqual([]);
    expect(leads(bin)[8446]).toBe(PART);
  });

  it('leaves the tailnet and stops before a restore stops the server beside it', async () => {
    const stop = 'compose --project-name onebrain down --remove-orphans';
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    const held: [string, { out: string }][] = [
      ['^ps --all --format', { out: `running ${dir()}\n` }],
    ];
    holdData();
    // Tailscale refuses: nothing stops.
    net({ [off(8446).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    answers(...held);
    hostCalls(bin);
    calls();
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('serve config denied');
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(err).toContain(`\nhttps://${BOX}:8446 leads to the orchestration part on your tailnet.`);
    expect(calls()).not.toContain(stop);
    expect(hostCalls(bin)).toEqual([]);
    expect(leads(bin)).toEqual(BOTH);
    // A restore that fails later, after which the server that was here runs again.
    net();
    answers(NO_MIGRATION, ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain(
      `https://${BOX}:8446 is not on your tailnet. npx @useonebrain/cli server up puts it back.`,
    );
    // The server that was here runs again, and the part that this run stopped does not: so it does not
    // say that everything is as it was.
    expect(err).not.toContain('everything is as it was before');
    expect(err).toContain(
      'Nothing was restored, and everything but the orchestration part is as it was before.',
    );
    expect(err).toContain(`${STOPPED} This starts it again: npx @useonebrain/cli server up\n`);
    inOrder(calls(), off(8446), off(8448), ...STOPS, stop);
    expect(leads(bin)).toEqual({});
    // One that comes to its end. The backups are of a server without the part.
    leads(bin, BOTH);
    noted(dir(), BOTH);
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    inOrder(calls(), off(8446), off(8448), ...STOPS, stop);
    expect(leads(bin)).toEqual({});
    expect(out).toContain('The orchestration part that ran here is stopped, and off your tailnet:');
    // Nor does it count against the health of a server that does not have it.
    onHost(bin, ['systemctl --user is-active', { out: 'inactive\n', code: 3 }]);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    expect(await command('status'), out).toBe(0);
    expect(out).toContain('  orchestration  stopped');
    // The way back: off before the server that is here stops, and on with the one that has it.
    onHost(bin);
    leads(bin, BOTH);
    noted(restored(), BOTH);
    answers(['^create ', { out: 'made-id\n' }]);
    calls();
    expect(await command('restore', '--back'), err).toBe(0);
    const back = calls();
    inOrder(back, off(8446), off(8448), ...STOPS, stop, RESTART, to(8446), to(8448));
    expect(leads(bin)).toEqual(BOTH);
  });

  it('has its port with systemd for as long as the tailnet leads there', async () => {
    net();
    const HOLD = `systemctl --user enable ${ALL}`;
    expect(await command('up', ...WITH), err).toBe(0);
    // The app ended by itself and starts again. Its port is taken: systemd has it, and nobody else.
    onHost(bin, FAILS, ['python3', PYTHON({ taken: [8766, 8765] })]);
    expect(await command('up')).toBe(1);
    expect(err).toContain('this step failed: Starting the orchestration part');
    expect(err).not.toContain('Another program has port 8766');
    expect(leads(bin)).toEqual(SERVER);
    onHost(bin, ['python3', PYTHON({ taken: [8766, 8765] })]);
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
    expect(await command('down'), err).toBe(0);
    // From the first run to here: what lets go of the port comes after both addresses are off.
    let on = 0;
    let held = false;
    for (const call of calls()) {
      if (call === HOLD) held = true;
      if (call === to(8446) || call === to(8448)) {
        expect(held, call).toBe(true);
        on += 1;
      }
      if (call === off(8446) || call === off(8448)) on -= 1;
      if (/^systemctl .*(stop|disable|restart) .*orchestration\.socket/.test(call)) {
        expect(on, call).toBe(0);
        held = false;
      }
    }
    expect([on, held]).toEqual([0, false]);
    // An app that runs on a port of its own, which nobody has while it starts again, is not told of.
    onHost(bin, [`systemctl --user is-active ${SOCKET}`, { out: 'inactive\n', code: 3 }]);
    expect(await command('up')).toBe(1);
    expect(err).toContain(`${isOff(8446)}${isOff(8448)}`);
    expect(leads(bin)).toEqual(SERVER);
  });

  it('comes off under the name that the machine had when it went on', async () => {
    const NEW = 'desk.example-net.ts.net';
    const PUBLIC = [...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'];
    const renamed = (more = {}) => net({ 'status --json': NAMED(NEW), ...more });
    const gone = [off(8446), off(8448)];
    net();
    expect(await command('up', ...PUBLIC), err).toBe(0);
    renamed();
    calls();
    expect(await command('down'), err).toBe(0);
    expect(out).toContain('The orchestration part is stopped too, and off your tailnet.');
    inOrder(calls(), ...gone, ...STOPS, 'down');
    expect(leads(bin)).toEqual({});
    // What Tailscale keeps under the old name is said, with what takes it out, and stays written down.
    for (const port of [8446, 8448]) {
      expect(err).toContain(
        `https://${BOX}:${port} leads nowhere any more, and Tailscale still has it written down: this machine is ${NEW} on your tailnet now`,
      );
    }
    expect(err).toContain('of other programs too: tailscale serve reset');
    expect(err).not.toContain('--set-path=/ off');
    expect(wrote()).toEqual({ ...its(8446), also: [its(8448)] });
    // `up` has it under the new name, and --without finds what an older name still has.
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toMatchObject({ [`${NEW}:8446`]: PART, [`${NEW}:8448`]: PART });
    net();
    calls();
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    inOrder(calls(), ...gone, ...STOPS);
    expect(leads(bin)).toEqual({});
    // Another program has one of the two ports under the new name: that is not taken off, and the part
    // runs on, so that its own address leads to nothing else.
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    const theirs = { [`${NEW}:8446`]: 'http://127.0.0.1:3000' };
    leads(bin, { 8446: PART, 8448: PART, ...theirs });
    renamed();
    hostCalls(bin);
    calls();
    expect(await command('down')).toBe(1);
    expect(err).toContain(
      `https://${BOX}:8446 still leads to ${PART}, and was not taken off your tailnet: this machine is ${NEW} there now`,
    );
    expect(err).toContain('tailscale serve reset');
    expect(err).not.toContain('--set-path=/ off');
    expect(told(calls())).toEqual([]);
    expect(hostCalls(bin)).toEqual([]);
    expect(leads(bin)).toEqual({ 8446: PART, 8448: PART, ...theirs });
    // Nor one that leads to the very port of the part: under that name nothing wrote it down.
    const THIRD = 'lab.example-net.ts.net';
    const same = { 8446: PART, 8448: PART, [`${THIRD}:8448`]: PART };
    leads(bin, same);
    net({ 'status --json': NAMED(THIRD) });
    expect(await command('down')).toBe(1);
    expect(err).toContain(`https://${BOX}:8448 still leads to ${PART}, and was not taken off`);
    expect(told(calls())).toEqual([
      off(8446).replace('--https', '--bg --https').replace(' off', ' text:This address has moved.'),
      off(8446),
    ]);
    expect(hostCalls(bin)).toEqual([]);
    expect(leads(bin)).toEqual({ 8448: PART, [`${THIRD}:8448`]: PART });
  });

  it('is written down beside the server before Tailscale hears of it', async () => {
    net({ [to(8448).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('up', ...WITH)).toBe(1);
    // Tailscale refused the second address: it is written down all the same, as it was written first.
    expect(leads(bin)).toEqual({ ...SERVER, 8446: PART });
    expect(wrote()).toEqual({ ...SERVERS, also: ITS });
    // As the folder's other files that hold no secret, in a folder that is this user's alone.
    const mode = (name: string) => statSync(join(dir(), name)).mode & 0o777;
    expect(mode('tailnet.json')).toBe(mode('settings.json'));
    expect(mode('.')).toBe(0o700);
    net();
    expect(await command('up'), err).toBe(0);
    expect(wrote()).toEqual({ ...SERVERS, also: ITS });
    // What comes off is not written down any more: the part's alone, and then the server's with it.
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(wrote()).toEqual(SERVERS);
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(await command('down'), err).toBe(0);
    expect(wrote()).toBeNull();
    expect(leads(bin)).toEqual({});
  });

  it.each([
    ['before anything of it changes', '^create ', BOTH],
    ['with one address off', `tailscale ${off(8446).slice(10)}`, { ...SERVER, 8448: PART }],
    ['with both off', `tailscale ${off(8448).slice(10)}`, SERVER],
    ['with one address on again', to(8446), { ...SERVER, 8446: PART }],
    ['with both on again', to(8448), BOTH],
  ])(
    'comes off the tailnet when the server stops after a change to it that was cut off %s',
    async (_, at, left) => {
      net();
      expect(await command('up', ...WITH), err).toBe(0);
      await killedAt(at);
      expect(leads(bin)).toEqual(left);
      expect(await command('down'), err).toBe(0);
      expect(out).toContain('The orchestration part is stopped too, and off your tailnet.');
      const made = calls();
      const stops = made.indexOf(STOPS[0] as string);
      for (const port of [8446, 8448].filter((one) => one in left)) {
        expect(made.indexOf(off(port)), String(port)).toBeGreaterThan(-1);
        expect(made.indexOf(off(port)), String(port)).toBeLessThan(stops);
      }
      expect(leads(bin)).toEqual({});
      expect(wrote()).toBeNull();
      // And the same command that was cut off ends where it was to go.
      expect(await command('up'), err).toBe(0);
      expect(leads(bin)).toEqual(BOTH);
      expect(wrote()).toEqual({ ...SERVERS, also: ITS });
    },
    600_000,
  );

  it('comes off the tailnet when a restore replaces the server, after a change that was cut off', async () => {
    const held: [string, { out: string }][] = [
      ['^ps --all --format', { out: `running ${dir()}\n` }],
    ];
    const took = (...ports: number[]) =>
      `Took ${ports.map((port) => `https://${BOX}:${port}`).join(' and ')} of the orchestration part off your tailnet.`;
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    holdData();
    // Taking it off this machine was cut off with one of its two addresses still on the tailnet.
    await killedAt(`tailscale ${off(8446).slice(10)}`, '--without', 'orchestration');
    expect(leads(bin)).toEqual({ ...SERVER, 8448: PART });
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    expect(out).toContain(took(8448));
    expect(leads(bin)).toEqual({});
    expect(wrote()).toBeNull();
    // The way back, from a server whose own change to the part was cut off: one address is on again.
    const here = restored();
    answers(['^create ', { out: 'made-id\n' }]);
    // The restored server has a domain of its own: of it, the tailnet has the part alone.
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(wrote(here)).toEqual({ ...its(8446), also: [its(8448)] });
    await killedAt(to(8446));
    expect(leads(bin)).toEqual({ 8446: PART });
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out).toContain(took(8446));
    expect(wrote(here)).toBeNull();
    // The server that runs again has the part, and its own `up` has told Tailscale of both.
    expect(leads(bin)).toEqual(BOTH);
    expect(wrote()).toEqual({ ...SERVERS, also: ITS });
  }, 900_000);

  it('goes by what is written down, and not by its unit or its port', async () => {
    const stop = 'compose --project-name onebrain down --remove-orphans';
    const both = `https://${BOX}:8446 and https://${BOX}:8448`;
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    // Its units are gone, and its addresses are still there: the folder says whose they are.
    const gone = () => rmSync(join(home, '.config'), { recursive: true });
    gone();
    calls();
    expect(await command('down'), err).toBe(0);
    expect(out).toContain(` ${both}, of the orchestration part, are off your tailnet too.`);
    inOrder(calls(), off(8446), off(8448), 'down');
    expect(leads(bin)).toEqual({});
    expect(wrote()).toBeNull();
    // The same for a restore that replaces the server, and for the way back from one.
    expect(await command('up'), err).toBe(0);
    gone();
    holdData();
    answers(['^ps --all --format', { out: `running ${dir()}\n` }]);
    calls();
    expect(await run('--replace'), err).toBe(0);
    expect(out).toContain(`Took ${both} of the orchestration part off your tailnet.`);
    inOrder(calls(), off(8446), off(8448), stop);
    expect(leads(bin)).toEqual({});
    const here = restored();
    leads(bin, BOTH);
    noted(here, BOTH);
    answers(['^create ', { out: 'made-id\n' }]);
    calls();
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out).toContain(`Took ${both} of the orchestration part off your tailnet.`);
    inOrder(calls(), off(8446), off(8448), stop, to(8446), to(8448));
    expect(leads(bin)).toEqual(BOTH);
  }, 600_000);

  it('leaves and names what leads to its port and that nothing wrote down', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    expect(await command('down'), err).toBe(0);
    // Since then another program is published at its two ports, and leads to the port that it had.
    const theirs = { 8446: PART, 8448: PART };
    leads(bin, theirs);
    calls();
    expect(await command('down'), err).toBe(0);
    expect(err).toMatch(UNSURE(8446));
    expect(err).toMatch(UNSURE(8448));
    // It cannot have the two addresses while that is there, and takes nothing off to get them.
    expect(await command('up')).toBe(1);
    expect(err).toMatch(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:8766 already/);
    // Nor does a restore that puts another server in its place, or the way back from that one.
    holdData();
    answers(['^ps --all --format', { out: `running ${dir()}\n` }]);
    expect(await run('--replace'), err).toBe(0);
    expect(out).toMatch(UNSURE(8446));
    expect(out).toMatch(UNSURE(8448));
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('restore', '--back')).toBe(1);
    expect(out).toMatch(UNSURE(8446));
    expect(err).toMatch(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:8766 already/);
    // Nor taking it off this machine.
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(out).toMatch(UNSURE(8448));
    expect(told(calls())).toEqual([]);
    expect(leads(bin)).toMatchObject(theirs);
  }, 600_000);

  /** A restored server with the part beside it, which runs: the way back from it is what the tests take. */
  const restoredWithPart = async (): Promise<[string, { out: string }][]> => {
    net();
    expect(await command('up', ...WITH, '--recovery-key-file', 'mine.pem'), err).toBe(0);
    writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
    give({ key: join(home, 'mine.pem') });
    holdData();
    answers(['^ps --all --format', { out: `running ${dir()}\n` }]);
    expect(await run('--replace'), err).toBe(0);
    const runs: [string, { out: string }][] = [
      ['^create ', { out: 'made-id\n' }],
      ['^ps --all --format', { out: `running ${restored()}\n` }],
    ];
    answers(...runs);
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
    hostCalls(bin);
    calls();
    return runs;
  };
  const PUTS_BACK = `\n${STOPPED} This starts it again: ${UP}\nhttps://${BOX}:8446 is not on your tailnet. ${UP} puts it back.\nhttps://${BOX}:8448 is not on your tailnet. ${UP} puts it back.`;

  it('says what it changed when it stopped the part and then cannot go back', async () => {
    const took = `Took https://${BOX}:8446 and https://${BOX}:8448 of the orchestration part off your tailnet.`;
    const off443 = 'serve --https=443 --set-path=/ off';
    await restoredWithPart();
    // Tailscale keeps the server's own address. By then the part is off the tailnet and stopped.
    net({ [off443]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('restore', '--back')).toBe(1);
    expect(out).toContain(took);
    expect(hostCalls(bin)).toEqual(STOPS);
    expect(leads(bin)).toEqual(SERVER);
    expect(err).toContain('serve config denied');
    expect(err).not.toContain('Nothing was changed');
    expect(err).toContain(
      `\n\nThe server that is here was not changed: it runs on, and https://${BOX} still leads to it.${PUTS_BACK}\nOr go back all the same, once Tailscale takes the address off: npx @useonebrain/cli server restore --back\n`,
    );
    expect(calls()).not.toContain('compose --project-name onebrain down --remove-orphans');
    // The command that it names does put the part back.
    net();
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
  }, 900_000);

  it('says that the part stays stopped when the server it stopped for the way back runs again', async () => {
    const runs = await restoredWithPart();
    // The switch itself fails, after the server stopped: that one is started again, and the part is not.
    const failed = { code: 1, err: 'Error response from daemon: timeout' };
    answers(['mv "\\$1.next" server', failed], ...runs);
    expect(await command('restore', '--back')).toBe(1);
    expect(hostCalls(bin)).toEqual(STOPS);
    expect(err).not.toContain('Nothing was changed.');
    expect(err).toContain(
      'timeout\n\nNothing was changed but the orchestration part. The server that this machine had runs again.',
    );
    expect(err).toContain(PUTS_BACK);
    expect(leads(bin)).toEqual({});
  }, 900_000);

  it('still says that nothing was changed on the way back when nothing was', async () => {
    await restoredWithPart();
    // Tailscale refuses the part's first address: neither the part nor the server changed.
    net({ [off(8446).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain('serve config denied');
    expect(err).not.toContain('The orchestration part is stopped');
    expect(err).toContain(`${isOn(8446)}${isOn(8448)}`);
    expect(hostCalls(bin)).toEqual([]);
    expect(leads(bin)).toEqual(BOTH);
    // A server without the part, whose own address Tailscale keeps: the sentence is as true as it was.
    net();
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    net({ 'serve --https=443 --set-path=/ off': { code: 1, err: 'serve config denied\n' } });
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain('serve config denied');
    expect(err.endsWith('\n\nNothing was changed.\n'), err).toBe(true);
    expect(leads(bin)).toEqual(SERVER);
  }, 900_000);

  it('says that the part is off this machine when an update that took it off goes back', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    // The server is to take its port, so the part goes first. Then the migration fails.
    answers(NO_MIGRATION);
    expect(await command('up', '--without', 'orchestration', '--port', '8766')).toBe(1);
    expect(err).toMatch(/Version .* is back, with the settings it had\./);
    expect(err).toContain(
      `\nThe orchestration part is off this machine. This puts it back: ${UP}\n`,
    );
    expect(err).toContain(`\nhttps://${BOX}:8446 is not on your tailnet. This puts it back: ${UP}`);
    expect(existsSync(unit())).toBe(false);
    expect(settings().orchestration).toMatchObject({ owner: 'boss@acme.test' });
    expect(leads(bin)).toEqual(SERVER);
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
  }, 600_000);

  it.each([
    ['a name on the tailnet', BOX, BOTH],
    ['a public name', 'brain.acme.test', { 8446: PART, 8448: PART }],
  ])(
    'has the server back with %s when it stays and the server was to answer on this machine alone',
    async (_, domain, there) => {
      const taken = ['up', '--domain', '', '--without', 'orchestration'] as const;
      net();
      expect(await command('up', ...ME, '--domain', domain, '--with', 'orchestration'), err).toBe(
        0,
      );
      const before = settings();
      // Tailscale keeps one of its addresses: the server does not leave its domain while it is there.
      net({ [off(8446).slice(10)]: refuses });
      calls();
      expect(await command(...taken)).toBe(1);
      expect(err).toContain(`${TAKING}Tailscale did not take https://${BOX}:8446 off your tailnet`);
      expect(err).toMatch(/Version .* is back, with the settings it had\./);
      if (domain === BOX) expect(err).toContain(`\nhttps://${BOX} leads to it on your tailnet.`);
      expect(err).toContain(`${isOn(8446)}${isOn(8448)}`);
      const refused = calls();
      expect(refused).not.toContain(MIGRATE);
      expect(refused).not.toContain(STARTS);
      expect(refused).toContain(BACK);
      expect(settings()).toEqual(before);
      expect(leads(bin)).toEqual(there);
      // And the same command is not in its own way once Tailscale takes the address off.
      net();
      calls();
      expect(await command(...taken), err).toBe(0);
      const made = calls();
      inOrder(made, off(8446), off(8448), ...STOPS, MIGRATE, STARTS);
      // The part is off this machine before the server's own address goes: a run that is killed in
      // between leaves no part on the tailnet beside a server that is not there any more.
      if (domain === BOX) inOrder(made, off(8448), ...STOPS, off(443), MIGRATE);
      expect(leads(bin)).toEqual({});
      expect(settings().domain).toBeNull();
      expect(settings().orchestration).toBeUndefined();
    },
    600_000,
  );

  it('is never on the tailnet without the server that leaves it, wherever that run is killed', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    // Every program that the run asks, once more in a folder of its own: the call of the number in
    // `at` does nothing and gives no answer, and every other one goes on to the stand-in of its name.
    const cut = join(home, 'cut');
    mkdirSync(cut);
    const between = `${FAKE.slice(0, FAKE.indexOf('\n'))}
(my $dir = $0) =~ s{/[^/]*$}{};
(my $name = $0) =~ s{.*/}{};
open(my $count, '>>', "$dir/count") or die;
syswrite($count, "\n");
close($count);
open(my $in, '<', "$dir/at") or die;
my $at = <$in>;
close($in);
if ((-s "$dir/count") == $at) {
  open(my $hit, '>', "$dir/hit.tmp") or die;
  print $hit join(' ', $name, @ARGV);
  close($hit);
  rename("$dir/hit.tmp", "$dir/hit");
  sleep 600;
  exit 1;
}
exec("$dir/../bin/$name", @ARGV) or exit 127;
`;
    for (const name of readdirSync(bin)) {
      const { mode } = statSync(join(bin, name));
      if (!statSync(join(bin, name)).isFile() || !(mode & 0o100)) continue;
      writeFileSync(join(cut, name), between);
      chmodSync(join(cut, name), 0o755);
    }
    // The machine as it is now, for each run to start from.
    const before = mkdtempSync(join(tmpdir(), 'onebrain-before-'));
    const kept = readdirSync(home).filter((name) => name !== 'cut');
    for (const name of kept) cpSync(join(home, name), join(before, name), { recursive: true });
    const again = () => {
      for (const name of readdirSync(home)) {
        if (name !== 'cut') rmSync(join(home, name), { recursive: true, force: true });
      }
      for (const name of kept) cpSync(join(before, name), join(home, name), { recursive: true });
    };
    const entry = fileURLToPath(new URL('./support/onebrain-up.ts', import.meta.url));
    const start = (at: number) => {
      for (const name of ['count', 'hit']) rmSync(join(cut, name), { force: true });
      writeFileSync(join(cut, 'at'), String(at));
      const run = spawn(process.execPath, [entry, '--domain', '', '--without', 'orchestration'], {
        env: { ...env, PATH: cut },
        detached: true,
        stdio: 'ignore',
      });
      return { run, ended: new Promise<number | null>((done) => run.once('exit', done)) };
    };
    // Once to its end: how many calls it makes, and where it is to go.
    expect(await start(0).ended).toBe(0);
    const count = statSync(join(cut, 'count')).size;
    expect(count).toBeGreaterThan(20);
    expect(leads(bin)).toEqual({});
    expect(settings().domain).toBeNull();
    /** Runs it from the start and kills it before that call does anything. Answers the call. */
    const killedBefore = async (at: number) => {
      again();
      const { run, ended } = start(at);
      const hit = join(cut, 'hit');
      await vi.waitFor(
        () => expect(existsSync(hit) || run.exitCode !== null, `call ${at}`).toBe(true),
        { timeout: 300_000, interval: 50 },
      );
      expect(existsSync(hit), `call ${at} of ${count}`).toBe(true);
      process.kill(-(run.pid as number), 'SIGKILL');
      await ended;
      return text(hit);
    };
    /** The calls before which the part was on the tailnet and the server's own address was not. */
    const wider: string[] = [];
    const asked: string[] = [];
    let serverLeft = 0;
    for (let at = 1; at <= count; at++) {
      asked.push(await killedBefore(at));
      const now = leads(bin);
      if (!(443 in now)) serverLeft++;
      if ((8446 in now || 8448 in now) && !(443 in now)) wider.push(`${at}: ${asked.at(-1)}`);
    }
    expect(wider).toEqual([]);
    // And the table did reach the calls after the server's address went.
    expect(serverLeft).toBeGreaterThan(0);
    inOrder(asked, off(8446), off(8448), ...STOPS, off(443));
    // The run after one that was cut off takes the server's address off in an earlier step, as it
    // ends what that one left in Docker: the part's addresses go before it there too. First after a
    // run that had not written the new settings yet, then after one that had: such a server answers
    // on this machine alone by its settings, so the part leaves the tailnet first of all.
    const taken = ['up', '--domain', '', '--without', 'orchestration'] as const;
    // The last call before the settings are written: this run has the lock by then.
    await killedBefore(
      asked.findIndex((one) => one.startsWith('docker compose --project-directory ')),
    );
    expect(settings().domain).toBe(BOX);
    expect(leads(bin)).toEqual(BOTH);
    calls();
    expect(await command(...taken), err).toBe(0);
    inOrder(calls(), off(8446), off(8448), ...STOPS, HALT, off(443), MIGRATE);
    expect(leads(bin)).toEqual({});
    await killedBefore(asked.indexOf(off(8446)) + 1);
    expect(settings().domain).toBeNull();
    expect(leads(bin)).toEqual(BOTH);
    calls();
    expect(await command(...taken), err).toBe(0);
    inOrder(calls(), off(8446), off(8448), HALT, off(443), MIGRATE, ...STOPS);
    expect(leads(bin)).toEqual({});
  }, 1_800_000);

  it.each([
    ['a name on the tailnet', BOX, BOTH],
    ['a public name', 'brain.acme.test', { 8446: PART, 8448: PART }],
  ])(
    'does not go to this machine alone with a server that has %s, before anything changes',
    async (_, domain, there) => {
      net();
      expect(await command('up', ...ME, '--domain', domain, '--with', 'orchestration'), err).toBe(
        0,
      );
      const before = text(join(dir(), 'settings.json'));
      const compose = text(join(dir(), 'compose.yml'));
      hostCalls(bin);
      calls();
      expect(await command('up', '--domain', '')).toBe(1);
      expect(err).toContain(
        `error: This server has the orchestration part, which is never open wider than One Brain itself, and without a domain One Brain answers on this machine alone. Nothing was changed. Take the part off in the same run: ${UP} --domain '' --without orchestration\nOr keep the domain, ${domain}: the part then stays as it is.\n`,
      );
      const made = calls();
      expect(made.filter((call) => /^(up|down|stop|run|pull) /.test(call))).toEqual([]);
      expect(made.filter((call) => /^tailscale serve --/.test(call))).toEqual([]);
      expect(hostCalls(bin)).toEqual([]);
      expect(text(join(dir(), 'settings.json'))).toBe(before);
      expect(text(join(dir(), 'compose.yml'))).toBe(compose);
      expect(leads(bin)).toEqual(there);
      // The first way on: the part goes in the same run, before the server answers here alone.
      expect(await command('up', '--domain', '', '--without', 'orchestration'), err).toBe(0);
      expect(leads(bin)).toEqual({});
      expect(settings().domain).toBeNull();
      expect(settings().orchestration).toBeUndefined();
      expect(existsSync(unit())).toBe(false);
    },
    600_000,
  );

  /** A server of this machine alone whose part is still on the tailnet: what an earlier version left. */
  const wider = async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    const alone = { ...settings(), domain: null };
    writeFileSync(join(dir(), 'settings.json'), `${JSON.stringify(alone, null, 2)}\n`);
    const on = { 8446: PART, 8448: PART };
    leads(bin, on);
    noted(dir(), on);
    const well = ['postgres', 'api', 'worker', 'backup'].map((Service) => ({
      Service,
      State: 'running',
    }));
    answers(
      ['^create ', { out: 'made-id\n' }],
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    hostCalls(bin);
    calls();
    return on;
  };
  const WIDER = `https://${BOX}:8446 and https://${BOX}:8448, of the orchestration part, are still on your tailnet, and One Brain itself answers on this machine alone: the part is open wider than the server, which it must never be. This takes them off: ${UP}`;

  it('is not well for status when it is open wider than the server', async () => {
    const on = await wider();
    // Every service runs and the part too: it is not well all the same.
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  running');
    expect(err).toBe(`${WIDER}\n`);
    expect(leads(bin)).toEqual(on);
    expect(hostCalls(bin)).toEqual([]);
  });

  it('is taken off the tailnet first by up when it is open wider than the server', async () => {
    await wider();
    expect(await command('up')).toBe(1);
    // Before it looks at anything else, and whatever comes of the rest.
    const made = calls();
    inOrder(made, off(8446), off(8448), 'compose version --short');
    expect(out).toContain(
      `Taking the orchestration part off your tailnet: One Brain answers on this machine alone, and the part is never open wider than that\n  Took https://${BOX}:8446 and https://${BOX}:8448 off it.\n`,
    );
    expect(leads(bin)).toEqual({});
    expect(wrote()).toBeNull();
    expect(err).toContain(
      `Give the server a domain: ${UP} --domain <this machine's full name on your tailnet, or a public one>\nOr take the part off: ${UP} --without orchestration\n`,
    );
    expect(err).not.toContain('Nothing was changed');
    expect(made.filter((call) => /^(up|down|stop|run|pull) /.test(call))).toEqual([]);
    // It runs on, on this machine alone, as One Brain does.
    expect(hostCalls(bin)).toEqual([]);
    expect(await command('status'), err).toBe(0);
    expect(err).toBe('');
    // Every later run ends the same, with nothing left to take off, until one of the two ways is taken.
    calls();
    expect(await command('up')).toBe(1);
    expect(err).toContain(`Or take the part off: ${UP} --without orchestration\n`);
    expect(told(calls())).toEqual([]);
    expect(await command('up', '--domain', BOX), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
  }, 600_000);

  it('is taken off first also by an up that fails at once, and by down', async () => {
    const on = await wider();
    // Docker does not answer: the run ends at its first step, and the part is off the tailnet by then.
    answers(['^info', { code: 1, err: 'Cannot connect to the Docker daemon' }]);
    expect(await command('up')).toBe(1);
    expect(err).toContain('this step failed: Checking Docker, memory and disk');
    expect(err).not.toContain('open wider');
    expect(leads(bin)).toEqual({});
    // Tailscale refuses: the run ends there, and says where each address stands and what is wrong.
    leads(bin, on);
    noted(dir(), on);
    net({ [off(8448).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    calls();
    expect(await command('up')).toBe(1);
    expect(err).toContain('this step failed: Taking the orchestration part off your tailnet');
    expect(err).toContain('serve config denied');
    expect(err).toContain(`\nhttps://${BOX}:8446 is not on your tailnet.`);
    expect(err).toContain(`\nhttps://${BOX}:8448 leads to the orchestration part on your tailnet.`);
    expect(err).toContain(
      `\nhttps://${BOX}:8448, of the orchestration part, is still on your tailnet, and One Brain itself answers on this machine alone: the part is open wider than the server, which it must never be. This takes it off: ${UP}\n`,
    );
    expect(calls()).not.toContain('compose version --short');
    expect(leads(bin)).toEqual({ 8448: PART });
    net();
    expect(await command('down'), err).toBe(0);
    expect(out).toContain('The orchestration part is stopped too, and off your tailnet.');
    expect(err).toBe(NO_COMMAND); // of the agents' command alone, which goes with its port
    expect(leads(bin)).toEqual({});
    expect(wrote()).toBeNull();
  }, 600_000);

  const NO_PART_BACK = ADRIFT.replace(` (and this brings the part back: ${UP})`, '');
  /** Makes the server's settings forget the part, as a restore from before it does. */
  const forget = () => {
    const { orchestration: _, ...others } = settings();
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(others));
  };
  it.each<[string, () => void, 'status' | 'link', number, string]>([
    ['status', () => {}, 'status', 1, ADRIFT],
    ['link', () => {}, 'link', 0, ADRIFT],
    // Without the look this one ends well: such a server is well when the part is here and stopped.
    ['status of a server whose settings do not have the part', forget, 'status', 1, NO_PART_BACK],
    [
      'status, when Tailscale does not say what it serves',
      () => net({ 'serve status --json': { code: 1, err: 'failed to connect\n' } }),
      'status',
      1,
      ADRIFT.replace('are still', 'may still be (Tailscale does not say)'),
    ],
  ])(
    'says last that its addresses lead to a port that nothing of it has: %s',
    async (_, breaks, name, code, line) => {
      net();
      expect(await command('up', ...WITH), err).toBe(0);
      const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
      const well = services.map((Service) => ({ Service, State: 'running' }));
      answers(
        ['ps --all --format json', { out: JSON.stringify(well) }],
        ['cat .*/backup\\.json', { out: '{}' }],
        ['ps --quiet --status running postgres', { out: 'an-id\n' }],
      );
      // Its socket and its app are not active: systemd stopped them, and no command took it off.
      onHost(bin, IDLE);
      breaks();
      expect(await command(name)).toBe(code);
      expect(err.endsWith(`${line}\n`), err).toBe(true);
      expect(leads(bin)).toEqual(BOTH);
    },
  );

  it('says nothing of its addresses while systemd has its port, or once down took them off', async () => {
    net();
    expect(await command('up', ...WITH), err).toBe(0);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    expect(await command('status'), err).toBe(0);
    expect(err).toBe('');
    // The app starts again and systemd has its port: nobody else can take it, so this is no such end.
    onHost(bin, FAILS);
    expect(await command('status')).toBe(1);
    expect(err).toBe('');
    onHost(bin, IDLE);
    expect(await command('status')).toBe(1);
    expect(err).toBe(`${ADRIFT}\n`);
    expect(await command('down'), err).toBe(0);
    expect(err).toBe(NO_COMMAND); // of the agents' command alone, which goes with its port
    expect(leads(bin)).toEqual({});
    expect(await command('status')).toBe(1);
    expect(err).toBe('');
  });

  it('says of each address what its own port does, when systemd lost one of them alone', async () => {
    const withTtyd = (...more: Parameters<typeof onHost>[1][]) =>
      onHost(bin, ...more, ['python3', PYTHON({ ttyd: '/usr/bin/ttyd' })]);
    net();
    withTtyd();
    expect(await command('up', ...WITH), err).toBe(0);
    expect(leads(bin)).toEqual({ ...BOTH, 8447: 'http://127.0.0.1:7682' });
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    const gone = { out: 'inactive\n', code: 3 };
    /** The words of ADRIFT for these addresses. Of one alone they are "is", "it leads" and "it". */
    const adrift = (...ports: number[]) => {
      const [are, lead, them] =
        ports.length > 1 ? ['are', 'they lead', 'them'] : ['is', 'it leads', 'it'];
      const all = ports.map((port) => `https://${BOX}:${port}`).join(' and ');
      return `${all}, of the orchestration part, ${are} still on your tailnet, and nothing of it answers there now: ${lead} to a port of this machine that any program here can take. This takes ${them} off: ${DOWN} (and this brings the part back: ${UP})`;
    };
    expect(adrift(8446, 8448)).toBe(ADRIFT);
    for (const [socket, ...ports] of [
      // The board's address and the one of its pages both lead to the board's port.
      [SOCKET, 8446, 8448],
      // The pages come from the port of their own server too, where the board sends its secret.
      ['onebrain-orchestration-share.socket', 8448],
      ['onebrain-orchestration-term.socket', 8447],
    ] as const) {
      withTtyd([`systemctl --user is-active ${socket}`, gone]);
      expect(await command('status'), socket).toBe(1);
      expect(err, socket).toBe(`${adrift(...ports)}\n`);
    }
    withTtyd();
    expect(await command('status'), err).toBe(0);
    expect(err).toBe('');
  });

  it('says both of a part that is open wider than the server and lost one of its ports', async () => {
    await wider();
    const gone = { out: 'inactive\n', code: 3 };
    onHost(bin, ['systemctl --user is-active onebrain-orchestration-share.socket', gone]);
    expect(await command('status')).toBe(1);
    // Each address in one line: the one whose port is anyone's, and the one that is only too wide.
    expect(err).toBe(
      `https://${BOX}:8448, of the orchestration part, is still on your tailnet, and nothing of it answers there now: it leads to a port of this machine that any program here can take. This takes it off: ${DOWN}\nhttps://${BOX}:8446, of the orchestration part, is still on your tailnet, and One Brain itself answers on this machine alone: the part is open wider than the server, which it must never be. This takes it off: ${UP}\n`,
    );
  });

  it('says the same of the server when up with the part is refused at its own look', async () => {
    net();
    expect(await command('up', ...ME, '--domain', BOX), err).toBe(0);
    // Docker stopped the server, and this machine cannot run the part.
    answers(NO_CADDY);
    onHost(bin, ['python3', PYTHON({ fits: false })]);
    hostCalls(bin);
    expect(await command('up', '--with', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Looking at what the orchestration part needs');
    expect(err).toContain('needs Python 3.12 or newer');
    expect(err.endsWith(`\n${SERVER_ADRIFT}\n`), err).toBe(true);
    expect(hostCalls(bin)).toEqual([]);
    expect(leads(bin)).toEqual(SERVER);
  });

  it('says it of the server that the command worked on, wherever a restore put that one', async () => {
    // A restore put the server that this machine runs into a folder of another one. Without --dir a
    // command works on that server, and its last look goes by the same answer, not by the arguments.
    const other = join(home, 'b');
    net();
    answers(...holdServer());
    expect(await run('--replace', '--dir', other), err).toBe(0);
    const here = restored();
    expect(dirname(here)).toBe(other);
    answers(['^create ', { out: 'made-id\n' }]);
    const tailnet = ['--domain', BOX, '--with', 'orchestration'];
    expect(await command('up', '--dir', other, ...tailnet), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
    expect(wrote(here)).toEqual({ ...SERVERS, also: ITS });
    expect(wrote()).toBeNull();
    const there = (line: string) =>
      line.replace(DOWN, `${DOWN} --dir ${other}`).replace(UP, `${UP} --dir ${other}`);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    // Docker stopped Caddy, and says of every service that it runs: only the look knows better.
    answers(
      NO_CADDY,
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
      ['ps --quiet --status running postgres', { out: 'an-id\n' }],
      ['^create ', { out: 'made-id\n' }],
    );
    for (const flags of [[], ['--dir', other]]) {
      expect(await command('status', ...flags), flags.join(' ')).toBe(1);
      expect(err, flags.join(' ')).toBe(`${there(SERVER_ADRIFT)}\n`);
      expect(await command('link', ...flags), flags.join(' ')).toBe(0);
      expect(err.endsWith(`\n${there(SERVER_ADRIFT)}\n`), err).toBe(true);
    }
    // The part's addresses are written down in that folder too: systemd stopped it.
    onHost(bin, IDLE);
    const both = `${there(SERVER_ADRIFT)}\n${there(ADRIFT)}\n`;
    for (const flags of [[], ['--dir', other]]) {
      expect(await command('status', ...flags), flags.join(' ')).toBe(1);
      expect(err, flags.join(' ')).toBe(both);
    }
    expect(await command('up', '--port', 'abc')).toBe(1);
    expect(err).toBe(`error: The port is not valid: a whole number from 1 to 65535.\n${both}`);
    expect(leads(bin)).toEqual(BOTH);
    // `down` takes the part off, and Tailscale keeps the server's address: it is said last.
    net({ [off(443).slice(10)]: { code: 1, err: 'serve config denied\n' } });
    expect(await command('down')).toBe(1);
    expect(err).toContain("The server's address may still be on your tailnet");
    expect(err).toContain(NO_COMMAND);
    expect(err.endsWith(`\n${there(SERVER_ADRIFT)}\n`), err).toBe(true);
    expect(leads(bin)).toEqual(SERVER);
    net();
    expect(await command('down'), err).toBe(0);
    expect(err).toBe(''); // the `down` before it took the agents' command, and said so
    expect(leads(bin)).toEqual({});
  }, 600_000);

  it('says of each address only what it does when a restore replaces a server that a restore made', async () => {
    const took = `Took https://${BOX}:8446 and https://${BOX}:8448 of the orchestration part off your tailnet.`;
    net();
    answers(...holdServer());
    expect(await run('--replace'), err).toBe(0);
    // The server that runs is in a folder inside the one that the commands name, with its own note.
    const here = restored();
    expect(dirname(here)).toBe(dir());
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(leads(bin)).toEqual({ 8446: PART, 8448: PART });
    expect(wrote(here)).toEqual({ ...its(8446), also: [its(8448)] });
    expect(wrote()).toBeNull();
    answers(['^ps --all --format', { out: `running ${here}\n` }]);
    expect(await run('--replace'), err).toBe(0);
    // Both come off, and the run says that once: of none that it is left as it is.
    expect(out.split(took)).toHaveLength(2);
    expect(`${out}${err}`).not.toContain('left as it is');
    expect(`${out}${err}`).not.toContain('--set-path=/ off');
    expect(leads(bin)).toEqual({});
    expect(wrote(here)).toBeNull();
  }, 600_000);

  it('looks once more whether it answers, right before Tailscale hears of it', async () => {
    net();
    // It answers while it starts, and not any more when its addresses are to go on the tailnet.
    let asked = 0;
    const well = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/') || ++asked < 2;
    calls();
    expect(await command('up', ...WITH)).toBe(1);
    expect(err).toContain(
      `this step failed: Publishing https://${BOX}:8446 on your tailnet\nIt does not answer any more.`,
    );
    expect(asked).toBeGreaterThan(1);
    expect(told(calls())).toEqual([]);
    expect(leads(bin)).toEqual(SERVER);
    expect(wrote()).toEqual(SERVERS);
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(BOTH);
  });

  it('says it in plain words when a program answers something else, and lets a slow one end', async () => {
    net();
    onHost(bin, ['python3', { out: 'Python was not found' }]);
    expect(await command('up', ...WITH)).toBe(1);
    expect(err).toContain('needs Python 3.12 or newer');
    onHost(bin);
    onNet(bin, { 'debug prefs': { out: '{"OperatorUser":' } });
    expect(await command('up', ...WITH), err).toBe(0);
    // systemd gives a program 90 seconds to stop, and as long again once it has killed it.
    expect(limits.get('systemctl')).toBeGreaterThan(180_000);
  });
});

// The word of the kernel, from the real Python: what the fakes above only say.
const python = program('python3', process.env);
const here = process.platform === 'linux' && (await python('--version')).code === 0;
it.skipIf(!here)('knows whose port it is, and that only this machine reaches it', async () => {
  const listen = async (host: string) => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, host, done));
    return { server, port: String((server.address() as AddressInfo).port) };
  };
  const own = await listen('127.0.0.1');
  const wide = await listen('0.0.0.0');
  const holds = async (port: string, pid: number) =>
    (await python('-c', HOLDS, port, String(pid))).code === 0;
  try {
    expect(await holds(own.port, process.pid)).toBe(true);
    expect(await holds(own.port, process.ppid)).toBe(false);
    expect(await holds(own.port, 0)).toBe(false); // what systemd says of a unit that does not run
    expect(await holds(wide.port, process.pid)).toBe(false);
    // The app gets the socket from systemd, so the port is its own and stays taken when it ends.
    const { fd } = (own.server as unknown as { _handle: { fd: number } })._handle;
    const wait = 'import sys; print("here", flush=True); sys.stdin.read()';
    const app = spawn('python3', ['-c', wait], { stdio: ['pipe', 'pipe', 'inherit', fd] });
    await once(app.stdout as Readable, 'data');
    expect(await holds(own.port, app.pid as number)).toBe(true);
    app.stdin?.end();
    await once(app, 'close');
    const take = 'import socket, sys; socket.socket().bind(("127.0.0.1", int(sys.argv[1])))';
    expect((await python('-c', take, own.port)).stderr).toContain('Address already in use');
  } finally {
    own.server.close();
    wide.server.close();
  }
  expect(await holds(own.port, process.pid)).toBe(false);
});
