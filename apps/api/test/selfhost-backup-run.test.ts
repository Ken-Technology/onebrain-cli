// The backups of a self-hosted server with a real Postgres and a real pgBackRest: the image
// deploy/selfhost/Dockerfile.postgres builds, once as the database and once as the `backup` service
// beside it, as `onebrain server up` runs them (DEV-32633). Skipped where there is no Docker, but in
// CI, where the "Lint, types, tests" job has it.
import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESTIC_MS as DOCKER_MS } from './restic-image.ts';

const context = fileURLToPath(new URL('../../../deploy/selfhost', import.meta.url));
const run = promisify(execFile);
const noDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0;
// Its own name for each run: other runs may share this Docker.
const name = `onebrain-selfhost-${process.env.GITHUB_RUN_ID ?? process.pid}-${randomBytes(4).toString('hex')}`;
const image = `${name}:test`;
const PGDATA = '/var/lib/postgresql/data';

const docker = async (...args: string[]) =>
  (await run('docker', args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

/** A command's exit code and all it printed, whether it failed or not. */
async function attempt(...args: string[]) {
  try {
    const { stdout, stderr } = await run('docker', args);
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, output: stdout + stderr };
  }
}

/** Asks until the answer is good. The test's own limit is the only one: a loaded machine is slow. */
async function until<T>(ask: () => Promise<T>, good: (answer: T) => boolean): Promise<T> {
  for (;;) {
    const answer = await ask();
    if (good(answer)) return answer;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

type State = Record<
  'lastFullAt' | 'lastFullOk' | 'lastWalAt' | 'lastTestAt' | 'lastTestOk' | 'lastTestSeconds',
  string | number | boolean | null
> & { failing: string | null; since: string | null; searchIndex: string | null };

describe
  .skipIf(noDocker && !process.env.CI)
  .concurrent(
    'onebrain-backup, with a real Postgres and pgBackRest',
    { timeout: DOCKER_MS },
    () => {
      const containers: string[] = [];
      beforeAll(async () => {
        await docker(
          'build',
          '--quiet',
          '--tag',
          image,
          '--file',
          `${context}/Dockerfile.postgres`,
          context,
        );
      }, DOCKER_MS);
      afterAll(async () => {
        // --volumes: the data is in volumes without a name, which go with the container that made
        // them, but only once no other uses them. So one at a time, each database after its service.
        for (const container of containers) await attempt('rm', '--force', '--volumes', container);
        await attempt('image', 'rm', image);
      }, DOCKER_MS);

      /**
       * A Postgres with One Brain's tables, set up as `onebrain server up` does, but for a stream that
       * moves every 2 seconds and not every 60, and what a `backup` service beside it is run with.
       */
      async function server(id: string, compress = 'zst') {
        const postgres = `${name}-${id}`;
        const backup = `${postgres}-backup`;
        const conf = [
          '[global]',
          'repo1-type=posix',
          'repo1-path=/var/lib/pgbackrest',
          'repo1-cipher-type=aes-256-cbc',
          `compress-type=${compress}`,
          'start-fast=y',
          'log-level-console=warn',
          'log-level-file=off',
          // A file that cannot be restored is tried again at once: pgBackRest waits 15 seconds for it.
          'job-retry-interval=0',
          '[onebrain]',
          `pg1-path=${PGDATA}`,
          '',
        ].join('\n');
        const secret = randomBytes(16).toString('hex');
        const service = [
          ...['--network', 'none', '--user', 'postgres', '--cap-drop', 'ALL'],
          ...[
            '--security-opt',
            'no-new-privileges',
            '--env',
            `PGBACKREST_REPO1_CIPHER_PASS=${secret}`,
          ],
        ];
        containers.push(postgres);
        await docker(
          ...['run', '--detach', '--name', postgres, ...service],
          ...['--env', `POSTGRES_PASSWORD=${secret}`, '--env', 'POSTGRES_DB=onebrain'],
          ...['--env', `CONF=${conf}`],
          ...['/var/run/postgresql', '/etc/pgbackrest', '/var/lib/pgbackrest'].flatMap((path) => [
            '--volume',
            path,
          ]),
          ...['--volume', '/var/lib/onebrain-status', '--entrypoint', 'sh', image, '-c'],
          `printf %s "$CONF" >/etc/pgbackrest/pgbackrest.conf
        exec docker-entrypoint.sh postgres -c archive_mode=on -c archive_timeout=2 \\
          -c 'archive_command=pgbackrest --stanza=onebrain archive-push %p'`,
        );
        const mounts = JSON.parse(
          await docker('inspect', '--format', '{{json .Mounts}}', postgres),
        ) as {
          Name: string;
          Destination: string;
        }[];
        const volume = (path: string) =>
          mounts.find((mount) => mount.Destination === path)?.Name ?? '';
        // The database's files read-only, and as little memory as the service gets.
        const beside = [
          ...service,
          ...['--memory', '256m', '--volume', `${volume(PGDATA)}:${PGDATA}:ro`],
          ...[
            '/var/run/postgresql',
            '/etc/pgbackrest',
            '/var/lib/pgbackrest',
            '/var/lib/onebrain-status',
          ].flatMap((path) => ['--volume', `${volume(path)}:${path}`]),
        ];
        const sql = (query: string, container = postgres) =>
          docker(
            'exec',
            container,
            'psql',
            '-XAtq',
            '-v',
            'ON_ERROR_STOP=1',
            '-d',
            'onebrain',
            '-c',
            query,
          );
        // Over TCP: while it makes the database, Postgres answers on its socket alone.
        const ready = (container: string) =>
          until(
            () => attempt('exec', container, 'pg_isready', '-q', '-h', '127.0.0.1'),
            ({ code }) => code === 0,
          );
        await ready(postgres);
        await sql(`${['memories', 'audit_events', 'workspace_keys', 'nodes']
          .map(
            (table) => `create table ${table} (id uuid primary key default gen_random_uuid(),
          note text, created_at timestamptz not null default now());`,
          )
          .join('\n')}
        insert into memories (note) select 'memory ' || n from generate_series(1, 500) n;
        insert into nodes (note) values ('folder');
        insert into audit_events (note) values ('saved');`);
        const state = async () =>
          JSON.parse(
            await docker('exec', postgres, 'cat', '/var/lib/onebrain-status/backup.json'),
          ) as State;
        return {
          postgres,
          backup,
          volume,
          service,
          beside,
          sql,
          ready,
          state,
          async start() {
            containers.unshift(backup);
            await docker(
              'run',
              '--detach',
              '--name',
              backup,
              ...beside,
              image,
              '/usr/local/bin/onebrain-backup',
            );
          },
          /** Waits for a state that fits. Until the first one is written, there is no file. */
          reaches: (good: (state: State) => boolean) =>
            until(
              () => state().catch(() => null),
              (now) => now !== null && good(now),
            ) as Promise<State>,
          /** An operator's command, in the running service. */
          now: (job: string) => attempt('exec', backup, 'onebrain-backup', job),
          copies: async () =>
            (
              await docker(
                'exec',
                postgres,
                'pgbackrest',
                '--stanza=onebrain',
                '--output=json',
                'info',
              )
            ).match(/"label":"[^"]+"/g)?.length ?? 0,
        };
      }

      it('restores elsewhere what was written after the copy, from the stream alone', async () => {
        const t = await server('stream');
        await t.start();
        const first = await t.reaches((state) => state.lastFullOk === true);
        expect(first).toMatchObject({
          failing: null,
          since: null,
          lastTestAt: null,
          lastTestOk: null,
        });
        expect(await t.copies()).toBe(1);

        await t.sql("insert into memories (note) values ('after the copy')");
        const wal = await t.sql('select pg_walfile_name(pg_current_wal_lsn())');
        await until(
          () =>
            t.sql(
              `select last_archived_wal >= '${wal}' and last_archived_wal !~ '\\.' from pg_stat_archiver`,
            ),
          (arrived) => arrived === 't',
        );
        // The server dies: only what is in the backup is left.
        await docker('kill', t.postgres, t.backup);

        const elsewhere = `${t.postgres}-elsewhere`;
        containers.unshift(elsewhere);
        await docker(
          ...['run', '--detach', '--name', elsewhere, ...t.service],
          ...['/etc/pgbackrest', '/var/lib/pgbackrest'].flatMap((path) => [
            '--volume',
            `${t.volume(path)}:${path}:ro`,
          ]),
          ...['--entrypoint', 'sh', image, '-c'],
          'pgbackrest --stanza=onebrain restore && exec docker-entrypoint.sh postgres',
        );
        await t.ready(elsewhere);
        expect(
          await t.sql("select count(*) from memories where note = 'after the copy'", elsewhere),
        ).toBe('1');
        expect(await t.sql('select count(*) from memories', elsewhere)).toBe('501');
      });

      it('tests the newest copy, and finds a full disk, a broken index, a broken copy and a stream that stands still', async () => {
        const t = await server('test');
        await t.start();
        await t.reaches((state) => state.lastFullOk === true);

        const good = await t.now('--test-now');
        expect(good.code, good.output).toBe(0);
        const passed = await t.state();
        expect(passed).toMatchObject({ lastTestOk: true, failing: null, since: null });
        expect(passed.lastTestAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        expect(passed.lastTestSeconds).toEqual(expect.any(Number));
        // The scratch database is gone. That it never archives is checked in selfhost-backup.test.ts:
        // here pgBackRest would refuse its files anyway, since they are not at pg1-path.
        expect(await docker('exec', t.backup, 'ls', '-A', '/var/lib/onebrain-scratch')).toBe('');
        // Any user of the API's container may read the state, and it names no place and no secret.
        expect(
          await docker(
            'exec',
            t.postgres,
            'stat',
            '-c',
            '%a',
            '/var/lib/onebrain-status/backup.json',
          ),
        ).toBe('644');
        expect(Object.keys(passed)).toEqual([
          ...[
            'lastFullAt',
            'lastFullOk',
            'lastWalAt',
            'lastTestAt',
            'lastTestOk',
            'lastTestSeconds',
          ],
          ...['failing', 'since', 'searchIndex'],
        ]);

        // The same service looks after the search index, with the image's own script.
        const lists = await t.now('--index-now');
        expect(lists.output).toContain('The search index is not needed yet: the database has no');
        expect(lists.code, lists.output).toBe(0);
        expect((await t.state()).searchIndex).toBeNull();

        const asRoot = await attempt(
          'run',
          '--rm',
          '--network',
          'none',
          image,
          'onebrain-backup',
          '--full-now',
        );
        expect(asRoot.code).toBe(2);

        const full = await attempt(
          ...[
            'run',
            '--rm',
            ...t.beside,
            '--tmpfs',
            '/var/lib/onebrain-scratch:size=1m,mode=700,uid=999,gid=999',
          ],
          ...[image, 'onebrain-backup', '--test-now'],
        );
        expect(full.code, full.output).toBe(1);
        expect(full.output).toMatch(/needs \d+ bytes free and has \d+/);
        expect(await t.state()).toMatchObject({
          failing: 'test_no_disk',
          lastTestOk: false,
          lastTestAt: passed.lastTestAt,
          lastFullOk: true,
        });

        // A row its primary key does not know, as after a lost write.
        await t.sql(
          `update pg_index set indisready = false where indexrelid = 'memories_pkey'::regclass`,
        );
        await t.sql("insert into memories (note) values ('not in the index')");
        await t.sql(
          `update pg_index set indisready = true where indexrelid = 'memories_pkey'::regclass`,
        );
        const index = await t.now('--test-now');
        expect(index.code, index.output).toBe(1);
        expect((await t.state()).failing).toBe('test_index_broken');

        // One byte more in every file of the copy.
        await docker(
          ...['exec', t.postgres, 'sh', '-c'],
          'find /var/lib/pgbackrest/backup/onebrain/*F/pg_data/base -type f | while read -r f; do echo x >>"$f"; done',
        );
        const broken = await t.now('--test-now');
        expect(broken.code, broken.output).toBe(1);
        expect((await t.state()).failing).toBe('test_restore_failed');
        expect(await docker('exec', t.backup, 'ls', '-A', '/var/lib/onebrain-scratch')).toBe('');

        // A backup that cannot be read is not an empty one: the newest copy stays known.
        await docker('exec', t.postgres, 'chmod', '000', '/var/lib/pgbackrest/backup');
        const unread = await t.now('--check-now');
        expect(unread.code, unread.output).toBe(1);
        expect(unread.output).toContain('the backup cannot be read: [PathOpenError]');
        expect(await t.state()).toMatchObject({
          failing: 'check_failed',
          lastFullAt: passed.lastFullAt,
          lastFullOk: true,
        });
        await docker('exec', t.postgres, 'chmod', '750', '/var/lib/pgbackrest/backup');

        // The backup takes nothing more, and a change has waited 20 minutes for it.
        await docker('exec', t.postgres, 'sh', '-c', 'chmod -R a-w /var/lib/pgbackrest/archive');
        await t.sql("insert into memories (note) values ('stuck'); select pg_switch_wal();");
        await until(
          () =>
            attempt(
              'exec',
              t.postgres,
              'sh',
              '-c',
              `touch -d '20 minutes ago' ${PGDATA}/pg_wal/archive_status/*.ready`,
            ),
          ({ code }) => code === 0,
        );
        // It looks every minute, and first when it starts.
        await docker('restart', '--time', '60', t.backup);
        expect(await t.reaches((state) => state.failing === 'wal_behind')).toMatchObject({
          lastTestOk: false,
        });
      });

      it('stops in the middle of a copy, counts it as no failure, and takes it at the next start', async () => {
        // bzip2 is slow: the copy takes seconds.
        const t = await server('stop', 'bz2');
        await t.sql(`create table ballast (body text);
        alter table ballast alter body set storage external;
        insert into ballast select string_agg(md5(n::text), '') from generate_series(1, 2000000) n group by n % 1000;`);
        await t.start();
        await docker(
          ...['exec', t.backup, 'sh', '-c'],
          'until ls -d /var/lib/pgbackrest/backup/onebrain/*F/pg_data; do sleep 0.05; done >/dev/null 2>&1; kill -TERM 1',
        );
        expect(await docker('wait', t.backup)).toBe('0');
        expect(await t.copies()).toBe(0);
        expect(await t.state()).toMatchObject({
          lastFullAt: null,
          lastFullOk: null,
          failing: null,
        });

        await docker('start', t.backup);
        await t.reaches((state) => state.lastFullOk === true);
        expect(await t.copies()).toBe(1);
      });
    },
  );
