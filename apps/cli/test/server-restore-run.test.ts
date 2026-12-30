// The whole way with real containers: `server up`, a memory saved, the server destroyed, and
// `server restore` elsewhere from the backup folder and the recovery key alone. The Postgres image is
// the real one, and the server is this checkout's own code in a plain Node image, with the stand-in for
// the embedding model. Skipped where there is no Docker, but in CI, and in the public copy of the
// CLI, which has no server code.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Io } from '../src/client.ts';
import { restore } from '../src/server/restore.ts';
import type { Named } from '../src/server/servers.ts';
import { thisMachine, up } from '../src/server/up.ts';

// On a loaded CI box Docker stalls for minutes at a time. This starts about 90 containers. Half of
// them took 10 minutes on a box with five times the load it has threads for.
const LIMIT = 1_800_000;
const root = fileURLToPath(new URL('../../..', import.meta.url));
const selfhost = join(root, 'deploy', 'selfhost');
const here = existsSync(join(selfhost, 'Dockerfile.postgres'));
const noDocker = spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0;
// Its own names: many agents and CI jobs share one Docker, and one may run a real server there.
const name = `onebrain-restore-${process.env.GITHUB_RUN_ID ?? process.pid}-${randomBytes(4).toString('hex')}`;
const image = `${name}:test`;

const attempt = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync('docker', args, { encoding: 'utf8' });
  return { code: status, output: `${stdout}${stderr}`.trim(), stdout: stdout.trim() };
};
const docker = (...args: string[]) => {
  const { code, output, stdout } = attempt(...args);
  if (code !== 0) throw new Error(`docker ${args[0]}: ${output}`);
  return stdout;
};

// The CLI's `docker`. It gives each machine's two projects names of their own, and its volumes too, and
// lays a second file over the server's compose.yml: this checkout in the containers.
const DOCKER = `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { project, path } = JSON.parse(require('node:fs').readFileSync(__dirname + '/machine.json', 'utf8'));
const args = process.argv.slice(2).map((one) =>
  one
    .replace(/^onebrain_(pgdata|run)/, project + '_$1')
    .replace(/^((label=)?com.docker.compose.project=)onebrain/, '$1' + project),
);
const named = args.indexOf('--project-name');
if (named > 0) args[named + 1] = args[named + 1].replace('onebrain', project);
const at = args.indexOf('--file');
if (args[0] === 'compose' && at > 0) {
  const own = args[at + 1].endsWith('restore.yml') ? project + '-restore' : project;
  args.splice(at + 2, 0, '--file', __dirname + '/over.json', '--project-name', own);
}
const { status } = spawnSync('docker', args, { stdio: 'inherit', env: { ...process.env, PATH: path } });
process.exitCode = status ?? 1;
`;
const DATA = '/var/lib/postgresql/data';

describe.skipIf(!here || (noDocker && !process.env.CI))(
  'onebrain server restore, with real containers',
  { timeout: LIMIT },
  () => {
    const machines: string[] = [];
    let scratch: string;
    let node: string;
    let port: number;
    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'onebrain-restore-'));
      const dockerfile = join(selfhost, 'Dockerfile.postgres');
      docker('build', '--quiet', '--tag', image, '--file', dockerfile, selfhost);
      node = /^FROM (node:\S+)/m.exec(readFileSync(join(root, 'Dockerfile'), 'utf8'))?.[1] ?? '';
      if (attempt('image', 'inspect', node).code !== 0) docker('pull', '--quiet', node);
      const probe = createServer().listen(0, '127.0.0.1');
      await new Promise((done) => probe.once('listening', done));
      port = (probe.address() as { port: number }).port;
      await new Promise((done) => probe.close(done));
    }, LIMIT);
    afterAll(() => {
      for (const id of machines) destroy(id);
      // The backups belong to the container's user: only a container may delete them.
      const wipe = ['--entrypoint', 'find', '--volume', `${scratch}:/scratch`, image];
      attempt('run', '--rm', '--user', 'root', ...wipe, '/scratch', '-mindepth', '1', '-delete');
      attempt('image', 'rm', image);
    }, LIMIT);

    /** An empty machine: a home folder, and names of its own in Docker. */
    function machine(id: string) {
      const project = `${name}-${id}`;
      const home = join(scratch, id);
      const bin = join(home, 'bin');
      mkdirSync(bin, { recursive: true });
      machines.push(id);
      const code = {
        user: 'root',
        cap_add: ['DAC_OVERRIDE'],
        volumes: [`${root}:/app:ro`],
        environment: { EMBEDDINGS: 'fake' },
      };
      // Postgres is asked whether it is up each second, for as long as the server's own file waits:
      // Compose asks first after one interval, and `up --wait` returned after 7 s each of 7 times
      // (DEV-35565).
      const postgres = { healthcheck: { interval: '1s', retries: 150 } };
      const services = { migrate: code, api: code, worker: code, postgres };
      const over = { services, volumes: { pgdata: { name: `${project}_pgdata` } } };
      writeFileSync(join(bin, 'over.json'), JSON.stringify(over));
      writeFileSync(join(bin, 'machine.json'), JSON.stringify({ project, path: process.env.PATH }));
      writeFileSync(join(bin, 'docker'), DOCKER);
      chmodSync(join(bin, 'docker'), 0o755);

      let out = '';
      const io: Io = {
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          out += text;
        },
        readStdin: async () => null,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        home,
        cwd: home,
        client: () => Promise.reject(new Error('the server command calls no API')),
      };
      const here = thisMachine(null);
      const around = {
        ...here,
        freeMemory: () => Infinity,
        freeDisk: () => Infinity,
        // The restore waits 150 s to see another server's changes come in. There is none here. And it
        // asks a service every 3 s whether it is ready, 16 times in this test: here four times a second
        // (DEV-35565).
        sleep: (ms: number) => here.sleep(ms > 3000 ? 3000 : Math.min(ms, 250)),
      };
      const run = async (command: typeof up, ...args: string[]) => {
        out = '';
        await command(args, io, around).catch((error: Error) => {
          throw new Error(`${out}\n${error.message}`);
        });
        return out;
      };
      const inside = (service: string, ...command: string[]) =>
        docker('exec', '--user', 'postgres', `${project}-${service}-1`, ...command);
      const sql = (query: string) => inside('postgres', 'psql', '-XAtqd', 'onebrain', '-c', query);
      return {
        run,
        inside,
        sql,
        /** The server that this machine runs. */
        named: () => JSON.parse(inside('postgres', 'cat', `${DATA}/server.json`)) as Named,
        services: () => servicesOf(project),
        volumes: () => volumesOf(project),
      };
    }

    /** Of both its projects, and what `docker run` started. */
    const list = (what: string[], project: string) =>
      docker(...what, '--quiet', '--filter', `name=${project}`)
        .split('\n')
        .filter(Boolean);
    const servicesOf = (project: string) => list(['ps', '--all'], project);
    const volumesOf = (project: string) => list(['volume', 'ls'], project);
    /** As when the machine burns down: nothing is stopped cleanly, and its volumes are gone. */
    function destroy(id: string) {
      const project = `${name}-${id}`;
      const services = servicesOf(project);
      if (services.length) attempt('rm', '--force', '--volumes', ...services);
      for (const volume of volumesOf(project)) attempt('volume', 'rm', volume);
      for (const own of [project, `${project}-restore`]) attempt('network', 'rm', `${own}_default`);
    }

    async function call(path: string, body: unknown, headers: Record<string, string> = {}) {
      const response = await fetch(`http://localhost:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }
    const enter = (link: string) =>
      fetch(`http://localhost:${port}/admin/enter`, {
        method: 'POST',
        redirect: 'manual',
        headers: { origin: `http://localhost:${port}` },
        body: new URLSearchParams({ secret: link.split('/').at(-1) as string }),
      });
    const signedIn = async (cookie: string) => {
      const people = `http://localhost:${port}/admin/people`;
      return /sign out/i.test(await (await fetch(people, { headers: { cookie } })).text());
    };

    it('finds every memory again with the same device key, from the backups and the key alone', async () => {
      const first = machine('one');
      const backups = join(scratch, 'backups');
      const key = join(scratch, 'recovery.pem');
      const made = await first.run(
        up,
        ...['--email', 'boss@acme.test', '--team', 'Acme', '--port', String(port)],
        ...['--backup', backups, '--recovery-key-file', key],
        ...['--server-image', node, '--postgres-image', image],
      );
      // For whoever restores: root reads it anyway, and somebody in a group 999 only as the group.
      expect(statSync(backups).mode & 0o777).toBe(0o711);
      const connect = /join#(\S+?)'/.exec(made)?.[1];
      const link = /http:\S+\/admin\/enter\/\S+/.exec(made)?.[0] as string;
      const joined = await call('/v1/join', { secret: connect, machine: 'laptop' });
      expect(joined.status, JSON.stringify(joined.body)).toBe(200);
      const device = { authorization: `Bearer ${joined.body.key}` };
      const save = async (text: string) => {
        const saved = await call('/v1/workspaces/acme/memories', { text }, device);
        expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      };
      const finds = async (query: string) => {
        const found = await call('/v1/workspaces/acme/search', { query }, device);
        expect(found.status, JSON.stringify(found.body)).toBe(200);
        return JSON.stringify(found.body).includes(query);
      };
      const until = async (good: () => Promise<boolean> | boolean) => {
        while (!(await good())) await new Promise((done) => setTimeout(done, 500));
      };
      const cookie = ((await enter(link)).headers.get('set-cookie') ?? '').split(';')[0] as string;
      expect(await signedIn(cookie)).toBe(true);

      // Saved after the only full copy, so it is in the stream of changes alone.
      await until(() =>
        /"lastFullOk": true/.test(
          first.inside('backup', 'cat', '/var/lib/onebrain-status/backup.json'),
        ),
      );
      await save('The heron nests by the old mill');
      // The worker makes it findable a moment later. Without that wait it was chance whether the
      // stream held it by the time the machine went.
      await until(() => finds('heron'));
      const open =
        "insert into invites (workspace_id, principal_id, kind, secret_hash, expires_at) select workspace_id, principal_id, 'connect', 'unused', now() + interval '1 day' from workspace_members";
      first.sql(open);
      // A board's sign-in and a yes no board has fetched yet: neither comes back either.
      first.sql(
        "insert into board_sign_ins (principal_id, expires_at) select principal_id, now() + interval '1 day' from workspace_members",
      );
      first.sql(
        "insert into board_codes (device_hash, user_hash, principal_id, expires_at, decided_at) select 'device', 'user', principal_id, now() + interval '1 day', now() from workspace_members limit 1",
      );
      first.inside('backup', 'onebrain-backup', '--check-now'); // returns once the stream has arrived
      destroy('one');

      const second = machine('two');
      const from = ['--from', backups, '--recovery-key', key];
      // An image with no server in it: the first step that needs one fails, once the database is back.
      const wrong = ['--server-image', image, '--postgres-image', image];
      await expect(second.run(restore, ...from, ...wrong)).rejects.toThrow(
        /Preparing the database[\s\S]*Nothing was restored/,
      );
      expect(second.services()).toEqual([]);
      expect(second.volumes()).toEqual([]);

      const back = await second.run(restore, ...from);
      expect(back).toMatch(
        /is back at http:\/\/localhost:\d+, with everything up to 20\d\d-\S+ \S+ UTC/,
      );
      expect(second.sql('select count(*) from memories')).toBe('1');
      expect(await finds('heron')).toBe(true);
      expect(await signedIn(cookie)).toBe(false);
      const live = `select (select count(*) from web_sessions where revoked_at is null),
        (select count(*) from web_session_credentials),
        (select count(*) from invites where used_at is null and revoked_at is null),
        (select count(*) from board_sign_ins), (select count(*) from board_codes)`;
      expect(second.sql(live)).toBe('0|0|0|0|0');

      // It goes on in the same place, on a line of its own, with a full copy that begins it. The
      // restore that was undone left no line there: this one is the second.
      const before = new Date().toISOString();
      await new Promise((done) => setTimeout(done, 1500));
      await save('The otter sleeps in the reeds');
      await until(() => finds('otter'));
      const withOtter = new Date().toISOString();
      second.inside('backup', 'onebrain-backup', '--check-now');
      const [stanza] = JSON.parse(
        second.inside('backup', 'pgbackrest', '--stanza=onebrain', '--output=json', 'info'),
      );
      expect(stanza.status.code).toBe(0);
      expect(
        stanza.backup.map((copy: { archive: { stop: string } }) => copy.archive.stop.slice(0, 8)),
      ).toEqual(['00000001', '00000002']);

      // Back to before the second memory, in the place of the server that is here, which stays whole.
      const otters = second.named();
      await second.run(restore, ...from, '--to', before, '--replace');
      expect(await finds('heron')).toBe(true);
      expect(await finds('otter')).toBe(false);
      expect(second.named().former).toEqual({ files: otters.files, data: otters.data });
      // So the way back to it is short, and so is the one that comes here again.
      const reads = await second.run(restore, '--back');
      expect(reads).toMatch(/again, with everything up to 20\d\d-\S+ \S+ UTC, when it stopped/);
      expect(second.named()).toMatchObject({ files: otters.files, data: otters.data });
      expect(await finds('otter')).toBe(true);
      await second.run(restore, '--back');
      expect(await finds('otter')).toBe(false);
      await save('A third one, on the third line');
      second.inside('backup', 'onebrain-backup', '--check-now');

      // A moment of the second line, though a third one goes on from before it and has its own full
      // copy by now: the otter was there, and is again.
      await second.run(restore, ...from, '--to', withOtter, '--replace');
      expect(await finds('heron')).toBe(true);
      expect(await finds('otter')).toBe(true);
      expect(await finds('A third one')).toBe(false);
      // The fourth line, before its first full copy. The newest copy before that moment is of the
      // third, which the fourth does not come from: pgBackRest refuses it, and it is not broken.
      const { lines } = JSON.parse(
        readFileSync(join(second.named().files, 'settings.json'), 'utf8'),
      ) as { lines: { line: number; since: number }[] };
      expect(lines.map(({ line }) => line)).toEqual([2, 3, 2, 3, 4]);
      const began = new Date((lines.at(-1)?.since ?? 0) + 1).toISOString();
      const fourth = await second.run(restore, ...from, '--to', began, '--replace');
      expect(fourth).not.toMatch(/broken/);
      expect(await finds('otter')).toBe(true);
      expect(await finds('A third one')).toBe(false);
      // The one volume of the data, and those of the services: nothing of a lock or of a restore.
      expect(second.volumes().join(' ')).not.toMatch(/_run|-restore_/);
    });
  },
);
