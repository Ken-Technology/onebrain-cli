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
import { leadsHere, readMoment } from '../src/server/restore.ts';
import { createSecrets } from '../src/server/secrets.ts';
import { restoredAt } from '../src/server/servers.ts';
import type { Answer } from './support/fake-docker.ts';
import { BOX, leads, onNet } from './support/fake-tailscale.ts';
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
  sealed,
  stream,
  volume,
} from './support/restore-bench.ts';

// `onebrain server restore` against a `docker` that only writes down how it was called: the order of
// the steps, and what a failure leaves. The bundle is the one `server up` made. Which copy and which
// line of the stream a moment is restored from is in server-restore-lines.test.ts, and which server the
// machine runs after a restore that was cut off, or after `--back`, in server-restore-switch.test.ts.
// The whole way with real containers is in server-restore-run.test.ts.

describe.skipIf(process.platform === 'win32')('onebrain server restore', () => {
  it('restores a backup from before 0.4.0 with the images of its version', async () => {
    const old = join(home, 'older');
    holdServer(old);
    expect(await command('up', '--dir', old, '--version', '0.3.5'), err).toBe(0);
    const older = join(home, 'older-copy');
    mkdirSync(older);
    writeFileSync(join(older, 'onebrain-recovery.json'), sealed());
    rmSync(join(bin, 'volumes'), { recursive: true });
    calls();
    give({ from: older });
    expect(await run(), err).toBe(0);
    expect(out).toContain('One Brain 0.3.5 is back');
    const compose = contents(restored())['compose.yml'];
    expect(compose).toContain('image: ghcr.io/ken-technology/onebrain:0.3.5\n');
    expect(compose).toContain('image: ghcr.io/ken-technology/onebrain-postgres:0.3.5\n');
    expect(compose).not.toContain('ken-technology/onebrain-server');
  });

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

  it('says what makes the address lead to this machine', () => {
    expect(leadsHere(null, 'up')).toBeNull();
    expect(leadsHere('brain.acme.test', 'up')).toMatch(
      /^Point the DNS record of brain\.acme\.test /,
    );
    const tailnet = leadsHere('box.example-net.ts.net', 'onebrain server up');
    expect(tailnet).toMatch(
      /^box\.example-net\.ts\.net is the name of one machine on your tailnet/,
    );
    expect(tailnet).toMatch(/give this one its name\. Then run: onebrain server up$/);
    expect(tailnet).toContain('Tailscale does not lead to this server yet.');
    expect(tailnet).not.toContain('DNS');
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

  const off = 'tailscale serve --https=443 --set-path=/ off';
  const stop = 'compose --project-name onebrain down --remove-orphans';
  const there = { 443: 'http://127.0.0.1:8787' };
  /** What `up` writes into a server's folder when it tells Tailscale: by it the address is the server's. */
  const note = (folder: string) =>
    writeFileSync(
      join(folder, 'tailnet.json'),
      `${JSON.stringify({ domain: BOX, port: 443, to: there[443] })}\n`,
    );
  const but = ({ 'tailnet.json': _, ...files }: Record<string, string>) => files;

  it('takes the address of the server that is here off its tailnet before that one stops', async () => {
    const held = holdServer();
    const saved = JSON.parse(contents()['settings.json'] as string);
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify({ ...saved, domain: BOX }));
    note(dir());
    const before = contents();
    // Tailscale refuses: the server that is here runs on, with its address.
    const denied = { [off.slice(10)]: { code: 1, err: 'serve config denied\n' } };
    onNet(bin, denied, { keeps: true, among: true });
    leads(bin, there);
    answers(...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('serve config denied');
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(calls()).not.toContain(stop);
    expect(leads(bin)).toEqual(there);
    // The restore fails later: the old server runs again, and the run says what puts its address back.
    onNet(bin, {}, { keeps: true, among: true });
    answers(['migrate$', { code: 1, err: 'the migration did not run' }], ...held);
    expect(await run('--replace')).toBe(1);
    expect(err).toContain('Nothing was restored, and everything is as it was before.');
    expect(err).toContain(
      `https://${BOX} is off your tailnet. npx @useonebrain/cli server up puts it back.`,
    );
    const failed = calls();
    expect(failed.indexOf(off)).toBeGreaterThan(-1);
    expect(failed.indexOf(off)).toBeLessThan(failed.indexOf(stop));
    expect(leads(bin)).toEqual({});
    expect(contents()).toEqual(but(before));
    // And it comes to its end: the restored server has another address, and the old one leads nowhere.
    leads(bin, there);
    note(dir());
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    const made = calls();
    expect(made.indexOf(off)).toBeGreaterThan(-1);
    expect(made.indexOf(off)).toBeLessThan(made.indexOf(stop));
    expect(leads(bin)).toEqual({});
    expect(out).toContain(`https://${BOX}, where the old server was, is off your tailnet.\n`);
    // The way back, from a restored server that has the name by now: off before it stops, and the
    // `up` of the server that runs again tells Tailscale once its own Caddy answers.
    const now = join(restored(), 'settings.json');
    writeFileSync(now, JSON.stringify({ ...JSON.parse(readFileSync(now, 'utf8')), domain: BOX }));
    leads(bin, there);
    note(restored());
    expect(await command('restore', '--back'), err).toBe(0);
    const back = calls();
    const on = 'tailscale serve --bg --https=443 http://127.0.0.1:8787';
    expect(back.indexOf(off)).toBeGreaterThan(-1);
    expect(back.indexOf(off)).toBeLessThan(back.indexOf(stop));
    onAfterCaddy(back);
    expect(back.filter((call) => call.startsWith('tailscale serve --'))).toEqual([off, on]);
    expect(leads(bin)).toEqual(there);
    // And once more, while Tailscale refuses: the server that is here runs on, with its address.
    onNet(bin, denied, { keeps: true, among: true });
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toMatch(
      /Tailscale did not take https:\/\/box\..* off your tailnet, where it leads to http:\/\/127\.0\.0\.1:8787:\nserve config denied[\s\S]*\n\nNothing was changed\.\n$/,
    );
    expect(calls()).not.toContain(stop);
    expect(leads(bin)).toEqual(there);
  });

  it('takes the address off the tailnet that a server left whose containers and data are gone', async () => {
    // Its files are still in the folder, with what `up` told Tailscale: Docker has nothing of it.
    mkdirSync(dir());
    for (const [name, text] of Object.entries(made?.files ?? {})) {
      writeFileSync(join(dir(), name), text);
    }
    const saved = JSON.parse(contents()['settings.json'] as string);
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify({ ...saved, domain: BOX }));
    note(dir());
    onNet(bin, {}, { keeps: true, among: true });
    leads(bin, there);
    expect(await run('--replace'), err).toBe(0);
    const all = calls();
    expect(all.indexOf(off)).toBeGreaterThan(-1);
    expect(all.indexOf(off)).toBeLessThan(all.indexOf('up --detach --wait postgres'));
    expect(leads(bin)).toEqual({});
    expect(out).toContain(`https://${BOX}, where the old server was, is off your tailnet.\n`);
  });

  const two = [...FIRST_LINE, '00000002', '000000020000000000000030'];
  const third = [...two, '00000003', '000000030000000000000030'];
  /** The backups as they are now, and as they are at the second look. */
  const grows = (now: string[], then: string[]): [string, Answer][] => [
    ['repo-ls', { ...stream(...now), once: true }],
    ['repo-ls', stream(...then)],
  ];
  const on = 'tailscale serve --bg --https=443 http://127.0.0.1:8787';
  const told = (made: string[]) => made.filter((call) => call.startsWith('tailscale serve --'));
  /**
   * Throws unless Tailscale was told only after Docker said that Caddy has its port. Docker is asked
   * that once more after it: the command's last look at what the tailnet leads to, when all is done.
   */
  const onAfterCaddy = (made: string[]) => {
    const looks = made.flatMap((call, place) => (call === 'port caddy 80' ? [place] : []));
    expect(looks.length).toBeGreaterThan(1);
    expect(made.indexOf(on)).toBeGreaterThan(looks.at(-2) as number);
    expect(made.indexOf(on)).toBeLessThan(looks.at(-1) as number);
    expect(
      made.slice(looks.at(-1)).filter((call) => call.startsWith('tailscale serve --')),
    ).toEqual([]);
  };
  const LOOKS = 'Looking whether another server writes into its backups\n';

  it('has up look at the backups of a stopped server on its tailnet before the address moves', async () => {
    // Docker stopped it, and not `down`: its address is still on the tailnet.
    holdServer();
    const saved = JSON.parse(contents()['settings.json'] as string);
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify({ ...saved, domain: BOX }));
    note(dir());
    onNet(bin, {}, { keeps: true, among: true });
    leads(bin, there);
    const before = contents();
    // Its backups were restored on another machine since, onto line 2, and that server saves something.
    answers(...grows(two, [...two, '000000020000000000000031']));
    expect(await command('up')).toBe(1);
    expect(err).toContain(`this step failed: ${LOOKS}Another server still writes into`);
    // Tailscale was asked first and told nothing: all is as it was.
    expect(out.indexOf('Looking at Tailscale\n')).toBeGreaterThan(-1);
    expect(out.indexOf('Looking at Tailscale\n')).toBeLessThan(out.indexOf(LOOKS));
    const refused = calls();
    const asked = refused.filter((call) => call.startsWith('tailscale '));
    expect(refused.indexOf(asked[0] as string)).toBeGreaterThan(-1);
    expect(refused.indexOf(asked[0] as string)).toBeLessThan(refused.indexOf(LOOK[0] as string));
    expect(told(refused)).toEqual([]);
    expect(leads(bin)).toEqual(there);
    expect(contents()).toEqual(before);
    // So the address still leads to a port where nothing listens. The run looks once more to say so,
    // with the command that takes it off.
    expect(err).toContain(
      `\nhttps://${BOX} is still on your tailnet, and nothing of One Brain answers there now: it leads to port 8787 of this machine, which any program here can take. This takes it off: npx @useonebrain/cli server down (and this brings the server back: npx @useonebrain/cli server up)\n`,
    );
    expect(asked.at(-1)).toBe('tailscale serve status --json');
    expect(refused.lastIndexOf('tailscale serve status --json')).toBeGreaterThan(
      refused.lastIndexOf(LOOK[1] as string),
    );
    // A server that `down` stopped has no address there, and the run says nothing of one.
    leads(bin, {});
    rmSync(join(dir(), 'tailnet.json'));
    answers(...grows(two, [...two, '000000020000000000000031']));
    expect(await command('up')).toBe(1);
    expect(err).toContain(`this step failed: ${LOOKS}Another server still writes into`);
    expect(err).not.toContain('tailnet');
    note(dir());
    leads(bin, there);
    calls();
    // That one is stopped by now. Caddy has no port while its server is stopped: the address is off
    // before the migration, and back once Caddy answers.
    const stopped: Answer = { code: 1, err: 'no container found for service "caddy"', once: true };
    answers(['port caddy 80$', stopped], ...grows(two, two));
    expect(await command('up'), err).toBe(0);
    const made = calls();
    expect(told(made)).toEqual([off, on]);
    expect(made.lastIndexOf(LOOK[1] as string)).toBeGreaterThan(-1);
    expect(made.lastIndexOf(LOOK[1] as string)).toBeLessThan(made.indexOf(off));
    expect(made.indexOf(off)).toBeLessThan(made.indexOf('run --rm --no-deps --no-TTY migrate'));
    onAfterCaddy(made);
    expect(leads(bin)).toEqual(there);
    // Its files are those of a tailnet, with Postgres's share of the 8 GB that Docker has here.
    const compose = contents()['compose.yml'] as string;
    expect(compose).toContain('      - "127.0.0.1:8787:80"\n');
    expect(compose).toMatch(/^ {2}postgres:\n(?: {4}.*\n)*? {4}mem_limit: 3712m$/m);
  });

  it('looks once for another server on the way back to a server on its tailnet, and first', async () => {
    const held = holdServer();
    const saved = JSON.parse(contents()['settings.json'] as string);
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify({ ...saved, domain: BOX }));
    onNet(bin, {}, { keeps: true, among: true });
    answers(...held);
    expect(await run('--replace'), err).toBe(0);
    // The restored server has the name by now, and the address.
    const now = join(restored(), 'settings.json');
    writeFileSync(now, JSON.stringify({ ...JSON.parse(readFileSync(now, 'utf8')), domain: BOX }));
    note(restored());
    leads(bin, there);
    const before = contents(restored());
    calls();
    // Somebody restored the backups of the former one on another machine, and that server saves
    // something: the one that is here runs on, with its address.
    answers(...grows(third, [...third, '000000030000000000000031']), ...held);
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain('Another server still writes into');
    expect(err).toContain('Nothing was changed.');
    const refused = calls();
    expect(told(refused)).toEqual([]);
    expect(refused).not.toContain(stop);
    expect(leads(bin)).toEqual(there);
    expect(contents(restored())).toEqual(before);
    // It is stopped by now, and so is the server here: `up` then starts a stopped server, and does
    // not look a second time.
    answers(...grows(third, third));
    expect(await command('restore', '--back'), err).toBe(0);
    expect(out.split(LOOKS)).toHaveLength(2);
    const back = calls();
    // Twice before the address moves, as nobody knows who came while it was stopped. None by `up`.
    expect(back.slice(0, back.indexOf(off)).filter((call) => LOOK.includes(call))).toHaveLength(4);
    expect(back.indexOf(off)).toBeLessThan(back.indexOf(stop));
    const starts = back.lastIndexOf('compose version --short');
    expect(starts).toBeGreaterThan(back.indexOf(stop));
    expect(back.slice(starts).filter((call) => LOOK.includes(call))).toEqual([]);
    onAfterCaddy(back);
    expect(told(back)).toEqual([off, on]);
    expect(leads(bin)).toEqual(there);
  });

  /** The last look's line for an address with nothing behind it, of the server in the folder of `flag`. */
  const adrift = (flag = '') =>
    `https://${BOX} is still on your tailnet, and nothing of One Brain answers there now: it leads to port 8787 of this machine, which any program here can take. This takes it off: npx @useonebrain/cli server down${flag} (and this brings the server back: npx @useonebrain/cli server up${flag})`;
  /** Docker stopped the server, and not `down`: Caddy has no port. */
  const NO_CADDY: [string, Answer] = [
    'port caddy 80$',
    { code: 1, err: 'no container found for service "caddy"' },
  ];
  /** Gives the server of a folder the address, as its `up` would: its settings, and the note. */
  const onTailnet = (folder: string) => {
    const file = join(folder, 'settings.json');
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(before), domain: BOX }));
    note(folder);
    leads(bin, there);
    return () => {
      writeFileSync(file, before);
      rmSync(join(folder, 'tailnet.json'));
    };
  };

  it('looks last at the server that this machine runs, whatever folder a restore or the way back names', async () => {
    // Docker stopped the server that is here, so its address leads to a port where nothing listens.
    // The restore is for another folder, and ends before it stops anything.
    const held = holdServer();
    onNet(bin, {}, { keeps: true, among: true });
    onTailnet(dir());
    const other = join(home, 'other');
    const to = ` --dir ${other}`;
    const large = { out: info().out.replaceAll('"type":"full"', '"info":{"size":1e18}') };
    answers(NO_CADDY, ['pgbackrest .* info$', large], ...held);
    // Without --replace it ends as soon as it has seen that server, and with it at the full disk.
    for (const [flags, says] of [
      [[], 'This machine holds the data of a One Brain server already'],
      [['--replace'], 'disk is too full'],
    ] as const) {
      expect(await run(...flags, '--dir', other), says).toBe(1);
      expect(err, says).toContain(says);
      expect(err.endsWith(`\n${adrift()}\n`), err).toBe(true);
      expect(leads(bin)).toEqual(there);
    }

    // The restore that works takes the address off before that server stops, and says nothing last.
    answers(NO_CADDY, ...held);
    expect(await run('--replace', '--dir', other), err).toBe(0);
    expect(leads(bin)).toEqual({});
    expect(err).not.toContain('tailnet');

    // The restored server has the address by now, and Docker stopped that one too. The way back is
    // asked without its folder, and ends before anything changes: the keys of the server before it
    // are not in its folder.
    const files = restored();
    const alone = onTailnet(files);
    const keys = readFileSync(join(dir(), 'secrets.json'), 'utf8');
    rmSync(join(dir(), 'secrets.json'));
    expect(await command('restore', '--back')).toBe(1);
    expect(err).toContain(`${dir()} holds a server's env files, but no secrets.json.`);
    expect(err.endsWith(`\n${adrift(to)}\n`), err).toBe(true);
    expect(named()?.files).toBe(files);
    expect(leads(bin)).toEqual(there);
    writeFileSync(join(dir(), 'secrets.json'), keys, { mode: 0o600 });

    // The way back with that folder named, to a server whose own note says the address is its own,
    // and whose `up` fails at its first step: by then it is the server of this machine, and the look
    // is at it. The one that ran has no address in this.
    alone();
    note(dir());
    answers(NO_CADDY, ['compose version --short', { out: '2.1.0\n' }]);
    expect(await command('restore', '--back', '--dir', other)).toBe(1);
    expect(named()?.files).toBe(dir());
    expect(err).toContain(
      'One Brain needs Docker Compose 2.22 or newer, and this machine has 2.1.0',
    );
    expect(err).toContain(`The server in ${dir()} is the one of this machine again`);
    expect(err.endsWith(`\n${adrift()}\n`), err).toBe(true);
    expect(leads(bin)).toEqual(there);
  });

  it('asks Docker which server this machine runs when a command names the folder of another', async () => {
    const held = holdServer();
    onNet(bin, {}, { keeps: true, among: true });
    const other = join(home, 'other');
    answers(...held);
    expect(await run('--replace', '--dir', other), err).toBe(0);
    // The restored server has the address by now, and Docker stopped it. Every command for the folder
    // that the server before it was made with ends at once, and still says what is on the tailnet.
    const files = restored();
    onTailnet(files);
    answers(NO_CADDY);
    for (const name of ['up', 'status', 'link', 'down'] as const) {
      calls();
      expect(await command(name, '--dir', dir()), name).toBe(1);
      expect(err, name).toContain(
        `This machine runs the server in ${files}, and not the one in ${dir()}`,
      );
      expect(err.endsWith(`\n${adrift(` --dir ${other}`)}\n`), err).toBe(true);
      // The last thing Docker is asked is whether Caddy has the port. Nothing is changed.
      expect(calls().at(-1)).toBe('port caddy 80');
      expect(leads(bin)).toEqual(there);
    }
    // With the folder of the server that runs it is the same line.
    expect(await command('status', '--dir', other)).toBe(1);
    expect(err.endsWith(`${adrift(` --dir ${other}`)}\n`), err).toBe(true);
    calls();
    // A command that was not understood asks nothing at all.
    expect(await command('status', '--dir', dir(), '--no-such-flag')).toBe(2);
    expect(calls()).toEqual([]);
    expect(err).not.toContain('tailnet');
  });

  it.each([
    ['another port', { port: 8791 }],
    ['a domain of its own', { domain: 'brain.acme.test' }],
    ['this machine alone', { domain: null }],
  ])(
    'leaves nothing on the tailnet of a server whose change to %s was cut off',
    async (_, written) => {
      const held = holdServer();
      onNet(bin, {}, { keeps: true, among: true });
      // A folder as a run of `up` leaves it that was killed while it got the images, which
      // server-up.test.ts looks at: the settings of the change, the ones of the server on its tailnet
      // that ran before, and the address where that one had it.
      const cutOff = (folder: string) => {
        const now = JSON.parse(contents(folder)['settings.json'] as string);
        const ran = JSON.stringify({ ...now, domain: BOX, port: 8787 });
        const kept = { 'settings.json': { content: ran, secret: false } };
        writeFileSync(join(folder, 'before-update.json'), JSON.stringify(kept));
        writeFileSync(
          join(folder, 'settings.json'),
          JSON.stringify({ ...JSON.parse(ran), ...written }),
        );
        note(folder);
        leads(bin, there);
      };
      const offFirst = () => {
        const made = calls();
        expect(made.indexOf(off)).toBeGreaterThan(-1);
        expect(made.indexOf(off)).toBeLessThan(made.indexOf(stop));
      };
      cutOff(dir());
      answers(...held);
      expect(await run('--replace'), err).toBe(0);
      offFirst();
      expect(leads(bin)).toEqual({});
      expect(out).toContain(`https://${BOX}, where the old server was, is off your tailnet.\n`);
      // The same of the restored server, and the way back: that one stops with nothing left there, and
      // the `up` of the server that runs again ends the change which was cut off.
      cutOff(restored());
      expect(await command('restore', '--back'), err).toBe(0);
      offFirst();
      if ('port' in written) {
        expect(leads(bin)).toEqual({ 443: `http://127.0.0.1:${written.port}` });
        return;
      }
      expect(leads(bin)).toEqual({});
      expect(out).toContain(`https://${BOX}, where the other server was, is off your tailnet.\n`);
    },
  );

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
