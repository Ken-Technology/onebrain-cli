import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type Backup,
  besides,
  damageIn,
  type Line,
  lastChangeIn,
  lastUsed,
  leftOut,
  lineAt,
  missing,
} from '../src/server/copies.ts';
import type { Answer } from './support/fake-docker.ts';
import {
  answers,
  around,
  at,
  bin,
  calls,
  command,
  contents,
  copy,
  dir,
  env,
  err,
  FIRST_LINE,
  from,
  give,
  HALT,
  holdData,
  holdServer,
  info,
  inVolume,
  made,
  NOW,
  named,
  out,
  places,
  reached,
  restored,
  run,
  sealed,
  stream,
  volume,
} from './support/restore-bench.ts';

// Each restore begins a new line of the stream of changes, and the older ones stay in the backup:
// which line and which copy a moment is restored from. And what a restore does that is not alone, or
// finds the stream damaged. The steps themselves are in server-restore.test.ts.

const hour = (day: number, hours: number) => at(day, hours) * 1000;
const sets = () =>
  calls()
    .filter((call) => call.includes('--set='))
    .map((call) => /--set=.*/.exec(call)?.[0].replace(/ --type=time.*/, ''));
/** The next restore finds the bundle that this one left. */
const keepBundle = () => writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
/** What pgBackRest told the restored Postgres to read up to. */
const target = () => inVolume(named()?.data ?? '', 'postgresql.auto.conf');

describe('the line that a moment is on', () => {
  const backup: Backup = {
    copies: [copy(23), copy(24), copy(24, 2, 5), copy(25, 3)],
    pieces: ['00000001000000000000002A', '00000002', '000000020000000000000031', '00000003'],
    at: NOW,
  };
  const lines = [
    { line: 2, since: hour(24, 4) },
    { line: 3, since: hour(25, 1) },
  ];

  it('is the one that was written then, and not the newest', () => {
    for (const [moment, line, ended] of [
      [hour(24, 3), 1, true],
      [hour(24, 4) - 1, 1, true],
      [hour(24, 4), 2, true], // before the first copy of that line
      [hour(24, 23), 2, true],
      [hour(25, 1), 3, false], // of which there is only the file that says where it begins
      [Number.POSITIVE_INFINITY, 3, false],
    ] as const) {
      expect(lineAt(moment, backup, lines), String(moment)).toEqual({ line, ended });
    }
    expect(lineAt(hour(25, 9), { ...backup, pieces: FIRST_LINE }, undefined).line).toBe(1);
  });

  it('goes by the first copy of a line that the bundle does not know', () => {
    expect(lineAt(hour(24, 5), backup, undefined).line).toBe(2);
    expect(lineAt(hour(24, 4), backup, undefined).line).toBe(1);
  });

  it('is the one that a server went on with after restore --back', () => {
    const again = [...lines, { line: 1, since: hour(25, 4) }];
    expect(lineAt(hour(25, 3), backup, again)).toEqual({ line: 3, ended: true });
    expect(lineAt(hour(25, 5), backup, again)).toEqual({ line: 1, ended: false });
    expect(lineAt(hour(24, 5), backup, again)).toEqual({ line: 2, ended: true });
    expect(lineAt(Number.POSITIVE_INFINITY, backup, again).line).toBe(1);
  });

  it('counts the lines after the ninth in hexadecimal, as Postgres does', () => {
    const tenth = { ...backup, pieces: ['0000000A0000000000000040'] };
    expect(lineAt(NOW, tenth, [{ line: 10, since: hour(25, 3) }]).line).toBe(10);
  });
});

describe('the line of the newest state there is', () => {
  const backup: Backup = {
    copies: [copy(23), copy(24)],
    pieces: ['00000001000000000000002A', '00000002', '000000020000000000000031'],
    at: NOW,
  };
  type Left = Record<number, string | { place: string; before: number }>;
  const line = (number: number, end: number | null, place: string, left: Left = {}): Line => ({
    ...{ line: number, end, place },
    left: new Map(
      Object.entries(left).map(([from, where]) => [
        Number(from),
        typeof where === 'string' ? { place: where, before: null } : where,
      ]),
    ),
  });
  // A restore went back to a moment before 1's last changes, and the server went on until 05:00.
  const first = line(1, hour(24, 3), '000000002A000150');
  const tried = line(2, hour(24, 5), '0000000031000150', { 1: '0000000025000100' });
  const since = [{ line: 2, since: hour(24, 4) }];

  it('is the line of the server that was in use last, and what it lacks is told', () => {
    expect(lastUsed(backup, since, [first, tried])).toBe(2);
    expect(leftOut(2, [first, tried])).toEqual([first]);
    // `--back`, and nothing saved since.
    const back = [...since, { line: 1, since: hour(24, 6) }];
    expect(lastUsed(backup, back, [first, tried])).toBe(1);
    expect(leftOut(1, [first, tried])).toEqual([tried]);
  });

  it('is the older one when its server went on elsewhere, which no bundle knows', () => {
    const wentOn = line(1, hour(24, 9), '0000000040000150');
    for (const known of [since, undefined]) {
      expect(lastUsed(backup, known, [wentOn, tried])).toBe(1);
      expect(leftOut(1, [wentOn, tried])).toEqual([tried]);
    }
  });

  it('names no line that the one it takes began at the end of', () => {
    const next = line(2, hour(24, 5), '0000000031000150', { 1: '000000002A000180' });
    expect(lastUsed(backup, since, [first, next])).toBe(2);
    expect(leftOut(2, [first, next])).toEqual([]);
  });

  it('says of a line that cannot be read that it is there, and of an empty one nothing', () => {
    const lost = line(2, null, '');
    expect(lastUsed(backup, undefined, [first, lost])).toBe(1);
    expect(leftOut(1, [first, lost])).toEqual([lost]);
    expect(leftOut(1, [first, line(2, 0, '')])).toEqual([]);
    // A copy that was made on it says that it was in use.
    const copied = { ...backup, copies: [copy(23), copy(24, 2, 5)] };
    expect(lastUsed(copied, undefined, [first, lost])).toBe(2);
  });

  it('names beside a moment the line of a server that wrote at the same time, and no other', () => {
    const names = (moment: number, lines: typeof since, ...found: Line[]) =>
      besides(lineAt(moment, backup, lines).line, moment, backup, lines, found).map(
        ({ line }) => line,
      );
    // The server of line 1 went on after 04:00, when line 2 began elsewhere.
    const wentOn = line(1, hour(24, 9), '0000000040000150');
    expect(names(hour(24, 10), since, wentOn, tried)).toEqual([1]);
    expect(names(hour(24, 5), since, wentOn, tried)).toEqual([1]);
    // At 03:00 it was the only one, and what line 2 holds is of later.
    expect(names(hour(24, 3), since, wentOn, tried)).toEqual([]);
    // It had stopped before line 2 began. What it saved after the moment that one went back to was
    // left out by a person.
    expect(names(hour(24, 5), since, first, tried)).toEqual([]);
    // `restore --back` at 06:00: the one or the other, never both. But line 2's server may go on too.
    const back = [...since, { line: 1, since: hour(24, 6) }];
    expect(names(hour(24, 5), back, wentOn, tried)).toEqual([]);
    expect(names(hour(24, 8), back, wentOn, tried)).toEqual([]);
    const both = line(2, hour(24, 7), '0000000033000150', { 1: '0000000025000100' });
    expect(names(hour(24, 8), back, wentOn, both)).toEqual([2]);
    // Nothing says when a line was written that cannot be read.
    expect(names(hour(24, 5), since, line(1, null, ''), tried)).toEqual([]);
  });

  it('says of each line which part is missing, and whether it was only tried', () => {
    // The restore onto line 2 had --to 02:00, and nothing was saved until 02:30.
    const back = { place: '0000000025000100', before: hour(24, 2) + 1_800_000 };
    const second = line(2, hour(24, 5), '0000000031000150', { 1: back });
    expect(missing(first, 2, [first, second], since)).toBe(
      'line 1: what was saved from 2026-12-24 02:30:00 UTC to 2026-12-24 03:00:00 UTC',
    );
    // It read line 1 to its end, and that server went on elsewhere. When its next change was, nobody
    // knows: only that it was not in the backup yet.
    const atEnd = [line(1, hour(24, 9), '0000000040000150'), tried] as const;
    expect(missing(atEnd[0], 2, [...atEnd], since)).toBe(
      'line 1: what was not in the backup yet when line 2 began, at 2026-12-24 04:00:00 UTC. It goes up to 2026-12-24 09:00:00 UTC',
    );
    expect(missing(atEnd[0], 2, [...atEnd], undefined)).toBe(
      'line 1: what was not in the backup yet when line 2 began. It goes up to 2026-12-24 09:00:00 UTC',
    );
    // From line 3 the way to line 1 goes over line 2, which left it.
    const next = line(3, hour(24, 8), '0000000050000150', { 1: back, 2: '0000000031000180' });
    expect(missing(first, 3, [first, second, next], since)).toContain(
      'line 1: what was saved from',
    );
    const whole = line(3, 0, '', { 1: '0000000025000100', 2: '0000000031000180' });
    expect(missing(first, 3, [first, second, whole], since)).toContain('when line 2 began, at');

    // A line that is on no way to the one it takes: all that was saved on it is missing.
    expect(missing(second, 1, [first, second], since)).toBe(
      'line 2: what was saved there from 2026-12-24 04:00:00 UTC to 2026-12-24 05:00:00 UTC',
    );
    expect(missing(second, 1, [first, second], undefined)).toBe(
      'line 2: what was saved there up to 2026-12-24 05:00:00 UTC',
    );
    expect(missing(line(2, null, ''), 1, [first], since)).toBe('line 2, which cannot be read');
    // One that --back left. Whoever restored after it did not leave it, but went on from there.
    const left = 'line 2, which was only tried, until restore --back left it: what was saved there';
    expect(missing(second, 1, [], [...since, { line: 1, since: hour(24, 6) }])).toContain(left);
    const third = { line: 3, since: hour(24, 7) };
    expect(missing(second, 1, [], [...since, third])).not.toContain('tried');
    // It was gone to again, and is in use since.
    const again = [...since, { line: 1, since: hour(24, 6) }, { line: 2, since: hour(24, 7) }];
    expect(missing(second, 1, [], again)).not.toContain('tried');
  });
});

it('tells a damaged change from the old files that Postgres finds after the last piece', () => {
  const says = (what: string) => `postgres-1  | 2026-12-25 01:43:50 UTC [30] LOG:  ${what}\n`;
  const end = '00000001000000000000002A';
  for (const damage of [
    'incorrect resource manager data checksum in record at 0/2A000150',
    'invalid record length at 0/2A0001B8: expected at least 24, got 0',
    'record with incorrect prev-link 0/0 at 0/29FFFF00',
    'unexpected pageaddr 0/1000000 in WAL segment 00000001000000000000002A, LSN 0/2A002000, offset 8192',
  ]) {
    expect(damageIn(`${says('redo starts at 0/2000028')}${says(damage)}`, end)).toBe(damage);
  }
  const whole = [
    'starting backup recovery with redo LSN 0/2000028, checkpoint LSN 0/2000080, on timeline ID 1',
    'restored log file "00000001000000000000002A" from archive',
    'unexpected pageaddr 0/21000000 in WAL segment 00000001000000000000002B, LSN 0/2B000000, offset 0',
    'invalid record length at 0/2B000028: expected at least 24, got 0',
    'redo done at 0/2A000150 system usage: CPU: user: 0.00 s, system: 0.01 s, elapsed: 0.14 s',
    'last completed transaction was at log time 2026-12-25 01:43:50.38385+00',
  ];
  expect(damageIn(whole.map(says).join(''), end)).toBeNull();
});

it('reads the last change up to its millisecond, never short of it', () => {
  const at = (time: string) =>
    lastChangeIn(`LOG:  last completed transaction was at log time 2026-12-25 ${time}+00\n`);
  const second = Date.UTC(2026, 11, 25, 3, 58, 8);
  for (const [part, ms] of [
    ['', 0],
    ['.65', 650],
    ['.069', 69],
    ['.650001', 651],
    ['.999999', 1000],
  ] as const) {
    expect(at(`03:58:08${part}`), part).toBe(second + ms);
  }
  expect(lastChangeIn('LOG:  redo done at 0/2A000150')).toBeNull();
});

describe.skipIf(process.platform === 'win32')('onebrain server restore', () => {
  it('goes back along the line that a moment is on, three restores in a row', async () => {
    // From the first one on the server is on line 2, and the bundle says since when.
    expect(await run('--to', '2026-12-24 12:00'), err).toBe(0);
    keepBundle();
    expect(sets()).toEqual(['--set=20261224-020000F --target-timeline=1']);
    const lines = () => JSON.parse(contents(restored())['settings.json'] as string).lines;
    const [second] = lines();
    expect(second).toEqual({ line: 2, since: expect.any(Number) });
    expect(second.since).toBeGreaterThanOrEqual(NOW);
    expect(await command('up'), err).toBe(0);
    expect(lines()).toEqual([second]);
    // A moment of the first line, later than the one that the restore went back to: that line has it.
    const two = [...FIRST_LINE, '00000002', '000000020000000000000030'];
    const held: [string, Answer] = ['repo-ls', stream(...two)];
    answers(held, ['pg_is_in_recovery', reached('00000003000000000000002A')]);
    calls();
    expect(await run('--replace', '--to', '2026-12-25 08:00'), err).toBe(0);
    keepBundle();
    expect(sets()).toEqual(['--set=20261225-020000F --target-timeline=1']);
    expect(lines()).toEqual([second, { line: 3, since: expect.any(Number) }]);
    // Without --to it is the newest line, which Postgres follows by itself.
    const three = [...two, '00000003', '000000030000000000000031'];
    answers(
      ['repo-ls', stream(...three)],
      ['pg_is_in_recovery', reached('000000040000000000000031')],
    );
    calls();
    expect(await run('--replace'), err).toBe(0);
    expect(sets()).toEqual(['--set=20261225-020000F']);
    expect(lines().map(({ line }: { line: number }) => line)).toEqual([2, 3, 4]);
  });

  it('follows the line that goes on after restore --back, which is not the newest', async () => {
    // Two restores: the second one was gone back from, so the first one's line has the last changes.
    const lines = [
      { line: 2, since: hour(24, 4) },
      { line: 3, since: hour(24, 6) },
      { line: 2, since: hour(24, 8) },
    ];
    const saved = { ...JSON.parse(made?.files['settings.json'] as string), lines };
    const old = join(dir(), 'settings.json');
    mkdirSync(dir());
    for (const [name, text] of Object.entries(made?.files ?? {})) {
      writeFileSync(join(dir(), name), text);
    }
    writeFileSync(old, JSON.stringify(saved));
    expect(await command('up'), err).toBe(0);
    keepBundle();
    const two = [...FIRST_LINE, '00000002', '000000020000000000000031'];
    answers(
      ['pgbackrest .* info$', info({ backup: [copy(23), copy(24, 2, 5), copy(24, 3, 7)] })],
      ['repo-ls', stream(...two, '00000003', '000000030000000000000030')],
      ['pg_is_in_recovery', reached('000000040000000000000031')],
    );
    calls();
    expect(await run('--replace'), err).toBe(0);
    expect(sets()).toEqual(['--set=20261224-050000F --target-timeline=2']);
    expect(target()).toContain("recovery_target_timeline = '2'");
    const now = JSON.parse(contents(restored())['settings.json'] as string);
    expect(now.lines).toEqual([...lines, { line: 4, since: expect.any(Number) }]);
  });

  /** What the last pieces and the .history files say: line 2 began at 05:00, before 1's last change. */
  const ends = (first: string, second: string): [string, Answer] => [
    'pg_waldump',
    {
      out: `00000002 rmgr: Transaction len (rec/tot):     34/    34, tx:       1174, lsn: 0/30001528, prev 0/300014D8, desc: COMMIT 2026-12-25 ${second} UTC
00000002 1\t0/25000100\tbefore 2026-12-25 05:00:00.1+00
00000002
00000001 rmgr: Transaction len (rec/tot):    322/   322, tx:       3059, lsn: 0/2A01C610, prev 0/2A01C5C0, desc: COMMIT 2026-12-25 ${first} UTC; inval msgs: catcache 7
`,
    },
  ];
  const two = stream(...FIRST_LINE, '00000002', '000000020000000000000030');

  it('names what the newest state does not hold, and takes that instead when it is told to', async () => {
    const read = (line: string): [string, Answer][] => [
      ['repo-ls', two],
      ['pg_is_in_recovery', reached(line)],
    ];
    const other = ends('07:10:12.65012', '08:20:30');
    answers(other, ...read('000000030000000000000030'));
    expect(await run(), err).toBe(0);
    expect(out).toContain(
      '  The backup holds more than one line of changes, as each restore begins a new one. This takes line 2, of the server that was in use last. Not in it:\n    line 1: what was saved from 2026-12-25 05:00:00 UTC to 2026-12-25 07:10:12 UTC. To take that one: --line 1\n',
    );
    // And where a person looks: at the end.
    expect(out.slice(out.indexOf('is back at'))).toContain(
      'The backup also holds line 1: what was saved from 2026-12-25 05:00:00 UTC to 2026-12-25 07:10:12 UTC. That is not in this server. To have that one instead, restore again with --replace --line 1\n',
    );
    answers(other, ...read('00000003000000000000002A'));
    calls();
    expect(await run('--replace', '--line', '1'), err).toBe(0);
    expect(sets()).toEqual(['--set=20261225-020000F --target-timeline=1']);
    expect(out).not.toContain('Not in it');
    // The old server went on after somebody had tried a restore elsewhere: its line is the newest.
    answers(ends('09:59:59', '08:20:30'), ...read('00000003000000000000002A'));
    expect(await run('--replace'), err).toBe(0);
    expect(sets()).toEqual(['--set=20261225-020000F --target-timeline=1']);
    expect(out).toMatch(
      /This takes line 1, .* Not in it:\n {4}line 2: what was saved there up to 2026-12-25 08:20:30/,
    );

    answers(other, ...read('000000030000000000000030'));
    expect(await run('--replace', '--line', '3')).toBe(1);
    expect(err).toMatch(/There is no line 3 in the folder .* It holds 1, 2\./);
    expect(await run('--replace', '--line', 'two')).toBe(2);
    expect(err).toContain('--line is a number');
  });

  it('names the other server with --to when two wrote into the backup at the same time', async () => {
    // The first restore begins line 2. The old server runs on elsewhere, and saves until 12:00.
    expect(await run(), err).toBe(0);
    keepBundle();
    const [{ since = 0 } = {}] = JSON.parse(contents(restored())['settings.json'] as string).lines;
    const later = around.now() + 3_600_000;
    around.now = () => later;
    const moment = new Date(since + 60_000).toISOString();
    const wrote = (time: string): [string, Answer][] => [
      ends(time, '10:20:00'),
      ['repo-ls', two],
      ['pg_is_in_recovery', reached('000000030000000000000030')],
    ];
    answers(...wrote('12:00:00'));
    expect(await run('--replace', '--to', moment), err).toBe(0);
    expect(out).toMatch(
      /More than one server wrote into this backup at the same time\. This takes line 2, of the one that began last before the time of --to\. Not in it:\n {4}line 1: what was saved from .* to 2026-12-25 12:00:00 UTC\. To take that one: --line 1\n/,
    );
    const again = /restore again with (--replace --line 1 --to "[^"]+")/.exec(out)?.[1];
    expect(again).toContain(moment.slice(0, 10));
    // It had stopped before: nothing to name.
    answers(...wrote('10:00:00'));
    expect(await run('--replace', '--to', moment), err).toBe(0);
    expect(out).not.toContain('at the same time');
  });

  it('says of a line that was only tried that it was, however new its last change is', async () => {
    // Line 2 was tried at 08:00, and at 09:00 --back went to line 1 again, which has the newest state.
    const lines = [
      { line: 2, since: hour(25, 8) },
      { line: 1, since: hour(25, 9) },
    ];
    mkdirSync(dir());
    for (const [name, text] of Object.entries(made?.files ?? {})) {
      writeFileSync(join(dir(), name), text);
    }
    const saved = { ...JSON.parse(made?.files['settings.json'] as string), lines };
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(saved));
    expect(await command('up'), err).toBe(0);
    keepBundle();
    const read = reached('00000003000000000000002A');
    answers(ends('07:10:12', '08:20:30'), ['repo-ls', two], ['pg_is_in_recovery', read]);
    calls();
    expect(await run('--replace'), err).toBe(0);
    expect(sets()).toEqual(['--set=20261225-020000F --target-timeline=1']);
    const tried =
      'line 2, which was only tried, until restore --back left it: what was saved there from 2026-12-25 08:00:00 UTC to 2026-12-25 08:20:30 UTC. ';
    expect(out).toContain(`    ${tried}To take that one: --line 2\n`);
    expect(out).toContain(`The backup also holds ${tried}That is not in this server.`);
  });

  it('says nothing of an older line that the newest state holds whole', async () => {
    const [pattern, { out: text = '' }] = ends('07:10:12', '08:20:30');
    answers(
      [pattern, { out: text.replace('0/25000100', '0/2A01C640') }],
      ['repo-ls', two],
      ['pg_is_in_recovery', reached('000000030000000000000030')],
    );
    expect(await run(), err).toBe(0);
    expect(out).not.toMatch(/Not in it|also holds/);
  });

  it('takes nothing from a server for what its backup does not have', async () => {
    // It is the server of these backups, and it stopped in the piece after 2C: 2B and 2C are missing.
    const held = holdServer();
    holdData('pgdata', { next: '00000001000000000000002D' });
    answers(...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain(
      'The backup ends at 2026-12-25 10:14:03 UTC, and the server that is here holds what was saved after that, up to 2026-12-25 10:12:13 UTC.',
    );
    expect(err).toContain('See how its backup goes: npx @useonebrain/cli server status\n');
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(calls()).toContain('up --detach --no-deps postgres api worker backup caddy');
    expect(volume()).toEqual(['pgdata']);
    // The time that it names goes on without them.
    const [, last = ''] = /--to "([^"]+)"/.exec(err) ?? [];
    expect(await run('--replace', '--to', last), err).toBe(0);
    // All of it has come in: up to the piece before the one it stopped in. Or it is another server.
    for (const other of [
      { next: '00000001000000000000002B' },
      { next: '0000000100000000000000FF', id: 8 },
    ]) {
      expect(await command('restore', '--back'), err).toBe(0);
      holdData('pgdata', other);
      expect(await run('--replace'), err).toBe(0);
    }
  });

  it('passes over a copy that is not on that line, and never calls it broken', async () => {
    const fork = (label: string): [string, Answer] => [
      `--set=${label}`,
      {
        code: 58,
        err: 'P00  ERROR: [058]: target timeline 2 forked from backup timeline 1 at 0/30000c0 which is before backup lsn of 0/4000028\n',
      },
    ];
    answers(fork('20261225'), fork('20261224'));
    expect(await run(), err).toBe(0);
    expect(sets()).toEqual([
      '--set=20261225-020000F',
      '--set=20261224-020000F',
      '--set=20261223-020000F',
    ]);
    expect(out + err).not.toMatch(/broken/);
  });

  it('reads why pgBackRest refuses a copy also when Docker Compose warns beside it', async () => {
    // Compose 5.6 and 5.7 say this on every command (server-files.test.ts), on standard error.
    // pgBackRest gives its reason on standard output.
    const warning =
      'time="2026-12-25T07:30:00Z" level=warning msg="service \\"api\\": secrets.kek.uid: uid is not supported outside Swarm mode and will be ignored"\n';
    const refused = {
      code: 58,
      out: 'P00  ERROR: [058]: target timeline 2 forked from backup timeline 1 at 0/30000c0 which is before backup lsn of 0/4000028\n',
      err: warning,
    };
    answers(['--set=20261225', refused]);
    expect(await run(), err).toBe(0);
    expect(sets()).toEqual(['--set=20261225-020000F', '--set=20261224-020000F']);
    expect(out + err).not.toMatch(/broken/);
  });

  it('says so when no copy leads to that moment, and undoes it all', async () => {
    answers(['--set=', { code: 58, err: 'P00  ERROR: [058]: backup timeline 1 is not in it\n' }]);
    expect(await run('--to', '2026-12-25 08:00')).toBe(1);
    expect(err).toMatch(/No copy in the folder .* leads to the time of --to/);
    expect(err).toContain('Nothing was restored');
    expect(places()).toEqual([]);
    expect(volume()).toBeNull();
  });

  /** Postgres stops, as its line ends before --to. */
  const TOO_SHORT: [string, Answer][] = [
    ['pg_is_in_recovery', { code: 1, once: true }],
    ['ps --all --quiet postgres', { out: 'c0ffee\n' }],
    ['^inspect', { out: '3 false\n' }],
    ['logs', { out: 'FATAL:  recovery ended before configured recovery target was reached' }],
  ];

  it('reads a line to its end when nothing was saved between that and the moment', async () => {
    const later = info({ backup: [copy(23), copy(24), copy(25, 2, 9)] });
    const held: [string, Answer][] = [
      ['pgbackrest .* info$', later],
      ['repo-ls', two],
    ];
    const read = reached('00000003000000000000002A');
    answers(...TOO_SHORT, ...held, ['pg_is_in_recovery', read]);
    expect(await run('--to', '2026-12-25 08:00'), err).toBe(0);
    // It starts once more, on the same data, to read that line and no moment.
    const seen = calls();
    const again = seen.lastIndexOf('up --detach postgres');
    expect(seen[again - 1]).toBe(HALT);
    expect(seen.indexOf('up --detach postgres')).toBeLessThan(again);
    expect(target()).toBe("recovery_target_timeline = '1'\n");
    expect(seen.filter((call) => call.includes('--set='))).toHaveLength(1);
    expect(out).toContain('with everything up to 2026-12-25 10:14:03 UTC');
    // A piece that is missing on the way is found there too: the end is that line's own.
    answers(...TOO_SHORT, ...held, ['pg_is_in_recovery', reached('000000030000000000000029')]);
    expect(await run('--replace', '--to', '2026-12-25 08:00')).toBe(1);
    expect(err).toContain('breaks off at 2026-12-25 10:14:03 UTC, before its end');
  });

  it('names the last moment there is, to the millisecond, and goes there', async () => {
    const [ready, id, restarts] = TOO_SHORT as [[string, Answer], ...[string, Answer][]];
    const FATAL = 'FATAL:  recovery ended before configured recovery target was reached';
    const read = 'LOG:  last completed transaction was at log time 2026-12-25 10:13:07.65012+00';
    const ends: [string, Answer][] = [
      ready,
      id as [string, Answer],
      restarts as [string, Answer],
      ['logs', { out: `postgres-1  | ${read}\npostgres-1  | ${FATAL}\n` }],
    ];
    answers(...ends);
    expect(await run('--to', '2026-12-25 10:14:00')).toBe(1);
    expect(err).toContain('The backup ends before the time of --to, or breaks off there');
    expect(err).not.toContain('Leave --to out'); // which gives no more, when a piece is missing
    const [, last = ''] = /--to "([^"]+)"/.exec(err) ?? [];
    expect(last).toBe('2026-12-25 10:13:07.651 UTC');
    // Postgres stops there too, as no change comes after it. And a piece may be missing after it.
    answers(...ends, ['pg_is_in_recovery', reached('000000020000000000000029')]);
    calls();
    expect(await run('--to', last), err).toBe(0);
    expect(calls().filter((call) => call === 'up --detach postgres')).toHaveLength(2);
    expect(target()).toBe("recovery_target_timeline = '1'\n");
  });

  it('takes the copy before one that needs a piece of the stream that is missing', async () => {
    answers(
      ['pg_is_in_recovery', { code: 1, once: true }],
      ['ps --all --quiet postgres', { out: 'c0ffee\n' }],
      ['^inspect', { out: '3 false\n' }],
      ['logs', { out: 'FATAL:  WAL ends before end of online backup\n', once: true }],
    );
    expect(await run(), err).toBe(0);
    expect(out).toMatch(/copy of 2026-12-25 02:00:00 UTC is broken.*a piece of the stream/);
    expect(out).toContain('Taking the one before it, of 2026-12-24 02:00:00 UTC');
    expect(sets()).toEqual(['--set=20261225-020000F', '--set=20261224-020000F']);
  });

  it('reads the reason of pgBackRest beside what Compose says', async () => {
    const compose =
      'time="2026-12-25T04:00:00Z" level=warning msg="volume \\"onebrain_pgdata\\" already exists"\n';
    const says = (label: string, reason: string, err: string): [string, Answer] => [
      `--set=${label}`,
      { code: 1, err, out: `P00  ERROR: ${reason}\n` },
    ];
    answers(
      says('20261225', '[058]: backup timeline 1 is not in it', compose),
      says('20261224', '[029]: checksum of base/1 is wrong', `${compose}exit status 29\n`),
    );
    expect(await run(), err).toBe(0);
    expect(out).toContain(
      'The copy of 2026-12-24 02:00:00 UTC is broken or cannot be read: [029]: checksum of base/1 is wrong\n',
    );
    expect(out).not.toContain('The copy of 2026-12-25');
  });

  it('leaves nothing to finish of one from a bucket, and never shows its secret', async () => {
    const [id, secret] = ['an-id', 'not-to-be-shown'];
    Object.assign(env, { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret });
    Object.assign(env, { AWS_REGION: 'eu-1', AWS_ENDPOINT_URL_S3: 'https://s3.acme.test' });
    around.fetch = async () => new Response(made?.bundle);
    give({ from: 's3://acme-backups' });
    // It fails, and what it made cannot be removed either.
    answers(['--set=', { code: 1 }], ['rm -rf "\\$1"', { code: 1, err: 'the disk is full' }]);
    expect(await run()).toBe(1);
    expect(err).toContain('Nothing was restored');
    expect(out + err).not.toContain(secret);
    // The same command goes on from there, and the server then needs no more of this shell.
    answers();
    expect(await run(), err).toBe(0);
    expect(volume()).toEqual([named()?.data, 'server.json']);
    const { backup } = JSON.parse(contents(restored())['settings.json'] as string);
    expect(backup).toMatchObject({ kind: 's3', endpoint: 'https://s3.acme.test', region: 'eu-1' });
    for (const name of Object.keys(env).filter((one) => one.startsWith('AWS_'))) delete env[name];
    expect(await command('up'), err).toBe(0);
    expect(out + err).not.toContain(secret);
  });

  it('says when the last piece is damaged, and which moment the server is at', async () => {
    const line = 'incorrect resource manager data checksum in record at 0/2A000150';
    answers(['logs', { out: `postgres-1  | [30] LOG:  ${line}\n` }]);
    expect(await run(), err).toBe(0);
    expect(err).toMatch(
      /last piece of the stream of changes is damaged.*goes up to 2026-12-25 10:14:03 UTC/,
    );
    expect(err).toContain(line);
    expect(out).toMatch(/up to 2026-12-25 10:14:03 UTC\. What was saved after that is lost/);
  });

  it('looks for another server until it must have sent a piece, and says why it waits', async () => {
    // Its next piece takes up to two minutes, and the first look comes just after one.
    let passed = 0;
    around.now = () => NOW + passed;
    around.sleep = async (ms) => {
      passed += ms;
      if (passed < 120_000) return;
      answers(['repo-ls', stream(...FIRST_LINE, '00000001000000000000002B')]);
    };
    expect(await run()).toBe(1);
    expect(err).toMatch(/Another server still writes into/);
    expect(passed).toBeGreaterThanOrEqual(150_000);
    expect(out).toContain(
      'A server sends something every two minutes at the latest, so this waits 150 seconds before it looks again.',
    );
    // One on an older line shows as well.
    const two = [...FIRST_LINE, '00000002', '000000020000000000000030'];
    const read: [string, Answer] = ['pg_is_in_recovery', reached('000000030000000000000030')];
    answers(['repo-ls', stream(...two)], read);
    around.sleep = async () => answers(['repo-ls', stream(...two, '00000001000000000000002B')]);
    expect(await run()).toBe(1);
    expect(err).toMatch(/Another server still writes into/);
  });

  it('removes the volume of the data on a failure only when it made it itself', async () => {
    const fails: [string, Answer] = ['--set=', { code: 1, err: 'ERROR: [029]: damaged' }];
    answers(fails);
    expect(await run()).toBe(1);
    expect(err).toContain('everything is as it was before');
    expect(volume()).toBeNull();
    // One that was there before stays, also an empty one.
    mkdirSync(join(bin, 'volumes', 'onebrain_pgdata'), { recursive: true });
    writeFileSync(join(bin, 'volumes', 'onebrain_pgdata.label'), 'an-image\n');
    expect(await run()).toBe(1);
    expect(volume()).toEqual([]);
    // And nothing removes one once the restored server is the one of this machine.
    answers(['exec .*api node', { code: 1 }]);
    expect(await run()).toBe(1);
    expect(err).toContain('The data is restored');
    expect(volume()).toEqual([named()?.data, 'server.json']);
  });
});
