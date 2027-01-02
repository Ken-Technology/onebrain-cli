import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderUnits, GATE as STARTS_GATE } from '../src/server/orchestration.ts';
import { program } from '../src/server/program.ts';
import type { Saved } from '../src/server/settings.ts';
import { hostCalls, onHost, PYTHON } from './support/fake-host.ts';
import { BOX, leads, onNet, tailscaleCalls } from './support/fake-tailscale.ts';
import { answers, around, bin, command, dir, err, home, out } from './support/restore-bench.ts';

// The web terminal that `onebrain server up --with orchestration` brings where `ttyd` is installed.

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

const ON = [
  ...['--email', 'Boss@acme.test', '--team', 'Acme Inc', '--domain', BOX],
  ...['--with', 'orchestration'],
];
const APP = 'onebrain-orchestration.service';
const SHARE = 'onebrain-orchestration-share.service';
const SHARE_SOCKET = 'onebrain-orchestration-share.socket';
const TERM = 'onebrain-orchestration-term.service';
const TERM_SOCKET = 'onebrain-orchestration-term.socket';
const TIMERS = 'onebrain-orchestration-collect.timer onebrain-orchestration-copy.timer';
const PART = 'http://127.0.0.1:8766';
const GATE = 'http://127.0.0.1:7682';
/** Where the tailnet leads with the server and the part on it, and with the terminal too. */
const BOTH = { 443: 'http://127.0.0.1:8787', 8446: PART, 8448: PART };
const ALL = { ...BOTH, 8447: GATE };
const part = (...path: string[]) => join(home, '.onebrain-orchestration', ...path);
const unit = (name: string) => join(home, '.config/systemd/user', name);
const text = (path: string) => readFileSync(path, 'utf8');
type Answers = Parameters<typeof onHost>[1][];
/** A machine with `ttyd`, but for what `more` answers. */
const withTtyd = (...more: Answers) =>
  onHost(bin, ...more, ['python3', PYTHON({ ttyd: '/usr/bin/ttyd' })]);
const INSTALL = '  There is no web terminal. Install ttyd, a package of most systems, and run this';

describe.skipIf(process.platform === 'win32')('the web terminal', () => {
  beforeEach(() => {
    withTtyd();
    onNet(bin, {}, { keeps: true });
    answers(['^create ', { out: 'made-id\n' }]);
  });

  it('is there where ttyd is, for the owner alone, and goes with it', async () => {
    expect(await command('up', ...ON), err).toBe(0);
    expect(out).not.toContain('web terminal');
    const made = hostCalls(bin);
    expect(made.find((call) => call.includes(' enable '))).toContain(` ${TERM_SOCKET} ${TERM} `);
    expect(made.slice(-4)).toEqual([
      `systemctl --user restart ${SHARE}`,
      `systemctl --user restart ${TERM}`,
      `systemctl --user restart ${APP}`,
      `systemctl --user restart ${TIMERS}`,
    ]);
    expect(leads(bin)).toEqual(ALL);
    expect(text(unit(APP))).toContain(`Environment="PULSE_TERMINAL=https://${BOX}:8447/?arg="\n`);
    const [code = ''] = readdirSync(part('code'));
    const lines = text(unit(TERM)).split('\n');
    const own = '%t/ttyd-pulse';
    for (const line of [
      `Requires=${TERM_SOCKET}`,
      `After=${TERM_SOCKET}`,
      'RuntimeDirectory=ttyd-pulse',
      'RuntimeDirectoryMode=0700',
      `WorkingDirectory=${part('code', code)}`,
      // What the script that attaches reads: the machines of the settings, and the app's own database.
      `Environment="PULSE_DATA_DIR=${part('data')}"`,
      `Environment="PULSE_SETTINGS=${part('settings.toml')}"`,
      `ExecStartPre="/usr/bin/python3" deploy/term-page.py "/usr/bin/ttyd" ${own}/index.html`,
    ]) {
      expect(lines).toContain(line);
    }
    const starts = lines.find((line) => line.startsWith('ExecStart=')) as string;
    expect(starts.startsWith('ExecStart="/usr/bin/python3" -c "import ')).toBe(true);
    expect(starts.split('" deploy/ttyd-gate ')[1]).toBe(
      [
        `--listen 127.0.0.1:7682 --upstream ${own}/ttyd.sock --port 8447`,
        `"--login=boss@acme.test" --frame-ancestors https://${BOX}:8446`,
        `-- "/usr/bin/ttyd" --interface ${own}/ttyd.sock --index ${own}/index.html --writable`,
        `--url-arg "${part('code', code)}/deploy/term-attach.sh"`,
      ].join(' '),
    );
    // systemd has its port, as it has the board's.
    const socket = text(unit(TERM_SOCKET)).split('\n');
    expect(socket.filter((line) => line.startsWith('Listen'))).toEqual([
      'ListenStream=127.0.0.1:7682',
    ]);
    for (const line of ['StartLimitIntervalSec=0', 'TriggerLimitIntervalSec=0']) {
      expect(socket).toContain(line);
    }
    // Another owner of the board is the terminal's too, in the same run. Its port is its own by now.
    withTtyd(['python3', PYTHON({ ttyd: '/usr/bin/ttyd', taken: [8766, 8765, 7682] })]);
    expect(await command('up', '--owner', 'ana@acme.test'), err).toBe(0);
    expect(text(unit(TERM))).toContain(' "--login=ana@acme.test" ');
    expect(leads(bin)).toEqual(ALL);
    // Without ttyd it goes, and its address with it.
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(INSTALL);
    for (const name of [TERM, TERM_SOCKET]) expect(existsSync(unit(name)), name).toBe(false);
    expect(hostCalls(bin)).toContain(`systemctl --user disable --now ${TERM_SOCKET} ${TERM}`);
    expect(text(unit(APP))).not.toContain('PULSE_TERMINAL');
    expect(leads(bin)).toEqual(BOTH);
    // And with the part, as it stops with it.
    withTtyd();
    expect(await command('up'), err).toBe(0);
    expect(await command('down'), err).toBe(0);
    expect(leads(bin)).toEqual({});
    expect(hostCalls(bin).at(-2)).toContain(` ${TERM_SOCKET} ${TERM} `);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(readdirSync(join(unit(APP), '..'))).toEqual([]);
  });

  it('is left out where it cannot run, and one line says why', async () => {
    onHost(bin);
    expect(await command('up', ...ON), err).toBe(0);
    expect(out).toContain(INSTALL);
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('web terminal'); // who runs the part without one knows it
    const without = async (why: string) => {
      tailscaleCalls(bin);
      expect(await command('up'), err).toBe(0);
      expect(out).toContain(`  There is no web terminal. ${why}`);
      expect(existsSync(unit(TERM))).toBe(false);
      expect(tailscaleCalls(bin).join('\n')).not.toContain('--https=8447');
    };
    // Somebody else's address at its port, also one that leads where the terminal's would.
    withTtyd();
    for (const theirs of ['http://127.0.0.1:3000', GATE]) {
      leads(bin, { ...BOTH, 8447: theirs });
      await without(`Port 8447 of ${BOX} leads to ${theirs} already.`);
      expect(leads(bin)).toEqual({ ...BOTH, 8447: theirs });
    }
    // It stays when the part goes, and is nobody's to ask about.
    expect(await command('down'), err).toBe(0);
    expect(leads(bin)).toEqual({ 8447: GATE });
    expect(out + err).not.toContain('8447');
    leads(bin, {});
    withTtyd(
      [`systemctl --user is-active ${TERM_SOCKET}`, { out: 'inactive\n', code: 3 }],
      ['python3', PYTHON({ ttyd: '/usr/bin/ttyd', taken: [7682] })],
    );
    await without('Another program has port 7682 of this machine.');
  });

  it('takes nothing back when it does not start, and is not on the tailnet then', async () => {
    const why = `  The web terminal does not run, and is not on your tailnet. This says why: journalctl --user --unit ${TERM_SOCKET} --unit ${TERM}\n`;
    // Refused by systemd while an older one runs on, for an owner of before: that one is not it either.
    withTtyd([`systemctl --user restart ${TERM}`, { code: 1, err: 'a bad unit file setting\n' }]);
    expect(await command('up', ...ON), err).toBe(0);
    expect(out).toContain(why);
    expect(leads(bin)).toEqual(BOTH);
    withTtyd();
    expect(await command('up'), err).toBe(0);
    expect(leads(bin)).toEqual(ALL);
    // It ends again and again, as when the gate cannot start.
    const ends = { out: 'activating\n', code: 3 };
    onHost(bin, [`systemctl --user is-active ${TERM}`, ends], ['python3', PYTHON({ ttyd: '/t' })]);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(why);
    expect(leads(bin)).toEqual(BOTH);
    // And systemd may lose its port, which is then anyone's, while the gate still runs.
    withTtyd([`systemctl --user is-active ${TERM_SOCKET}`, { out: 'failed\n', code: 3 }]);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(why);
    expect(leads(bin)).toEqual(BOTH);
    // And Tailscale may refuse its address alone.
    withTtyd();
    const refuses = { [`serve --bg --https=8447 ${GATE}`]: { code: 1, err: 'not this one\n' } };
    onNet(bin, refuses, { keeps: true });
    expect(await command('up'), err).toBe(0);
    expect(out).toContain('  The web terminal is not on your tailnet: not this one\n');
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446`);
    expect(leads(bin)).toEqual(BOTH);
  });

  it('comes back with the version that ran before, and its address goes where its port is lost', async () => {
    expect(await command('up', ...ON), err).toBe(0);
    const before = text(unit(TERM));
    const well = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/') || text(unit(TERM)) === before;
    expect(await command('up', '--owner', 'ana@acme.test')).toBe(1);
    expect(err).toContain('The one that ran before is started again.');
    expect(err).toContain(`\nhttps://${BOX}:8447 leads to the orchestration part on your tailnet.`);
    expect(text(unit(TERM))).toBe(before);
    expect(leads(bin)).toEqual(ALL);
    around.answers = well;
    // Its port is anyone's now. `status` says so, and a run that fails early on takes the address off.
    withTtyd([`systemctl --user is-active ${TERM_SOCKET}`, { out: 'inactive\n', code: 3 }]);
    answers(['ps --all --format json', { out: '[]' }], ['cat .*/backup\\.json', { out: '{}' }]);
    expect(await command('status')).toBe(1);
    // Of its own address alone: systemd still has the ports that the board's two lead to.
    expect(err).toBe(
      `https://${BOX}:8447, of the orchestration part, is still on your tailnet, and nothing of it answers there now: it leads to a port of this machine that any program here can take. This takes it off: npx @useonebrain/cli server down (and this brings the part back: npx @useonebrain/cli server up)\n`,
    );
    answers(['migrate$', { code: 1, err: 'the migration did not run' }]);
    expect(await command('up')).toBe(1);
    expect(err).toContain(`\nhttps://${BOX}:8447 is not on your tailnet.`);
    expect(leads(bin)).toEqual(BOTH);
  });

  it('is in what status says under the board, as the pages are, and neither changes how that ends', async () => {
    expect(await command('up', ...ON), err).toBe(0);
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    const board = `  orchestration  running at https://${BOX}:8446\n`;
    const pages = (how: string) => `    pages        ${how}\n`;
    const terminal = (how: string) => `    terminal     ${how}\n`;
    const PAGES_RUN = pages(`running at https://${BOX}:8448`);
    const TERMINAL_RUNS = terminal(`running at https://${BOX}:8447`);
    const why = (socket: string, server: string) =>
      `stopped. This says why: journalctl --user --unit ${socket} --unit ${server}`;
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}${PAGES_RUN}${TERMINAL_RUNS}The last full backup`);
    // Either may be stopped while the board runs: its line says so, and status ends as the board does.
    const failed = { out: 'failed\n', code: 3 };
    withTtyd([`systemctl --user is-active ${SHARE}`, failed]);
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}${pages(why(SHARE_SOCKET, SHARE))}${TERMINAL_RUNS}`);
    withTtyd([`systemctl --user is-active ${TERM}`, failed]);
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}${PAGES_RUN}${terminal(why(TERM_SOCKET, TERM))}`);
    expect(err).toBe('');
    // An address is said only of what the tailnet serves. The pages were stopped when `up` ran, which
    // left their address off it, and a hand started them since: they run, and nothing opens there.
    const again = (...more: Answers) => {
      withTtyd(...more);
      answers(['^create ', { out: 'made-id\n' }]);
      return command('up');
    };
    const asked = () =>
      answers(
        ['ps --all --format json', { out: JSON.stringify(well) }],
        ['cat .*/backup\\.json', { out: '{}' }],
      );
    expect(await again([`systemctl --user is-active ${SHARE}`, failed]), err).toBe(0);
    withTtyd();
    asked();
    expect(await command('status'), out).toBe(0);
    const offIt =
      'running, but not on your tailnet. This puts it there: npx @useonebrain/cli server up';
    expect(out).toContain(`${board}${pages(offIt)}${TERMINAL_RUNS}The last full backup`);
    // The next `up` puts it there, and status says where.
    expect(await again(), err).toBe(0);
    asked();
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}${PAGES_RUN}${TERMINAL_RUNS}The last full backup`);
    // A socket that systemd lost stops it too. What its address leads to then, the last look says.
    withTtyd([`systemctl --user is-active ${SHARE_SOCKET}`, failed]);
    expect(await command('status')).toBe(1);
    expect(out).toContain(`${board}${pages(why(SHARE_SOCKET, SHARE))}${TERMINAL_RUNS}`);
    const lost = `https://${BOX}:8448, of the orchestration part, is still on `;
    expect(err.startsWith(lost), err).toBe(true);
    withTtyd([`systemctl --user is-active ${TERM_SOCKET}`, failed]);
    expect(await command('status')).toBe(1);
    expect(out).toContain(`${board}${PAGES_RUN}${terminal(why(TERM_SOCKET, TERM))}`);
    // A board that is stopped has neither line: both are reached through it, or after it.
    withTtyd([`systemctl --user is-active ${APP}`, failed]);
    expect(await command('status')).toBe(1);
    expect(out).toContain('  orchestration  stopped\nThe last full backup');
    // Settings that do not know of the part have no address for any of the three.
    const all = JSON.parse(text(join(dir(), 'settings.json')));
    const { orchestration: _, ...others } = all;
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(others));
    withTtyd();
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(
      `  orchestration  running\n${pages('running')}${terminal('running')}The `,
    );
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(all));
    // An install without ttyd has no line for the terminal.
    onHost(bin);
    answers(['^create ', { out: 'made-id\n' }]);
    expect(await command('up'), err).toBe(0);
    answers(
      ['ps --all --format json', { out: JSON.stringify(well) }],
      ['cat .*/backup\\.json', { out: '{}' }],
    );
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}${PAGES_RUN}The last full backup`);
    expect(out).not.toContain('terminal');
    // And a board from before the pages has no line for them: no unit of theirs could say why.
    rmSync(unit(SHARE));
    expect(await command('status'), out).toBe(0);
    expect(out).toContain(`${board}The last full backup`);
  });

  describe('says in status of the board, the pages and the terminal what the tailnet serves', () => {
    const services = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    const well = services.map((Service) => ({ Service, State: 'running' }));
    /** `status` of a server whose services all run. Its lines of the part, and how it ended. */
    const status = async () => {
      answers(
        ['ps --all --format json', { out: JSON.stringify(well) }],
        ['cat .*/backup\\.json', { out: '{}' }],
      );
      const code = await command('status');
      const [, lines = ''] = /\n( {2}orchestration {2}[\s\S]*)The last full backup/.exec(out) ?? [];
      return { code, lines };
    };
    const lines = (board: string, pages: string, terminal: string) =>
      `  orchestration  ${board}\n    pages        ${pages}\n    terminal     ${terminal}\n`;
    const AT = (port: number) => `running at https://${BOX}:${port}`;
    const ALL_SERVED = lines(AT(8446), AT(8448), AT(8447));
    const UP = 'npx @useonebrain/cli server up';
    const PUT = `running, but not on your tailnet. This puts it there: ${UP}`;
    const UNASKED = 'running. Tailscale does not say whether it is on your tailnet';
    const HELD = (port: number, to: string) =>
      `running, but not on your tailnet: Port ${port} of ${BOX} leads to ${to} already. Free it: tailscale serve --https=${port} --set-path=/ off (and this then puts it there: ${UP})`;
    const note = () => join(dir(), 'tailnet.json');

    it('whatever became of the note that a run wrote of them', async () => {
      expect(await command('up', ...ON), err).toBe(0);
      expect(await status()).toEqual({ code: 0, lines: ALL_SERVED });
      const wrote = text(note());
      const elsewhere = join(home, 'a text of theirs');
      writeFileSync(elsewhere, 'mine');
      // The note is what `up` goes by when it takes an address off. What is served is Tailscale's to say.
      for (const [how, put] of [
        ['missing', () => {}],
        ['a file that nobody may read', () => writeFileSync(note(), wrote, { mode: 0 })],
        ['no JSON', () => writeFileSync(note(), 'not what a run wrote\n')],
        ['a folder', () => mkdirSync(note())],
        ['a link', () => symlinkSync(elsewhere, note())],
        [
          'of a server alone',
          () =>
            writeFileSync(
              note(),
              JSON.stringify({ domain: BOX, port: 443, to: 'http://127.0.0.1:8787' }),
            ),
        ],
      ] as const) {
        rmSync(note(), { recursive: true, force: true });
        put();
        expect(await status(), how).toEqual({ code: 0, lines: ALL_SERVED });
        expect(err, how).toBe('');
      }
      expect(text(elsewhere)).toBe('mine');
      rmSync(note());
      writeFileSync(note(), wrote);
      // The note still has them, and a hand took them off the tailnet: none of the three has an
      // address, and `up` puts each back.
      leads(bin, { 443: ALL[443], 8446: PART });
      expect(await status()).toEqual({ code: 0, lines: lines(AT(8446), PUT, PUT) });
      leads(bin, { 443: ALL[443] });
      expect(await status()).toEqual({ code: 0, lines: lines(PUT, PUT, PUT) });
      expect(err).toBe('');
      expect(text(note())).toBe(wrote);
    });

    it('also of an address that a hand put there, and of one that leads elsewhere', async () => {
      // The pages and the terminal were stopped when `up` ran: no run put their addresses there.
      const failed = { out: 'failed\n', code: 3 };
      withTtyd(
        [`systemctl --user is-active ${SHARE}`, failed],
        [`systemctl --user is-active ${TERM}`, failed],
      );
      expect(await command('up', ...ON), err).toBe(0);
      expect(leads(bin)).toEqual({ 443: ALL[443], 8446: PART });
      withTtyd();
      expect(await status()).toEqual({ code: 0, lines: lines(AT(8446), PUT, PUT) });
      // A hand put them there, to the ports of this machine that they lead to: that is where they are.
      const wrote = text(note());
      leads(bin, ALL);
      expect(await status()).toEqual({ code: 0, lines: ALL_SERVED });
      expect(text(note())).toBe(wrote);
      // And one that leads to another program is not the part's. `up` would not put it there, so
      // the line does not say that it would: it says what has the port, in the words of `up`, and
      // names `up` as what puts it there once the port is free, where `up` says to run it again.
      const theirs = 'http://127.0.0.1:3000';
      leads(bin, { ...ALL, 8448: theirs, 8447: PART });
      expect(await status()).toEqual({
        code: 0,
        lines: lines(AT(8446), HELD(8448, theirs), HELD(8447, PART)),
      });
      expect(out).not.toContain('This puts it there');
      answers(['^create ', { out: 'made-id\n' }]);
      expect(await command('up')).toBe(1);
      expect(err).toContain(
        `Port 8448 of ${BOX} leads to ${theirs} already. Free it, then run this again: tailscale serve --https=8448 --set-path=/ off`,
      );
      // What Tailscale names there is another program's word: no sign of it steers the terminal.
      const odd = 'http://127.0.0.1:3000/\u001b[2J\u202e\u0007';
      leads(bin, { ...ALL, 8448: odd });
      const said = await status();
      expect(said.lines).toBe(
        lines(AT(8446), HELD(8448, 'http://127.0.0.1:3000/\\u001b[2J\\u202e\\u0007'), AT(8447)),
      );
      for (const sign of ['\u001b', '\u202e', '\u0007']) expect(out).not.toContain(sign);
      // Nor does it move the command that frees the port: what stands there reads like the end of `up`'s line.
      const like =
        'http://127.0.0.1:3000/ already. Free it, then run this again: tailscale serve reset off';
      leads(bin, { ...ALL, 8448: like });
      expect((await status()).lines).toBe(lines(AT(8446), HELD(8448, like), AT(8447)));
    });

    it('and names up in place of "run this again" where Funnel or a serve in a terminal has a port', async () => {
      expect(await command('up', ...ON), err).toBe(0);
      const FUNNEL = (port: number) =>
        `Tailscale Funnel opens port ${port} of ${BOX} to the internet. Move what needs that to another port`;
      const SESSION = (port: number) =>
        `A tailscale serve that runs in a terminal has port ${port} of ${BOX}, and nothing else answers there while it does. End it`;
      const SHOWS = '. This shows it: tailscale funnel status';
      const THEN = ` (and this then puts it there: ${UP})`;
      const kinds = [
        {
          has: (port: number) => ({ AllowFunnel: { [`${BOX}:${port}`]: true } }),
          says: (port: number) => `${FUNNEL(port)}${SHOWS}${THEN}`,
          upSays: (port: number) => `${FUNNEL(port)}, then run this again${SHOWS}`,
        },
        {
          // On a path that is not the root: what has the root is said as a port that leads elsewhere.
          has: (port: number) => {
            const site = { Handlers: { '/files': { Proxy: 'http://127.0.0.1:3000' } } };
            const web = { [`${BOX}:${port}`]: site };
            return { Foreground: { one: { TCP: { [port]: { HTTPS: true } }, Web: web } } };
          },
          says: (port: number) => `${SESSION(port)}${THEN}`,
          upSays: (port: number) => `${SESSION(port)}, then run this again.`,
        },
      ];
      const serves = (said: object) =>
        onNet(bin, { 'serve status --json': { out: JSON.stringify(said) } }, { keeps: true });
      for (const { has, says } of kinds) {
        for (const port of [8446, 8448, 8447]) {
          serves(has(port));
          const how = (one: number) =>
            one === port ? `running, but not on your tailnet: ${says(port)}` : PUT;
          expect(await status()).toEqual({
            code: 0,
            lines: lines(how(8446), how(8448), how(8447)),
          });
          expect(out).not.toContain('run this again');
        }
      }
      // `up` itself says it as ever. The terminal's keeps nothing else from its place: a line says it.
      for (const { has, upSays } of kinds) {
        for (const port of [8446, 8448, 8447]) {
          serves(has(port));
          answers(['^create ', { out: 'made-id\n' }]);
          expect(await command('up'), `${port} ${err}`).toBe(port === 8447 ? 0 : 1);
          expect(port === 8447 ? out : err).toContain(`${upSays(port)}\n`);
        }
      }
    });

    it('and leaves the words of what has a port as they are, also where they end as a line of up does', async () => {
      expect(await command('up', ...ON), err).toBe(0);
      for (const ending of [
        'Free it, then run this again: tailscale serve --https=1 --set-path=/ off',
        'Move what needs that to another port, then run this again. This shows it: tailscale funnel status',
        'End it, then run this again.',
      ]) {
        const theirs = `http://127.0.0.1:3000/ ${ending}`;
        leads(bin, { ...ALL, 8448: theirs });
        expect((await status()).lines).toBe(lines(AT(8446), HELD(8448, theirs), AT(8447)));
      }
    });

    it('and names no address where Tailscale does not say', async () => {
      expect(await command('up', ...ON), err).toBe(0);
      const answer = (given: Record<string, unknown>) => () =>
        onNet(bin, { 'serve status --json': given }, { keeps: true });
      for (const [how, put] of [
        ['no tailscale on this machine', () => rmSync(join(bin, 'tailscale'))],
        ['an error', answer({ code: 1, err: 'failed to connect to local tailscaled\n' })],
        ['no answer at all', answer({ out: '' })],
        ['an answer that is no JSON', answer({ out: 'Serve is not enabled\n' })],
        ['an answer of another build', answer({ out: '{"TCP":{"8448":5}}' })],
      ] as const) {
        put();
        for (const noted of [true, false]) {
          const wrote = text(note());
          if (!noted) rmSync(note());
          const said = await status();
          expect(said.lines, how).toBe(lines(UNASKED, UNASKED, UNASKED));
          expect(out, how).not.toMatch(/:84\d\d/);
          expect(out, how).not.toContain(UP);
          writeFileSync(note(), wrote);
        }
        onNet(bin, {}, { keeps: true });
      }
      expect(await status()).toEqual({ code: 0, lines: ALL_SERVED });
    });

    it('and waits for Tailscale no longer than the last look does', async () => {
      expect(await command('up', ...ON), err).toBe(0);
      rmSync(note()); // the last look then asks nothing itself
      // It gives no answer for a minute.
      onNet(bin, { 'serve status --json': { hangs: true } }, { keeps: true });
      tailscaleCalls(bin);
      const from = Date.now();
      const said = await status();
      expect(Date.now() - from).toBeLessThan(40_000);
      expect(said).toEqual({ code: 0, lines: lines(UNASKED, UNASKED, UNASKED) });
      // One question for the three lines, and not one each.
      expect(tailscaleCalls(bin).filter((call) => call === 'serve status --json')).toHaveLength(1);
    }, 120_000);
  });

  it('has its port kept from the server, as the ones of the board and its pages', async () => {
    expect(await command('up', ...ON, '--port', '7682')).toBe(1);
    expect(err).toContain(
      'The orchestration part needs port 7682 of this machine. Give the server another one with --port.',
    );
    expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
  });

  describe('has units that say of a path what it is', () => {
    const saved = { version: '1.2.3', domain: BOX, orchestration: { owner: 'boss@acme.test' } };
    /** `python` is a program of any machine here: systemd looks whether it can run it. */
    const unitsOf = ({ ttyd = '/usr/bin/ttyd', python = '/bin/sh', all = part() } = {}) =>
      renderUnits(saved as Saved, { at: BOX, python, ttyd }, all, join(all, 'code/1.2.3-a'));
    /** What each line of a unit sets. systemd ends a line at a carriage return as at a line feed. */
    const lines = (unit = '') => unit.split(/[\r\n]/).map((line) => line.replace(/=.*/, ''));
    /** What systemd says of them, or null on a machine without it. Other units of the machine count for nothing. */
    function judged(units: Record<string, string>): string | null {
      const folder = join(home, 'units');
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder);
      const files = Object.entries(units).map(([name, content]) => {
        writeFileSync(join(folder, name), content);
        return join(folder, name);
      });
      // An empty folder that is there: systemd 259 looks at no unit without one, and says so of none.
      const runtime = join(home, 'runtime');
      mkdirSync(runtime, { recursive: true });
      const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtime };
      const args = ['--user', 'verify', ...files];
      const { error, stdout, stderr } = spawnSync('systemd-analyze', args, {
        env,
        encoding: 'utf8',
      });
      const said = `${stdout}${stderr}`.split('\n');
      return error
        ? null
        : said.filter((line) => line.includes('onebrain-orchestration')).join('\n');
    }

    for (const [end, what] of [
      ['\r', 'a carriage return'],
      ['\n', 'a line feed'],
    ] as const) {
      it(`with ${what} in it, each setting is one line still`, () => {
        const plain = unitsOf();
        expect(Object.keys(plain)).toHaveLength(10);
        expect(judged(plain) ?? '').toBe('');
        const odd = `/odd${end}ExecStartPost=/bin/false x`;
        for (const one of [
          { ttyd: `${odd}/ttyd` },
          { all: `${odd}/part` },
          { python: `${odd}/sh` },
        ]) {
          const units = unitsOf(one);
          const where = Object.keys(one).join();
          for (const [name, unit] of Object.entries(units)) {
            expect(lines(unit), `${where}, ${name}`).toEqual(lines(plain[name]));
          }
          const said = judged(units);
          if (said === null) continue;
          if (!('python' in one)) expect(said, where).toBe('');
          // systemd starts no program with such a sign in its own name, however the line has it.
          else {
            const why = [...said.matchAll(/^\S+\.service:\d+: ([^:]+)/gm)].map(([, is = '']) => is);
            // It says "name" up to version 255 and "path" from 257 on.
            const same = why.map((is) => is.replace(/^Executable path /, 'Executable name '));
            expect(new Set(same)).toEqual(new Set(['Executable name contains special characters']));
          }
        }
      });
    }

    it('with a $ in it, systemd puts nothing in its place', () => {
      const unit = unitsOf({ ttyd: '/opt/$HOME/ttyd', all: '/srv/$HOME/part' })[TERM] ?? '';
      const [before = '', starts = ''] = unit.split('\n').filter((line) => /^ExecStart/.test(line));
      expect(before).toContain(' "/opt/$$HOME/ttyd" ');
      expect(starts).toContain(' -- "/opt/$$HOME/ttyd" --interface ');
      expect(starts).toContain(' --url-arg "/srv/$$HOME/part/code/1.2.3-a/deploy/term-attach.sh"');
      expect(before + starts).not.toMatch(/(?<!\$)\$HOME/);
      // It reads none in what is no command.
      expect(unit).toContain('\nEnvironment="PULSE_DATA_DIR=/srv/$HOME/part/data"\n');
    });
  });
});

// The start of the gate itself, with the real Python: what the stand-ins above only write down.
const python = program('python3', process.env);
const here = process.platform === 'linux' && (await python('--version')).code === 0;
describe.skipIf(!here)('the gate of the web terminal', () => {
  /**
   * Starts a program as systemd starts a unit's: descriptor 3 is the socket, LISTEN_PID is the id of the
   * process, which stays through the exec, or `pid`, and LISTEN_FDS says how many sockets came.
   */
  const AS_UNIT = `import os, sys
pid, count = sys.argv[1:3]
if pid: os.environ["LISTEN_PID"] = str(os.getpid()) if pid == "own" else pid
if count: os.environ.update(LISTEN_FDS=count, LISTEN_FDNAMES="x.socket")
os.execv(sys.executable, [sys.executable, "-c", *sys.argv[3:]])`;
  /**
   * A gate as deploy/ttyd-gate is one in what counts here: it takes the port that it is told, then starts
   * ttyd, which leaves the file in the second argument. It prints the port it has, what ttyd finds of
   * systemd's variables, and its own arguments.
   */
  const A_GATE = `import socketserver, subprocess, sys
class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
server = Server(("127.0.0.1", int(sys.argv[1])), socketserver.BaseRequestHandler)
ttyd = "import os, sys; open(sys.argv[1], 'w').close(); print(sorted(name for name in os.environ if name.startswith('LISTEN_')))"
seen = subprocess.run([sys.executable, "-c", ttyd, sys.argv[2]], capture_output=True, text=True).stdout.strip()
print(server.server_address[1], seen, sys.argv, flush=True)`;
  const REFUSES = `systemd did not hand this process the port of the web terminal. It starts as its unit alone: systemctl --user restart ${TERM}\n`;
  /** The file that the stand-in for ttyd leaves when it is started. */
  const started = () => join(home, 'ttyd-started');
  const gateFile = () => {
    const gate = join(home, 'a-gate.py');
    writeFileSync(gate, A_GATE);
    return gate;
  };

  it('goes on only with the one port that systemd handed to it, and tells ttyd nothing of it', async () => {
    const gate = gateFile();
    const listen = async () => {
      const server = createServer();
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const { fd } = (server as unknown as { _handle: { fd: number } })._handle;
      return { server, fd, port: (server.address() as AddressInfo).port };
    };
    const held = await listen();
    const other = await listen();
    /**
     * The gate, told the port that systemd has for it, as its unit tells it: what it does with the one
     * in descriptor 3. It cannot take that port itself, which is held.
     */
    const start = (pid: string, count: string, ...more: number[]) => {
      const told = [gate, String(held.port), started()];
      const args = ['-c', AS_UNIT, pid, count, STARTS_GATE, ...told];
      const stdio = ['ignore', 'pipe', 'pipe', held.fd, ...more] as const;
      const { status, stdout, stderr } = spawnSync('python3', args, {
        stdio: [...stdio],
        encoding: 'utf8',
        timeout: 60_000,
      });
      return [status, stdout, stderr];
    };
    try {
      // As its unit: at the port that systemd has, with its own arguments, and ttyd hears of no socket.
      expect(start('own', '1')).toEqual([
        0,
        `${held.port} [] ['${gate}', '${held.port}', '${started()}']\n`,
        '',
      ]);
      expect(existsSync(started())).toBe(true);
      rmSync(started());
      // Any other way it ends with a sentence, before the gate is read: descriptor 3 may be anything.
      for (const [how, pid, count, ...more] of [
        ['the socket of another process', String(process.pid), '1'],
        ['no word of systemd', '', ''],
        ['no process named', '', '1'],
        ['no count', 'own', ''],
        ['two sockets', 'own', '2', other.fd],
      ] as const) {
        expect(start(pid, count, ...more), how).toEqual([1, '', REFUSES]);
        expect(existsSync(started()), how).toBe(false);
      }
    } finally {
      held.server.close();
      other.server.close();
    }
  });

  /**
   * Becomes the gate as a unit's program, with what `kind` names in descriptor 3, and tells the gate a
   * port of 127.0.0.1 that is free: a gate that took no heed of descriptor 3 would start there. Ends
   * with 77 where this machine cannot make that kind.
   */
  const WITH_AT_3 = `import os, socket, sys, tempfile
kind, gate = sys.argv[1], sys.argv[2:]
def tcp(at, family=socket.AF_INET, listens=True):
    one = socket.socket(family, socket.SOCK_STREAM)
    one.bind(at)
    if listens:
        one.listen()
    return one
def free():
    with tcp(("127.0.0.1", 0)) as one:
        return one.getsockname()[1]
def unix():
    one = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    one.bind(os.path.join(tempfile.mkdtemp(), "gate.sock"))
    one.listen()
    return one
def udp(port):
    one = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    one.bind(("127.0.0.1", port))
    return one
port = free()
try:
    at3 = {
        "its own": lambda: tcp(("127.0.0.1", port)),
        "another port": lambda: tcp(("127.0.0.1", 0)),
        "bound, and not listening": lambda: tcp(("127.0.0.1", port), listens=False),
        "every address of this machine": lambda: tcp(("0.0.0.0", port)),
        "IPv6": lambda: tcp(("::1", port), socket.AF_INET6),
        "not bound": lambda: socket.socket(),
        "a UNIX socket": unix,
        "UDP": lambda: udp(port),
        "a file": lambda: open(gate[1]),
        "a pipe": lambda: os.fdopen(os.pipe()[0]),
        "nothing": lambda: None,
    }[kind]()
except OSError:
    sys.exit(77)
if at3 is None:
    os.closerange(3, 4)
elif at3.fileno() != 3:
    os.dup2(at3.fileno(), 3)
if at3 is not None:
    os.set_inheritable(3, True)
os.environ.update(LISTEN_PID=str(os.getpid()), LISTEN_FDS="1", LISTEN_FDNAMES="x.socket")
os.execv(sys.executable, [sys.executable, "-c", gate[0], gate[1], str(port), gate[2]])`;

  it('takes from systemd only a TCP socket that listens at the address it is told, and starts no ttyd else', () => {
    const gate = gateFile();
    const start = (kind: string) => {
      rmSync(started(), { force: true });
      const args = ['-c', WITH_AT_3, kind, STARTS_GATE, gate, started()];
      const { status, stdout, stderr } = spawnSync('python3', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 60_000,
      });
      return { status, stdout, stderr, ttyd: existsSync(started()) };
    };
    // The stand-in is as systemd in what counts: with the socket of the unit there, the gate starts.
    const own = start('its own');
    expect(own).toMatchObject({ status: 0, stderr: '', ttyd: true });
    expect(own.stdout).toMatch(/^(\d+) \[\] \['[^']+', '\1', '[^']+'\]\n$/);
    // Anything else there is not the port of the terminal, whatever the variables say: the one
    // sentence, no trace of the program, and no ttyd.
    const made: string[] = [];
    for (const kind of [
      'another port',
      'bound, and not listening',
      'every address of this machine',
      'IPv6',
      'not bound',
      'a UNIX socket',
      'UDP',
      'a file',
      'a pipe',
      'nothing',
    ]) {
      const said = start(kind);
      if (said.status === 77 && kind === 'IPv6') continue; // a machine without it
      expect(said, kind).toEqual({ status: 1, stdout: '', stderr: REFUSES, ttyd: false });
      made.push(kind);
    }
    expect(made.length).toBeGreaterThanOrEqual(9);
  });
});
