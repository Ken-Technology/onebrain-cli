import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readMoment } from '../src/server/restore.ts';
import { createSecrets } from '../src/server/secrets.ts';
import { restoredAt } from '../src/server/servers.ts';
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
  give,
  HALT,
  holdServer,
  home,
  info,
  key,
  LOOK,
  made,
  NOW,
  named,
  out,
  reached,
  restored,
  run,
  stream,
  volume,
} from './support/restore-bench.ts';

// `onebrain server restore` against a `docker` that only writes down how it was called: the order of
// the steps, and what a failure leaves. The bundle is the one `server up` made. Which copy and which
// line of the stream a moment is restored from is in server-restore-lines.test.ts, and which server the
// machine runs after a restore that was cut off, or after `--back`, in server-restore-switch.test.ts.
// The whole way with real containers is in server-restore-run.test.ts.

describe.skipIf(process.platform === 'win32')('onebrain server restore', () => {
  it('needs only the backups and the recovery key: every step in its order', async () => {
    expect(await run(), err).toBe(0);
    expect(calls()).toEqual([
      // What is here, before anything is done.
      expect.stringMatching(/^ps --all .* label=com\.docker\.compose\.project=onebrain /),
      'compose version --short',
      'info --format {{.MemTotal}} {{.DockerRootDir}}',
      'pull --quiet --policy missing',
      expect.stringMatching(/^run --rm --no-deps --no-TTY prepare cd [\s\S]*chown -R postgres/),
      ...LOOK,
      'restore a copy: --stanza=onebrain --set=20261225-020000F',
      'up --detach postgres',
      'exec --no-TTY --user postgres postgres psql -XAtq -d onebrain -c select',
      'logs --no-color --tail 200 postgres',
      'run --rm --no-deps --no-TTY migrate',
      'exec --no-TTY --user postgres postgres psql -Xq -v ON_ERROR_STOP=1 -d onebrain -c begin',
      ...LOOK,
      // Before anything of this server goes into the backup: --to then knows its line.
      expect.stringMatching(/^exec --no-TTY --user postgres postgres sh -euc [\s\S]*<bundle>$/),
      // Two Postgres on the same data would destroy it.
      HALT,
      'up --detach --wait postgres',
      'up --detach --no-deps --remove-orphans --force-recreate api worker',
      'up --detach --no-deps --remove-orphans backup caddy',
      'exec --no-TTY api node -e ...',
      'exec --no-TTY worker node -e ...',
      'exec --no-TTY --user postgres backup onebrain-backup --full-now',
    ]);
    // The version this command installs is its own.
    const { version } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    );
    expect(out).toContain(
      `One Brain ${version} is back at https://brain.acme.test, with everything up`,
    );
    expect(out).toContain('up to 2026-12-25 10:14:03 UTC.');
    expect(out).toContain('Point the DNS record of brain.acme.test at this machine');
    expect(out).toContain('If the old server still runs somewhere, stop it');
    // Its files and its data are in places of their own, which the volume names.
    const name = restoredAt(NOW);
    expect(name).toMatch(/^restored-20\d{6}T\d{9}Z$/);
    expect(named()).toEqual({ files: join(dir(), name), data: name });
    expect(volume()).toEqual([name, 'server.json']);
    expect(contents()).toEqual({});
    // The old server's files, but for the place of the backups and of the data.
    const all = contents(restored());
    const { 'compose.yml': compose, 'settings.json': settings, ...files } = all;
    const { 'compose.yml': _, 'settings.json': __, ...before } = made?.files ?? {};
    const conf = before['pgbackrest.conf']?.replace(/data\/pgdata$/m, `data/${name}`);
    expect(files).toEqual({ ...before, 'pgbackrest.conf': conf });
    expect(compose).toContain(`PGDATA: /var/lib/postgresql/data/${name}\n`);
    expect(files['model.env']).toContain('sk-of-the-model');
    expect(files['server.env']).toMatch(/^MODEL_ACCESS_RULES=.*melious-rules/m); // DEV-32620
    expect(compose).toContain(`source: ${from}`);
    expect(JSON.parse(settings as string)).toMatchObject({
      admin: 'admin-id',
      cap: { cents: 500, chosen: false },
      ready: true,
      data: name,
      backup: { kind: 'folder', path: from },
    });
    // `up` goes on with it, and makes no new team, key or link. It works the cap out again, as always.
    expect(await command('up'), err).toBe(0);
    expect(calls().join('\n')).not.toMatch(/bootstrap|--on\b|--cap-cents|invite-link/);
    expect(contents(restored())['secrets.json']).toBe(files['secrets.json']);
    expect(contents(restored())['server.env']).toBe(files['server.env']);
    expect(contents(restored())['compose.yml']).toBe(compose);
    expect(contents()).toEqual({});
  });

  it('shows no secret, and takes the key from a file or standard input alone', async () => {
    give({ stdin: made?.key ?? '', key: '-' });
    expect(await run(), err).toBe(0);
    const secrets = JSON.parse(contents(restored())['secrets.json'] as string);
    const { recoveryPublicKey: _, rolePasswords, ...rest } = secrets;
    const seen = calls().join('\n') + out + err;
    for (const value of [...Object.values(rest), ...Object.values(rolePasswords)]) {
      expect(seen).not.toContain(value);
    }
    expect(seen).not.toMatch(/sk-of-the-model|PRIVATE KEY/);
    const typed = made?.key ?? '';
    expect(await command('restore', '--from', from, `--recovery-key=${typed}`)).toBe(2);
    expect(err).toMatch(/--recovery-key takes a file/);
    expect(err).not.toContain(typed.split('\n')[1]);
    expect(await command('restore', '--from', from, '--recovery-key', typed)).toBe(2);
    expect(err).not.toContain(typed.split('\n')[1]);
    expect(await command('restore', '--from', from)).toBe(2);
    expect(err).toContain('--recovery-key');
    expect(await command('restore', '--recovery-key', join(home, 'recovery.pem'))).toBe(2);
    expect(err).toContain('--from');
  });

  it('restores to a moment, from the newest copy before it', async () => {
    expect(await run('--to', '2026-12-24 12:30'), err).toBe(0);
    expect(calls().find((call) => call.includes('--set='))).toMatch(
      /--set=20261224-020000F --target-timeline=1 --type=time --target=2026-12-24 12:30:00\.000\+00 --target-action=promote$/,
    );
    expect(await run('--replace', '--to', '2026-12-23 01:00')).toBe(1);
    expect(err).toContain('The oldest copy in');
    expect(err).toContain('is of 2026-12-23 02:00:00 UTC');
    // What it names is a moment that works.
    const [, first = ''] = /cannot go further back than (.*)\./.exec(err) ?? [];
    expect(first).toBe('2026-12-23 02:00:01 UTC');
    expect(await run('--replace', '--to', first), err).toBe(0);
  });

  it('refuses a moment that is none, is yet to come, or that the backup does not reach', async () => {
    expect(await run('--to', 'yesterday')).toBe(2);
    expect(await run('--to', '2026-12-26 11:00')).toBe(2);
    expect(err).toContain('in the future');
    answers(
      ['pg_is_in_recovery', { code: 1 }],
      ['ps --all --quiet postgres', { out: 'c0ffee\n' }],
      ['^inspect', { out: '3 false\n' }],
      ['logs', { out: 'FATAL:  recovery ended before configured recovery target was reached' }],
    );
    expect(await run('--to', '2026-12-25 10:14')).toBe(1);
    expect(err).toContain('The backup ends before the time of --to');
  });

  it('takes the copy before a broken one, and says so when that is broken too', async () => {
    const broken = {
      code: 1,
      out: 'P00 INFO: x\nP00  ERROR: [029]: checksum of base/1 is wrong\n',
    };
    answers(['--set=20261225', broken]);
    expect(await run(), err).toBe(0);
    expect(out).toMatch(/copy of 2026-12-25 02:00:00 UTC is broken.*checksum of base\/1 is wrong/);
    expect(out).toContain('Taking the one before it, of 2026-12-24 02:00:00 UTC');
    expect(calls().filter((call) => call.includes('--set='))).toEqual(
      ['20261225', '20261224'].map(
        (day) => `restore a copy: --stanza=onebrain --set=${day}-020000F`,
      ),
    );
    const before = named();
    answers(['--set=', broken]);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('The copy of 2026-12-24 02:00:00 UTC is broken');
    expect(err).toContain('Take one from before them: --to with an earlier time.');
    expect(err).toContain('Nothing was restored');
    // Nothing of it is left, and the one that was here is as it was.
    expect(named()).toEqual(before);
    expect(volume()).toEqual([before?.data, 'server.json']);
    expect(readdirSync(dir())).toEqual([before?.data]);
  });

  it('never takes a stream that breaks off for a whole one', async () => {
    answers(['pg_is_in_recovery', reached('000000020000000000000029')]);
    expect(await run()).toBe(1);
    expect(err).toMatch(/breaks off at 2026-12-25 10:14:03 UTC, before its end/);
    expect(err).toContain('--to "2026-12-25 10:14:03.000 UTC"');
    // Nothing half done runs or is left, and the same command can run again.
    expect(calls().at(-1)).toBe(HALT);
    expect(readdirSync(dir())).toEqual([]);
    expect(volume()).toBeNull();
    answers();
    expect(await run('--to', '2026-12-25 10:14:03.000 UTC'), err).toBe(0);
  });

  it('sends nothing to the backup while it can be undone, nor beside another server', async () => {
    const silent = () =>
      readFileSync(join(bin, 'calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { args: string[]; silent: boolean })
        .filter(({ args }) => args.includes('up'))
        .map(({ args, silent }) => `${args.slice(6).join(' ')}: ${silent}`);
    expect(await run(), err).toBe(0);
    expect(silent().slice(0, 3)).toEqual([
      '--detach postgres: true',
      '--detach --wait postgres: false',
      '--detach --no-deps --remove-orphans --force-recreate api worker: false',
    ]);
    expect(contents(restored())['compose.yml']).toContain('archive_command=pgbackrest');
    const before = named();
    calls();
    // The stream has grown since the server that was here has stopped: another one is still there.
    answers(
      ['repo-ls', { ...stream(...FIRST_LINE), once: true }],
      ['repo-ls', { ...stream(...FIRST_LINE), once: true }],
      ['repo-ls', stream(...FIRST_LINE, '00000001000000000000002B')],
    );
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(/Another server still writes into the folder .*Stop it/);
    expect(silent()).toEqual(['--detach postgres: true']);
    expect(calls().at(-1)).toBe(HALT);
    expect(named()).toEqual(before);
    expect(readdirSync(dir())).toEqual([before?.data]);
  });

  it('opens the bundle of a folder that was copied here to everyone, the group too', async () => {
    expect(await run(), err).toBe(0);
    const give = calls().find((call) => call.includes(' prepare cd ')) ?? '';
    const bundle = join(from, 'onebrain-recovery.json');
    chmodSync(from, 0o700);
    chmodSync(bundle, 0o600);
    // Only root gives a file away, and whose it is does not matter here.
    const script = give.replace(/^.* prepare cd .*/, `chown() { :; }\ncd '${from}'`);
    execFileSync('/bin/sh', ['-euc', script]);
    expect([from, bundle].map((one) => statSync(one).mode & 0o777)).toEqual([0o711, 0o644]);
  });

  it('says in one sentence what is wrong with the key, the bundle or the backups', async () => {
    const refused = async (says: RegExp) => {
      expect(await run()).toBe(1);
      expect(err).toMatch(says);
      expect(readdirSync(dir())).toEqual([]);
      expect(volume()).toBeNull();
      expect(calls().some((call) => /^(up|down)|--set=/.test(call))).toBe(false);
    };
    mkdirSync(dir());
    const broken = (message: string) =>
      info({ backup: [], repo: [{ status: { code: 99, message } }] });
    const says = (message: string) => answers(['pgbackrest .* info$', broken(message)]);
    says("[PathOpenError] unable to list file info for path '/x': [13] Permission denied");
    await refused(/backups in the folder .*copied cannot be read.*Permission denied/);
    says('[CryptoError] unable to load info file\nCryptoError: cipher header invalid');
    await refused(/password in the recovery bundle does not open the backups/);
    answers(['pgbackrest .* info$', info({ backup: [] })]);
    await refused(/no finished copy of the database/);
    writeFileSync(key, createSecrets().recoveryPrivateKey);
    await refused(/recovery key does not open .*another server/);
    rmSync(join(from, 'onebrain-recovery.json'));
    await refused(/no onebrain-recovery\.json in the folder/);
    give({ from: 's3://acme-backups' });
    Object.assign(env, { AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 's', AWS_REGION: 'eu' });
    await refused(/bucket acme-backups cannot be reached/);
    around.fetch = async () => new Response(made?.bundle);
    writeFileSync(key, made?.key ?? '');
    says("[HostConnectError] unable to get address for 'acme-backups.s3.eu.amazonaws.com'");
    await refused(/bucket acme-backups cannot be reached from Docker.*HostConnectError/);
  });

  it('refuses a folder or a volume that holds a server', async () => {
    holdServer();
    expect(await run()).toBe(1);
    expect(err).toMatch(/holds a One Brain server already.*--replace/);
    expect(calls()).toEqual([]);
    expect(contents()).toEqual(made?.files);
    // Its folder is another one: the volume tells, of a server that `up` made and of a restored one.
    const other = join(home, 'other');
    const refused = async () => {
      const before = [named(), volume()];
      expect(await run('--dir', other)).toBe(1);
      expect(err).toMatch(/volume onebrain_pgdata.*--replace/);
      expect(calls().join('\n')).not.toMatch(/^(down|up|pull)|--set=/m);
      expect(existsSync(other)).toBe(false);
      expect([named(), volume()]).toEqual(before);
    };
    await refused();
    expect(await run('--replace'), err).toBe(0);
    calls();
    await refused();
  });

  it('runs the restored server in the place of one that is here, which it never touches', async () => {
    // The usual place: its backups are inside its own folder.
    const held = holdServer();
    const inside = join(dir(), 'backups');
    mkdirSync(inside);
    writeFileSync(join(inside, 'onebrain-recovery.json'), made?.bundle ?? '');
    give({ from: inside });
    answers(['migrate$', { code: 1, err: 'the migration did not run' }], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(contents()).toEqual(made?.files);
    expect(readdirSync(dir()).filter((name) => name.startsWith('restored-'))).toEqual([]);
    expect(volume()).toEqual(['pgdata']);
    const stop = 'compose --project-name onebrain down --remove-orphans';
    expect(calls().slice(-4)).toEqual([
      HALT,
      stop, // one that was cut off may still be at it
      'up --detach --no-deps postgres api worker backup caddy',
      HALT,
    ]);

    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const seen = calls();
    // It stops as late as can be: once the copy is restored. What it sent as it stopped counts too.
    const stopped = seen.indexOf(stop);
    expect(seen[stopped - 1]).toContain('--set=');
    expect(seen.slice(stopped + 1, stopped + 4)).toEqual([...LOOK, 'up --detach postgres']);
    expect(seen.filter((call) => call === stop)).toHaveLength(1);
    // Nothing of it is moved, changed or deleted.
    expect(contents()).toEqual(made?.files);
    expect(volume()).toEqual(['pgdata', named()?.data, 'server.json']);
    expect(named()?.former).toEqual({ files: dir(), data: 'pgdata' });
    expect(existsSync(join(inside, 'onebrain-recovery.json'))).toBe(true);
    // It says where all of it is, how large, and the ways on.
    expect(out).toContain(`Its files, with its keys: ${dir()}\n`);
    expect(out).toMatch(/Its data: the folder pgdata in the volume onebrain_pgdata, \d+\S+\n/);
    expect(out).toContain('npx @useonebrain/cli server restore --back\n');
  });

  it('stops a server that does not start, and keeps the data it has restored', async () => {
    const held = holdServer();
    answers(['exec .*api node', { code: 1 }], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(/Waiting for the API[\s\S]*restored up to 2026-12-25 10:14:03 UTC/);
    expect(calls().slice(-1)).toEqual(['down']);
    expect(contents(restored())['secrets.json']).toBe(made?.files['secrets.json']);
    // Both ways on, to run as they are.
    expect(err).toMatch(
      /start it: npx @useonebrain\/cli server up\nOr go back .* restore --back$/m,
    );
    answers(...held);
    expect(await command('up'), err).toBe(0);
    expect(out).toContain(`Writing the server's files to ${restored()}`);
  });

  it('calls a full disk a full disk, and looks at it before anything is stopped', async () => {
    const held = holdServer();
    const large = { out: info().out.replaceAll('"type":"full"', '"info":{"size":1e18}') };
    answers(['pgbackrest .* info$', large], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toMatch(
      /disk is too full: the restored database takes 10\d+\.\d GB beside the one that is here, and \S+ GB is free .* Make room, then run this again/,
    );
    expect(calls().join('\n')).not.toMatch(/--set=|--project-name onebrain down/);
    // One that fills up on the way: no copy is broken, and the one before it would not fit either.
    // pgBackRest does not always give that reason: then the disk itself says so.
    for (const why of [': [28] No space left on device', '']) {
      answers(
        ['--set=', { code: 64, out: `ERROR: [064]: unable to write 'base/1'${why}\n` }],
        ...held,
      );
      if (!why) {
        writeFileSync(join(bin, 'tools', 'df'), '#!/bin/sh\necho Avail\necho 4096\n');
        chmodSync(join(bin, 'tools', 'df'), 0o755);
      }
      calls();
      expect(await run('--replace')).toBe(1);
      expect(err).toContain('The disk is full. Make room, then run this again.');
      expect(out + err).not.toMatch(/broken/);
      expect(calls().filter((call) => call.includes('--set='))).toHaveLength(1);
      expect(volume()).toEqual(['pgdata']);
    }
  });

  it('goes on when the full copy fails: the backup service tries it again', async () => {
    answers(['--full-now', { code: 1, err: 'no room' }]);
    expect(await run()).toBe(0);
    expect(err).toMatch(/full copy failed[\s\S]*no room/);
    expect(out).toContain('is back at');
  });
});

it('reads a moment as UTC unless it names its zone', () => {
  const noon = Date.UTC(2026, 11, 24, 12);
  for (const value of ['2026-12-24 12:00', '2026-12-24T12:00:00Z', '2026-12-24 12:00:00 UTC']) {
    expect(readMoment(value, NOW), value).toBe(noon);
  }
  expect(readMoment('2026-12-24T13:00:00+01:00', NOW)).toBe(noon);
  expect(readMoment(undefined, NOW)).toBeNull();
  for (const value of ['', '2026-12-24', '2026-13-24 12:00', '24.12.2026 12:00']) {
    expect(() => readMoment(value, NOW), value).toThrow(/--to is a time/);
  }
  // JavaScript takes them for a day of the next month.
  for (const day of ['2026-11-31', '2026-02-30', '2025-02-29']) {
    expect(() => readMoment(`${day} 10:00`, NOW), day).toThrow(`there is no day ${day}`);
  }
  expect(readMoment('2024-02-29 10:00', NOW)).toBe(Date.UTC(2024, 1, 29, 10));
});
