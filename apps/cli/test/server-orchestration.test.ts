import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openBundle, privateKeyOf } from '../src/server/bundle.ts';
import type { Answer } from './support/fake-docker.ts';
import { hostCalls, onHost, PYTHON } from './support/fake-host.ts';
import {
  BOX,
  leads,
  NAMED,
  noted,
  onNet,
  SERVED,
  tailscaleCalls,
} from './support/fake-tailscale.ts';
import {
  answers,
  around,
  bin,
  calls,
  command,
  contents,
  dir,
  err,
  from,
  give,
  home,
  out,
  run,
  sealed,
} from './support/restore-bench.ts';

// `onebrain server up --with orchestration`: the optional part that runs beside the server as a unit of
// this user. The programs it asks are fakes that write down how they were called.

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

const ME = ['--email', 'Boss@acme.test', '--team', 'Acme Inc'];
const WITH = [...ME, '--domain', BOX, '--with', 'orchestration'];
const APP = 'onebrain-orchestration.service';
const SOCKET = 'onebrain-orchestration.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const TIMER = 'onebrain-orchestration-collect.timer';
const part = (...path: string[]) => join(home, '.onebrain-orchestration', ...path);
const unit = (name = APP) => join(home, '.config/systemd/user', name);
const text = (path: string) => readFileSync(path, 'utf8');
const settings = () => JSON.parse(contents()['settings.json'] as string);
const VERSION = JSON.parse(text(join(import.meta.dirname, '../package.json'))).version;

describe.skipIf(process.platform === 'win32')('the orchestration part', () => {
  beforeEach(() => {
    onHost(bin);
    onNet(bin);
    answers(['^create ', { out: 'made-id\n' }]);
  });

  it('runs beside the server as a unit of this user, and is open on the tailnet alone', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    expect(hostCalls(bin)).toEqual([
      'loginctl enable-linger',
      'systemctl --user daemon-reload',
      `systemctl --user enable ${TIMER} ${SOCKET} ${APP}`,
      `systemctl --user stop ${TIMER} ${COLLECT}`,
      `systemctl --user restart ${APP}`,
      `systemctl --user restart ${TIMER}`,
    ]);
    expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([
      'serve --bg --https=443 http://127.0.0.1:8787',
      'serve --bg --https=8446 http://127.0.0.1:8766',
      'serve --bg --https=8448 http://127.0.0.1:8766',
    ]);
    const [code = ''] = readdirSync(part('code'));
    expect(calls().filter((call) => /^(create|cp|rm) /.test(call))).toEqual([
      `create ghcr.io/ken-technology/onebrain-orchestration:${VERSION} none`,
      `cp made-id:/orchestration/. ${part('code', code)}`,
      'rm made-id',
    ]);
    const lines = text(unit()).split('\n');
    expect(lines).toContain(`WorkingDirectory=${part('code', code)}`);
    // Said, and not left to the app: a wider address would be open to the network without Tailscale.
    expect(lines).toContain(
      'ExecStart="/usr/bin/python3" -m pulse serve --host 127.0.0.1 --port 8766',
    );
    for (const line of [
      `PULSE_DATA_DIR=${part('data')}`,
      `PULSE_BRAIN_DIR=${part('brain')}`,
      `PULSE_BRAIN_URL=https://${BOX}`,
      `PULSE_SETTINGS=${part('settings.toml')}`,
      'PULSE_SIGN_IN=tailscale',
      'PULSE_LOGINS=boss@acme.test',
      'PULSE_TAILNET_LOGINS=boss@acme.test',
      `PULSE_ORIGINS=https://${BOX}:8446`,
      `PULSE_PAGES_SITE=https://${BOX}:8448`,
      'PULSE_CODING_LOCAL=box',
      `PULSE_COLLECT_UNIT=${COLLECT}`,
    ]) {
      expect(lines, line).toContain(`Environment="${line}"`);
    }
    // systemd has the port, with no limit after which it lets go of it, and the app runs on that alone.
    for (const line of [`Requires=${SOCKET}`, `After=${SOCKET}`]) expect(lines).toContain(line);
    const socket = text(unit(SOCKET)).split('\n');
    expect(socket.filter((line) => line.startsWith('Listen'))).toEqual([
      'ListenStream=127.0.0.1:8766',
    ]);
    for (const line of ['StartLimitIntervalSec=0', 'TriggerLimitIntervalSec=0']) {
      expect(socket).toContain(line);
    }
    expect(text(unit(COLLECT))).toContain('-m pulse collect\n');
    expect(text(unit(TIMER))).toContain('OnUnitInactiveSec=10min\n');
    for (const name of readdirSync(join(unit(), '..'))) {
      expect(text(unit(name)), name).not.toMatch(/kenso|ken\.so|getken|useonebrain\.com/i);
    }
    // The app does not start when the file that it is told of is missing.
    expect(text(part('settings.toml'))).toContain(
      `\n[addresses]\ntailnet = "https://${BOX}:8446"\n`,
    );
    expect(settings().orchestration).toEqual({ owner: 'boss@acme.test', at: BOX });
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446, for boss@acme.test`);
  });

  it('stays on without the flag, takes another owner, and goes with --without', async () => {
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...WITH, '--recovery-key-file', 'mine.pem'), err).toBe(0);
    const [first] = readdirSync(part('code'));
    writeFileSync(part('settings.toml'), 'owner = "mine"');
    onHost(bin, ['python3', PYTHON({ free: false })]); // it has its port itself
    expect(await command('up', '--owner', 'Ana@github'), err).toBe(0);
    expect(text(unit())).toContain('Environment="PULSE_LOGINS=ana@github"\n');
    expect(readdirSync(part('code'))).toHaveLength(1);
    expect(readdirSync(part('code'))).not.toContain(first);
    // A run that stops while it takes it off leaves the next one what it needs to do so.
    onHost(bin, ['systemctl --user disable', { code: 1, err: 'no answer' }]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('this step failed: Taking the orchestration part off this machine');
    expect(settings().orchestration).toEqual({ owner: 'ana@github', at: BOX });
    onHost(bin);
    // One of its two addresses is on the tailnet again, as the run that put it there wrote down.
    const one = { 8446: 'http://127.0.0.1:8766' };
    leads(bin, one);
    noted(dir(), one);
    hostCalls(bin);
    tailscaleCalls(bin);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([
      `systemctl --user disable --now ${TIMER} ${SOCKET} ${APP}`,
      `systemctl --user stop ${COLLECT}`,
      'systemctl --user daemon-reload',
    ]);
    expect(tailscaleCalls(bin).filter((call) => call.endsWith(' off'))).toEqual([
      'serve --https=8446 --set-path=/ off', // the other one is not there, so nothing is taken for it
    ]);
    expect(existsSync(unit())).toBe(false);
    expect(readdirSync(part()).sort()).toEqual(['brain', 'data', 'settings.toml']);
    expect(text(part('settings.toml'))).toBe('owner = "mine"');
    expect(settings().orchestration).toBeUndefined();
    // A restore must not bring it back.
    const key = privateKeyOf(text(join(home, 'mine.pem')));
    expect(openBundle(sealed(), key, 'a test').saved.orchestration).toBeUndefined();
    expect(await command('up'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([]);
  });

  it('asks nothing of a machine whose server never had it', async () => {
    expect(await command('up', ...ME), err).toBe(0);
    answers(['ps --all --format json', { out: '[]' }], ['cat .*/backup\\.json', { out: '{}' }]);
    expect(await command('status'), err).toBe(1); // nothing runs
    expect(out).not.toContain('orchestration');
    expect(await command('down'), err).toBe(0);
    expect(existsSync(join(bin, 'host.log'))).toBe(false);
    expect(tailscaleCalls(bin)).toEqual([]);
    expect(existsSync(part())).toBe(false);
  });

  it('stops before anything is made when this machine cannot run it', async () => {
    const refused = async (says: RegExp, ...args: string[]) => {
      expect(await command('up', ...(args.length ? args : WITH))).toBe(1);
      expect(err).toMatch(says);
      expect(out).not.toContain('PRIVATE KEY');
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    };
    await refused(/Give the server a domain/, ...ME, '--with', 'orchestration');
    await refused(/Give the server another one with --port/, ...WITH, '--port', '8766');
    onHost(bin, ['python3', PYTHON({ fits: false })]);
    await refused(/Python 3\.12 or newer/);
    onHost(bin, ['python3', PYTHON({ root: true })]);
    await refused(/not as root/);
    onHost(bin, [
      'systemctl --user show-environment',
      { code: 1, err: 'Failed to connect to bus' },
    ]);
    await refused(/Failed to connect to bus[\s\S]*with ssh/);
    const idle: [string, { out: string }] = ['systemctl --user is-active', { out: 'inactive\n' }];
    onHost(bin, ['python3', PYTHON({ free: false })], idle);
    await refused(/Another program has port 8766/);
    onHost(bin);
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:3000', 8448) } });
    await refused(/Port 8448 of .* leads to http:\/\/127\.0\.0\.1:3000 already/);
    // Also when it leads to the port that this one will have: another program put it there.
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:8766', 8446) } });
    await refused(/Port 8446 of .* leads to http:\/\/127\.0\.0\.1:8766 already/);
    onNet(bin, { 'debug prefs': { out: '{"WantRunning":true}' } });
    await refused(/sudo tailscale set --operator=\$USER/);
    around.platform = 'darwin';
    onNet(bin);
    await refused(/runs on Linux only/);
    expect(hostCalls(bin)).toEqual([]);
    expect(existsSync(part())).toBe(false);
  });

  it('refuses flags that do not fit together', async () => {
    const wrong = async (says: string, ...args: string[]) => {
      expect(await command('up', ...ME, ...args), args.join(' ')).toBe(2);
      expect(err).toContain(says);
    };
    await wrong('take one word: orchestration', '--with', 'more');
    await wrong('not both', '--with', 'orchestration', '--without', 'orchestration');
    await wrong('need --with orchestration', '--owner', 'ana@acme.test');
    await wrong('--owner is one login', '--with', 'orchestration', '--owner', 'a@b.test,c@d.test');
  });

  it('is for the first admin, also when their email was wrong in a run that failed', async () => {
    answers(['pull --quiet', { code: 1, err: 'no route to host' }]);
    expect(await command('up', ...WITH, '--email', 'typo@acme.test')).toBe(1);
    expect(settings().orchestration.owner).toBe('typo@acme.test');
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up', '--email', 'boss@acme.test'), err).toBe(0);
    expect(text(unit())).toContain('Environment="PULSE_LOGINS=boss@acme.test"\n');
    expect(text(unit())).not.toContain('typo');
  });

  it('goes back to the one that ran when the new one does not answer', async () => {
    const well = around.answers;
    const broken = async (url: string) => !url.endsWith(':8766/');
    onHost(bin, ['journalctl', { out: 'its last words\n' }]);
    // The first one of all has nothing to go back to, also not on the next try.
    around.answers = broken;
    for (const args of [WITH, []]) {
      hostCalls(bin);
      expect(await command('up', ...args)).toBe(1);
      expect(err).toContain('It does not answer. Its last lines:\nits last words');
      expect(hostCalls(bin).at(-1)).toBe(
        `systemctl --user disable --now ${TIMER} ${SOCKET} ${APP}`,
      );
    }
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    const units = () => [APP, SOCKET, COLLECT, TIMER].map((name) => text(unit(name)));
    const before = units();
    const [code = ''] = readdirSync(part('code'));
    hostCalls(bin);
    around.answers = async (url) => (await broken(url)) || text(unit()) === before[0];
    expect(await command('up')).toBe(1);
    expect(err).toContain(
      'The one that ran before is started again. Its last lines:\nits last words',
    );
    expect(units()).toEqual(before);
    expect(existsSync(part('code', code))).toBe(true);
    expect(hostCalls(bin).slice(-3)).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user restart ${APP}`,
      `systemctl --user restart ${TIMER}`,
    ]);
    // systemd may refuse the new one while the old one goes on: that is not the new one's answer.
    around.answers = well;
    const refuses = { code: 1, err: 'it has a bad unit file setting.\n' };
    onHost(bin, [`systemctl --user restart ${APP}`, refuses], ['journalctl', { out: 'its words' }]);
    expect(await command('up', '--owner', 'ana@acme.test')).toBe(1);
    expect(err).toContain(
      'The one that ran before does not answer either. Its last lines:\nit has a bad unit file setting.\nits words',
    );
    expect(units()).toEqual(before);
  });

  it('does not keep One Brain from starting, whatever is wrong with it', async () => {
    const PUBLIC = [...ME, '--domain', 'brain.acme.test'];
    const net = (answers = {}) => onNet(bin, answers, { keeps: true });
    const ON = { 8446: 'http://127.0.0.1:8766', 8448: 'http://127.0.0.1:8766' };
    const create: [string, Answer] = ['^create ', { out: 'made-id\n' }];
    net();
    expect(await command('up', ...PUBLIC), err).toBe(0);
    calls();
    expect(await command('up'), err).toBe(0);
    const alone = calls(); // the steps of a server that has no such part
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(leads(bin)).toEqual(ON);
    const stopped = { out: JSON.stringify({ BackendState: 'Stopped' }) };
    const wrong: [string, () => void, RegExp][] = [
      [
        'Looking at what the orchestration part needs',
        () => net({ 'status --json': stopped }),
        /Tailscale does not run on this machine/,
      ],
      [
        'Looking at what the orchestration part needs',
        () => onHost(bin, ['systemctl', { code: 1, err: 'Failed to connect to bus' }]),
        /systemd does not answer this user: Failed to connect to bus/,
      ],
      [
        `Getting ghcr.io/ken-technology/onebrain-orchestration:${VERSION}`,
        () =>
          answers(
            create,
            ['^image inspect .*orchestration', { code: 1 }],
            ['^pull .*orchestration', { code: 1, err: 'manifest unknown' }],
          ),
        /There are no images of version/,
      ],
      [
        'Starting the orchestration part',
        () => onHost(bin, [`systemctl --user is-active ${APP}`, { out: 'failed\n', code: 3 }]),
        /It does not answer\./,
      ],
    ];
    for (const [step, breaks, says] of wrong) {
      expect(await command('down'), err).toBe(0);
      breaks();
      calls();
      expect(await command('up'), step).toBe(1);
      expect(calls().slice(0, alone.length), step).toEqual(alone);
      expect(out).toContain(`One Brain ${VERSION} runs at https://brain.acme.test.`);
      expect(err).toContain(`this step failed: ${step}\n`);
      expect(err).toMatch(says);
      expect(err).toContain(
        'One Brain itself is up at https://brain.acme.test. Once that is mended, this tries the orchestration part again: npx @useonebrain/cli server up\n',
      );
      expect(err).toContain(`\nhttps://${BOX}:8446 is not on your tailnet until then.`);
      expect(leads(bin), step).toEqual({});
      net();
      onHost(bin);
      answers(create);
      expect(await command('up'), err).toBe(0);
      expect(leads(bin), step).toEqual(ON);
    }
    // The same while the version before still runs and answers: its address stays with it.
    net({ 'status --json': stopped });
    expect(await command('up')).toBe(1);
    expect(out).toContain('runs at https://brain.acme.test.');
    expect(err).toContain(`\nhttps://${BOX}:8446 leads to the orchestration part on your tailnet.`);
    expect(leads(bin)).toEqual(ON);
    // What the flags say does not fit together: neither could run, so nothing changes.
    net();
    calls();
    expect(await command('up', '--domain', BOX, '--port', '8766')).toBe(1);
    expect(err).toContain('Give the server another one with --port.');
    expect(calls().filter((call) => /^(up|down|stop) /.test(call))).toEqual([]);
    // Nor as a server of this machine alone, whose API would have that port itself.
    expect(await command('up', '--domain', '', '--port', '8766')).toBe(1);
    expect(err).toContain('Give the server another one with --port.');
    expect(calls().filter((call) => /^(up|down|stop|run) /.test(call))).toEqual([]);
    expect(settings().domain).toBe('brain.acme.test');
  }, 600_000); // some twenty commands, on a machine that may be busy

  it('gives the admin their links before it says that the part does not answer', async () => {
    const well = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/');
    expect(await command('up', ...WITH)).toBe(1);
    const places = [
      `One Brain ${VERSION} runs at https://${BOX}.`,
      `Backups go to ${join(dir(), 'backups')}`,
      'Connect your own machine.',
      'Open the admin page, once',
      'Starting the orchestration part',
    ].map((line) => out.indexOf(line));
    expect(places, out).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(err).toContain('this step failed: Starting the orchestration part\nIt does not answer.');
    expect(settings().ready).toBe(true);
    around.answers = well;
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446, for boss@acme.test`);
  });

  it('has its settings follow the name of the machine, and names an address that it left', async () => {
    const NEW = 'desk.example-net.ts.net';
    const renamed = { 'status --json': NAMED(NEW) };
    onNet(bin, {}, { keeps: true });
    expect(
      await command('up', ...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'),
    ).toBe(0);
    // The file is its owner's: what they wrote there stays, around the one address.
    const mine = `${text(part('settings.toml'))}\n[people]\nana = "ana@acme.test"\n`;
    writeFileSync(part('settings.toml'), mine);
    onNet(bin, renamed, { keeps: true });
    expect(await command('up'), err).toBe(0);
    expect(text(unit())).toContain(`Environment="PULSE_ORIGINS=https://${NEW}:8446"\n`);
    expect(mine).toContain(`tailnet = "https://${BOX}:8446"\n`);
    expect(text(part('settings.toml'))).toBe(mine.replace(BOX, NEW));
    expect(out).not.toContain('settings.toml');
    expect(readdirSync(part()).sort()).toEqual(['brain', 'code', 'data', 'settings.toml']);
    // An address under a name that no run gave it is not changed, and the run says where it is.
    const theirs = mine.replace(BOX, 'lab.example-net.ts.net');
    writeFileSync(part('settings.toml'), theirs);
    expect(await command('up'), err).toBe(0);
    expect(text(part('settings.toml'))).toBe(theirs);
    expect(out).toContain(
      `${part('settings.toml')} names https://lab.example-net.ts.net:8446, and the orchestration part is at https://${NEW}:8446 now. The file is yours: change the address there, then run: systemctl --user restart ${APP}\n`,
    );
    // Nor the address of its pages, which no run writes: one that a person wrote under the old name is
    // named too, with where the pages are now. One under today's name is as it should be.
    const pages = `${mine.replace(BOX, NEW)}pages = "https://${BOX}:8448"\nmore = "https://${NEW}:8448"\n`;
    writeFileSync(part('settings.toml'), pages);
    expect(await command('up'), err).toBe(0);
    expect(text(part('settings.toml'))).toBe(pages);
    expect(out).toContain(
      `${part('settings.toml')} names https://${BOX}:8448, and the orchestration part is at https://${NEW}:8446 now, with its pages at https://${NEW}:8448. The file is yours: change the address there, then run: systemctl --user restart ${APP}\n`,
    );
  });

  it.each([
    ['the end of a line', 'box\nExecStartPre=/bin/false\n.example-net.ts.net'],
    ['a quote', 'bo"x.example-net.ts.net'],
    ['what stands for a match in a text put in its place', 'bo$&x.example-net.ts.net'],
    ['a backslash', 'bo\\x.example-net.ts.net'],
    ['what systemd reads as its own', 'bo%hx.example-net.ts.net'],
  ])(
    'refuses a name of this machine that is no DNS name, before anything is written: %s',
    async (_, name) => {
      onNet(bin, { 'status --json': NAMED(name) });
      const PUBLIC = [...ME, '--domain', 'brain.acme.test', '--with', 'orchestration'];
      expect(await command('up', ...PUBLIC)).toBe(1);
      expect(err).toContain(
        `Tailscale gives this machine the name ${JSON.stringify(name)} on your tailnet, which is no DNS name: the orchestration part is not set up under it.`,
      );
      expect(hostCalls(bin)).toEqual([]);
      expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([]);
      expect(existsSync(part())).toBe(false);
      expect(existsSync(unit())).toBe(false);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
      // Nor for a server that has the part already, whose machine is given such a name later.
      onNet(bin);
      expect(await command('up', ...PUBLIC), err).toBe(0);
      const before = [text(unit()), text(part('settings.toml'))];
      onNet(bin, { 'status --json': NAMED(name) });
      hostCalls(bin);
      expect(await command('up')).toBe(1);
      expect(err).toContain('which is no DNS name: the orchestration part is not set up under it.');
      expect(hostCalls(bin)).toEqual([]);
      expect([text(unit()), text(part('settings.toml'))]).toEqual(before);
    },
  );

  it('keeps its port also from a server whose settings forgot it', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    // A hand in settings.json: the server does not name the part, and its units are on this machine.
    const { orchestration: _, ...others } = settings();
    const forgot = `${JSON.stringify(others, null, 2)}\n`;
    const refused = async () => {
      writeFileSync(join(dir(), 'settings.json'), forgot);
      calls();
      expect(await command('up', '--port', '8766')).toBe(1);
      expect(err).toContain(
        'error: The orchestration part is on this machine, though the settings of this server do not name it, and has port 8766 of this machine. Give the server another one with --port. Or take the part off in the same run: --without orchestration\n',
      );
      expect(calls().filter((call) => /^(up|down|stop|run|pull) /.test(call))).toEqual([]);
      expect(text(join(dir(), 'settings.json'))).toBe(forgot);
    };
    await refused();
    // The same with its socket alone, and with no file of it while systemd still has its port.
    rmSync(unit());
    await refused();
    // The command that the sentence names takes off what is left of it: systemd lets go of the port,
    // by the socket's name as its unit has no file, and only then is the server given it.
    onNet(bin, {}, { among: true });
    const MIGRATE = 'run --rm --no-deps --no-TTY migrate';
    const takesOff = async (...more: string[]) => {
      writeFileSync(join(dir(), 'settings.json'), forgot);
      calls();
      expect(await command('up', '--without', 'orchestration', ...more), err).toBe(0);
      const made = calls();
      const stops = [`stop ${SOCKET}`, `stop ${APP}`, 'daemon-reload'].map(
        (call) => `systemctl --user ${call}`,
      );
      expect(made.filter((call) => /^systemctl --user (stop|disable|daemon)/.test(call))).toEqual(
        stops,
      );
      expect(existsSync(unit(SOCKET))).toBe(false);
      return made.indexOf(stops[0] as string) - made.indexOf(MIGRATE);
    };
    expect(await takesOff('--port', '8766')).toBeLessThan(0);
    expect(settings().port).toBe(8766);
    rmSync(join(home, '.config'), { recursive: true });
    await refused();
    // Also in a run that gives the server no other port: systemd does not go on having this one.
    await takesOff();
    await refused();
    // Nothing of it is here: the port is the server's to take.
    onHost(bin, ['systemctl --user is-active', { out: 'inactive\n', code: 3 }]);
    writeFileSync(join(dir(), 'settings.json'), forgot);
    expect(await command('up', '--port', '8766'), err).toBe(0);
    expect(settings().port).toBe(8766);
  });

  it('is in what status says, and down stops it', async () => {
    expect(await command('up', ...WITH), err).toBe(0);
    hostCalls(bin);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`  orchestration  running at https://${BOX}:8446\n`);
    onHost(bin, ['systemctl --user is-active', { out: 'failed\n', code: 3 }]);
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  stopped');
    onHost(bin, ['systemctl --user is-active', { code: 1, err: 'No medium found' }]);
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  not known: systemd does not answer this user');
    // Also when the settings do not know of it, as after `restore --back` to a server from before it.
    const { orchestration: _, ...others } = settings();
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(others));
    onHost(bin);
    expect(await command('status'), out).toBe(0);
    expect(out).toContain('  orchestration  running\n');
    const stops = [
      `systemctl --user disable --now ${TIMER} ${SOCKET} ${APP}`,
      `systemctl --user stop ${COLLECT}`,
    ];
    expect(await command('down'), err).toBe(0);
    expect(hostCalls(bin)).toEqual(stops);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(hostCalls(bin)).toEqual([...stops, 'systemctl --user daemon-reload']);
    expect(existsSync(unit())).toBe(false);
  });

  it('is started by hand after a restore, which says so', async () => {
    const old = ['--dir', join(home, 'old'), '--recovery-key-file', 'old.pem'];
    expect(await command('up', ...WITH, ...old), err).toBe(0);
    writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
    give({ key: join(home, 'old.pem') });
    expect(await run(), err).toBe(0);
    expect(out).toContain('The orchestration part is not in the backups.');
  });
});
