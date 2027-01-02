// The backups of a self-hosted server: deploy/selfhost/onebrain-backup, by its text and against
// stand-ins for the clock, Postgres and pgBackRest (DEV-32633). The real ones run in
// selfhost-backup-run.test.ts.
import { spawn, spawnSync } from 'node:child_process';
import {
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
import { createTestDatabase } from '@onebrain/db/testing';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'deploy/selfhost/onebrain-backup');
const text = readFileSync(script, 'utf8');
/** The script without its comment lines, so a comment never passes or fails a check. */
const code = text.replace(/^\s*#.*\n/gm, '');
const has = (command: string) =>
  spawnSync('bash', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;

describe('deploy/selfhost/onebrain-backup, by its text', () => {
  it('is in the image, where every user may run it and only postgres holds its folders', () => {
    const dockerfile = readFileSync(join(root, 'deploy/selfhost/Dockerfile.postgres'), 'utf8');
    expect(dockerfile).toMatch(/^COPY --chmod=755 onebrain-backup .*\/usr\/local\/bin\/$/m);
    expect(dockerfile).toContain('-o postgres -g postgres -m 755 /var/lib/onebrain-status');
    expect(dockerfile).toContain('-o postgres -g postgres -m 700 /var/lib/onebrain-scratch');
  });

  it('never lets pgBackRest drop changes, and keeps 14 full copies', () => {
    // Past archive-push-queue-max pgBackRest throws the stream away and says it was saved.
    expect(text).not.toContain('archive-push-queue-max');
    expect(code).toContain('--type=full --repo1-retention-full=14 backup');
  });

  it('needs no Docker, and names no password, key or bucket', () => {
    expect(code.replace('docker exec -u postgres', '')).not.toMatch(/docker/i);
    expect(code).not.toMatch(/PGPASSWORD|--password|cipher-pass|s3-key|s3-bucket|postgres:\/\//i);
  });

  it('turns archiving off in the scratch copy, by pgBackRest and in its settings', () => {
    expect(code).toMatch(/--archive-mode=off [^|&;]*restore; then/);
    const settings = /postgresql\.auto\.conf" <<EOF\n([\s\S]*?)\nEOF\n/.exec(code)?.[1] ?? '';
    expect(settings).toMatch(/^archive_mode = 'off'$/m);
    expect(settings).toMatch(/^listen_addresses = ''$/m);
    // With it on, Postgres answers before it has read the whole stream, and a good copy that is only
    // half recovered fails for missing data.
    expect(settings).toMatch(/^hot_standby = 'off'$/m);
  });

  it('explains every code it can report', () => {
    const codes = new Set(
      [...code.matchAll(/failed (?:wal|full|check|test) (\w+)/g)].map((match) => match[1] ?? ''),
    );
    expect(codes.size).toBeGreaterThan(8);
    for (const name of codes) expect(text).toMatch(new RegExp(`^# {5}${name} `, 'm'));
  });

  it('asks the database only what the real schema answers', async () => {
    const queries = [...code.matchAll(/(?:live|restored) (["'])([\s\S]*?)\1/g)].map(
      (match) => match[2] ?? '',
    );
    expect(queries).toHaveLength(9);
    const database = await createTestDatabase();
    try {
      const { $client: client } = database.connect('admin');
      const answers: string[] = [];
      for (const query of queries) {
        const rows = await client.unsafe(query).values();
        answers.push(rows.map((row) => row.join(' ')).join('\n'));
      }
      const [stream, alive, sent, live, tables, counts, , indexes] = answers;
      expect(alive).toMatch(/^\d+$/);
      expect(sent).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
      expect(stream).toMatch(/^\d+ \d+$/);
      expect(live).toMatch(/^\d+ 0 0$/);
      expect(tables).toBe('4');
      expect(counts).toBe('0 0');
      expect(indexes).toBe('2');
    } finally {
      await database.drop();
    }
  });

  it.skipIf(!has('shellcheck'))('passes shellcheck', () => {
    const result = spawnSync('shellcheck', [script], { encoding: 'utf8' });
    expect(result.stdout).toBe('');
    expect(result.status).toBe(0);
  });
});

/** Stands in for date: the clock is a file. Any other question goes to the real date. */
const dateStub = `#!/usr/bin/env bash
if [ "$*" = +%s ]; then cat "$STUB_DIR/clock"; else exec /usr/bin/date "$@"; fi
`;

/**
 * Stands in for sleep. The service's minute moves the clock by STUB_STEP or a minute. In a turn with
 * a job it sleeps until the service kills it, so no time passes before the service has settled the job
 * (STUB_HOLD: it does pass). At STUB_END it stops the service as Docker does, with SIGTERM, but not
 * before the command that hangs has started: on a loaded machine the clock can get there first.
 */
const sleepStub = `#!/usr/bin/env bash
if [ "$1" != 60 ]; then exec /usr/bin/sleep 0.02; fi
if [ -z "$STUB_HOLD" ]; then
  # The job is the service's other child, or has ended and left its mark. In this order.
  if [ "$(wc -w </proc/$PPID/task/$PPID/children)" -gt 1 ] || [ -e "$STUB_DIR/job" ]; then
    exec /usr/bin/sleep 1000
  fi
fi
clock=$(( $(cat "$STUB_DIR/clock") + \${STUB_STEP:-60} ))
echo "$clock" >"$STUB_DIR/clock.new"
mv "$STUB_DIR/clock.new" "$STUB_DIR/clock"
cat "$ONEBRAIN_STATUS_DIR/backup.json" >"$STUB_DIR/state-$clock.json" 2>/dev/null
if [ "$clock" -lt "$STUB_END" ]; then exit; fi
if [ -n "$STUB_HANG" ] && ! grep -q " $STUB_HANG " "$STUB_DIR/calls.log"; then exit; fi
kill -TERM "$PPID"
exec /usr/bin/sleep 5
`;

/** Stands in for setsid, which starts each job: marks the turn as one with a job. */
const setsidStub = `#!/usr/bin/env bash
touch "$STUB_DIR/job"
exec /usr/bin/setsid "$@"
`;

/**
 * Stands in for pgbackrest: logs the time and the command. STUB_FAIL names commands that fail,
 * STUB_HANG one that runs until it gets SIGTERM, and a second later says that it ended. A backup is
 * remembered for info, and STUB_INFO is what info says instead.
 */
const pgbackrestStub = `#!/usr/bin/env bash
for command; do :; done
clock=$(cat "$STUB_DIR/clock")
if [ "$STUB_HANG" = "$command" ]; then
  trap '/usr/bin/sleep 1; echo "$clock ended" >>"$STUB_DIR/calls.log"; exit 63' TERM
fi
echo "$clock $command $*" >>"$STUB_DIR/calls.log"
while [ "$STUB_HANG" = "$command" ]; do /usr/bin/sleep 0.05; done
case " $STUB_FAIL " in *" $command "*) echo "stub $command failed" >&2; exit 25 ;; esac
case $command in
  info) echo "\${STUB_INFO:-$(cat "$STUB_DIR/info" 2>/dev/null)}" ;;
  backup) echo "[{\\"backup\\":[{\\"timestamp\\":{\\"start\\":$clock,\\"stop\\":$clock},\\"type\\":\\"full\\"}]}]" >"$STUB_DIR/info" ;;
  restore) for arg; do case $arg in --pg1-path=*) echo "archive_mode = 'on'" >"\${arg#*=}/postgresql.auto.conf" ;; esac; done ;;
esac
`;

/**
 * Stands in for psql: STUB_LIVE is the live database's sizes and counts, and without them it does not
 * answer. The rest is the copy's. The service's first question starts a new turn. The last piece of the
 * stream went to the backup STUB_QUIET seconds ago, or half a minute. With STUB_PIECE one goes at that
 * time, and from then on only the signs of life. Before STUB_UP it does not answer the load's question.
 */
const psqlStub = `#!/usr/bin/env bash
case "$*" in
  *pg_stat_archiver*)
    rm -f "$STUB_DIR/job"
    clock=$(cat "$STUB_DIR/clock") last=$(( $(cat "$STUB_DIR/clock") - \${STUB_QUIET:-30} ))
    if [ -n "$STUB_PIECE" ] && [ "$clock" -ge "$STUB_PIECE" ]; then
      last=$({ echo "$STUB_PIECE"; cut -d' ' -f1 "$STUB_DIR/alive.log" 2>/dev/null; } | sort -n | tail -n 1)
    fi
    echo "$last \${STUB_LATE:-0}" ;;
  *pg_current_xact_id* | *pg_switch_wal*) echo "$(cat "$STUB_DIR/clock") $*" >>"$STUB_DIR/alive.log" ;;
  *'select 1') [ "$(cat "$STUB_DIR/clock")" -ge "\${STUB_UP:-0}" ] ;;
  *pg_database_size*) [ -n "$STUB_LIVE" ] && echo "$STUB_LIVE" ;;
  *to_regclass*) echo "$STUB_TABLES" ;;
  *bt_index_check*) echo "$STUB_INDEXES" ;;
  *audit_events*) echo "$STUB_COPY" ;;
esac
`;

/**
 * Stands in for the scratch Postgres: keeps the settings it started with and runs until SIGQUIT. In
 * Perl: bash starts what runs in the background with SIGQUIT ignored, which Postgres undoes and a
 * bash script cannot.
 */
const postgresStub = `#!/usr/bin/env perl
use File::Copy;
$SIG{QUIT} = sub { open my $log, '>', "$ENV{STUB_DIR}/postgres.log"; print $log "stopped\\n"; exit 0 };
copy("$ARGV[1]/postgresql.auto.conf", "$ENV{STUB_DIR}/settings");
exit 1 if $ENV{STUB_CRASH};
sleep 1 while 1;
`;

const stubs = {
  date: dateStub,
  sleep: sleepStub,
  setsid: setsidStub,
  pgbackrest: pgbackrestStub,
  psql: psqlStub,
  postgres: postgresStub,
  // The scratch Postgres answers once it has its settings.
  pg_isready: '#!/usr/bin/env bash\n[ -e "$STUB_DIR/settings" ] && [ -z "$STUB_CRASH" ]\n',
  df: '#!/usr/bin/env bash\nprintf "Avail\\n%s\\n" "$STUB_AVAIL"\n',
  // Notes when it ran, and says STUB_INDEX, which it ends with an error for. `load` has a log of its own.
  'onebrain-search-index': `#!/usr/bin/env bash
if [ "$1" = load ]; then cat "$STUB_DIR/clock" >>"$STUB_DIR/load.log"; echo 'It is in memory.'; exit; fi
cat "$STUB_DIR/clock" >>"$STUB_DIR/index.log"
echo "\${STUB_INDEX:-The search index is up to date.}"
[ -z "$STUB_INDEX" ]
`,
};

const HOUR = 3600;
const DAY = 24 * HOUR;
const at = (time: string) => Date.parse(time) / 1000;
const iso = (clock: number) => new Date(clock * 1000).toISOString().replace('.000', '');

type State = {
  lastFullAt: string | null;
  lastFullOk: boolean | null;
  lastWalAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestSeconds: number | null;
  failing: string | null;
  since: string | null;
  searchIndex: string | null;
};

/**
 * Runs the script against the stand-ins from `start`: the service until `end`, or one job.
 * `values`: files of an earlier run. `copied`: when the backup's newest copy was taken.
 */
async function run({
  args = [],
  start,
  end = 0,
  copied,
  values = {},
  stub = {},
}: {
  args?: string[];
  start: number;
  end?: number;
  copied?: number;
  values?: Record<string, number>;
  stub?: Record<string, string>;
}) {
  const base = mkdtempSync(join(tmpdir(), 'onebrain-selfhost-'));
  try {
    const bin = join(base, 'bin');
    const status = join(base, 'status');
    mkdirSync(bin);
    mkdirSync(join(base, 'scratch'));
    mkdirSync(join(status, '.backup'), { recursive: true });
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), body, { mode: 0o755 });
    }
    writeFileSync(join(base, 'clock'), `${start}\n`);
    for (const [name, value] of Object.entries(values)) {
      writeFileSync(join(status, '.backup', name), `${value}\n`);
    }
    if (copied) {
      const info = [{ backup: [{ timestamp: { start: copied, stop: copied }, type: 'full' }] }];
      writeFileSync(join(base, 'info'), JSON.stringify(info));
    }
    const child = spawn('bash', [script, ...args], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        ONEBRAIN_STATUS_DIR: status,
        ONEBRAIN_SCRATCH_DIR: join(base, 'scratch'),
        STUB_DIR: base,
        STUB_END: String(end),
        STUB_AVAIL: '1000000',
        STUB_LIVE: `100000 1000 ${start}`,
        STUB_COPY: `1000 ${start}`,
        STUB_TABLES: '4',
        STUB_INDEXES: '2',
        ...stub,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      // One that hangs is stopped, with all it started, before the test's own limit.
      timeout: 100_000,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const read = (name: string) =>
      existsSync(join(base, name)) ? readFileSync(join(base, name), 'utf8') : '';
    // Read as the script exits: `close` also waits for whatever it left running.
    let atExit = '';
    child.on('exit', () => {
      atExit = read('calls.log');
    });
    const exit = await new Promise<number | null>((resolve) => child.on('close', resolve));
    const calls = read('calls.log')
      .trim()
      .split('\n')
      .map((line) => ({ at: Number(line.split(' ')[0]), command: line.split(' ')[1] ?? '', line }));
    const states = readdirSync(base)
      .filter((name) => name.startsWith('state-'))
      .map((name): [number, State] => [Number(/\d+/.exec(name)?.[0]), JSON.parse(read(name))])
      .sort(([a], [b]) => a - b);
    return {
      exit,
      stderr,
      calls,
      atExit,
      when: (command: string) =>
        calls.filter((call) => call.command === command).map((call) => call.at),
      state: JSON.parse(read('status/backup.json')) as State,
      states,
      index: read('index.log').split('\n').filter(Boolean).map(Number),
      load: read('load.log').split('\n').filter(Boolean).map(Number),
      /** The signs of life it gave: when, and with which question. */
      alive: read('alive.log')
        .split('\n')
        .filter(Boolean)
        .map((line) => [Number(line.split(' ')[0]), /pg_\w+(?=\(\)$)/.exec(line)?.[0]]),
      settings: read('settings'),
      postgres: read('postgres.log'),
      scratch: readdirSync(join(base, 'scratch')),
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// GNU date, setsid, flock and /proc: what the image has.
const linux = process.platform === 'linux';

describe.skipIf(!linux).concurrent('onebrain-backup, the service', { timeout: 120_000 }, () => {
  // A Wednesday.
  const start = at('2027-01-06T14:30:00Z');

  it('makes the stanza and a full copy first, then one each night and a restore test on Sunday', async () => {
    // From a Friday to the Tuesday after, four hours a step: the nightly copy shows as 02:30.
    const friday = at('2027-01-08T14:30:00Z');
    const result = await run({
      start: friday,
      end: friday + 4 * DAY,
      stub: { STUB_STEP: String(4 * HOUR) },
    });
    expect(result.exit, result.stderr).toBe(0);
    expect(result.calls[1]?.command).toBe('stanza-create');
    // Never again once a copy is there.
    expect(new Set(result.when('stanza-create'))).toEqual(new Set([friday]));
    expect(result.when('backup').map(iso)).toEqual([
      '2027-01-08T14:30:00Z',
      '2027-01-09T02:30:00Z',
      '2027-01-10T02:30:00Z',
      '2027-01-11T02:30:00Z',
      '2027-01-12T02:30:00Z',
    ]);
    const tests = result.when('restore');
    // Sunday's, after its copy.
    expect(tests.map((time) => iso(time).slice(0, 10))).toEqual(['2027-01-10']);
    const order = result.calls.map((call) => call.command);
    expect(order.slice(0, order.indexOf('restore')).filter((c) => c === 'backup')).toHaveLength(3);
    expect(result.state).toMatchObject({
      lastFullOk: true,
      lastTestAt: iso(tests[0] ?? 0),
      lastTestOk: true,
      failing: null,
      since: null,
    });
    expect(result.state.lastWalAt).not.toBeNull();
  });

  it('starts the nightly copy between 02:00 and 02:10', async () => {
    const result = await run({
      start: at('2027-01-07T01:57:00Z'),
      end: at('2027-01-07T02:14:00Z'),
      copied: at('2027-01-06T02:03:00Z'),
    });
    expect(result.exit, result.stderr).toBe(0);
    const [copy, ...more] = result.when('backup');
    expect(more).toEqual([]);
    expect(copy).toBeGreaterThanOrEqual(at('2027-01-07T02:00:00Z'));
    expect(copy).toBeLessThan(at('2027-01-07T02:11:00Z'));
    expect(result.state.lastFullAt).toBe(iso(copy ?? 0));
  });

  it('takes a copy missed while the server was off, and none when the last one is of this night', async () => {
    const missed = await run({ start, end: start + 300, copied: start - 2 * DAY });
    expect(missed.when('backup')).toHaveLength(1);
    const fresh = await run({ start, end: start + 300, copied: start - 6 * HOUR });
    expect(fresh.when('backup')).toEqual([]);
    expect(fresh.state.lastFullAt).toBe(iso(start - 6 * HOUR));
  });

  it.each([
    ['fails', { STUB_FAIL: 'info' }],
    // What pgBackRest 2.60 says with exit code 0 when it cannot reach the bucket.
    [
      'reports an error',
      {
        STUB_INFO:
          '[{"backup":[],"repo":[{"key":1,"status":{"code":99,"message":"[HostConnectError] no answer\\nHINT"}}],"status":{"code":99,"lock":{},"message":"other"}}]',
      },
    ],
  ])('takes no extra copy when asking for the newest one %s', async (_, stub) => {
    const copied = start - 6 * HOUR;
    const result = await run({
      start,
      end: start + 10 * 60,
      copied,
      values: { 'full.at': copied },
      stub,
    });
    expect(result.exit, result.stderr).toBe(0);
    // Not even the stanza: only a place that is known to be empty gets one.
    expect(new Set(result.calls.map((call) => call.command))).toEqual(new Set(['info']));
    expect(result.state).toMatchObject({
      lastFullAt: iso(copied),
      lastFullOk: true,
      failing: 'check_failed',
      since: iso(start),
    });
    if ('STUB_INFO' in stub) {
      expect(result.stderr).toContain('cannot be read: [HostConnectError] no answer\n');
    }
  });

  it('tries a failed copy again after 5, 15 and 60 minutes, then the next night, and says so from the first', async () => {
    const night = at('2027-01-07T00:00:00Z');
    const result = await run({
      start: night,
      end: night + 150 * 60,
      copied: night - 2 * DAY,
      stub: { STUB_FAIL: 'backup', STUB_STEP: '300' },
    });
    expect(result.exit, result.stderr).toBe(0);
    const tries = result.when('backup');
    const first = tries[0] ?? 0;
    expect(tries.slice(0, 4).map((time) => (time - first) / 60)).toEqual([0, 5, 20, 80]);
    expect(iso(tries[4] ?? 0)).toMatch(/^2027-01-07T02:/);
    // The check fails nothing meanwhile, and runs every hour.
    const checks = result.when('check');
    expect(checks.map((time) => (time - (checks[0] ?? 0)) / 60)).toEqual([0, 60, 120]);
    expect(result.states.find(([time]) => time > first)?.[1]).toMatchObject({
      lastFullOk: false,
      failing: 'full_failed',
      since: iso(first),
    });
    // Later failures keep the time of the first, and the last good copy stays known.
    expect(result.state).toMatchObject({
      lastFullAt: iso(night - 2 * DAY),
      failing: 'full_failed',
      since: iso(first),
    });
  });

  it('gives a sign of life each minute that nothing else went to the backup, and none while pieces wait', async () => {
    const minutes = (stub: Record<string, string>) =>
      run({ start, end: start + 3 * 60, copied: start - HOUR, stub });
    const quiet = await minutes({ STUB_QUIET: '61' });
    expect(quiet.exit, quiet.stderr).toBe(0);
    // A commit first: a switch alone sends nothing.
    const times = [...new Set(quiet.alive.map(([time]) => time))];
    expect(times.slice(0, 3)).toEqual([0, 1, 2].map((minute) => start + minute * 60));
    expect(quiet.alive.map(([, what]) => what).slice(0, 4)).toEqual([
      'pg_current_xact_id',
      'pg_switch_wal',
      'pg_current_xact_id',
      'pg_switch_wal',
    ]);
    expect((await minutes({})).alive).toEqual([]);
    const behind = await minutes({ STUB_QUIET: '1000', STUB_LATE: '1' });
    expect(behind.alive).toEqual([]);
    expect(behind.state.failing).toBe('wal_behind');
  });

  it('never leaves a quiet server silent for as long as a restore looks for it', async () => {
    // The worst moment for another piece: at the next turn it is still too new for a sign of life.
    const piece = start + 10;
    const { alive } = await run({
      start,
      end: start + 6 * 60,
      copied: start - HOUR,
      stub: { STUB_PIECE: String(piece) },
    });
    const sent = [piece, ...new Set(alive.map(([time]) => Number(time)))];
    const gaps = sent.slice(1).map((time, index) => time - (sent[index] ?? 0));
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...gaps)).toBe(110);
    const cli = readFileSync(`${root}apps/cli/src/server/copies.ts`, 'utf8');
    const looks = Number(/^const QUIET = ([\d_]+);$/m.exec(cli)?.[1]?.replaceAll('_', '')) / 1000;
    // With time for a slow turn and a slow bucket.
    expect(looks).toBeGreaterThanOrEqual(Math.max(...gaps) + 30);
  });

  it('says when changes wait over 15 minutes for the backup, also while a copy runs, and stops in the middle of it', async () => {
    const result = await run({
      start,
      end: start + 10 * 60,
      stub: { STUB_HOLD: '1', STUB_HANG: 'backup', STUB_LATE: '3' },
    });
    expect(result.exit, result.stderr).toBe(0);
    expect(result.state).toMatchObject({ failing: 'wal_behind', lastFullOk: null });
    // The copy got the signal and ended by itself, and being stopped is no failure. The service was
    // still there: Docker kills what is left when it exits, and a restored database would stay.
    expect(result.atExit).toMatch(/ ended\n$/);
  });
});

describe
  .skipIf(!linux)
  .concurrent('onebrain-backup, the search index', { timeout: 120_000 }, () => {
    it('looks after it at the start and each day, and starts none from 01:00 to 05:00', async () => {
      const early = at('2027-01-06T00:59:00Z');
      const just = await run({ start: early, end: early + 60, copied: early - HOUR });
      expect(just.index).toEqual([early]);
      // As `server up` or an update in the night leaves it: the service starts at 01:00.
      const start = at('2027-01-06T01:00:00Z');
      const result = await run({
        start,
        end: start + 3 * DAY,
        copied: start - HOUR,
        stub: { STUB_STEP: String(HOUR) },
      });
      expect(result.exit, result.stderr).toBe(0);
      expect(result.index.map((time) => iso(time).slice(0, 13))).toEqual([
        '2027-01-06T05',
        '2027-01-07T05',
        '2027-01-08T05',
      ]);
      expect(result.state).toMatchObject({ failing: null, searchIndex: null });
    });

    it('looks again at 05:00 whenever it started, as a renewal may begin then', async () => {
      const start = at('2027-01-06T14:00:00Z');
      const result = await run({
        start,
        end: start + 18 * HOUR,
        copied: start - HOUR,
        stub: { STUB_STEP: String(3 * HOUR) },
      });
      expect(result.index.map((time) => iso(time).slice(0, 13))).toEqual([
        '2027-01-06T14',
        '2027-01-07T05',
      ]);
    });

    it.each([
      ['', {}],
      [' that failed', { STUB_FAIL: 'backup' }],
    ])(
      'loads it into memory at its start and after a full copy%s, and at no other hour',
      async (_, stub) => {
        const start = at('2027-01-06T19:30:00Z');
        const result = await run({
          start,
          end: at('2027-01-07T23:00:00Z'),
          copied: start - HOUR,
          stub: { STUB_STEP: String(HOUR / 2), ...stub },
        });
        expect(result.exit, result.stderr).toBe(0);
        const copies = result.when('backup');
        expect(iso(copies[0] ?? 0)).toBe('2027-01-07T02:30:00Z');
        // Each copy has one after it, before the clock moves on. The look at the index at 05:00 brings none.
        expect(result.load).toEqual([start, ...copies]);
        expect(result.index).toHaveLength(2);
        expect(result.stderr).toContain('onebrain-backup: It is in memory.');
      },
    );

    it('tries the load at its start again while Postgres does not answer yet, as after a reboot', async () => {
      const start = at('2027-01-06T14:30:00Z');
      const result = await run({
        start,
        end: start + 2 * HOUR,
        copied: start - HOUR,
        stub: { STUB_UP: String(start + 10 * 60) },
      });
      expect(result.exit, result.stderr).toBe(0);
      // After 5 minutes it does not answer either, and 15 later it does. Then it is done.
      expect(result.load.map((time) => (time - start) / 60)).toEqual([20]);
      expect(result.state).toMatchObject({ failing: null, searchIndex: null });
    });

    it('says what it lacks in the status, beside the backup, tries again, and forgets it once it is there', async () => {
      const start = at('2027-01-06T14:30:00Z');
      const lacks = 'The search index needs 6.0 GB of free disk for 40,000 vectors.';
      const values = { 'installed.at': start };
      const without = await run({
        start,
        end: start + 30 * 60,
        copied: start - HOUR,
        values,
        stub: { STUB_INDEX: lacks },
      });
      expect(without.index.map((time) => (time - (without.index[0] ?? 0)) / 60)).toEqual([
        0, 5, 20,
      ]);
      expect(without.state).toMatchObject({ failing: null, searchIndex: lacks });
      expect(without.stderr).toContain(lacks);
      // In the night `index.says`, which the last run left, stays. The run at 05:00 finds the disk.
      const night = at('2027-01-07T03:00:00Z');
      const now = await run({
        start: night,
        end: night + 4 * HOUR,
        copied: night - HOUR,
        values: { ...values, 'index.says': 0 },
        stub: { STUB_STEP: String(HOUR) },
      });
      expect(now.states[0]?.[1].searchIndex).toBe(0);
      expect(now.state.searchIndex).toBeNull();
    });
  });

describe.skipIf(!linux).concurrent('onebrain-backup --test-now', { timeout: 120_000 }, () => {
  const start = at('2027-01-06T14:30:00Z');
  const test = (stub: Record<string, string> = {}) =>
    run({
      args: ['--test-now'],
      start,
      stub,
      values: { 'test.at': start - 3 * DAY, 'test.seconds': 40 },
    });

  it('restores and checks the copy with archiving off, stops it and deletes it', async () => {
    const result = await test();
    expect(result.exit, result.stderr).toBe(0);
    expect(result.settings).toMatch(/archive_mode = 'on'\n[\s\S]*archive_mode = 'off'\n/);
    expect(result.postgres).toBe('stopped\n');
    expect(result.scratch).toEqual([]);
    expect(result.state).toMatchObject({ lastTestOk: true, failing: null });
    // What was counted is in the stream before the stream is read.
    expect(result.calls.map((call) => call.command)).toEqual(['check', 'restore']);
  });

  it.each([
    ['database_unreachable', { STUB_LIVE: '' }],
    ['test_no_disk', { STUB_AVAIL: '109999' }],
    ['check_failed', { STUB_FAIL: 'check' }],
    ['test_restore_failed', { STUB_FAIL: 'restore' }],
    ['test_not_consistent', { STUB_CRASH: '1' }],
    ['test_data_missing', { STUB_TABLES: '3' }],
    ['test_data_missing', { STUB_COPY: `989 ${start}` }],
    ['test_data_missing', { STUB_COPY: `1000 ${start - 26 * HOUR}` }],
    ['test_index_broken', { STUB_INDEXES: '1' }],
  ])('fails with %s on %j, keeps the last good test and leaves no copy', async (failing, stub) => {
    const result = await test(stub);
    expect(result.exit).toBe(1);
    expect(result.state).toMatchObject({
      lastTestAt: iso(start - 3 * DAY),
      lastTestOk: false,
      lastTestSeconds: 40,
      failing,
    });
    expect(result.scratch).toEqual([]);
  });

  it('passes at the limits: 110% of the size free, 99% of the memories, a minute under 26 hours', async () => {
    const result = await test({
      STUB_AVAIL: '110000',
      STUB_COPY: `990 ${start - 26 * HOUR + 60}`,
    });
    expect(result.exit, result.stderr).toBe(0);
    expect(result.state.lastTestOk).toBe(true);
  });
});
