import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { docker } from '../src/server/docker.ts';
import { switchTo } from '../src/server/servers.ts';
import type { Answer } from './support/fake-docker.ts';
import {
  answers,
  around,
  bin,
  calls,
  command,
  contents,
  dir,
  env,
  err,
  FIRST_LINE,
  from,
  HALT,
  hangingRestore,
  holdData,
  holdServer,
  home,
  info,
  inVolume,
  LOOK,
  locks,
  made,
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

// Which server a machine runs. A restore makes its own beside the one that is here, and one step at its
// very end changes which of them runs. So the old one is whole wherever a restore fails, is stopped or
// is killed, and `restore --back` is the same step the other way. The steps themselves are in
// server-restore.test.ts, and two runs at once in server-lock.test.ts.

const STOP = 'compose --project-name onebrain down --remove-orphans';
const START = 'up --detach --no-deps postgres api worker backup caddy';
const settings = (folder: string) => JSON.parse(contents(folder)['settings.json'] as string);

/** The server of `holdServer` is the one of this machine, and nothing of it was touched. */
const expectOld = () => {
  expect(named()).toBeNull();
  expect(contents()).toEqual(made?.files);
  expect(inVolume('pgdata', 'control')).toContain('Fri Dec 25 10:12:13 2026');
};

describe.skipIf(process.platform === 'win32')('a restore that does not come to its end', () => {
  // One of the terminal's own signals at each kind of moment: files, data, the running Postgres.
  it.each([
    ['SIGINT', 'pull'],
    ['SIGTERM', '--set='],
    ['SIGHUP', 'pg_is_in_recovery'],
  ] as const)('leaves nothing when it is stopped with %s, at %s', async (signal, moment) => {
    const cut = await hangingRestore(moment, holdServer());
    const said = await cut.end(signal);
    expect(cut.process.exitCode, said).toBe(1);
    expect(said).toMatch(/It was stopped\.\n\nNothing was restored, and everything is as it was/);
    expectOld();
    expect(places()).toEqual([]);
    expect(volume()).toEqual(['pgdata']);
    expect(locks()).toEqual([]);
    // The old server was stopped only for the last of the three, and runs again before all else.
    const last = calls().slice(-4);
    if (moment === 'pg_is_in_recovery') expect(last).toEqual([HALT, STOP, START, HALT]);
    else expect(last).not.toContain(START);
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('did not finish');
  });

  it.each([
    'pull --quiet',
    '--set=',
    'project-name onebrain down',
    'pg_is_in_recovery',
    'migrate$',
    '"about"',
    // The last one before the step that changes the server.
    `${HALT}$`,
  ])('leaves the old server whole when it is killed, at %s', async (moment) => {
    const held = holdServer();
    const cut = await hangingRestore(moment, held);
    await cut.end('SIGKILL');
    expectOld();
    const [left] = places() as [string];
    expect(volume()).toContain(`${left}.next`);
    // The `docker` that it waited for ends with it.
    await vi.waitFor(() => expect(() => process.kill(cut.waitsFor, 0)).toThrow(), 20_000);
    calls();
    answers(...held);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(
      `A restore that did not finish left ${join(dir(), left)}, and its half of the data. It is in nobody's way: the next server restore removes it.\n`,
    );
    // Docker may still be at what the restore asked for: that ends before Postgres starts.
    const seen = calls();
    expect(seen.slice(seen.indexOf(HALT)).slice(0, 3)).toEqual([
      HALT,
      STOP,
      'up --detach --wait postgres',
    ]);
    expectOld();
    expect(locks()).toEqual([]);
    // The step that Docker had yet to do finds no mark any more, and changes nothing.
    await expect(switchTo(docker(env), 'an-image', left)).rejects.toThrow();
    expectOld();
    // The next one removes what is left.
    expect(await run('--replace'), err).toBe(0);
    expect(places()).toEqual([named()?.data]);
    expect(volume()).toEqual(['pgdata', named()?.data, 'server.json']);
  });

  it('has status say what a killed restore left, and what starts the server', async () => {
    const start = (folder?: string) =>
      `Start it: npx @useonebrain/cli server up${folder ? ` --dir ${folder}` : ''}\n`;
    const other = join(home, 'other');
    const held: [string, Answer][] = [['cat .*backup.json', { code: 1 }], ...holdServer(other)];
    const cut = await hangingRestore('pg_is_in_recovery', held, '--dir', other);
    await cut.end('SIGKILL');
    const [left] = places(other) as [string];
    const says = `A restore that did not finish left ${join(other, left)}, and its half of the data. It is in nobody's way: the next server restore removes it.\n`;
    answers(...held);
    expect(await command('status', '--dir', other)).toBe(1);
    expect(out).toContain('postgres  not there\n');
    expect(out.endsWith(`${says}${start(other)}`), out).toBe(true);
    // The same once another run has seen it. And none of it when all is well.
    expect(await command('up', '--dir', other), err).toBe(0);
    expect(out).toContain(says);
    expect(await command('status', '--dir', other)).toBe(1);
    expect(out.endsWith(`${says}${start(other)}`), out).toBe(true);
    const running = (...names: string[]): [string, Answer] => [
      'ps --all --format json',
      {
        out: names
          .map((Service) => JSON.stringify({ Service, State: 'running', Status: 'Up' }))
          .join('\n'),
      },
    ];
    const all = ['postgres', 'api', 'worker', 'backup', 'caddy'];
    answers(running(...all), ...held);
    expect(await command('status', '--dir', other), out).toBe(0);
    expect(out).not.toMatch(/did not finish|Start it/);
    // A machine that held nothing: there is none to start.
    rmSync(join(bin, 'volumes'), { recursive: true });
    rmSync(other, { recursive: true });
    await (await hangingRestore('--set=', [], '--dir', other)).end('SIGKILL');
    answers();
    expect(await command('status', '--dir', other)).toBe(1);
    expect(err).toMatch(
      /There is no One Brain server in .*other\. A restore that did not finish left /,
    );
  });

  it('ends the tool of a killed restore that still writes: Compose leaves it running', async () => {
    const held = holdServer();
    await (await hangingRestore('--set=', held)).end('SIGKILL');
    calls();
    const running: [string, Answer] = ['oneoff=True .*=onebrain-restore$', { out: 'c0\nfe\n' }];
    answers(running, ...held);
    const ends = async (code: Promise<number>) => {
      expect(await code, err).toBe(0);
      const seen = calls();
      expect(seen[seen.indexOf(HALT) - 1]).toBe('rm --force c0 fe');
    };
    await ends(command('up'));
    await ends(run('--replace')); // before it removes what the tool wrote
    await (await hangingRestore('--set=', [])).end('SIGKILL');
    calls();
    answers(running);
    await ends(command('restore', '--back'));
    expect(named()?.data).toBe('pgdata');
  });

  it('starts the old server again at every failure, and says what it could not remove', async () => {
    const held = holdServer();
    const full = { code: 1, err: 'the disk is broken' };
    answers(
      ['migrate$', { code: 1, err: 'the migration did not run' }],
      ['rm -rf "\\$1"', full],
      ...held,
    );
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(err).toMatch(/nobody's way, and the next restore removes it: .*the disk is broken/);
    expect(calls()).toContain(START);
    expectOld();
    // It is in nobody's way: not of the server that is here, nor of the next restore.
    answers(...held);
    expect(await command('up'), err).toBe(0);
    expect(out).toMatch(/A restore that did not finish left /);
    const left = volume()?.find((name) => name.endsWith('.left')) as string;
    answers(['rm -rf "\\$1"', { ...full, once: true }], ...held);
    expect(await run('--replace'), err).toBe(0);
    expect(out).toMatch(/An earlier restore that did not finish is still there.*disk is broken/);
    expect(volume()).toContain(left);
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    expect(volume()).not.toContain(left);
    expect(volume()).not.toContain(left.replace('.left', ''));
  });

  it('says when the old server does not start again, with the command that starts it', async () => {
    const held = holdServer();
    const fails: [string, Answer] = ['migrate$', { code: 1, err: 'the migration did not run' }];
    answers(fails, ['up --detach --no-deps', { code: 1, err: 'the port is taken' }], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('everything is as it was before');
    expect(err).toMatch(
      /the port is taken\nThe server that ran here is stopped, and whole\. Start it: npx @useonebrain\/cli server up$/m,
    );
    expectOld();
    expect(volume()).toEqual(['pgdata']);
    expect(locks()).toEqual([]);
    answers(...held);
    expect(await command('up'), err).toBe(0);
    // One that did not run is not started.
    answers(fails, ['^ps --all --format', { out: `exited ${dir()}\n` }]);
    calls();
    expect(await run('--replace')).toBe(1);
    expect(calls()).not.toContain(START);
    expect(err).toMatch(/is stopped, as it was\. Start it: npx @useonebrain\/cli server up$/m);
  });

  it('goes by what Docker did at the last step, and not by what it said', async () => {
    const held = holdServer();
    const failed = { code: 1, err: 'Error response from daemon: timeout' };
    answers(['mv "\\$1.next" server', failed], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(calls().slice(-4)).toEqual([HALT, STOP, START, HALT]);
    expectOld();
    expect(volume()).toEqual(['pgdata']);
    answers(['mv "\\$1.next" server', { ...failed, late: true }], ...held);
    expect(await run('--replace'), err).toBe(0);
    expect(out).toContain('is back at');
    expect(named()?.former).toEqual({ files: dir(), data: 'pgdata' });
  });

  it('leaves all as it is when Docker is gone, and says what starts the server then', async () => {
    const held = holdServer();
    around.sleep = async () => answers(['.', { code: 1, err: 'Cannot connect to the daemon' }]);
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(
      /Docker does not answer any more.*start the server that was here, which is whole: npx @useonebrain\/cli server up$/m,
    );
    expectOld();
    answers(...held);
    expect(await command('up'), err).toBe(0);
    expectOld();
  });

  it('gives up at once when Docker is gone while Postgres reads the stream', async () => {
    const held = holdServer();
    const gone: Answer = { code: 1, err: 'Cannot connect to the Docker daemon' };
    const { sleep } = around;
    let waits = 0;
    around.sleep = async (ms) => {
      // Reading may take hours, so nothing else would end this wait.
      if (++waits > 5) answers(...held);
      await sleep(ms);
    };
    // Docker starts again: the old server is back at once.
    answers(['pg_is_in_recovery', gone], ['ps --all --quiet postgres', gone], ...held);
    expect(await run('--replace')).toBe(1);
    expect(waits).toBe(0);
    expect(err).toMatch(
      /Reading the stream of changes\nDocker does not answer\. .*\nCannot connect/,
    );
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(err).not.toMatch(/breaks off|--to/);
    expect(calls()).toContain(START);
    expectOld();
    // It stays away.
    answers(['pg_is_in_recovery', { code: 1 }], ...held);
    around.sleep = async () => answers(['.', gone]);
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(
      /Docker does not answer\. [\s\S]*everything is left as it is.*start the server that was here, which is whole: npx @useonebrain\/cli server up$/m,
    );
    expect(err).not.toMatch(/breaks off|--to/);
  });

  it('blames no backup when Postgres was started again after it had read the stream', async () => {
    const held = holdServer();
    // One that is not in recovery and never was, since it started: it does not know what it has read.
    answers(['pg_is_in_recovery', { out: 'f|0|\n' }], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(/Postgres was started again .* Run this again\./);
    expect(err).not.toMatch(/breaks off|missing|broken|--to/);
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(calls()).toContain(START);
    expectOld();
  });

  it('leaves a machine that held nothing ready for a new server', async () => {
    const other = join(home, 'other');
    await (await hangingRestore('pg_is_in_recovery', [], '--dir', other)).end('SIGKILL');
    const [left] = places(other) as [string];
    answers();
    // What is left is not taken for a server.
    const me = ['--email', 'me@new.test', '--team', 'New', '--recovery-key-file', 'new.pem'];
    expect(await command('up', ...me), err).toBe(0);
    expect(out).toContain(`A restore that did not finish left ${join(other, left)}, and`);
    expect(named()).toBeNull();
    expect(settings(dir()).team).toBe('New');
    // Without one it can also be run again as it was.
    rmSync(join(bin, 'volumes'), { recursive: true });
    rmSync(dir(), { recursive: true });
    await (await hangingRestore('pg_is_in_recovery', [], '--dir', other)).end('SIGKILL');
    answers();
    expect(await run('--dir', other), err).toBe(0);
    // The first one is there too, as its mark went with the volume. Its name has the machine's own time,
    // and that of the finished one the time of this test: which comes last changes with the day.
    const mine = places(other).filter((name) => name !== left);
    expect(named()).toEqual({ files: join(other, mine[0] as string), data: mine[0] });
    expect(mine).toHaveLength(1);
    expect(out).not.toContain('The server that was here');
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(
      /There is no server to go back to.*Start the one that is here: .* up --dir/,
    );
  });
});

describe.skipIf(process.platform === 'win32')('onebrain server restore --back', () => {
  /** What the machine says of itself, as a command to run: its words after `restore`. */
  const wayBack = () =>
    /Go back to it.*: npx @useonebrain\/cli server restore (.*)$/m.exec(out)?.[1]?.split(' ') ?? [];

  it('runs the former server again, and the same command the other one', async () => {
    const held = holdServer();
    answers(...held);
    const other = join(home, 'other');
    expect(await run('--replace', '--dir', other), err).toBe(0);
    // The one command that removes the old data names that data and nothing else.
    expect(out).toMatch(
      /^ {2}docker run --rm --network none --entrypoint rm --volume onebrain_pgdata:\/data \S+ -rf \/data\/pgdata$/m,
    );
    expect(wayBack()).toEqual(['--back', '--dir', other]);
    const files = restored();
    const both = [contents(files), volume()];
    const data = named()?.data;
    calls();
    expect(await command('restore', ...wayBack()), err).toBe(0);
    expect(named()).toEqual({
      ...{ files: dir(), data: 'pgdata' },
      former: { files, data },
    });
    // It looks for another server first. Then this one stops: no two run on one machine.
    expect(calls().slice(1, 6)).toEqual([...LOOK, ...LOOK, STOP]);
    expect(out).toContain(
      `This is the server in ${dir()} again, with everything up to 2026-12-25 10:12:13 UTC, when it stopped.\nWhat was saved since then is in the other one, in ${files}. Go to that one again: npx @useonebrain/cli server restore --back\n`,
    );
    expect(contents()).toEqual(made?.files);
    expect([contents(files), volume()]).toEqual(both);
    expect(locks()).toEqual([]);

    // Every command is for the server that is named, whatever folder it was made with.
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`Writing the server's files to ${dir()}`);
    expect(await command('up', '--dir', other)).toBe(1);
    expect(err).toContain(`This machine runs the server in ${dir()}, and not the one in ${other}`);

    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(files);
    expect(out).toContain('with everything up to 2026-12-25 11:30:00 UTC');
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`Writing the server's files to ${files}`);
    // The folder that the old server was made with is still there: up says what to do with it.
    expect(await command('up', '--dir', dir())).toBe(1);
    expect(err).toContain(`This machine runs the server in ${files}, and not the one in ${dir()}`);
    expect(err).toContain(`Give its folder: --dir ${other}\n`);
    expect(err).toContain(
      `Or go back to the one before it: npx @useonebrain/cli server restore --back --dir ${other}\n`,
    );
  });

  it('never removes a server that was finished, however many there are', async () => {
    const held = holdServer();
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const [first] = places() as [string];
    expect(await run('--replace'), err).toBe(0);
    const second = named()?.data as string;
    expect(named()?.former?.data).toBe(first);
    await (await hangingRestore('--set=', [])).end('SIGKILL');
    await (await hangingRestore('migrate$', [])).end('SIGKILL');
    expect(named()?.data).toBe(second);
    answers();
    expect(await run('--replace'), err).toBe(0);
    const third = named()?.data as string;
    expect(places()).toEqual([first, second, third]);
    expect(volume()).toEqual(['pgdata', first, second, third, 'server.json']);
    expect(named()?.former?.data).toBe(second);
  });

  it('lists the databases that nothing goes to any more, with what removes each', async () => {
    answers(...holdServer());
    expect(await run('--replace'), err).toBe(0);
    expect(out).not.toContain('Older databases');
    const second = named()?.data as string;
    // As an earlier restore left it, before the second.
    const first = 'restored-20261224T101500000Z';
    holdData(first);
    expect(await run('--replace'), err).toBe(0);
    const third = named()?.data as string;
    const image = /--volume onebrain_pgdata:\/data (\S+) -rf/.exec(out)?.[1];
    const removes = (data: string) =>
      `docker run --rm --network none --entrypoint rm --volume onebrain_pgdata:/data ${image} -rf /data/${data}`;
    // `--back` goes to the second. The command for that one is where it always was.
    const older = out.slice(out.indexOf('Older databases'));
    for (const data of ['pgdata', first]) {
      expect(older).toMatch(new RegExp(`^  the folder ${data}, \\d\\S*:$`, 'm'));
      expect(older).toContain(`${removes(data)}\n`);
    }
    expect(older).not.toMatch(new RegExp(`${second}|${third}`));
    // A full disk says it too: before anything is made, and when it fills up on the way.
    const large = { out: info().out.replaceAll('"type":"full"', '"info":{"size":1e18}') };
    for (const [says, full] of [
      ['The disk is too full', ['pgbackrest .* info$', large]],
      ['The disk is full.', ['--set=', { code: 64, out: 'ERROR: [064]: No space left on device' }]],
    ] as [string, [string, Answer]][]) {
      answers(full);
      expect(await run('--replace')).toBe(1);
      const room = err.slice(err.indexOf(says));
      for (const data of ['pgdata', first]) expect(room).toContain(removes(data));
      expect(room).not.toMatch(new RegExp(`${second}|${third}`));
      expect(room.match(/docker run/g)).toHaveLength(2); // nothing of the restore that failed
    }
    // Nobody but a person removes them.
    expect(volume()).toEqual(['pgdata', first, second, third, 'server.json']);
  });

  it('says to the next restore whose changes go on, when both have the same backups', async () => {
    const held = holdServer();
    const saved = { ...settings(dir()), backup: { kind: 'folder', path: from } };
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify(saved));
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const [second] = settings(restored()).lines;
    expect(second).toEqual({ line: 2, since: expect.any(Number) });
    expect(await command('restore', '--back'), err).toBe(0);
    const { lines } = settings(dir());
    expect(lines).toEqual([second, { line: 1, since: expect.any(Number) }]);
    expect(lines[1].since).toBeGreaterThan(second.since);
    // Those of another server are none of its own.
    writeFileSync(join(dir(), 'settings.json'), made?.files['settings.json'] as string);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(settings(restored()).lines).toEqual([second]);
  });

  it('tells the backups of the other server that it was only tried, when it has its own', async () => {
    const held = holdServer();
    const two: [string, Answer] = [
      'repo-ls',
      stream(...FIRST_LINE, '00000002', '000000020000000000000030'),
    ];
    answers(...held);
    expect(await run('--replace', '--to', '2026-12-24 12:00'), err).toBe(0);
    const tried = restored();
    const keepBundle = () => writeFileSync(join(from, 'onebrain-recovery.json'), sealed());
    keepBundle();
    // The next restore to the newest state then takes the line from before it, with all that it holds.
    const lineOfNext = async (...more: [string, Answer][]) => {
      const read = reached('00000003000000000000002A');
      answers(two, ['pg_is_in_recovery', read], ...more, ...held);
      calls();
      expect(await run('--replace'), err).toBe(0);
      return calls().find((call) => call.includes('--set='));
    };
    answers(two, ...held);
    calls();
    expect(await command('restore', '--back'), err).toBe(0);
    const bundles = readFileSync(join(bin, 'calls.jsonl'), 'utf8')
      .split('\n')
      .filter((line) => line.includes('about') && line.includes(tried));
    expect(bundles).toHaveLength(1);
    writeFileSync(
      join(from, 'onebrain-recovery.json'),
      (JSON.parse(bundles[0] as string) as { args: string[] }).args.at(-2) as string,
    );
    expect(calls().find((call) => call.includes('<bundle>'))).toMatch(
      /^run --rm --no-deps --no-TTY --entrypoint sh postgres -euc /, // whether it runs or not
    );
    expect(await lineOfNext()).toMatch(/--target-timeline=1$/);

    // The same way back again: its own line is in use from now on, as at first.
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
    expect(settings(dir()).lines).toBeUndefined(); // it has backups of its own, with one line
  });

  it('goes back also when those backups do not answer, and says what that means', async () => {
    const held = holdServer();
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const tried = restored();
    answers(['pgbackrest .* info$', { code: 1, err: 'the disk is gone' }], ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
    expect(err).toContain(
      `The backups of the server in ${tried} could not be told that it is not in use any more: the disk is gone\nA restore from there takes what that server saved, and names what is not in it.\n`,
    );
    expect(settings(tried).lines).toHaveLength(1);
  });

  it('tells them nothing when that server has all they hold, or another came after it', async () => {
    const held = holdServer();
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const tried = restored();
    await command('restore', '--back');
    const lines = () => settings(tried).lines.map(({ line }: { line: number }) => line);
    expect(lines()).toEqual([2]);
    /** Goes to the tried one, and back from it again, with these answers of its backups. */
    const again = async (...more: [string, Answer][]) => {
      answers(...held);
      expect(await command('restore', '--back'), err).toBe(0);
      answers(...more, ...held);
      calls();
      expect(await command('restore', '--back'), err).toBe(0);
      expect(err).not.toContain('could not be told');
      return calls().some((call) => /^run .*<bundle>/s.test(call));
    };
    const [second, third] = ['000000020000000000000030', '000000030000000000000030'];
    const two: [string, Answer] = ['repo-ls', stream(...FIRST_LINE, '00000002', second)];
    // It began at the end of line 1, so it has all of it, and what was saved on it is nowhere else.
    const whole = `00000001 rmgr: x, lsn: 0/2A000150, prev 0/2A000100, desc: COMMIT 2026-12-25 09:00:00.1 UTC
00000002 1\t0/2A000180\tno recovery target specified
00000002 rmgr: x, lsn: 0/30000150, prev 0/30000100, desc: COMMIT 2026-12-25 10:00:00.1 UTC\n`;
    expect(await again(['pg_waldump', { out: whole }], two)).toBe(false);
    // Somebody restored from there since, onto line 3: what that one wrote down is left alone.
    const three = stream(...FIRST_LINE, '00000002', second, '00000003', third);
    expect(await again(['repo-ls', three])).toBe(false);
    expect(lines()).toEqual([2]);
    // It lacks something of line 1.
    const lacks = whole.replace('0/2A000180', '0/2A000120');
    expect(await again(['pg_waldump', { out: lacks }], two)).toBe(true);
    expect(lines()).toEqual([2, 1]);
    answers(...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(lines()).toEqual([2, 1, 2]);
  });

  it('starts the server again that it had stopped, when it cannot go back', async () => {
    const held = holdServer();
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const before = { named: named(), volume: volume() };
    const failed = { code: 1, err: 'Error response from daemon: timeout' };
    answers(['mv "\\$1.next" server', failed], ...held);
    calls();
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(
      /timeout\n\nNothing was changed\. The server that this machine had runs again.*run this again/,
    );
    // First it looked for another server at the backups of the one it goes to. And in between into the
    // other ones, to tell them that nobody goes on there.
    expect(calls().slice(1)).toEqual([...LOOK, ...LOOK, STOP, ...LOOK, STOP, START]);
    expect({ named: named(), volume: volume() }).toEqual(before);
    // Docker did it, and failed to say so.
    answers(['mv "\\$1.next" server', { ...failed, late: true }], ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
    // The former one does not run well: it is the one of this machine all the same.
    answers(['migrate$', { code: 1, err: 'the migration did not run' }], ...held);
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(/is the one of this machine again, and it does not run well yet.* up$/m);
    // The other one ran a minute ago: the way back to it is there too, and works.
    expect(err).toMatch(
      /^Or go back to the one that ran: npx @useonebrain\/cli server restore --back/m,
    );
    expect(named()).toEqual(before.named);
    answers(...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
  });

  it('starts nothing that did not run, when it cannot go back', async () => {
    answers(...holdServer());
    expect(await run('--replace'), err).toBe(0);
    const before = named();
    const failed = { code: 1, err: 'Error response from daemon: timeout' };
    // Docker has nothing of it: somebody stopped it.
    answers(['mv "\\$1.next" server', failed]);
    calls();
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(
      /timeout\n\nNothing was changed\. .* is stopped, as it was\. Start it: .* up$/m,
    );
    expect(calls()).not.toContain(START);
    expect(named()).toEqual(before);
  });

  /** The two servers of this machine, the one that a restore made and the one from before it. */
  const both = async (backup?: object) => {
    const held = holdServer();
    if (backup) {
      const saved = { ...settings(dir()), backup };
      writeFileSync(join(dir(), 'settings.json'), JSON.stringify(saved));
    }
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    calls();
    return held;
  };
  const two = [...FIRST_LINE, '00000002', '000000020000000000000030'];
  const third = [...two, '00000003', '000000030000000000000030'];
  /** The backups as they are now, and as they are at the second look. */
  const grows = (now: string[], then: string[]): [string, Answer][] => [
    ['repo-ls', { ...stream(...now), once: true }],
    ['repo-ls', stream(...then)],
  ];

  it('refuses while another server writes into the backups of the one it goes to', async () => {
    const held = await both();
    const before = { named: named(), volume: volume(), files: contents() };
    // Somebody restored them on another machine since, onto line 3, and that server saves something.
    answers(...grows(third, [...third, '000000030000000000000031']), ...held);
    expect(await command('restore', '--back')).toBe(1);
    const { path } = settings(dir()).backup;
    expect(err).toContain(
      `Another server still writes into the folder ${path}. Stop it and run this again, or restore from a copy of the backups: two servers must not share them.`,
    );
    expect(err).toContain('Nothing was changed.');
    expect(out).toContain('so this waits 150 seconds before it looks again');
    // The server that is here was not even stopped.
    expect(calls().slice(1)).toEqual([...LOOK, ...LOOK]);
    expect({ named: named(), volume: volume(), files: contents() }).toEqual(before);
    expect(locks()).toEqual([]);
    // It is stopped by now.
    answers(...grows(third, third), ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
  });

  it('waits for nothing when only the server that it stops can write there', async () => {
    const held = await both({ kind: 'folder', path: from });
    const waits = 'so this waits 150 seconds';
    answers(...grows(two, [...two, '000000020000000000000031']), ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out).not.toContain(waits);
    // It did not run: then nobody knows who did.
    answers(['repo-ls', stream(...two)]);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out).toContain(waits);
    // Somebody restored from there after it. What it sends itself in the meantime counts for nobody.
    answers(...grows(third, [...third, '000000020000000000000031']), ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out).toContain(waits);
    answers(...grows(third, [...third, '000000030000000000000031']), ...held);
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain('Another server still writes into');
  });

  it('goes back also when nobody can look for another server, and says so', async () => {
    const held = await both();
    answers(['pgbackrest .* info$', { code: 1, err: 'the disk is gone' }], ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.files).toBe(dir());
    const { path } = settings(dir()).backup;
    expect(err).toContain(
      `Nobody can say whether another server writes into the folder ${path}: the disk is gone\nIf one does, stop it: two servers must not share them.\n`,
    );
  });

  it('has up refuse a stopped server too whose backups another one took over', async () => {
    holdServer();
    const took = (now: string[], then: string[]) => answers(...grows(now, then));
    const before = { volume: volume(), files: contents() };
    // Restored on another machine since, onto line 2, and that server saves something.
    took(two, [...two, '000000020000000000000031']);
    expect(await command('up')).toBe(1);
    const { path } = settings(dir()).backup;
    expect(err).toContain(
      `this step failed: Looking whether another server writes into its backups\nAnother server still writes into the folder ${path}. Stop it and run this again, or restore from a copy of the backups: two servers must not share them.`,
    );
    expect(out).toContain('so this waits 150 seconds before it looks again');
    // Nothing was started, written or fetched.
    expect(calls().slice(3)).toEqual([...LOOK, ...LOOK]);
    expect({ volume: volume(), files: contents() }).toEqual(before);
    expect(locks()).toEqual([]);
    // That one is stopped by now.
    took(two, two);
    expect(await command('up'), err).toBe(0);
    expect(err).toBe('');
  });

  it('has up start at once a server that no other can have taken over', async () => {
    const held = holdServer();
    const waits = 'so this waits 150 seconds';
    // Nobody restored from there: the last line is its own.
    answers();
    expect(await command('up'), err).toBe(0);
    expect(calls().filter((call) => LOOK.includes(call))).toEqual(LOOK);
    expect(out).not.toContain(waits);
    // It was stopped before its first full copy: nobody can have.
    answers(['pgbackrest .* info$', { out: '[]' }]);
    expect(await command('up'), err).toBe(0);
    expect(`${out}${err}`).not.toMatch(/waits 150 seconds|Nobody can say/);
    // One that runs is at work there already.
    calls();
    answers(...held);
    expect(await command('up'), err).toBe(0);
    expect(calls().filter((call) => LOOK.includes(call))).toEqual([]);
  });

  it('has up start at once a server whose own machine began the newer line', async () => {
    const held = holdServer();
    // A restore began line 2 here, and --back left it.
    answers(...held);
    writeFileSync(
      join(dir(), 'settings.json'),
      JSON.stringify({ ...settings(dir()), backup: { kind: 'folder', path: from } }),
    );
    expect(await run('--replace'), err).toBe(0);
    answers(['repo-ls', stream(...two)], ...held);
    expect(await command('restore', '--back'), err).toBe(0);
    answers(['repo-ls', stream(...two)]);
    expect(await command('up'), err).toBe(0);
    expect(out).not.toContain('so this waits 150 seconds');
  });

  it('has up start a server also when its backups do not answer, and says so', async () => {
    holdServer();
    answers(['pgbackrest .* info$', { code: 1, err: 'the disk is gone' }]);
    expect(await command('up'), err).toBe(0);
    expect(err).toMatch(
      /^Nobody can say whether another server writes into the folder .*: the disk is gone\nIf one does, stop it/,
    );
  });

  it('says what is missing, and stops nothing, when the former server is not whole', async () => {
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain('There is no server to go back to');
    const held = holdServer();
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    calls();
    rmSync(join(bin, 'volumes', 'onebrain_pgdata', 'pgdata'), { recursive: true });
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(/data of that server is gone: the folder pgdata .*Go on with the one that/);
    for (const name of Object.keys(made?.files ?? {})) rmSync(join(dir(), name));
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(/not in .*\.onebrain-server, .* Put them there, then run this again/);
    expect(calls()).toEqual([]);
    expect(locks()).toEqual([]);
  });

  it('takes no server whose files it does not find for one that it can go back to', async () => {
    const elsewhere = join(home, 'elsewhere');
    holdServer(elsewhere);
    answers(); // it is not in Docker any more, but for its data
    expect(await run('--replace')).toBe(1);
    expect(err).toContain(
      `This machine holds the data of a One Brain server already (the volume onebrain_pgdata), and ${dir()} does not hold its keys. New keys would not open it. Give that server's folder with --dir.`,
    );
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(calls().join('\n')).not.toMatch(/--set=|project-name onebrain down/);
    expect(volume()).toEqual(['pgdata']);
    expect(places()).toEqual([]);
    // With its folder one command goes back.
    expect(await run('--replace', '--dir', elsewhere), err).toBe(0);
    expect(named()?.former).toEqual({ files: elsewhere, data: 'pgdata' });
    expect(await command('restore', '--back', '--dir', elsewhere), err).toBe(0);
    expect(named()?.files).toBe(elsewhere);
  });

  it('finds a stopped server in the usual folder, when the new one goes into another', async () => {
    holdServer();
    answers();
    expect(await run('--replace', '--dir', join(home, 'other')), err).toBe(0);
    expect(named()?.former).toEqual({ files: dir(), data: 'pgdata' });
  });

  it('says where the files of the former server have to be, when they are lost', async () => {
    const elsewhere = join(home, 'elsewhere');
    holdServer(elsewhere);
    answers();
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('If that folder is lost, name a new one with --dir');
    expect(await run('--replace', '--dir', dir()), err).toBe(0);
    expect(out).toContain(
      `Its files, with its keys: not found. To go back, put them into ${dir()}\n`,
    );
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain(`are not in ${dir()}, and nothing else opens its data. Put them there`);
    for (const [name, text] of Object.entries(contents(elsewhere))) {
      writeFileSync(join(dir(), name), text);
    }
    expect(await command('restore', '--back'), err).toBe(0);
    expect(named()?.data).toBe('pgdata');
  });
});
