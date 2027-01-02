import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { giveAgents, takeFromAgents } from '../src/server/agent-files.ts';
import type { Answer } from './support/fake-docker.ts';
import { hostCalls, onHost, PYTHON } from './support/fake-host.ts';
import { BOX, leads, onNet } from './support/fake-tailscale.ts';
import {
  answers,
  around,
  bin,
  calls,
  command,
  contents,
  dir,
  err,
  home,
  out,
} from './support/restore-bench.ts';

// What `onebrain server up --with orchestration` brings beside the board: the server of the pages that
// agents write, their command with its guide, and a copy of the board's data every night.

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

const WITH = ['--email', 'Boss@acme.test', '--team', 'Acme Inc', '--domain', BOX];
const ON = [...WITH, '--with', 'orchestration'];
const APP = 'onebrain-orchestration.service';
const SOCKET = 'onebrain-orchestration.socket';
const SHARE = 'onebrain-orchestration-share.service';
const SHARE_SOCKET = 'onebrain-orchestration-share.socket';
const COLLECT = 'onebrain-orchestration-collect.service';
const COPY = 'onebrain-orchestration-copy.service';
const NIGHTLY = 'onebrain-orchestration-copy.timer';
/** In the board's unit: it runs only while systemd has the port of the pages. */
const BOUND = `BindsTo=${SHARE_SOCKET}\nAfter=${SHARE_SOCKET}\n`;
/** In the unit of a board that runs without the pages: it asks for them where no program can be. */
const NOBODY = 'Environment="PULSE_SHARE_API=http://127.0.0.1:0/_comments/api/"\n';
const alone = (unit: string) =>
  unit.replace(BOUND, '').replace('[Service]\n', `[Service]\n${NOBODY}`);
/** What systemd says of a unit that does not run. */
const state = (name: string, says: string): [string, Answer] => [
  `systemctl --user is-active ${name}`,
  { out: `${says}\n`, code: 3 },
];
/** What `up` says of pages that do not run. */
const NO_PAGES = `  The server of the pages does not run, so the orchestration part runs without them, and https://${BOX}:8448 is not on your tailnet. This says why: journalctl --user --unit ${SHARE_SOCKET} --unit ${SHARE}\n  Once that is mended, run this again.\n`;
const ON_TAILNET = { 8446: 'http://127.0.0.1:8766', 8448: 'http://127.0.0.1:8766' };
const part = (...path: string[]) => join(home, '.onebrain-orchestration', ...path);
const unit = (name: string) => join(home, '.config/systemd/user', name);
const text = (path: string) => readFileSync(path, 'utf8');
const code = () => part('code', readdirSync(part('code'))[0] ?? '');
/** The board's unit as this run made it, before anything took the pages from it. */
const renderedNow = (): string => JSON.parse(text(join(code(), 'units.json')))[APP];
/** The files of the command and its guide, in the folder of the code as the image has them. */
function fill(folder: string): void {
  mkdirSync(join(folder, 'share/skill'), { recursive: true });
  writeFileSync(join(folder, 'share/share_comments.py'), 'import sys\nprint(sys.argv[1:])\n');
  writeFileSync(join(folder, 'share/skill/SKILL.md'), 'the guide');
}
const TOOL = '.local/bin/share-comments';
const GUIDE = 'skills/share-comments';
/**
 * What `up` says of the agents' command in a run that finds the port of the pages lost. `but`: what
 * it could not take away.
 */
const NO_COMMAND = (but = '') =>
  `  Your agents have no command share-comments and no guide to it from this part now: systemd does not have port 8765 of this machine, and what agents write with the command would go to whatever program takes that port. What an earlier run gave them is taken away${but && `, but for what could not be: ${but}`}. Once systemd has the port again, run this again: it gives them back.\n`;
/** The same of a part that stops, and of one that does not start while the port is lost. */
const NO_COMMAND_STOPPED =
  'Your agents have no command share-comments and no guide to it from this part now: systemd lets go of port 8765 of this machine as the part stops, and what agents write with the command would go to whatever program takes that port. What an earlier run gave them is taken away. The run that starts the part again gives them back.\n';
const NO_COMMAND_NO_START =
  '  Your agents have no command share-comments and no guide to it from this part now: systemd does not have port 8765 of this machine, and what agents write with the command would go to whatever program takes that port. What an earlier run gave them is taken away. The next run that starts the part with that port gives them back.\n';
/** What `up --without orchestration` says when it took them away and the part is still here after all. */
const NO_COMMAND_STAYS =
  '  Your agents have no command share-comments and no guide to it from this part now: this run took them away first, and then could not take the part off, so the part is still on this machine. This gives them back: npx @useonebrain/cli server up --with orchestration (and this takes the part off: npx @useonebrain/cli server up --without orchestration)\n';
/** What `up` says in place of either where nothing of the part's was there: it took nothing away. */
const NONE_GIVEN =
  '  Your agents get no command share-comments and no guide to it from this run: systemd does not have port 8765 of this machine, and what agents write with the command would go to whatever program takes that port. Once systemd has the port again, run this again: it gives them both, where you have none of your own.\n';
const NONE_GIVEN_NO_START =
  '  Your agents get no command share-comments and no guide to it from this run: systemd does not have port 8765 of this machine, and what agents write with the command would go to whatever program takes that port. The next run that starts the part with that port gives them both, where you have none of your own.\n';

describe.skipIf(process.platform === 'win32')('what comes with the orchestration part', () => {
  beforeEach(() => {
    onHost(bin);
    onNet(bin);
    answers(['^create ', { out: 'made-id\n' }]);
  });
  /** As systemd answers when another program took the port between the look and the socket's start. */
  const portLost = () =>
    onHost(
      bin,
      [`systemctl --user restart ${SHARE}`, { code: 1, err: 'A dependency job failed.\n' }],
      state(SHARE_SOCKET, 'failed'),
      state(SHARE, 'inactive'),
    );
  /** The lines of a run that are about what the agents get. */
  const ofAgents = () => out.split('\n').filter((line) => line.includes('share-comments'));
  /** An account of an agent, and an image that has the command and its guide in each folder of code. */
  const withAgents = () => {
    mkdirSync(join(home, '.claude/projects'), { recursive: true });
    const well = around.answers;
    around.answers = async (url) => {
      if (url.endsWith(':8766/'))
        for (const one of readdirSync(part('code'))) fill(part('code', one));
      return well(url);
    };
  };

  it('has a server for the pages of agents, and a copy of its data every night', async () => {
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...ON), err).toBe(0);
    const share = text(unit(SHARE)).split('\n');
    for (const line of [
      `Requires=${SHARE_SOCKET}`,
      `After=${SHARE_SOCKET}`,
      `WorkingDirectory=${code()}`,
      'ExecStart="/usr/bin/python3" share/server.py --bind 127.0.0.1 --port 8765',
    ]) {
      expect(share).toContain(line);
    }
    // Where its pages open, and that the board alone shows them in a frame. Nothing of who may sign in.
    expect(share.filter((line) => line.startsWith('Environment='))).toEqual([
      `Environment="SHARE_COMMENTS_URL=https://${BOX}:8446/pages/box/"`,
      `Environment="SHARE_FRAME_ANCESTORS=https://${BOX}:8446"`,
    ]);
    // systemd has its port, as it has the board's: the board sends its own secret there.
    const socket = text(unit(SHARE_SOCKET)).split('\n');
    expect(socket.filter((line) => line.startsWith('Listen'))).toEqual([
      'ListenStream=127.0.0.1:8765',
    ]);
    for (const line of ['StartLimitIntervalSec=0', 'TriggerLimitIntervalSec=0']) {
      expect(socket).toContain(line);
    }
    expect(text(part('settings.toml'))).toContain('\nshare = "http://127.0.0.1:8765/share/"\n');
    expect(text(unit(COPY))).toContain(`Environment="PULSE_DATA_DIR=${part('data')}"\n`);
    expect(text(unit(COPY))).toContain('ExecStart="/usr/bin/python3" -m pulse copy\n');
    expect(text(unit(NIGHTLY))).toContain('OnCalendar=daily\n');
    expect(out).not.toContain('does not run');
    expect(leads(bin)).toMatchObject(ON_TAILNET);
    // The board sends its secret to that port: systemd starts it only while it has the port itself.
    expect(text(unit(APP))).toContain(`\nRequires=${SOCKET}\nAfter=${SOCKET}\n${BOUND}`);
    expect(text(unit(APP))).not.toContain('PULSE_SHARE_API');
    // A server that does not start takes nothing else with it. systemd still has its port, so the
    // board stays bound to that. The address of the pages is off the tailnet while there are none.
    onHost(
      bin,
      [`systemctl --user restart ${SHARE}`, { code: 1, err: 'it has a bad setting\n' }],
      state(SHARE, 'failed'),
    );
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(NO_PAGES);
    expect(text(unit(APP))).toContain(BOUND);
    expect(leads(bin)).toMatchObject({ 8446: ON_TAILNET[8446] });
    expect(leads(bin)).not.toHaveProperty('8448');
  });

  it('has the board ask nobody for the pages when systemd does not have their port', async () => {
    onNet(bin, {}, { keeps: true });
    expect(await command('up', ...ON), err).toBe(0);
    expect(await command('down'), err).toBe(0);
    // As systemd answers when another account took the port between the look and the socket's start.
    onHost(
      bin,
      [`systemctl --user restart ${SHARE}`, { code: 1, err: 'A dependency job failed.\n' }],
      state(SHARE_SOCKET, 'failed'),
      state(SHARE, 'inactive'),
    );
    hostCalls(bin);
    // The unit that the board starts from, when it first answers.
    const well = around.answers;
    const started: string[] = [];
    around.answers = async (url) => {
      if (url.endsWith(':8766/')) started.push(text(unit(APP)));
      return well(url);
    };
    expect(await command('up'), err).toBe(0);
    around.answers = well;
    // It is told an address where no program can be, and is not bound to a socket that is not there.
    const now = renderedNow();
    expect(now).toContain(BOUND);
    expect(started[0]).toBe(alone(now));
    expect(text(unit(APP))).toBe(alone(now));
    // Written before the board starts, and systemd reads it again.
    const made = hostCalls(bin);
    expect(made.slice(made.indexOf(`systemctl --user restart ${SHARE}`))).toEqual([
      `systemctl --user restart ${SHARE}`,
      'systemctl --user daemon-reload',
      `systemctl --user restart ${APP}`,
      `systemctl --user restart onebrain-orchestration-collect.timer ${NIGHTLY}`,
    ]);
    expect(out).toContain(NO_PAGES);
    expect(leads(bin)).toMatchObject({ 8446: ON_TAILNET[8446] });
    expect(leads(bin)).not.toHaveProperty('8448');
    // Once systemd has the port, the next run binds the board to it again, and the pages are back.
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('does not run');
    expect(text(unit(APP))).toBe(renderedNow());
    expect(leads(bin)).toMatchObject(ON_TAILNET);
  });

  it('looks at both ports, and takes each for its own only by the socket that has it', async () => {
    expect(await command('up', ...ON), err).toBe(0);
    const looks = text(join(bin, 'host.log'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string)
      .filter((line) => line.startsWith('python3 -c import json, os, shutil, socket'));
    expect(looks.length).toBeGreaterThan(0);
    // 7682 is the web terminal's, which is there without its port as well (its own test).
    for (const look of looks) expect(look.endsWith(' 8766 8765 7682')).toBe(true);
    // An update. The part has one of its ports, and a stranger the other: by either socket alone.
    const both: [string, Answer] = ['python3', PYTHON({ taken: [8766, 8765] })];
    for (const [stranger, port] of [
      [SHARE_SOCKET, 8765],
      [SOCKET, 8766],
    ] as const) {
      onHost(bin, both, state(stranger, 'inactive'));
      hostCalls(bin);
      expect(await command('up')).toBe(1);
      expect(err).toContain(
        `Another program has port ${port} of this machine, which the orchestration part needs.`,
      );
      expect(hostCalls(bin)).toEqual([]); // nothing of it is started on a port that is not its own
    }
    onHost(bin, both);
    expect(await command('up'), err).toBe(0);
  });

  it('refuses the port of the pages to the server, as the one of the board', async () => {
    expect(await command('up', ...ON, '--port', '8765')).toBe(1);
    expect(err).toContain(
      'The orchestration part needs port 8765 of this machine. Give the server another one with --port.',
    );
    expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    expect(await command('up', ...ON), err).toBe(0);
    calls();
    expect(await command('up', '--port', '8765')).toBe(1);
    expect(err).toContain('needs port 8765 of this machine.');
    expect(calls().filter((call) => /^(up|down|stop) /.test(call))).toEqual([]);
    expect(JSON.parse(contents()['settings.json'] as string).port).not.toBe(8765);
  });

  it('goes back to a version without them, and takes that one off too', async () => {
    expect(await command('up', ...ON), err).toBe(0);
    // As a version left it that had the board alone.
    const more = [SHARE, SHARE_SOCKET, COPY, NIGHTLY];
    const kept = JSON.parse(text(join(code(), 'units.json')));
    for (const name of more) {
      rmSync(unit(name));
      delete kept[name];
    }
    kept[APP] = kept[APP].replace(BOUND, '');
    expect(kept[APP]).not.toContain('-share.');
    writeFileSync(join(code(), 'units.json'), JSON.stringify(kept));
    // Its board asked port 8765, which no socket of ours has then: it is started as one that asks nobody.
    const before = kept[APP].replace('[Service]\n', `[Service]\n${NOBODY}`);
    const well = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/') || text(unit(APP)) === before;
    hostCalls(bin);
    expect(await command('up')).toBe(1);
    expect(err).toContain('The one that ran before is started again.');
    expect(text(unit(APP))).toBe(before);
    expect(more.filter((name) => existsSync(unit(name)))).toEqual([]);
    const made = hostCalls(bin);
    const gone = made.findIndex((call) => call.startsWith('systemctl --user disable --now '));
    expect(made[gone]?.split(' ').slice(4).sort()).toEqual([...more].sort());
    expect(made.slice(gone + 1)).toEqual([
      'systemctl --user daemon-reload',
      `systemctl --user restart ${APP}`,
      'systemctl --user restart onebrain-orchestration-collect.timer',
    ]);
    // systemctl fails on a unit that is not there: it is told of no such unit.
    around.answers = well;
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(hostCalls(bin).join('\n')).not.toMatch(/-(share|copy)\./);
  });

  it('gives the agents the command and its guide, and takes them away with the part', async () => {
    mkdirSync(join(home, '.claude/projects'), { recursive: true });
    const well = around.answers;
    around.answers = async (url) => {
      if (url.endsWith(':8766/'))
        for (const one of readdirSync(part('code'))) fill(part('code', one));
      return well(url);
    };
    for (const args of [ON, []]) {
      expect(await command('up', ...args), err).toBe(0);
      expect(text(join(home, TOOL))).toContain(`'${code()}/share/share_comments.py'`);
      expect(text(join(home, '.claude', GUIDE, 'SKILL.md'))).toBe('the guide');
    }
    expect(readdirSync(join(home, 'tailscale-share'))).toEqual([]); // its server needs the folder
    // Pages, comments, data and copies are the owner's.
    const theirs = [
      'tailscale-share/plan',
      '.share-comments',
      '.onebrain-orchestration/data/copies',
    ];
    for (const one of theirs) mkdirSync(join(home, one), { recursive: true });
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(existsSync(join(home, TOOL))).toBe(false);
    expect(existsSync(join(home, '.claude', GUIDE))).toBe(false);
    for (const one of theirs) expect(existsSync(join(home, one)), one).toBe(true);
    expect(readdirSync(join(unit(APP), '..'))).toEqual([]);
    // What cannot be put in place stops nothing: the board runs, and the run says it.
    around.answers = well; // the image without the guide
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(out).toContain(
      `  ${join(home, '.claude', GUIDE)} is not in place for your agents: ENOENT`,
    );
    expect(out).toContain(`The orchestration part is at https://${BOX}:8446`);
  });

  it('gives the agents the command only while systemd has the port that it sends to', async () => {
    withAgents();
    const both = [join(home, TOOL), join(home, '.claude', GUIDE, 'SKILL.md')];
    portLost();
    expect(await command('up', ...ON), err).toBe(0);
    expect(out).toContain(NO_PAGES);
    // What agents write with the command would go to that program: they get neither it nor its guide.
    expect(both.filter((file) => existsSync(file))).toEqual([]);
    // No earlier run gave them any, so none is said to be taken away.
    expect(ofAgents()).toEqual([NONE_GIVEN.trimEnd()]);
    // Nor where somebody has a command of their own under that name, which is none from an earlier run.
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(both[0] as string, '#!/bin/sh\necho mine\n');
    expect(await command('up'), err).toBe(0);
    expect(both.map((file) => existsSync(file) && text(file))).toEqual([
      '#!/bin/sh\necho mine\n',
      false,
    ]);
    expect(ofAgents()).toEqual([NONE_GIVEN.trimEnd()]);
    rmSync(both[0] as string);
    // Once systemd has the port, the next run puts both in place, and has no word of them.
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    const before = both.map(text);
    expect(before[0]).toContain(`'${code()}/share/share_comments.py'`);
    expect(before[1]).toBe('the guide');
    expect(out).not.toContain('share-comments');
    // A run that finds the port lost again takes both away, though an earlier run gave them: the
    // command would send each answer of an agent to whatever program has the port now, and show the
    // agent what that program says as a person's words. One line says so, and the way back.
    portLost();
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(NO_PAGES);
    expect(out).toContain(NO_COMMAND());
    expect(both.filter((file) => existsSync(file))).toEqual([]);
    expect(existsSync(join(home, '.claude', GUIDE))).toBe(false);
    // The pages that agents wrote are the owner's, and stay.
    expect(existsSync(join(home, 'tailscale-share'))).toBe(true);
  });

  // Whatever the runs before found: the command is there after a run that found the port held (H), and
  // runs from code that is there, and neither it nor its guide is there after one that found it lost (L).
  describe('gives or takes the command by what each run finds, whatever the runs before it found', () => {
    for (const order of ['HHH', 'HHL', 'HLH', 'HLL', 'LHH', 'LHL', 'LLH', 'LLL']) {
      it(`in the order ${order}`, async () => {
        withAgents();
        const tool = join(home, TOOL);
        const guide = join(home, '.claude', GUIDE);
        for (const [run, found] of [...order].entries()) {
          const after = `after run ${run + 1} of ${order}`;
          if (found === 'H') onHost(bin);
          else portLost();
          expect(await command('up', ...(run ? [] : ON)), `${err} ${after}`).toBe(0);
          expect(readdirSync(part('code')), after).toHaveLength(1);
          if (found === 'L') {
            expect(
              [tool, guide].filter((one) => existsSync(one)),
              after,
            ).toEqual([]);
            // Taken away only where the run before this one gave them.
            const line = order[run - 1] === 'H' ? NO_COMMAND() : NONE_GIVEN;
            expect(ofAgents(), after).toEqual([line.trimEnd()]);
            continue;
          }
          const [, script] = /^exec '[^']+' '([^']+)' "\$@"$/m.exec(text(tool)) ?? [];
          expect(script, after).toBe(join(code(), 'share/share_comments.py'));
          expect(existsSync(script as string), after).toBe(true);
          expect(text(join(guide, 'SKILL.md')), after).toBe('the guide');
          expect(out, after).not.toContain('share-comments');
        }
      });
    }
  });

  it('gives the guide back to a folder that holds a file of their own, which stays through it all', async () => {
    withAgents();
    const guide = join(home, '.claude', GUIDE);
    const files = () => readdirSync(guide).sort();
    expect(await command('up', ...ON), err).toBe(0);
    expect(files()).toEqual(['.made-by-onebrain', 'SKILL.md']);
    writeFileSync(join(guide, 'notes.md'), 'mine');
    // The port is lost: the guide goes, and the folder is still one that a run gives a guide to.
    portLost();
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(NO_COMMAND());
    expect(files()).toEqual(['.made-by-onebrain', 'notes.md']);
    // So the run that finds the port held gives it back, as the line of the run before said.
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(files()).toEqual(['.made-by-onebrain', 'SKILL.md', 'notes.md']);
    expect(text(join(guide, 'SKILL.md'))).toBe('the guide');
    expect(text(join(home, TOOL))).toContain(`'${code()}/share/share_comments.py'`);
    // And when the part goes for good, the folder is theirs alone, as ever.
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(files()).toEqual(['notes.md']);
    expect(text(join(guide, 'notes.md'))).toBe('mine');
  });

  it('takes both away when the part stops, and the run that starts it gives them back', async () => {
    withAgents();
    const tool = join(home, TOOL);
    const guide = join(home, '.claude', GUIDE);
    const files = () => readdirSync(guide).sort();
    expect(await command('up', ...ON), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    writeFileSync(join(guide, 'notes.md'), 'mine');
    // `down` stops the socket of the pages: the port is then any program's, and the command would
    // send it what agents write. One line says that it is gone, and what brings it back.
    hostCalls(bin);
    expect(await command('down'), err).toBe(0);
    expect(hostCalls(bin).join('\n')).toContain(` disable --now `);
    expect(existsSync(tool)).toBe(false);
    expect(files()).toEqual(['.made-by-onebrain', 'notes.md']);
    expect(text(join(guide, 'notes.md'))).toBe('mine');
    expect(err).toBe(NO_COMMAND_STOPPED);
    expect(out).toContain(' The orchestration part is stopped too, and off your tailnet.');
    // A second `down` leaves it so, and has no word of what the first one took.
    expect(await command('down'), err).toBe(0);
    expect(err).toBe('');
    expect(existsSync(tool)).toBe(false);
    expect(files()).toEqual(['.made-by-onebrain', 'notes.md']);
    // And `up` gives both back, also to the folder that holds a file of theirs.
    expect(await command('up'), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    expect(files()).toEqual(['.made-by-onebrain', 'SKILL.md', 'notes.md']);
    expect(text(join(guide, 'notes.md'))).toBe('mine');
    expect(out).not.toContain('share-comments');
    // The command goes before systemd is told to let go of the port: it is gone also where systemd
    // then refuses, and the part runs on.
    const refuses: [string, Answer] = [
      'systemctl --user disable',
      { code: 1, err: 'Failed to disable unit.\n' },
    ];
    onHost(bin, refuses);
    expect(await command('down')).toBe(1);
    expect(err).toContain('The orchestration part was not stopped: ');
    expect(existsSync(tool)).toBe(false);
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    // The same for a run that takes the part off for good, and gets no further than that: the part
    // is still here, so the folder with their file is still one that a run gives the guide to.
    // One line says that both are gone. The next such run took nothing, and has no word of them.
    onHost(bin, refuses);
    for (const said of [[NO_COMMAND_STAYS.trimEnd()], []]) {
      expect(await command('up', '--without', 'orchestration')).toBe(1);
      expect(err).toContain('Failed to disable unit.');
      expect(ofAgents()).toEqual(said);
      expect(existsSync(tool)).toBe(false);
      expect(files()).toEqual(['.made-by-onebrain', 'notes.md']);
    }
    // And what the line names gives both back, also where the settings of the server lost the part:
    // `up` alone leaves the part as it is there.
    onHost(bin);
    onNet(bin, {}, { keeps: true });
    const { orchestration: _, ...others } = JSON.parse(text(join(dir(), 'settings.json')));
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(others));
    expect(await command('up'), err).toBe(0);
    expect(existsSync(tool)).toBe(false);
    expect(await command('up', '--with', 'orchestration'), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    expect(files()).toEqual(['.made-by-onebrain', 'SKILL.md', 'notes.md']);
    // A run that fails before it took anything has no word of them either: the agents have both.
    const stays = { 'serve --https=8446 --set-path=/ off': { code: 1, err: 'config denied\n' } };
    onNet(bin, stays, { keeps: true });
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('config denied');
    expect(ofAgents()).toEqual([]);
    expect(existsSync(tool)).toBe(true);
    // And systemd may refuse only the last of it, which is what a timer started.
    onNet(bin, {}, { keeps: true });
    onHost(bin, [`systemctl --user stop ${COLLECT}`, { code: 1, err: 'Failed to stop unit.\n' }]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('Failed to stop unit.');
    expect(ofAgents()).toEqual([NO_COMMAND_STAYS.trimEnd()]);
    // One that takes the part off has none either, though it took both: the whole part went.
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(existsSync(tool)).toBe(true);
    expect(await command('up', '--without', 'orchestration'), err).toBe(0);
    expect(ofAgents()).toEqual([]);
    expect(existsSync(tool)).toBe(false);
  });

  it('says nothing of the agents when the part stops where nothing of its own was there to take', async () => {
    withAgents();
    const tool = join(home, TOOL);
    const guide = join(home, '.claude', GUIDE);
    expect(await command('up', ...ON), err).toBe(0);
    // A command of their own in its place, and the guide made theirs: without the mark it is.
    writeFileSync(tool, '#!/bin/sh\necho mine\n');
    rmSync(join(guide, '.made-by-onebrain'));
    const theirs = () => {
      expect(text(tool)).toBe('#!/bin/sh\necho mine\n');
      expect(readdirSync(guide)).toEqual(['SKILL.md']);
      expect(text(join(guide, 'SKILL.md'))).toBe('the guide');
    };
    expect(await command('down'), err).toBe(0);
    expect(err).toBe('');
    expect(out).toContain(' The orchestration part is stopped too, and off your tailnet.');
    theirs();
    // Nor does a run that was to take the part off and could not: they have what they had.
    onHost(bin, ['systemctl --user disable', { code: 1, err: 'Failed to disable unit.\n' }]);
    expect(await command('up', '--without', 'orchestration')).toBe(1);
    expect(err).toContain('Failed to disable unit.');
    expect(ofAgents()).toEqual([]);
    theirs();
    // Nor does a run that finds the port lost say that it took anything, or that both come back.
    portLost();
    expect(await command('up'), err).toBe(0);
    expect(ofAgents()).toEqual([NONE_GIVEN.trimEnd()]);
    theirs();
    // One of the two is the part's: that one goes, and the line says so.
    onHost(bin);
    rmSync(tool);
    expect(await command('up'), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    expect(await command('down'), err).toBe(0);
    expect(err).toBe(NO_COMMAND_STOPPED);
    expect(existsSync(tool)).toBe(false);
    expect(readdirSync(guide)).toEqual(['SKILL.md']);
    writeFileSync(tool, '#!/bin/sh\necho mine\n');
    rmSync(guide, { recursive: true });
    expect(await command('up'), err).toBe(0);
    expect(text(join(guide, 'SKILL.md'))).toBe('the guide');
    expect(await command('down'), err).toBe(0);
    expect(err).toBe(NO_COMMAND_STOPPED);
    expect(existsSync(guide)).toBe(false);
    expect(text(tool)).toBe('#!/bin/sh\necho mine\n');
  });

  it('takes both away when the board does not start while the port is lost, with the error of ever', async () => {
    withAgents();
    const tool = join(home, TOOL);
    const guide = join(home, '.claude', GUIDE);
    expect(await command('up', ...ON), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    const failed = `error: this step failed: Starting the orchestration part\nIt does not answer. The one that ran before does not answer either. Its last lines:\n`;
    const board = around.answers;
    around.answers = async (url) => !url.endsWith(':8766/') && board(url);
    // The board does not answer, and systemd has the port of the pages: what the agents have stays.
    expect(await command('up')).toBe(1);
    expect(err.startsWith(failed), err).toBe(true);
    expect(text(tool)).toContain('/share/share_comments.py');
    expect(existsSync(join(guide, 'SKILL.md'))).toBe(true);
    expect(out).not.toContain('share-comments');
    // It does not answer, and the port is lost: the command would send to whatever has it.
    portLost();
    expect(await command('up')).toBe(1);
    expect(err.startsWith(failed), err).toBe(true);
    expect([tool, guide].filter((one) => existsSync(one))).toEqual([]);
    expect(out).toContain(NO_COMMAND_NO_START);
    // The next such run finds nothing of them, and says only that it gives none.
    expect(await command('up')).toBe(1);
    expect(err.startsWith(failed), err).toBe(true);
    expect(ofAgents()).toEqual([NONE_GIVEN_NO_START.trimEnd()]);
    // Once the board answers and systemd has the port, both are back.
    around.answers = board;
    onHost(bin);
    expect(await command('up'), err).toBe(0);
    expect(text(tool)).toContain(`'${code()}/share/share_comments.py'`);
    expect(text(join(guide, 'SKILL.md'))).toBe('the guide');
  });

  it('ends as ever where the port is lost and what stands at the name of the command cannot be read or is not ours', async () => {
    withAgents();
    onNet(bin, {}, { keeps: true });
    const tool = join(home, TOOL);
    const guide = join(home, '.claude', GUIDE);
    // Outside the home, as a link of theirs may lead anywhere.
    const outside = join(mkdtempSync(join(tmpdir(), 'theirs-')), 'mine.py');
    writeFileSync(outside, 'mine');
    const stands: [string, () => void, string, () => void][] = [
      [
        'a file that nobody may read',
        () => chmodSync(tool, 0),
        `${tool} is still there: EACCES: permission denied, open '${tool}'`,
        () => expect(statSync(tool).mode & 0o777).toBe(0),
      ],
      [
        'a folder',
        () => {
          rmSync(tool);
          mkdirSync(tool);
          writeFileSync(join(tool, 'mine'), 'mine');
        },
        '',
        () => expect(text(join(tool, 'mine'))).toBe('mine'),
      ],
      [
        'a link that leads out of the home',
        () => {
          rmSync(tool);
          symlinkSync(outside, tool);
        },
        '',
        () => expect([readlinkSync(tool), text(outside)]).toEqual([outside, 'mine']),
      ],
    ];
    expect(await command('up', ...ON), err).toBe(0);
    for (const [what, put, but, stays] of stands) {
      // A run with the port held gives the command, and then this stands in its place.
      onHost(bin);
      rmSync(tool, { recursive: true, force: true });
      expect(await command('up'), `${err} ${what}`).toBe(0);
      expect(text(tool), what).toContain(`'${code()}/share/share_comments.py'`);
      put();
      portLost();
      // One line of it, and the run ends as one that found nothing there.
      expect(await command('up'), `${err} ${what}`).toBe(0);
      expect(err, what).toBe('');
      expect(ofAgents(), what).toEqual([NO_COMMAND(but).trimEnd()]);
      stays();
      expect(existsSync(guide), what).toBe(false);
      // The board is as after any run that found the port lost: on the tailnet, from one folder of code.
      expect(out, what).toContain(NO_PAGES);
      expect(out, what).toContain(`The orchestration part is at https://${BOX}:8446`);
      expect(leads(bin), what).toMatchObject({ 8446: ON_TAILNET[8446] });
      expect(leads(bin), what).not.toHaveProperty('8448');
      expect(readdirSync(part('code')), what).toHaveLength(1);
      expect(text(unit(APP)), what).toBe(alone(renderedNow()));
      // The guide went with that run. What could not be taken away is said by each run after it too,
      // and where all that is left is theirs, no run says that it took something.
      expect(await command('up'), `${err} ${what}`).toBe(0);
      expect(ofAgents(), what).toEqual([(but ? NO_COMMAND(but) : NONE_GIVEN).trimEnd()]);
      stays();
      chmodSync(tool, 0o700); // the next one takes it away
    }
  });

  it('leaves a command and a guide that are not ours as they are', () => {
    const at = join(home, "an agent's home");
    const from = join(at, 'the code');
    // The first of them has a file where its skills would be: the others get theirs all the same.
    const accounts = ['.claude', '.claude-ana@acme.test', '.claude-own', '.claude-linked'];
    mkdirSync(join(at, '.claude-a/projects'), { recursive: true });
    writeFileSync(join(at, '.claude-a/skills'), '');
    for (const one of accounts) mkdirSync(join(at, one, 'projects'), { recursive: true });
    for (const one of ['.claude-backup', '.claudette/projects']) {
      mkdirSync(join(at, one), { recursive: true });
    }
    mkdirSync(join(at, '.claude-own', GUIDE), { recursive: true });
    writeFileSync(join(at, '.claude-own', GUIDE, 'SKILL.md'), 'mine');
    mkdirSync(join(at, '.claude-linked/skills'));
    symlinkSync(join(at, 'not there now'), join(at, '.claude-linked', GUIDE));
    fill(from);
    const python = '/usr/bin/python3';
    const heard: string[] = [];
    const give = () => giveAgents(at, python, from, (line) => heard.push(line));
    const take = () => takeFromAgents(at, (line) => heard.push(line));
    give();
    give(); // and again, over its own
    const failed = `${join(at, '.claude-a', GUIDE)} is not in place for your agents: `;
    expect(heard.splice(0).map((line) => line.slice(0, failed.length))).toEqual([failed, failed]);
    const said = spawnSync(join(at, TOOL), ['say', 'a "b"  $c'], { encoding: 'utf8' });
    expect(said.stdout, said.stderr).toBe(`['say', 'a "b"  $c']\n`);
    const guide = (account: string) => join(at, account, GUIDE, 'SKILL.md');
    const theirs = () => {
      expect(text(guide('.claude-own'))).toBe('mine');
      expect(readlinkSync(join(at, '.claude-linked', GUIDE))).toBe(join(at, 'not there now'));
      for (const one of ['.claude-backup', '.claudette']) {
        expect(existsSync(join(at, one, 'skills')), one).toBe(false);
      }
    };
    for (const one of accounts.slice(0, 2)) expect(text(guide(one))).toBe('the guide');
    theirs();
    rmSync(join(at, '.claude-a'), { recursive: true });
    // One that cannot be taken away is said, and keeps nothing of the others.
    chmodSync(join(at, '.claude/skills'), 0o500);
    take();
    chmodSync(join(at, '.claude/skills'), 0o700);
    expect(heard).toHaveLength(1);
    expect(heard.splice(0)[0]).toContain(`${join(at, '.claude', GUIDE)} is still there: EACCES`);
    expect(existsSync(join(guide('.claude-ana@acme.test'), '..'))).toBe(false);
    take();
    for (const one of accounts.slice(0, 2)) expect(existsSync(join(guide(one), '..'))).toBe(false);
    expect(existsSync(join(at, TOOL))).toBe(false);
    theirs();
    // A command of their own: a file, and a link that leads nowhere right now.
    writeFileSync(join(at, TOOL), 'mine');
    give();
    take();
    expect(text(join(at, TOOL))).toBe('mine');
    rmSync(join(at, TOOL));
    symlinkSync(join(at, 'mine.py'), join(at, TOOL));
    give();
    take();
    expect(readlinkSync(join(at, TOOL))).toBe(join(at, 'mine.py'));
    expect(existsSync(join(at, 'mine.py'))).toBe(false);
    expect(heard).toEqual([]);
  });

  it('writes the command to no file or link that is there beside it', () => {
    const at = join(home, 'the agents');
    const from = join(at, 'the code');
    mkdirSync(join(at, '.local/bin'), { recursive: true });
    fill(from);
    const heard: string[] = [];
    const give = () => giveAgents(at, '/usr/bin/python3', from, (line) => heard.push(line));
    const runs = () => {
      const said = spawnSync(join(at, TOOL), ['hello'], { encoding: 'utf8' });
      expect(said.stdout, said.stderr).toBe("['hello']\n");
    };
    // A link of theirs, under the name that the command was once written to first.
    const beside = join(at, `${TOOL}.new`);
    writeFileSync(join(at, 'mine.txt'), 'mine');
    symlinkSync(join(at, 'mine.txt'), beside);
    give();
    expect(text(join(at, 'mine.txt'))).toBe('mine');
    expect(readlinkSync(beside)).toBe(join(at, 'mine.txt'));
    runs();
    // And a file of theirs there, which nobody else may read.
    for (const one of [beside, join(at, TOOL)]) rmSync(one);
    writeFileSync(beside, 'mine', { mode: 0o600 });
    give();
    give(); // and again, over its own
    expect(text(beside)).toBe('mine');
    expect(statSync(beside).mode & 0o777).toBe(0o600);
    runs();
    // Nothing else is left beside it.
    expect(readdirSync(join(at, '.local/bin')).sort()).toEqual([
      'share-comments',
      'share-comments.new',
    ]);
    expect(heard).toEqual([]);
  });

  it('writes the guide through no link, and takes away only what it put there', () => {
    const at = join(home, 'the agents');
    const from = join(at, 'the code');
    const skill = join(from, 'share/skill');
    // An account that is a link, one whose skills are a link, one with skills of its own, a new one.
    for (const one of ['.claude', '.claude-skills', '.claude-own', '.claude-new', 'elsewhere']) {
      mkdirSync(join(at, one, 'projects'), { recursive: true });
    }
    symlinkSync(join(at, 'elsewhere'), join(at, '.claude-linked'));
    mkdirSync(join(at, 'their skills'));
    symlinkSync(join(at, 'their skills'), join(at, '.claude-skills/skills'));
    mkdirSync(join(at, '.claude-own/skills'));
    fill(from);
    writeFileSync(join(skill, 'old.md'), 'of this version');
    const heard: string[] = [];
    const give = () => giveAgents(at, '/usr/bin/python3', from, (line) => heard.push(line));
    const take = () => takeFromAgents(at, (line) => heard.push(line));
    const guide = (account: string, ...path: string[]) => join(at, account, GUIDE, ...path);
    give();
    const linked = [join(at, '.claude-linked'), join(at, '.claude-skills/skills')].map(
      (path) =>
        `${path} is a link, so the guide to share-comments is not put behind it. Its files are in ${skill}`,
    );
    expect(heard.splice(0).sort()).toEqual(linked);
    expect(existsSync(join(at, 'elsewhere/skills'))).toBe(false);
    expect(readdirSync(join(at, 'their skills'))).toEqual([]);
    for (const one of ['.claude', '.claude-own', '.claude-new']) {
      expect(readdirSync(guide(one)).sort(), one).toEqual([
        '.made-by-onebrain',
        'SKILL.md',
        'old.md',
      ]);
    }
    // A file of theirs beside the guide's stays, through a newer guide that has other files.
    writeFileSync(guide('.claude', 'notes.md'), 'mine');
    rmSync(join(skill, 'old.md'));
    mkdirSync(join(skill, 'more'));
    writeFileSync(join(skill, 'more/new.md'), 'of the next version');
    // Where a folder of the guide would be, one account has a link to a folder of theirs.
    mkdirSync(join(at, 'their folder'));
    symlinkSync(join(at, 'their folder'), guide('.claude-own', 'more'));
    give();
    expect(heard.splice(0).sort()).toEqual(
      [
        ...linked,
        `${guide('.claude-own')} is not in place for your agents: more/new.md would be written through a link in it`,
      ].sort(),
    );
    expect(readdirSync(join(at, 'their folder'))).toEqual([]);
    expect(readdirSync(guide('.claude')).sort()).toEqual([
      '.made-by-onebrain',
      'SKILL.md',
      'more',
      'notes.md',
    ]);
    expect(text(guide('.claude', 'more/new.md'))).toBe('of the next version');
    expect(text(guide('.claude', 'notes.md'))).toBe('mine');
    // What is behind a link stays also when the part goes, and so does what they put beside the guide.
    take();
    expect(heard).toEqual([]);
    expect(readdirSync(guide('.claude'))).toEqual(['notes.md']);
    expect(readlinkSync(guide('.claude-own', 'more'))).toBe(join(at, 'their folder'));
    expect(readdirSync(guide('.claude-own'))).toEqual(['more']);
    // The folder of skills goes with it where the guide was the reason for it, and only there.
    expect(existsSync(join(at, '.claude-new/skills'))).toBe(false);
    expect(readdirSync(join(at, '.claude-new'))).toEqual(['projects']);
    expect(existsSync(join(at, 'elsewhere/skills'))).toBe(false);
    expect(readdirSync(join(at, 'their skills'))).toEqual([]);
  });
});
