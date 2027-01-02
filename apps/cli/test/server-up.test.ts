import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Io } from '../src/client.ts';
import server from '../src/commands/server.ts';
import { main } from '../src/main.ts';
import { serverDir } from '../src/server/dir.ts';
import { program } from '../src/server/program.ts';
import type { Ask } from '../src/server/settings.ts';
import { type Around, up } from '../src/server/up.ts';
import { type Answer, CONNECT, cap, FAKE, GB, PAGE, WELL } from './support/fake-docker.ts';
import { BOX, leads, NAMED, onNet, SERVED, tailscaleCalls } from './support/fake-tailscale.ts';

// `onebrain server up` against a `docker` that only writes down how it was called: the order of the
// steps, what a second run keeps, and what each failure leaves behind.

// One recovery key for them all: a new one takes seconds. server-files.test.ts has them differ.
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

const PRIVATE_KEY = /-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/;

const NOT_FOUND = { status: 404 };

let home: string;
let bin: string;
let out: string;
let err: string;
let env: Record<string, string | undefined>;
let stdin: string | null;
let around: Around;
/** What went to a bucket. */
let put: { url: string; body: string }[];
beforeEach(() => {
  put = [];
  home = mkdtempSync(join(tmpdir(), 'onebrain-up-'));
  bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), FAKE);
  chmodSync(join(bin, 'docker'), 0o755);
  answers();
  out = '';
  err = '';
  stdin = null;
  env = { PATH: bin, HOME: home };
  // A clock that runs a hundred times as fast, so that giving up on a service takes a few looks.
  let now = 0;
  around = {
    ask: null,
    platform: 'linux',
    freeMemory: () => 5 * GB,
    freeDisk: () => 50 * GB,
    answers: async () => true,
    fetch: (async (url: string, init: RequestInit) => {
      const last = put.at(-1);
      if (init.method === 'GET') {
        return last ? new Response(last.body) : new Response('<Code>NoSuchKey</Code>', NOT_FOUND);
      }
      put.push({ url, body: String(init.body) });
      return new Response('');
    }) as unknown as typeof fetch,
    sleep: async (ms) => {
      now += ms * 100;
    },
    now: () => now,
  };
});

const answers = (...more: [string, Answer][]) =>
  writeFileSync(join(bin, 'answers.json'), JSON.stringify([...more, ...WELL]));
const io = (): Io => ({
  stdout: (text) => {
    out += text;
  },
  stderr: (text) => {
    err += text;
  },
  readStdin: async () => stdin,
  env,
  home,
  cwd: home,
  client: () => Promise.reject(new Error('the server command calls no API')),
});
/** Runs `server up` as index.ts does, and answers its exit code. */
const run = (...args: string[]) => {
  out = '';
  err = '';
  const command = { ...server, run: (all: string[], to: Io) => up(all.slice(1), to, around) };
  return main(['server', 'up', ...args], io(), [command]);
};
const other = (...args: string[]) => {
  out = '';
  err = '';
  return main(['server', ...args], io(), [server]);
};
const ME = ['--email', 'Boss@acme.test', '--team', 'Acme Inc'];
const dir = () => join(home, '.onebrain-server');
const file = (name: string) => readFileSync(join(dir(), name), 'utf8');
const settings = () => JSON.parse(file('settings.json'));
const contents = () =>
  Object.fromEntries(
    readdirSync(dir())
      .filter((name) => name !== 'backups')
      .map((name) => [name, file(name)]),
  );
type Call = { args: string[]; env: string[] };
/** Every call since the last look, without the part that names the server's files. */
function calls(): string[] {
  const path = join(bin, 'calls.jsonl');
  if (!existsSync(path)) return [];
  const made = readFileSync(path, 'utf8').trim().split('\n');
  rmSync(path);
  return made.map((line) => {
    const { args, env: seen } = JSON.parse(line) as Call;
    expect(seen).toEqual([]);
    const text = args.join(' ');
    if (!text.startsWith('compose --project')) return text;
    const files = `compose --project-directory ${dir()} --file ${join(dir(), 'compose.yml')} `;
    expect(text.startsWith(files), text).toBe(true);
    return text.slice(files.length);
  });
}
const SCRIPT = 'run --rm --no-deps --no-TTY --workdir /app/packages';

// The fake is a script that starts by its first line, and the command itself refuses Windows.
describe.skipIf(process.platform === 'win32')('onebrain server up', () => {
  it('makes a server without a terminal: every step in its order, and the links last', async () => {
    env.ONEBRAIN_KEK = 'another key';
    env.COMPOSE_PROJECT_NAME = 'another-project';
    expect(await run(...ME), err).toBe(0);
    const made = calls();
    expect(made.map((call) => call.replace(/ -e fetch.*/, ' -e ...'))).toEqual([
      'compose version --short',
      'info --format {{.MemTotal}} {{.DockerRootDir}}',
      'pull --quiet --policy missing',
      'up --detach --wait postgres',
      'run --rm --no-deps --no-TTY migrate',
      `${SCRIPT} migrate node domain/src/bootstrap.ts --org=Acme Inc --owner-email=boss@acme.test --workspace=acme-inc --json`,
      `${SCRIPT} api node domain/src/loop-setup.ts --workspace=acme-inc --principal=admin-id`,
      'up --detach --no-deps --remove-orphans --force-recreate api worker',
      'up --detach --no-deps --remove-orphans backup',
      'exec --no-TTY api node -e ...',
      expect.stringMatching(
        /^exec --no-TTY --user postgres postgres sh -euc [\s\S]*recovery\.json/,
      ),
      'exec --no-TTY worker node -e ...',
      `${SCRIPT} migrate node domain/src/invite-link.ts --workspace=acme-inc --email=boss@acme.test --kind=connect`,
      `${SCRIPT} migrate node domain/src/invite-link.ts --workspace=acme-inc --email=boss@acme.test --kind=page`,
    ]);
    // The defaults: this machine alone, a folder for backups that is there, no model.
    expect(settings()).toMatchObject({
      version: JSON.parse(
        readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
      ).version,
      domain: null,
      backup: { kind: 'folder', path: join(dir(), 'backups') },
      model: null,
      ready: true,
    });
    expect(statSync(join(dir(), 'backups')).isDirectory()).toBe(true);
    expect(out).toContain(
      'Only what agents save themselves is kept. Add a model key to learn from sessions.\n',
    );
    expect(out).toContain('At most $5 a month (1 a person, at least 5), once learning is on.');
    expect(out).toContain('A team needs a domain');
    const last = out.trimEnd().split('\n').slice(-5);
    expect(last[1]).toBe(`  npx @useonebrain/cli connect '${CONNECT}'`);
    expect(last[3]).toBe(`  ${PAGE}`);
    expect(last[4]).toMatch(/^Invite the others there/);
  });

  it('shows the recovery key once, before the folder is written, and keeps it nowhere', async () => {
    const asked: string[] = [];
    const replies = ['', 'no', 'yes'];
    around.ask = async (question) => {
      asked.push(question);
      if (!/safe place/.test(question)) return '';
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
      return replies.shift() ?? 'yes';
    };
    expect(await run(...ME), err).toBe(0);
    expect(asked.filter((question) => /safe place/.test(question))).toHaveLength(3);
    const key = PRIVATE_KEY.exec(out)?.[0] as string;
    expect(out).toMatch(/not stored on this server/);
    // The key and the backups are enough (server-restore.test.ts): no other file is to be kept.
    expect(out).toContain('npx @useonebrain/cli server restore builds the server again');
    expect(out).not.toContain('secrets.json');
    for (const [name, content] of Object.entries(contents())) {
      expect(content.includes(key.split('\n')[1] as string), name).toBe(false);
    }
    expect(await run()).toBe(0);
    expect(out).not.toMatch(PRIVATE_KEY);
  });

  it('writes nothing when the person stops at the recovery key', async () => {
    around.ask = async (question) => {
      if (/safe place/.test(question)) throw new Error('stopped');
      return '';
    };
    await expect(run(...ME)).rejects.toThrow('stopped');
    expect(contents()).toEqual({});
  });

  it('writes the recovery key to a new file for its owner alone, when told to', async () => {
    const path = join(home, 'recovery.pem');
    expect(await run(...ME, '--recovery-key-file', 'recovery.pem'), err).toBe(0);
    expect(readFileSync(path, 'utf8')).toMatch(PRIVATE_KEY);
    expect((statSync(path).mode & 0o777).toString(8)).toBe('600');
    expect(out).not.toMatch(PRIVATE_KEY);
    // The same command again is no error, and changes no key.
    const key = readFileSync(path, 'utf8');
    expect(await run(...ME, '--recovery-key-file', 'recovery.pem'), err).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(key);
    // A first run never writes over a file.
    rmSync(dir(), { recursive: true });
    expect(await run(...ME, '--recovery-key-file', 'recovery.pem')).toBe(2);
    expect(readFileSync(path, 'utf8')).toBe(key);
    expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
  });

  it('asks a person at a terminal only for what no flag says', async () => {
    const asked: string[] = [];
    around.ask = async (question, options) => {
      asked.push(`${question}${options?.secret ? ' [hidden]' : ''}`);
      if (/domain/.test(question)) return 'brain.acme.test';
      if (/A model/.test(question)) return 'anthropic';
      if (/key for it/.test(question)) return 'sk-typed';
      return /safe place/.test(question) ? 'yes' : '';
    };
    expect(await run(...ME), err).toBe(0);
    expect(asked.map((question) => question.split(/[ ,:]/).slice(0, 3).join(' '))).toEqual([
      'The domain that',
      'Where backups go',
      'A model to',
      'The key for',
      'Do you have',
    ]);
    expect(asked[3]).toContain('[hidden]');
    expect(settings()).toMatchObject({
      domain: 'brain.acme.test',
      model: { defaultName: 'anthropic' },
    });
    expect(file('model.env')).toBe("ANTHROPIC_API_KEY='sk-typed'\n");
    // The second run knows it all.
    asked.length = 0;
    expect(await run()).toBe(0);
    expect(asked).toEqual([]);
  });

  it('needs the email and the team without a terminal, and starts nothing before', async () => {
    expect(await run('--email', 'boss@acme.test')).toBe(2);
    expect(err).toContain('Give --team.');
    expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    expect(calls().some((call) => /^(up|pull|run)/.test(call))).toBe(false);
  });

  it('switches learning on with a cap, and no key is on a command line or in the output', async () => {
    writeFileSync(join(home, 'key.txt'), 'sk-from-a-file\n');
    const model = ['--model', 'openai', '--model-key', 'key.txt', '--cap', '7.5'];
    expect(await run(...ME, ...model, '--domain', 'brain.acme.test'), err).toBe(0);
    const made = calls();
    expect(made).toContain(
      `${SCRIPT} api node domain/src/loop-setup.ts --workspace=acme-inc --principal=admin-id --cap-cents=750 --on`,
    );
    expect(made).toContain('up --detach --no-deps --remove-orphans backup caddy');
    expect(file('model.env')).toBe("OPENAI_API_KEY='sk-from-a-file'\n");
    expect(file('server.env')).toContain("MODEL_ALLOW_OPENAI_ANTHROPIC='true'");
    const secrets = JSON.parse(file('secrets.json'));
    const values = [secrets.kek, secrets.postgresPassword, secrets.backupPassphrase];
    for (const value of [...values, ...Object.values(secrets.rolePasswords), 'sk-from-a-file']) {
      expect(`${made.join('\n')}${out}${err}${file('settings.json')}`).not.toContain(value);
    }
    expect(out).not.toContain('Only what agents save themselves');
    // Without --cap the server works it out: a dollar a person, at least five.
    rmSync(dir(), { recursive: true });
    stdin = 'sk-from-stdin\n';
    expect(await run(...ME, '--model', 'melious', '--model-key', '-'), err).toBe(0);
    expect(calls().find((call) => call.includes('loop-setup'))).toMatch(
      /--principal=admin-id --on$/,
    );
    expect(out).toContain('at most $5 a month');
    expect(file('model.env')).toBe("MELIOUS_API_KEY='sk-from-stdin'\n");
    // DEV-32620: it checks the access rules with the models measured for that, now and after a run
    // that names no model.
    const rules = () => {
      const env = parseEnv(file('server.env'));
      const list = JSON.parse(env.MODEL_ENDPOINTS ?? '[]') as {
        name: string;
        timeoutMs?: number;
      }[];
      const checks = env.MODEL_ACCESS_RULES?.split(',').map((name) =>
        list.find((entry) => entry.name === name),
      );
      return { checks, others: env.MODEL_DEFAULT };
    };
    const checks = ['melious-rules', 'melious-rules-2'].map((name) => ({
      name,
      timeoutMs: 240_000,
    }));
    const measured = { checks, others: 'melious' };
    expect(rules()).toMatchObject(measured);
    expect(await run(), err).toBe(0);
    expect(rules()).toMatchObject(measured);
    // Of another provider none was measured: the check goes to the model that learns.
    expect(await run(...model), err).toBe(0);
    expect(rules()).toEqual({ checks: undefined, others: 'openai' });
  });

  it('refuses a key typed as a flag, and does not repeat it', async () => {
    for (const flags of [
      ['--model', 'openai', '--model-key', 'sk-typed'],
      ['--backup', 's3://b', '--s3-region', 'x', '--s3-key-id', 'id', '--s3-secret', 'sk-typed'],
    ]) {
      expect(await run(...ME, ...flags)).toBe(2);
      expect(err).toMatch(/can be read by others/);
      expect(err + out).not.toContain('sk-typed');
    }
  });

  it('takes another model by URL only with its price, which the cap counts by', async () => {
    stdin = 'k';
    const own = ['--model', 'https://models.acme.test/v1', '--model-name', 'x', '--model-key', '-'];
    expect(await run(...ME, ...own)).toBe(2);
    expect(err).toContain('--model-price');
    expect(await run(...ME, ...own, '--model-price', '0.10/0.40'), err).toBe(0);
    expect(JSON.parse(settings().model.endpoints)[0].prices).toEqual({
      input: 0.1,
      cachedInput: 0.1,
      output: 0.4,
    });
  });

  it('takes the bucket from AWS_* once, and later only from flags', async () => {
    Object.assign(env, {
      AWS_ACCESS_KEY_ID: 'AKIAFIRST',
      AWS_SECRET_ACCESS_KEY: 'first-secret',
      AWS_REGION: 'eu-central-1',
    });
    expect(await run(...ME, '--backup', 's3://acme-backups'), err).toBe(0);
    expect(settings().backup).toEqual({
      kind: 's3',
      endpoint: 's3.eu-central-1.amazonaws.com',
      bucket: 'acme-backups',
      region: 'eu-central-1',
      pathStyle: false,
    });
    const first = file('s3.env');
    expect(first).toContain('first-secret');
    // The recovery bundle goes there too, sealed.
    const [bundle] = put;
    expect(bundle?.url).toBe(
      'https://acme-backups.s3.eu-central-1.amazonaws.com/onebrain/onebrain-recovery.json',
    );
    expect(bundle?.body).not.toMatch(/first-secret|acme/);
    // This shell now works on something else: the server's backup is not its business.
    Object.assign(env, { AWS_SECRET_ACCESS_KEY: 'other-secret', AWS_REGION: 'us-east-1' });
    expect(await run('--cap', '9'), err).toBe(0);
    expect(file('s3.env')).toBe(first);
    expect(settings().backup.region).toBe('eu-central-1');
    writeFileSync(join(home, 'new.txt'), 'new-secret');
    expect(await run('--s3-secret', 'new.txt'), err).toBe(0);
    expect(file('s3.env')).toBe(first.replace('first-secret', 'new-secret'));
    expect(put).toHaveLength(3); // again after every run, as any may change a setting
    // Keys that end by themselves would end the backups too.
    env.AWS_SESSION_TOKEN = 'token';
    expect(await run('--backup', 's3://another')).toBe(2);
    expect(err).toContain('temporary');
  });

  it('changes only what a flag says on a second run, and keeps every secret', async () => {
    stdin = 'sk-one';
    expect(await run(...ME, '--model', 'openai', '--model-key', '-'), err).toBe(0);
    const before = contents();
    calls();
    expect(await run(), err).toBe(0);
    expect(contents()).toEqual(before);
    const again = calls();
    expect(again).toContain('run --rm --no-deps --no-TTY migrate');
    expect(again).toContain('up --detach --no-deps --remove-orphans --force-recreate api worker');
    // The team is made, and an admin may have switched learning off since.
    expect(again.join('\n')).not.toMatch(/bootstrap|--on\b|invite-link/);
    expect(out).toContain('npx @useonebrain/cli server link');

    expect(await run('--domain', 'brain.acme.test', '--cap', '20'), err).toBe(0);
    const { 'compose.yml': _, 'server.env': __, 'settings.json': ___, ...kept } = contents();
    for (const [name, content] of Object.entries(kept)) {
      if (name !== 'Caddyfile') expect(content, name).toBe(before[name]);
    }
    expect(file('server.env')).toContain("PUBLIC_URL='https://brain.acme.test'");
    expect(calls().find((call) => call.includes('loop-setup'))).toMatch(/--cap-cents=2000$/);
    // A new key has a flag that says so.
    stdin = 'sk-two';
    expect(await run('--model-key', '-'), err).toBe(0);
    expect(file('model.env')).toBe("OPENAI_API_KEY='sk-two'\n");
    // The first admin is who they are.
    expect(await run('--email', 'other@acme.test')).toBe(2);
    expect(settings().email).toBe('boss@acme.test');
  });

  it('puts the old version back when the migration of an update fails', async () => {
    stdin = 'sk-one';
    expect(await run(...ME, '--version', '1.0.0', '--model', 'openai', '--model-key', '-')).toBe(0);
    const before = contents();
    calls();
    answers([
      'migrate$',
      { code: 1, err: ' Container onebrain-migrate-run-1  Created \nthe migration did not run' },
    ]);
    stdin = 'sk-two';
    expect(await run('--version', '1.1.0', '--model-key', '-')).toBe(1);
    expect(err).toContain('this step failed: Preparing the database\nthe migration did not run');
    expect(err).toContain('Version 1.0.0 is back');
    expect(contents()).toEqual(before);
    const made = calls();
    expect(made.at(-1)).toBe('up --detach --no-deps postgres api worker backup');
    expect(made.join('\n')).not.toContain('--force-recreate');
    answers();
    expect(await run('--version', '1.1.0'), err).toBe(0);
    expect(file('compose.yml')).toContain('onebrain-server:1.1.0');
    expect(settings().version).toBe('1.1.0');
  });

  it('goes back past an update that was cut off, to the version that last ran', async () => {
    expect(await run(...ME, '--version', '1.0.0'), err).toBe(0);
    const before = contents();
    calls();
    answers(['pull', { hangs: true }]);
    // As in a terminal: Ctrl-C reaches the command and the docker it waits for.
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const cut = spawn(process.execPath, [entry, 'server', 'up', '--version', '1.1.0'], {
      env,
      detached: true,
      stdio: 'ignore',
    });
    const ended = new Promise((done) => cut.once('exit', done));
    await vi.waitFor(
      () => expect(readFileSync(join(bin, 'calls.jsonl'), 'utf8')).toContain('"pull"'),
      { timeout: 30_000 },
    );
    // While it runs, no other run may take its files for ones that were left behind.
    expect(await run('--version', '1.2.0')).toBe(1);
    expect(err).toContain(`Another run is changing this server (process ${cut.pid})`);
    expect(settings().version).toBe('1.1.0');
    process.kill(-(cut.pid as number), 'SIGINT');
    await ended;
    calls();
    answers(['migrate$', { code: 1, err: 'the migration did not run' }]);
    expect(await run()).toBe(1);
    expect(err).toContain('Version 1.0.0 is back');
    expect(contents()).toEqual(before);
    // Once a migration passed, its files are the ones to go back to.
    answers();
    expect(await run('--version', '1.1.0'), err).toBe(0);
    answers(['pull', { code: 1, err: 'no route' }]);
    expect(await run('--version', '1.2.0')).toBe(1);
    expect(err).toContain('Version 1.1.0 is back');
  });

  it("leaves a person's own files in the folder alone when an update fails", async () => {
    expect(await run(...ME, '--version', '1.0.0'), err).toBe(0);
    const photo = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256));
    const own = join(dir(), 'photo.bin');
    writeFileSync(own, photo);
    chmodSync(own, 0o640);
    answers(['migrate$', { code: 1, err: 'the migration did not run' }]);
    // The update brings a Caddyfile, which the old version has none of.
    expect(await run('--version', '1.1.0', '--domain', 'brain.acme.test')).toBe(1);
    expect(err).toContain('Version 1.0.0 is back');
    expect(readFileSync(own).equals(photo)).toBe(true);
    expect((statSync(own).mode & 0o777).toString(8)).toBe('640');
    expect(existsSync(join(dir(), 'Caddyfile'))).toBe(false);
  });

  it('works the cap out again from the number of people, until a person chooses one', async () => {
    stdin = 'sk-one';
    expect(await run(...ME, '--model', 'openai', '--model-key', '-'), err).toBe(0);
    const setup = () => calls().filter((call) => call.includes('loop-setup'));
    setup();
    // Nine people by now. Whether learning is on stays as an admin has it.
    answers(['loop-setup', cap(true, 900)]);
    expect(await run(), err).toBe(0);
    expect(setup()).toEqual([expect.stringMatching(/--principal=admin-id --worked-out=500$/)]);
    expect(out).toContain('at most $9 a month on the model (1 a person, at least 5)');
    expect(settings().cap).toEqual({ cents: 900, chosen: false });
    // An admin set another on their page: the server says so, and no later run asks again.
    answers(['loop-setup', cap(true, 1200, true)]);
    expect(await run(), err).toBe(0);
    expect(setup()).toEqual([expect.stringMatching(/--worked-out=900$/)]);
    expect(out).toContain('at most $12 a month on the model. --cap changes that.');
    expect(await run(), err).toBe(0);
    expect(setup()).toEqual([]);
    // Switched on with another model, it is still theirs.
    stdin = 'sk-two';
    expect(await run('--model', 'melious', '--model-key', '-'), err).toBe(0);
    expect(setup()).toEqual([expect.stringMatching(/--principal=admin-id --on$/)]);
  });

  it('asks who the admin is today only when the cap is refused for that', async () => {
    const ANA = '11111111-2222-4333-8444-555555555555';
    // A team with two admins: the one who has been on it longest is not the one this server saved.
    const today: [string, Answer] = [
      'orchestration-setup\\.ts.*--admin',
      { out: `${JSON.stringify({ admin: ANA, email: 'ana@acme.test' })}\n` },
    ];
    const says = 'The first admin of this server is no admin of the team any more';
    const scripts = () =>
      calls().flatMap((call) => call.match(/(loop|orchestration)-setup\.ts.*/)?.[0] ?? []);
    const asIs = /^loop-setup\.ts --workspace=acme-inc --principal=admin-id /;
    stdin = 'made-up';
    expect(await run(...ME, '--model', 'openai', '--model-key', '-'), err).toBe(0);
    // A failure of another kind is told as it is: nobody is asked, and the saved admin stays.
    for (const said of ['no connection', 'Only a workspace admin can do this']) {
      answers(['loop-setup', { code: 1, err: `${said}\n` }], today);
      calls();
      expect(await run()).toBe(1);
      expect(err).toContain(`this step failed: Setting the monthly cap\n${said}\n`);
      expect(scripts()).toEqual([expect.stringMatching(asIs)]);
      expect(out).not.toContain(says);
      expect(settings().admin).toBe('admin-id');
    }
    // The script's own exit code for a person who is no admin of the team: then, and only then.
    const refused = {
      code: 3,
      err: 'The person this was asked as is no admin of the team any more.\n',
    };
    answers(['loop-setup\\.ts.*--principal=admin-id', refused], today);
    expect(await run(), err).toBe(0);
    expect(scripts()).toEqual([
      expect.stringMatching(asIs),
      'orchestration-setup.ts --workspace=acme-inc --admin',
      expect.stringMatching(
        new RegExp(`^loop-setup\\.ts --workspace=acme-inc --principal=${ANA} `),
      ),
    ]);
    expect(out.split(says)).toHaveLength(2);
    expect(settings().admin).toBe(ANA);
  });

  it('gives a team whose name is a word of the server an address it takes', async () => {
    expect(await run('--email', 'boss@acme.test', '--team', 'Admin'), err).toBe(0);
    expect(calls().join('\n')).toContain(
      '--org=Admin --owner-email=boss@acme.test --workspace=admin-team ',
    );
  });

  it('says which folder it could not write to, and shows no key before it has one', async () => {
    writeFileSync(join(home, 'file'), '');
    for (const [flag, step] of [
      ['--backup', 'Making the backup folder'],
      ['--recovery-key-file', 'Writing the recovery key to'],
    ] as const) {
      expect(await run(...ME, flag, join(home, 'file', 'x'))).toBe(1);
      expect(err).toContain(`this step failed: ${step} ${join(home, 'file', 'x')}\nENOTDIR`);
      expect(err).toContain('run the same command again');
      expect(out).not.toMatch(PRIVATE_KEY);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    }
  });

  it('runs on 4 GB when a hosted model embeds, with its key in a file for the worker alone', async () => {
    answers(['^info', { out: `${Math.round(3.8 * GB)} /var/lib/docker\n` }]);
    around.freeMemory = () => 3 * GB;
    writeFileSync(join(home, 'key.txt'), 'sk-embeds\n');
    const hosted = ['--embeddings', 'openai', '--embeddings-key', 'key.txt'];
    expect(await run(...ME, ...hosted), err).toBe(0);
    expect(out).toContain('Waiting for the embedding model at https://api.openai.com/v1');
    expect(file('embeddings.env')).toBe("EMBEDDINGS_REMOTE_KEY='sk-embeds'\n");
    expect(file('server.env')).toContain("EMBEDDINGS='remote'");
    expect(`${calls().join('\n')}${out}${err}${file('settings.json')}`).not.toContain('sk-embeds');
    // It stays so without the flags, and another endpoint never gets this one's key.
    expect(await run(), err).toBe(0);
    expect(file('embeddings.env')).toContain('sk-embeds');
    expect(await run('--embeddings', 'melious')).toBe(2);
    expect(err).toContain('Give --embeddings-key');
    const own = ['--embeddings', 'https://models.acme.test/v1', '--embeddings-key', 'key.txt'];
    expect(await run(...own)).toBe(2);
    expect(err).toContain('Give --embeddings-model');
    expect(await run('--embeddings', 'local')).toBe(1);
    expect(err).toContain('needs a machine with 6 GB of memory, and Docker has 3.8 GB');
    answers();
    expect(await run('--embeddings', 'local'), err).toBe(0);
    expect(file('server.env')).toContain("EMBEDDINGS='local'");
    expect(await run('--embeddings-key', 'key.txt')).toBe(2);
  });

  it('says which step failed, shows the log, leaves all as it is, and goes on next time', async () => {
    const failures: [string, Answer, RegExp, string][] = [
      ['^compose .* up .*postgres', { code: 1, err: 'unhealthy' }, /Starting Postgres/, 'postgres'],
      ['up .*api worker', { code: 1, err: 'no start' }, /Starting One Brain/, 'api worker'],
      ['exec .*api', { code: 1 }, /Waiting for the API/, 'api'],
      ['exec .*worker', { code: 1 }, /embedding model/, 'worker'],
    ];
    let secrets: string | null = null;
    for (const [pattern, answer, step, service] of failures) {
      answers([pattern, answer], ['logs', { out: `the log of ${service}\n` }]);
      expect(await run(...ME)).toBe(1);
      expect(err).toMatch(step);
      expect(err).toContain(`the log of ${service}`);
      expect(err).toContain('run the same command again');
      const made = calls();
      expect(made.at(-1)).toMatch(new RegExp(`^logs --no-color --tail 20 .*${service}$`));
      expect(made.join('\n')).not.toMatch(/\b(down|rm|volume rm|stop)\b(?! --no-deps)/);
      expect(out).not.toContain(PAGE);
      secrets ??= file('secrets.json');
      expect(file('secrets.json')).toBe(secrets);
    }
    answers();
    expect(await run(), err).toBe(0);
    // The team was made by the second of them, and is not made again. The links were never shown.
    expect(calls().join('\n')).not.toContain('bootstrap');
    expect(out).toContain(PAGE);
  });

  it('gives up early on a service that keeps ending, and says when memory ended it', async () => {
    answers(
      ['exec .*worker', { code: 1 }],
      ['ps --all --quiet worker', { out: 'c0ffee\n' }],
      ['^inspect', { out: '3 true\n' }],
    );
    expect(await run(...ME)).toBe(1);
    expect(err).toContain('The worker service keeps ending: it needs more memory');
  });

  it('says what is wrong with the version or the network when a pull fails, and never asks for a sign-in', async () => {
    answers(['pull', { code: 1, err: 'error from registry: denied' }]);
    expect(await run(...ME, '--version', '9.9.9')).toBe(1);
    expect(err).toContain('error from registry: denied');
    expect(err).toContain('GitHub refused the images of version 9.9.9, which need no sign-in');
    expect(err).toContain('docker logout ghcr.io');
    expect(err).not.toMatch(/docker login|private|read:packages/);
    answers(['pull', { code: 1, err: 'manifest unknown' }]);
    expect(await run(...ME, '--version', '9.9.9')).toBe(1);
    expect(err).toContain('no images of version 9.9.9');
    answers(['pull', { code: 1, err: 'dial tcp: lookup ghcr.io: no such host' }]);
    expect(await run(...ME)).toBe(1);
    expect(err).toContain('lookup ghcr.io: no such host');
    expect(err).toMatch(/has to reach ghcr\.io .*check its network, its DNS and any proxy/);
    // Images from another registry are not GitHub's to refuse.
    answers(['pull', { code: 1, err: 'pull access denied for one/brain' }]);
    const own = ['--server-image', 'one/brain:1', '--postgres-image', 'one/postgres:1'];
    expect(await run(...ME, ...own)).toBe(1);
    expect(err).toContain('pull access denied for one/brain');
    expect(err).not.toContain('ghcr.io');
  });

  it('keeps the images of a server from before 0.4.0, and asks for the sign-in those need', async () => {
    expect(await run(...ME, '--version', '0.3.5'), err).toBe(0);
    // A later command keeps the version, and with it the names that exist for it.
    expect(await run('--email', 'boss@acme.test'), err).toBe(0);
    expect(settings().version).toBe('0.3.5');
    expect(file('compose.yml')).toContain('image: ghcr.io/ken-technology/onebrain:0.3.5\n');
    expect(file('compose.yml')).toContain(
      'image: ghcr.io/ken-technology/onebrain-postgres:0.3.5\n',
    );
    expect(file('compose.yml')).not.toContain('ken-technology/onebrain-server');
    answers(['pull', { code: 1, err: 'error from registry: denied' }]);
    expect(await run()).toBe(1);
    expect(err).toMatch(
      /The images of version 0\.3\.5 are private.*From 0\.4\.0 on they are public/,
    );
    expect(err).toContain('docker login ghcr.io');
    expect(err).not.toContain('docker logout');
    answers();
    expect(await run('--version', '0.4.0'), err).toBe(0);
    expect(file('compose.yml')).toContain('image: ghcr.io/ken-technology/onebrain-server:0.4.0\n');
    expect(file('compose.yml')).not.toMatch(/ken-technology\/onebrain(-postgres)?:/);
  });

  it('names what is wrong with a domain that does not lead here', async () => {
    around.answers = async () => false;
    expect(await run(...ME, '--domain', 'brain.acme.test')).toBe(1);
    expect(err).toMatch(/DNS record of brain\.acme\.test.*ports 80 and 443/);
    expect(calls().at(-1)).toBe('logs --no-color --tail 20 caddy');
  });

  it('checks the machine first: Docker, Compose, memory, disk and a server made before', async () => {
    const refused = async (says: RegExp) => {
      expect(await run(...ME)).toBe(1);
      expect(err).toMatch(says);
      expect(existsSync(dir())).toBe(false);
    };
    // `pull --policy` came with 2.22: an older one would stop after the recovery key was shown.
    for (const old of ['1.29.2', '2.0.1', '2.21.0', 'v2.21.0-desktop.1']) {
      answers(['^compose version', { out: `${old}\n` }]);
      await refused(/needs Docker Compose 2\.22 or newer/);
      expect(err).toContain(`this machine has ${old}:`);
      expect(out).not.toMatch(PRIVATE_KEY);
    }
    answers(['^compose version', { code: 1, err: 'unknown command' }]);
    await refused(/2\.22 or newer, and this machine has none/);
    answers(['^info', { code: 1, err: 'permission denied' }]);
    await refused(/Docker does not answer[\s\S]*permission denied/);
    answers(['^info', { out: `${2 * GB} /var/lib/docker` }]);
    await refused(/needs a machine with 6 GB of memory, and Docker has 2\.0 GB\. Use a larger one/);
    expect(err).toMatch(
      /Or have a hosted model do the embedding: --embeddings openai .* 0\.6 GB .* 4 GB is enough/,
    );
    answers();
    const volumes = join(bin, 'volumes');
    mkdirSync(volumes, { recursive: true });
    writeFileSync(join(volumes, 'onebrain_pgdata.label'), '\n');
    await refused(/holds the data of a One Brain server already/);
    rmSync(volumes, { recursive: true });
    around.freeMemory = () => GB;
    await refused(/Only 1\.0 GB of memory is free/);
    around.freeMemory = () => 5 * GB;
    around.freeDisk = () => GB;
    await refused(/Only 1\.0 GB is free on the disk of \/var\/lib\/docker/);
    env.PATH = join(home, 'nothing');
    await refused(/Docker is not on this machine/);
    around.platform = 'win32';
    await refused(/inside WSL/);
  });

  it('never writes over the recovery bundle of another server', async () => {
    const others = join(home, 'others');
    mkdirSync(others);
    const bundle = '{ "server": "0123456789abcdef", "data": "sealed" }';
    writeFileSync(join(others, 'onebrain-recovery.json'), bundle);
    expect(await run(...ME, '--backup', others)).toBe(1);
    expect(err).toMatch(/backups of another One Brain server.*server restore/);
    expect(out).not.toMatch(PRIVATE_KEY);
    expect(existsSync(dir())).toBe(false);
    // In a folder this user may not look into, the script that writes finds it.
    answers(['recovery\\.json', { code: 9 }]);
    expect(await run(...ME)).toBe(1);
    expect(err).toContain('backups of another One Brain server');
    // And in a bucket.
    answers();
    put.push({ url: '', body: bundle });
    const keys = ['--s3-region', 'eu', '--s3-key-id', 'id', '--s3-secret', '-'];
    stdin = 's3-secret';
    expect(await run('--backup', 's3://others', ...keys)).toBe(1);
    expect(err).toContain('backups of another One Brain server in s3://others');
    expect(put).toHaveLength(1);
  });

  it('takes Compose 2.22 and later, and does not count the free memory of a Mac', async () => {
    around.platform = 'darwin';
    around.freeMemory = () => 0.1 * GB;
    for (const version of ['v2.22.0', '2.40.3-desktop.1', '5.8.0']) {
      answers(['^compose version', { out: `${version}\n` }]);
      expect(await run(...ME), `${version} ${err}`).toBe(0);
      rmSync(dir(), { recursive: true });
    }
  });

  it('never makes a backup folder again whose disk is gone', async () => {
    const disk = join(home, 'disk');
    expect(await run(...ME, '--backup', disk), err).toBe(0);
    rmSync(disk, { recursive: true });
    expect(await run()).toBe(1);
    expect(err).toContain('Is its disk mounted?');
    expect(existsSync(disk)).toBe(false);
  });

  it('link prints a new page link alone, down keeps the data, and status shows each service', async () => {
    expect(await other('link')).toBe(1);
    expect(err).toContain('There is no One Brain server in');
    await run(...ME);
    calls();
    const running = 'ps --quiet --status running postgres';
    expect(await other('link')).toBe(1);
    expect(err).toContain('not running. Start it: npx @useonebrain/cli server up');
    expect(calls()).toEqual([running]);
    answers([running, { out: 'an-id\n' }]);
    expect(await other('link', '--email', 'second@acme.test')).toBe(0);
    expect(out).toBe(`${PAGE}\n`);
    expect(calls()).toEqual([
      running,
      `${SCRIPT} migrate node domain/src/invite-link.ts --workspace=acme-inc --email=second@acme.test --kind=page`,
    ]);
    // The people screen gives this command to a shell with any address in it: none is run or cut.
    for (const email of ['o`id`b@acme.test', 'r&d@acme.test', "o'neil$HOME@acme.test"]) {
      expect(await other('link', '--email', email), err).toBe(0);
      expect(calls().at(-1)).toMatch(/ --kind=page$/);
      expect(calls()).toEqual([]);
      expect(err).toBe(`It opens the admin page for ${email}, once, within 15 minutes.\n`);
    }
    // Without an email the server picks its one admin, or says which there are.
    expect(await other('link')).toBe(0);
    expect(calls().at(-1)).toBe(
      `${SCRIPT} migrate node domain/src/invite-link.ts --workspace=acme-inc --kind=page`,
    );
    const several = 'There are several admins. Name one with --email: a@acme.test, b@acme.test';
    answers([running, { out: 'an-id\n' }], ['--kind=page', { code: 1, err: `${several}\n` }]);
    expect(await other('link')).toBe(1);
    expect(err).toContain(several);
    calls();
    expect(await other('down')).toBe(0);
    expect(calls()).toEqual(['down']);

    const service = (name: string, more = {}) => ({
      Service: name,
      State: 'running',
      Status: 'Up 2 hours',
      ...more,
    });
    const all = ['postgres', 'api', 'worker', 'backup'].map((name) => service(name));
    const status = (text: string, backup: object) =>
      answers(
        ['ps --all --format json', { out: text }],
        ['backup\\.json', { out: JSON.stringify(backup) }],
      );
    const lines = all.map((one) => JSON.stringify(one)).join('\n');
    status(lines, { failing: null, lastFullAt: '2026-12-25T02:00:00Z' });
    expect(await other('status')).toBe(0);
    expect(out).toMatch(/postgres {2}Up 2 hours\n {2}api {7}Up 2 hours/);
    expect(out).toContain('The last full backup: 2026-12-25T02:00:00Z');
    // A backup that fails, and a list from an older Compose with a service that is not there.
    status(lines, { failing: 'check_failed', since: '2026-12-25T02:00:00Z' });
    expect(await other('status')).toBe(1);
    expect(out).toContain('failing since 2026-12-25T02:00:00Z: check_failed');
    // The index search walks: a line only while something is missing for it.
    expect(out).not.toContain('search index');
    const lacks = 'The search index needs 5.3 GB of free disk for 40,000 vectors.';
    status(lines, { failing: null, searchIndex: lacks });
    expect(await other('status')).toBe(1);
    expect(out).toContain(`${lacks}\n`);
    expect(out).toContain('The server then builds it within a day, or at once with: docker exec');
    // What to do about its memory depends on the machine: here Docker has 8 GB, and later 2 more.
    const short =
      'The search index needs 0.7 GB of memory for 400,000 vectors, and a build may take 0.3 GB here.';
    status(lines, { failing: null, searchIndex: short });
    expect(await other('status')).toBe(1);
    expect(out).toContain(
      `${short}\nPostgres has all that this machine can spare, 3.6 GB. Give the machine more memory (8 GB is enough up to 9 million memories), then run npx @useonebrain/cli server up: it gives Postgres its share, and the server builds the index.\n`,
    );
    answers(
      ['^info', { out: `${10 * GB} /var/lib/docker\n` }],
      ['ps --all --format json', { out: lines }],
      ['backup\\.json', { out: JSON.stringify({ failing: null, searchIndex: short }) }],
    );
    expect(await other('status')).toBe(1);
    expect(out).toContain(
      `${short}\nThis machine has room for it: npx @useonebrain/cli server up gives Postgres 5.0 GB in place of 3.6 GB, and the server then builds it.\n`,
    );
    // A person wrote the limit another way.
    writeFileSync(
      join(dir(), 'compose.yml'),
      file('compose.yml').replace(/(?<=^ {2}postgres:\n[\s\S]*?mem_limit: )\d+m$/m, '2g'),
    );
    expect(await other('status')).toBe(1);
    expect(out).toContain(
      `${short}\nThis machine has room for it: npx @useonebrain/cli server up gives Postgres 5.0 GB, and the server then builds it.\n`,
    );
    const failed =
      'The search index could not be built. The lines above this one in the log say why.';
    status(lines, { failing: null, searchIndex: failed });
    expect(await other('status')).toBe(1);
    expect(out).toContain(`${failed}\nIts log: docker logs onebrain-backup-1\n`);
    status(JSON.stringify(all.slice(1)), { failing: null });
    expect(await other('status')).toBe(1);
    expect(out).toContain('postgres  not there');
  });

  it('status writes out every sign of an answer that a terminal or a reader would not take as text', async () => {
    await run(...ME);
    // One of each kind, and how it is written out: what steers a terminal, what ends a line or a
    // paragraph, what turns the direction of reading, a blank of another kind, a sign of no width,
    // and one that has no meaning yet or only a private one.
    const ODD: [string, string][] = [
      ['\u001b', '\\u001b'],
      ['\u009b', '\\u009b'],
      ['\u007f', '\\u007f'],
      ['\r', '\\u000d'],
      ['\u2028', '\\u2028'],
      ['\u2029', '\\u2029'],
      ['\u202e', '\\u202e'],
      ['\u2066', '\\u2066'],
      ['\u00a0', '\\u00a0'],
      ['\u3000', '\\u3000'],
      ['\u200b', '\\u200b'],
      ['\ufeff', '\\ufeff'],
      ['\u{e0001}', '\\u{e0001}'],
      ['\u0378', '\\u0378'],
      ['\ue000', '\\ue000'],
    ];
    const LINES: [string, string][] = [
      ['\t', '\\u0009'],
      ['\n', '\\u000a'],
    ];
    const between = (all: [string, string][], at: 0 | 1) =>
      all.map((one) => `a${one[at]}b`).join(' ');
    /** A field with each of them in it, and what is shown of it: the plain space alone stays. */
    const odd = (word: string) => `${word} ${between([...ODD, ...LINES], 0)}`;
    const shown = (word: string) => `${word} ${between([...ODD, ...LINES], 1)}`;
    const names = ['postgres', 'api', 'worker', 'backup'];
    const services = names.map((Service, at) =>
      at % 2
        ? { Service, State: odd(Service) }
        : { Service, State: 'running', Status: odd(Service) },
    );
    const status = (backup: object) =>
      answers(
        ['ps --all --format json', { out: JSON.stringify(services) }],
        ['backup\\.json', { out: JSON.stringify(backup) }],
      );
    /** No sign of those groups but the spaces and line ends that this command wrote itself. */
    const RAW = /(?![ \n])[\p{C}\p{Z}]/u;
    status({ failing: odd('failed'), since: odd('then') });
    expect(await other('status')).toBe(1);
    for (const name of names) expect(out).toContain(`  ${name.padEnd(10)}${shown(name)}\n`);
    expect(out).toContain(`The backup is failing since ${shown('then')}: ${shown('failed')}. Its `);
    expect(out + err).not.toMatch(RAW);
    status({ failing: null, lastFullAt: odd('at'), searchIndex: odd('lacks') });
    expect(await other('status')).toBe(1);
    expect(out).toContain(`The last full backup: ${shown('at')}\n${shown('lacks')}\nIts log: `);
    expect(out + err).not.toMatch(RAW);
    // An answer that cannot be read: the same, but that its tabs and the ends of its lines stay.
    answers(
      ['ps --all --format json', { out: '[]' }],
      ['backup\\.json', { out: `no JSON\tat all\n${between(ODD, 0)}\n` }],
    );
    expect(await other('status')).toBe(1);
    expect(err).toBe(
      `error: The backup's word on how it goes is not one that this command can read:\nno JSON\tat all\n${between(ODD, 1)}\n`,
    );
  });

  it('link --connect prints the link for another machine, and how to use it', async () => {
    await run(...ME);
    const running = 'ps --quiet --status running postgres';
    answers([running, { out: 'an-id\n' }]);
    calls();
    expect(await other('link', '--connect'), err).toBe(0);
    expect(out).toBe(`${CONNECT}\n`);
    expect(err).toContain(`npx @useonebrain/cli connect '${CONNECT}'`);
    expect(err).toContain('for boss@acme.test, once, within 7 days');
    expect(calls()).toEqual([
      running,
      `${SCRIPT} migrate node domain/src/invite-link.ts --workspace=acme-inc --email=boss@acme.test --kind=connect`,
    ]);
    expect(await other('link', '--connect', '--email', 'second@acme.test'), err).toBe(0);
    expect(calls().at(-1)).toContain('--email=second@acme.test --kind=connect');
    expect(err).toContain('for second@acme.test, once');
    // Somebody who is no member: the server's own sentence, and no link.
    const says = 'No member of that workspace has this email';
    answers([running, { out: 'an-id\n' }], ['--kind=connect', { code: 1, err: `${says}\n` }]);
    expect(await other('link', '--connect', '--email', 'who@acme.test')).toBe(1);
    expect(out).toBe('');
    expect(err).toBe(`error: ${says}\n`);
    // The first admin may have left the team: whoever named nobody hears who was tried.
    expect(await other('link', '--connect')).toBe(1);
    expect(err).toContain(
      `${says}\nThe link was to be for boss@acme.test, the server's first admin.`,
    );
    // The flag is of this command alone.
    calls();
    for (const action of ['status', 'down']) {
      expect(await other(action, '--connect'), action).toBe(2);
      expect(err).toContain("Unknown option '--connect'");
    }
    expect(calls()).toEqual([]);
  });

  it('link --connect names the person tried only when the server knows no such member', async () => {
    await run(...ME);
    const running = 'ps --quiet --status running postgres';
    const refuse = (says: string) =>
      answers([running, { out: 'an-id\n' }], ['--kind=connect', { code: 1, err: `${says}\n` }]);
    for (const says of [
      'boom',
      'Error response from daemon: No such image: member:1',
      // The server's sentence for a workspace that is not there: no other member would get a link either.
      'That workspace is not on this server, or was deleted',
    ]) {
      refuse(says);
      expect(await other('link', '--connect'), says).toBe(1);
      expect(err).toBe(`error: ${says}\n`);
    }
    // The server's own sentence, which the hint goes by, also with a line of Compose around it.
    const none = 'No member of that workspace has this email';
    refuse(`a line of Compose\n${none}`);
    expect(await other('link', '--connect')).toBe(1);
    expect(err).toContain(`${none}\nThe link was to be for boss@acme.test, `);
  });

  it('link --connect refuses an empty email itself, and shows one without the spaces around it', async () => {
    await run(...ME);
    answers(['ps --quiet --status running postgres', { out: 'an-id\n' }]);
    calls();
    for (const email of ['', '  ']) {
      expect(await other('link', '--connect', '--email', email), `"${email}"`).toBe(2);
      expect(out).toBe('');
      expect(err).toMatch(/^error: --email is empty\. /);
    }
    expect(calls()).toEqual([]);
    expect(await other('link', '--connect', '--email', '  Second@ACME.test '), err).toBe(0);
    expect(err).toContain('connect, for Second@ACME.test, once, within 7 days');
  });

  const OFF = 'serve --https=443 --set-path=/ off';
  const to = (port: number) => `serve --bg --https=443 http://127.0.0.1:${port}`;
  const at = (port: number) => ({ 443: `http://127.0.0.1:${port}` });
  /** What this run told Tailscale to change. */
  const changes = () => tailscaleCalls(bin).filter((call) => call.startsWith('serve --'));
  const CADDY_STARTS = 'up --detach --no-deps --remove-orphans backup caddy';
  const CADDY_ANSWERS = `exec --no-TTY caddy wget -q -O /dev/null --header Host: ${BOX} http://127.0.0.1/healthz`;
  /** What `up` wrote down of what it told Tailscale, or null when nothing of the server is there. */
  const told = () =>
    existsSync(join(dir(), 'tailnet.json')) ? JSON.parse(file('tailnet.json')) : null;
  const note = (port: number) => ({ domain: BOX, port: 443, to: `http://127.0.0.1:${port}` });
  /** A server's files without that note: it goes when the address does. */
  const but = ({ 'tailnet.json': _, ...files }: Record<string, string>) => files;
  /** Every call of the two as it was made: what ends a restore names no folder, as `calls` asks. */
  const allCalls = () =>
    readFileSync(join(bin, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as Call).args.join(' '));
  /** `up` in a process of its own, killed while it waits for the images. */
  const killedAtPull = async (...args: string[]) => {
    answers(['pull', { hangs: true }]);
    calls();
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const cut = spawn(process.execPath, [entry, 'server', 'up', ...args], {
      env,
      detached: true,
      stdio: 'ignore',
    });
    const ended = new Promise((done) => cut.once('exit', done));
    await vi.waitFor(
      () => expect(readFileSync(join(bin, 'calls.jsonl'), 'utf8')).toContain('"pull"'),
      { timeout: 120_000, interval: 100 },
    );
    process.kill(-(cut.pid as number), 'SIGKILL');
    await ended;
    answers();
    calls();
  };
  const NO_PORT: Answer = { code: 1, err: 'no container found for service "caddy"' };
  const NO_MIGRATION: Answer = { code: 1, err: 'the migration did not run' };
  /** The settings of a run that was cut off are on disk, and `kept` is what ran before it. */
  const cutOff = (kept: Record<string, string>, written: Record<string, unknown>) => {
    writeFileSync(join(dir(), 'settings.json'), JSON.stringify({ ...settings(), ...written }));
    const files = { 'settings.json': { content: kept['settings.json'], secret: false } };
    writeFileSync(join(dir(), 'before-update.json'), JSON.stringify(files));
  };

  it('tells Tailscale last: only once Caddy has its port of this machine and answers there', async () => {
    // A server of this machine alone, whose API has port 8787 itself.
    expect(await run(...ME), err).toBe(0);
    calls();
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run('--domain', BOX), err).toBe(0);
    const made = calls();
    const where = (start: string) => made.findIndex((call) => call.startsWith(start));
    expect(made.filter((call) => call.startsWith('tailscale serve --'))).toEqual([
      `tailscale ${to(8787)}`,
    ]);
    for (const first of [
      'run --rm --no-deps --no-TTY migrate',
      'up --detach --no-deps --remove-orphans --force-recreate api worker',
      CADDY_STARTS,
      'port caddy 80',
      CADDY_ANSWERS,
    ]) {
      expect(where(first), first).toBeGreaterThan(-1);
      expect(where(first), first).toBeLessThan(where(`tailscale ${to(8787)}`));
    }
    expect(leads(bin)).toEqual(at(8787));
    expect(file('compose.yml')).toContain('      - "127.0.0.1:8787:80"\n');
    expect(file('compose.yml')).not.toContain(':8787:8787');
    expect(out).toContain(
      `Publishing https://${BOX} on your tailnet\nWaiting for https://${BOX}\n`,
    );
    expect(out).toContain(`runs at https://${BOX}.`);
    expect(out).toContain('It answers on your tailnet alone');
    expect(out).not.toContain('A team needs a domain');
    // Again, as it is: the address stays where it is all the while.
    tailscaleCalls(bin);
    expect(await run(), err).toBe(0);
    expect(changes()).toEqual([to(8787)]);

    // Another port. The address is off before Caddy leaves the old one, and Docker never gives Caddy
    // the new one: nothing is told to Tailscale, and the run says where that leaves the address.
    answers(['port caddy 80$', NO_PORT]);
    calls();
    expect(await run('--port', '8790')).toBe(1);
    expect(err).toContain('this step failed: Publishing');
    expect(err).toContain('The caddy service was not ready after 2 minutes.');
    expect(err).toContain(`\nhttps://${BOX} is not on your tailnet until then.`);
    expect(out).toContain(`Took https://${BOX} off it, until Caddy answers at its port.`);
    const stopped = calls();
    expect(stopped.indexOf(`tailscale ${OFF}`)).toBeGreaterThan(-1);
    expect(stopped.indexOf(`tailscale ${OFF}`)).toBeLessThan(
      stopped.indexOf('run --rm --no-deps --no-TTY migrate'),
    );
    expect(changes()).toEqual([OFF]);
    expect(leads(bin)).toEqual({});
    // Nor when Caddy holds the port and does not answer for the name.
    answers([' caddy wget ', { code: 1 }]);
    expect(await run()).toBe(1);
    expect(err).toContain(`\nhttps://${BOX} is not on your tailnet until then.`);
    expect(changes()).toEqual([]);
    answers();
    expect(await run(), err).toBe(0);
    expect(leads(bin)).toEqual(at(8790));

    // The services do not start at the new port, which another program has.
    answers(['--force-recreate', { code: 1, err: 'port is already allocated' }]);
    expect(await run('--port', '8791')).toBe(1);
    expect(err).toContain('Everything is left as it is.');
    expect(err).toContain(`\nhttps://${BOX} is not on your tailnet until then.`);
    expect(leads(bin)).toEqual({});
    answers();
    expect(await run(), err).toBe(0);
    expect(leads(bin)).toEqual(at(8791));

    // The API does not start, and Caddy stays at its port: the address stays too, and the run says so.
    answers(['--force-recreate', { code: 1, err: 'no space left on device' }]);
    expect(await run()).toBe(1);
    expect(err).toContain(`\nhttps://${BOX} leads to the server on your tailnet, as before.`);
    expect(leads(bin)).toEqual(at(8791));
    answers();

    // Nothing changes, and Caddy loses its port to another program as it starts again: the address
    // that led there is taken back.
    tailscaleCalls(bin);
    answers(
      ['port caddy 80$', { out: '127.0.0.1:8791\n', once: true }],
      ['port caddy 80$', NO_PORT],
      [CADDY_STARTS, { code: 1, err: 'port is already allocated' }],
    );
    expect(await run()).toBe(1);
    expect(err).toContain(`\nhttps://${BOX} is not on your tailnet until then.`);
    expect(changes()).toEqual([OFF]);
    expect(leads(bin)).toEqual({});
    answers();
    expect(await run(), err).toBe(0);
    expect(leads(bin)).toEqual(at(8791));
  });

  it('goes back to the address it had when an update fails, and says where it leads', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX, '--port', '8791'), err).toBe(0);
    const before = contents();
    // To another port: the old address is back once Caddy answers at the old port again.
    tailscaleCalls(bin);
    calls();
    answers(['migrate$', NO_MIGRATION]);
    expect(await run('--port', '8792')).toBe(1);
    expect(err).toContain('is back, with the settings it had.');
    expect(err).toContain(`\nhttps://${BOX} leads to it on your tailnet.`);
    expect(err).not.toContain('is off your tailnet');
    expect(changes()).toEqual([OFF, to(8791)]);
    const back = calls();
    expect(back.indexOf(`tailscale ${to(8791)}`)).toBeGreaterThan(
      back.indexOf('up --detach --no-deps postgres api worker backup caddy'),
    );
    expect(back.indexOf(`tailscale ${to(8791)}`)).toBeGreaterThan(back.indexOf(CADDY_ANSWERS));
    expect(leads(bin)).toEqual(at(8791));
    expect(contents()).toEqual(before);
    // The old Caddy does not get its port again: the address stays off, and the run says so.
    answers(['migrate$', NO_MIGRATION], ['port caddy 80$', NO_PORT]);
    expect(await run('--port', '8792')).toBe(1);
    expect(err).toContain('is back, with the settings it had.');
    expect(err).toContain(
      `\nhttps://${BOX} is off your tailnet. This puts it back: npx @useonebrain/cli server up`,
    );
    expect(changes()).toEqual([OFF]);
    expect(leads(bin)).toEqual({});
    expect(contents()).toEqual(but(before));
    answers();
    expect(await run(), err).toBe(0);
    expect(leads(bin)).toEqual(at(8791));
    expect(contents()).toEqual(before);
    // To this machine alone, where the API takes the port itself: off first, and back as above.
    tailscaleCalls(bin);
    answers(['migrate$', NO_MIGRATION]);
    expect(await run('--domain', '')).toBe(1);
    expect(err).toContain(`\nhttps://${BOX} leads to it on your tailnet.`);
    expect(changes()).toEqual([OFF, to(8791)]);
    expect(contents()).toEqual(before);
    answers();
    calls();
    expect(await run('--domain', ''), err).toBe(0);
    const moved = calls();
    expect(moved.indexOf(`tailscale ${OFF}`)).toBeGreaterThan(-1);
    expect(moved.indexOf(`tailscale ${OFF}`)).toBeLessThan(
      moved.indexOf('up --detach --no-deps --remove-orphans --force-recreate api worker'),
    );
    expect(leads(bin)).toEqual({});
    expect(file('compose.yml')).toContain('"127.0.0.1:8791:8787"');
    // And from there to the tailnet: a migration that fails leaves Tailscale as it was, with nothing.
    tailscaleCalls(bin);
    answers(['migrate$', NO_MIGRATION]);
    expect(await run('--domain', BOX)).toBe(1);
    expect(err).toContain('is back, with the settings it had.');
    expect(err).not.toContain('tailnet.');
    expect(changes()).toEqual([]);
    expect(leads(bin)).toEqual({});
  });

  it('reads from Tailscale what a change that was cut off left there, and repairs it', async () => {
    expect(await run(...ME), err).toBe(0);
    const alone = contents();
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run('--domain', BOX), err).toBe(0);
    // The move to the tailnet was cut off: its settings are written, the address is there, and what
    // ran last is the server of this machine alone, whose API has the port.
    cutOff(alone, {});
    tailscaleCalls(bin);
    expect(await run('--domain', ''), err).toBe(0);
    // Between the two it asks which name this machine has today: the command acts on that one alone.
    expect(tailscaleCalls(bin)).toEqual(['serve status --json', 'status --json', OFF]);
    expect(leads(bin)).toEqual({});
    expect(settings().domain).toBeNull();
    expect(file('compose.yml')).toContain('"127.0.0.1:8787:8787"');
    expect(await run(), err).toBe(0);
    expect(tailscaleCalls(bin)).toEqual([]);

    // The same, and the next run goes on to the tailnet. Docker says that Caddy is not at that port:
    // the address is off until it is.
    expect(await run('--domain', BOX), err).toBe(0);
    cutOff(alone, {});
    answers(['port caddy 80$', { ...NO_PORT, once: true }]);
    tailscaleCalls(bin);
    calls();
    expect(await run(), err).toBe(0);
    expect(changes()).toEqual([OFF, to(8787)]);
    const made = calls();
    expect(made.indexOf(`tailscale ${OFF}`)).toBeLessThan(
      made.indexOf('run --rm --no-deps --no-TTY migrate'),
    );
    expect(made.indexOf(`tailscale ${to(8787)}`)).toBeGreaterThan(made.indexOf(CADDY_STARTS));
    expect(leads(bin)).toEqual(at(8787));
  });

  it('goes back to the tailnet after a move away from it that was cut off', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    const net = contents();
    // A move to a domain of its own was cut off before Tailscale heard of it: the address that still
    // leads to the server is its own, and the way back to the tailnet is open.
    cutOff(net, { domain: 'brain.acme.test' });
    tailscaleCalls(bin);
    expect(await run('--domain', BOX), err).toBe(0);
    expect(changes()).toEqual([to(8787)]);
    expect(leads(bin)).toEqual(at(8787));
    // Another program has the address by now, at the port that the server is to move to: it is not
    // the server's, and the run stops at its first look, before a file, an image or Postgres.
    const theirs = { 443: 'http://127.0.0.1:9000' };
    leads(bin, theirs);
    tailscaleCalls(bin);
    calls();
    const there = contents();
    expect(await run('--port', '9000')).toBe(1);
    expect(err).toMatch(
      /Looking at Tailscale\nPort 443 of .* leads to http:\/\/127\.0\.0\.1:9000 already/,
    );
    expect(calls().filter((call) => /^(pull|up|run --rm --no-deps) /.test(call))).toEqual([]);
    expect(changes()).toEqual([]);
    expect(leads(bin)).toEqual(theirs);
    expect(contents()).toEqual(there);
    // Nor is a port that only looks like the server's: nothing of this one ever was on the tailnet.
    answers();
    leads(bin, {});
    expect(await run('--domain', 'brain.acme.test'), err).toBe(0);
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:8787') } });
    tailscaleCalls(bin);
    const apart = contents();
    expect(await run('--domain', BOX)).toBe(1);
    expect(err).toMatch(
      /Looking at Tailscale\nPort 443 of .* leads to http:\/\/127\.0\.0\.1:8787 already/,
    );
    expect(changes()).toEqual([]);
    expect(contents()).toEqual(apart);
  });

  it('takes the address off before it stops a server that a killed run left', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    await killedAtPull('--port', '8791');
    // Killed before Tailscale heard of it: the address still leads to Caddy at the old port.
    expect(leads(bin)).toEqual(at(8787));
    expect(await run(), err).toBe(0);
    const made = allCalls();
    const where = (end: string) => made.findIndex((call) => call.endsWith(end));
    const stops = made.indexOf('compose --project-name onebrain down --remove-orphans');
    expect(stops).toBeGreaterThan(-1);
    expect(where(`tailscale ${OFF}`)).toBeGreaterThan(-1);
    expect(where(`tailscale ${OFF}`)).toBeLessThan(stops);
    expect(where(`tailscale ${to(8791)}`)).toBeGreaterThan(where(CADDY_STARTS));
    expect(leads(bin)).toEqual(at(8791));
    expect(told()).toEqual(note(8791));
  }, 300_000);

  it.each([
    ['another port', ['--port', '8791'], { domain: BOX, port: 8791 }],
    ['a domain of its own', ['--domain', 'brain.acme.test'], { domain: 'brain.acme.test' }],
    ['this machine alone', ['--domain', ''], { domain: null }],
  ])(
    'down takes the address off the tailnet after a change to %s that was cut off',
    async (_, change, written) => {
      onNet(bin, {}, { keeps: true, among: true });
      expect(await run(...ME, '--domain', BOX), err).toBe(0);
      const ran = settings();
      await killedAtPull(...change);
      // What it left: its own settings, the ones that ran before it, and the address as it was.
      expect(settings()).toMatchObject(written);
      const kept = JSON.parse(file('before-update.json'))['settings.json'].content;
      expect(JSON.parse(kept)).toEqual(ran);
      expect(told()).toEqual(note(8787));
      expect(leads(bin)).toEqual(at(8787));
      expect(await other('down'), err).toBe(0);
      const made = allCalls();
      const stops = made.findIndex((call) => call.endsWith('compose.yml down'));
      expect(stops).toBeGreaterThan(-1);
      expect(made.indexOf(`tailscale ${OFF}`)).toBeGreaterThan(-1);
      expect(made.indexOf(`tailscale ${OFF}`)).toBeLessThan(stops);
      expect(leads(bin)).toEqual({});
      expect(told()).toBeNull();
      // `up` puts it back only for the settings that still name it.
      const again = written.domain === BOX ? ' until then' : '';
      expect(out).toContain(` https://${BOX} is off your tailnet${again}. Start it again`);
      // Once more: nothing of the server is there to take. And `up` ends where the change was to go.
      tailscaleCalls(bin);
      expect(await other('down'), err).toBe(0);
      expect(changes()).toEqual([]);
      expect(out).not.toContain('tailnet');
      expect(await run(), err).toBe(0);
      expect(leads(bin)).toEqual(written.domain === BOX ? at(8791) : {});
    },
    300_000,
  );

  it('leaves an address that another program was given at a port the server had', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    // A change of the port was cut off, and `down` took the server's address off. Since then another
    // program is published at the port that the server had before.
    cutOff(contents(), { port: 8791 });
    expect(await other('down'), err).toBe(0);
    expect(leads(bin)).toEqual({});
    const theirs = at(8787);
    leads(bin, theirs);
    tailscaleCalls(bin);
    const unsure =
      /Port 443 of box\..* leads to http:\/\/127\.0\.0\.1:8787 on your tailnet, and nothing says that this server put it there: it is left as it is\./;
    // The server cannot have the name while that is there, and takes nothing off to get it.
    expect(await run()).toBe(1);
    expect(err).toMatch(
      /Looking at Tailscale\nPort 443 of .* leads to http:\/\/127\.0\.0\.1:8787 already/,
    );
    // Nor does a server that stops, or that moves to a domain of its own: each says what it left.
    expect(await other('down'), err).toBe(0);
    expect(err).toMatch(unsure);
    expect(out).not.toContain('tailnet');
    expect(await run('--domain', 'brain.acme.test'), err).toBe(0);
    expect(out).toMatch(unsure);
    expect(changes()).toEqual([]);
    expect(leads(bin)).toEqual(theirs);
    // From then on nothing of the server's was ever there, and Tailscale is not asked again.
    tailscaleCalls(bin);
    expect(await run(), err).toBe(0);
    expect(tailscaleCalls(bin)).toEqual([]);
  });

  it('takes the address off the tailnet when the server stops, and up puts it back', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    calls();
    expect(await other('down'), err).toBe(0);
    expect(out).toBe(
      `One Brain is stopped. Its data stays. https://${BOX} is off your tailnet until then. Start it again: npx @useonebrain/cli server up\n`,
    );
    const made = calls();
    expect(made.indexOf(`tailscale ${OFF}`)).toBeGreaterThan(-1);
    expect(made.indexOf(`tailscale ${OFF}`)).toBeLessThan(made.indexOf('down'));
    expect(leads(bin)).toEqual({});
    expect(await run(), err).toBe(0);
    expect(leads(bin)).toEqual(at(8787));
    // Tailscale refuses: the server stops all the same, and the person reads what is left.
    onNet(bin, { [OFF]: { code: 1, err: 'serve config denied\n' } }, { keeps: true, among: true });
    calls();
    // And the command does not end well: whoever goes on after it would not know of the address.
    expect(await other('down')).toBe(1);
    expect(err).toMatch(
      /may still be on your tailnet[\s\S]*serve config denied[\s\S]*This takes it off: tailscale serve --https=443 --set-path=\/ off\n$/,
    );
    expect(err).toContain(
      `Tailscale did not take https://${BOX} off your tailnet, where it leads to http://127.0.0.1:8787:\n`,
    );
    expect(out).toContain('One Brain is stopped. Its data stays. Start it again');
    expect(out).not.toContain('tailnet');
    expect(calls()).toContain('down');
    expect(leads(bin)).toEqual(at(8787));
    // Another program's address on that port is not the server's to take.
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:3000') } });
    tailscaleCalls(bin);
    expect(await other('down'), err).toBe(0);
    expect(tailscaleCalls(bin)).toEqual(['serve status --json']);
    // The server wrote down that its address is there, and this user finds no tailscale to ask: the
    // person reads that too, and what was written stays for the next command.
    onNet(bin, {}, { keeps: true, among: true });
    leads(bin, {});
    expect(await run(), err).toBe(0);
    rmSync(join(bin, 'tailscale'));
    expect(await other('down')).toBe(1);
    expect(err).toMatch(/may still be on your tailnet[\s\S]*Tailscale does not say what it serves/);
    expect(told()).toEqual(note(8787));
    expect(leads(bin)).toEqual(at(8787));
  });

  // The machine has another name on its tailnet than when the address went on. Tailscale's own command
  // changes what is under today's name alone.
  const NEW = 'desk.example-net.ts.net';
  const MOVED = 'text:This address has moved.';
  const renamed = (answers = {}) =>
    onNet(bin, { 'status --json': NAMED(NEW), ...answers }, { keeps: true, among: true });
  const KEPT = `https://${BOX} leads nowhere any more, and Tailscale still has it written down: this machine is ${NEW} on your tailnet now`;
  const RESET =
    'This takes off everything that this machine serves on your tailnet, of other programs too: tailscale serve reset';

  it('takes the address off under the name that the machine had when it went on', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    renamed();
    tailscaleCalls(bin);
    expect(await other('down'), err).toBe(0);
    // Nothing is under the new name: a line goes there for a moment, and the port closes with it.
    expect(changes()).toEqual([`serve --bg --https=443 --set-path=/ ${MOVED}`, OFF]);
    expect(leads(bin)).toEqual({});
    expect(out).toContain(` https://${BOX} is off your tailnet until then. Start it again`);
    // What Tailscale keeps of it is said, with what takes it out, and it stays written down as its own.
    expect(err).toContain(KEPT);
    expect(err).toContain(`It leads to http://127.0.0.1:8787 again as soon as`);
    expect(err).toContain(RESET);
    expect(err).not.toContain('--set-path=/ off');
    expect(told()).toEqual(note(8787));
    // The server cannot have a name that is not this machine's. Under the new one it is published, and
    // what the old name still has leads on with it: both are its own, and both go when it stops.
    expect(await run()).toBe(1);
    expect(err).toContain(`This machine is ${NEW} on its tailnet, and not ${BOX}.`);
    expect(await run('--domain', NEW), err).toBe(0);
    const here = { domain: NEW, port: 443, to: 'http://127.0.0.1:8787' };
    expect(told()).toEqual({ ...here, also: [note(8787)] });
    expect(leads(bin)).toEqual({ ...at(8787), [`${NEW}:443`]: 'http://127.0.0.1:8787' });
    tailscaleCalls(bin);
    expect(await other('down'), err).toBe(0);
    expect(changes()).toEqual([OFF]);
    expect(leads(bin)).toEqual({});
    expect(out).toContain(` https://${NEW} is off your tailnet until then. Start it again`);
    expect(told()).toEqual(note(8787));
  });

  it('does not put the server back under a name that the machine has no more', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    const before = contents();
    // The move to the new name fails at the migration, and the server that ran had the old one.
    renamed();
    tailscaleCalls(bin);
    answers(['migrate$', NO_MIGRATION]);
    expect(await run('--domain', NEW)).toBe(1);
    expect(err).toContain('is back, with the settings it had.');
    // Tailscale would put it under today's name, where the server that is back does not answer.
    expect(changes()).toEqual([`serve --bg --https=443 --set-path=/ ${MOVED}`, OFF]);
    expect(leads(bin)).toEqual({});
    expect(err).not.toContain('leads to it on your tailnet');
    expect(err).toContain(
      `\nhttps://${BOX} is off your tailnet. This machine is ${NEW} on its tailnet, and not ${BOX}.`,
    );
    expect(but(contents())).toEqual(but(before));
    expect(told()).toEqual(note(8787));
    // The same from a move off the tailnet, which never asked which name the machine has.
    answers(['migrate$', NO_MIGRATION]);
    tailscaleCalls(bin);
    expect(await run('--domain', 'brain.acme.test')).toBe(1);
    expect(changes()).toEqual([]);
    expect(leads(bin)).toEqual({});
    expect(err).not.toContain('leads to it on your tailnet');
    answers();
    expect(await run('--domain', NEW), err).toBe(0);
    expect(leads(bin)).toMatchObject({ [`${NEW}:443`]: 'http://127.0.0.1:8787' });
  });

  it('never takes what another program has under the new name of the machine', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    for (const theirs of ['http://127.0.0.1:3000', 'http://127.0.0.1:8787']) {
      const there = { ...at(8787), [`${NEW}:443`]: theirs };
      leads(bin, there);
      renamed();
      tailscaleCalls(bin);
      expect(await other('down')).toBe(1);
      expect(changes()).toEqual([]);
      expect(leads(bin)).toEqual(there);
      // What is left, in full: the command for today's name would take the other program's entry.
      expect(err).toContain(
        `https://${BOX} still leads to http://127.0.0.1:8787, and was not taken off your tailnet: this machine is ${NEW} there now`,
      );
      expect(err).toContain(RESET);
      expect(err).not.toContain('--set-path=/ off');
      expect(out).not.toContain('tailnet');
      expect(told()).toEqual(note(8787));
      onNet(bin, {}, { keeps: true, among: true });
      expect(await run(), err).toBe(0);
    }
    // Nor without Tailscale's word on which name the machine has today.
    leads(bin, at(8787));
    renamed({ 'status --json': { out: '{}' } });
    tailscaleCalls(bin);
    expect(await other('down')).toBe(1);
    expect(changes()).toEqual([]);
    expect(err).toContain('Tailscale does not say which name this machine has on your tailnet');
    expect(leads(bin)).toEqual(at(8787));
  });

  it('finds again what a take-off under a new name left that was cut off', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    // `down` in a process of its own, killed while Tailscale has the line under the new name.
    const line = `serve --bg --https=443 --set-path=/ ${MOVED}`;
    renamed({ [line]: { hangs: true } });
    calls();
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const cut = spawn(process.execPath, [entry, 'server', 'down'], {
      env,
      detached: true,
      stdio: 'ignore',
    });
    const ended = new Promise((done) => cut.once('exit', done));
    await vi.waitFor(() => expect(leads(bin)[`${NEW}:443`]).toBe(MOVED), {
      timeout: 120_000,
      interval: 100,
    });
    process.kill(-(cut.pid as number), 'SIGKILL');
    await ended;
    expect(leads(bin)).toEqual({ ...at(8787), [`${NEW}:443`]: MOVED });
    expect(told()).toEqual({ ...note(8787), also: [{ domain: NEW, port: 443, to: MOVED }] });
    renamed();
    tailscaleCalls(bin);
    expect(await other('down'), err).toBe(0);
    expect(changes()).toEqual([OFF]);
    expect(leads(bin)).toEqual({});
    expect(err).toContain(KEPT);
    expect(told()).toEqual(note(8787));
  }, 300_000);

  it('ends a program that gives no answer, and says so in the place of waiting for good', async () => {
    // A busy machine takes its time to start a process: the limit here is far above that.
    const waits = 'process.stderr.write("open this link\\n"); setTimeout(() => {}, 60_000)';
    const waited = await program(process.execPath, process.env, 3000)('-e', waits);
    expect(waited.code).toBe(124);
    expect(waited.stderr).toMatch(/(^|\n).* gave no answer within 3 seconds\.$/);
    const node = program(process.execPath, process.env);
    expect(await node('-e', 'process.exit(3)')).toMatchObject({ code: 3 });
    expect(await program(join(bin, 'not-here'), process.env)()).toMatchObject({ code: 127 });
  }, 300_000);

  it('takes the address off the tailnet for a domain of its own, and nothing else', async () => {
    const off = 'serve --https=443 --set-path=/ off';
    const served = { 'serve status --json': { out: SERVED('http://127.0.0.1:8787') } };
    // Another program's path on that port, served for good, is in nobody's way.
    const files = { Handlers: { '/files': { Proxy: 'http://127.0.0.1:3000' } } };
    const beside = JSON.stringify({
      TCP: { 443: { HTTPS: true } },
      Web: { [`${BOX}:443`]: files },
    });
    onNet(bin, { 'serve status --json': { out: beside } });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    const before = contents();
    tailscaleCalls(bin);
    // Caddy could not have the port then: the server stays as it was, with its address.
    onNet(bin, { ...served, [off]: { code: 1, err: 'serve config denied\n' } });
    expect(await run('--domain', 'brain.acme.test')).toBe(1);
    expect(err).toMatch(/serve config denied\n.*sudo tailscale set --operator=\$USER/);
    expect(err).toMatch(/Version .* is back, with the settings it had\./);
    expect(contents()).toEqual(before);
    tailscaleCalls(bin);
    // Nor may it stay behind when Tailscale only does not run now: it would be back after a restart.
    onNet(bin, { 'serve status --json': { code: 1, err: 'failed to connect\n' } });
    expect(await run('--domain', 'brain.acme.test')).toBe(1);
    expect(err).toMatch(
      /Tailscale does not say what it serves\. Is it running\?\nfailed to connect/,
    );
    expect(contents()).toEqual(before);
    tailscaleCalls(bin);
    // Another program has the port by now.
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:3000') } });
    answers(['migrate$', { code: 1, err: 'the migration did not run' }]);
    expect(await run('--domain', 'brain.acme.test')).toBe(1);
    expect(contents()).toEqual(but(before));
    answers();
    expect(await run('--domain', 'brain.acme.test'), err).toBe(0);
    expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([]);
    // A change that was cut off half way: the new domain is in the settings already.
    writeFileSync(
      join(dir(), 'before-update.json'),
      JSON.stringify({ 'settings.json': { content: before['settings.json'], secret: false } }),
    );
    writeFileSync(join(dir(), 'tailnet.json'), before['tailnet.json'] as string);
    onNet(bin, served);
    expect(await run(), err).toBe(0);
    expect(tailscaleCalls(bin)).toEqual(['serve status --json', 'status --json', off]);
    expect(await run(), err).toBe(0);
    expect(tailscaleCalls(bin)).toEqual([]);
  });

  it('stops before anything is made when the tailnet cannot have it', async () => {
    const refused = async (says: RegExp) => {
      expect(await run(...ME, '--domain', BOX)).toBe(1);
      expect(err).toMatch(says);
      expect(out).not.toMatch(PRIVATE_KEY);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    };
    await refused(/Tailscale does not run on this machine/); // there is none
    onNet(bin, { 'status --json': { out: '{"BackendState":"NeedsLogin","Self":{}}' } });
    await refused(/Tailscale does not run on this machine/);
    const name = 'other.example-net.ts.net';
    const other = { BackendState: 'Running', Self: { DNSName: `${name}.` }, CertDomains: [name] };
    onNet(bin, { 'status --json': { out: JSON.stringify(other) } });
    await refused(/This machine is other\.example-net\.ts\.net on its tailnet, and not box\./);
    const without = { BackendState: 'Running', Self: { DNSName: `${BOX}.` }, CertDomains: null };
    onNet(bin, { 'status --json': { out: JSON.stringify(without) } });
    await refused(/HTTPS Certificates/);
    const there = SERVED('http://127.0.0.1:3000');
    // Served for good, by a `tailscale serve` that runs in a terminal, and as a raw forward.
    for (const one of [there, `{"Foreground":{"a-session":${there}}}`]) {
      onNet(bin, { 'serve status --json': { out: one } });
      await refused(/Port 443 of .* leads to http:\/\/127\.0\.0\.1:3000 already/);
    }
    // Another program at the port that is to be the server's, and a path that Funnel opens.
    onNet(bin, { 'serve status --json': { out: SERVED('http://127.0.0.1:8787') } });
    await refused(/leads to http:\/\/127\.0\.0\.1:8787 already/);
    const open = JSON.stringify({ AllowFunnel: { [`${BOX}:443`]: true } });
    onNet(bin, { 'serve status --json': { out: open } });
    await refused(/Tailscale Funnel opens port 443 of box\..* to the internet/);
    const forward = JSON.stringify({ TCP: { 443: { TCPForward: '127.0.0.1:22' } } });
    onNet(bin, { 'serve status --json': { out: forward } });
    await refused(/leads to tcp:\/\/127\.0\.0\.1:22 already.* tailscale serve --tcp=443 off/);
    // A `tailscale funnel` or `serve` that a terminal holds open on another path of the port.
    const elsewhere = {
      TCP: { 443: { HTTPS: true } },
      Web: { [`${BOX}:443`]: { Handlers: { '/files': { Proxy: 'http://127.0.0.1:3000' } } } },
    };
    const session = (more: object) =>
      JSON.stringify({ Foreground: { one: { ...elsewhere, ...more } } });
    onNet(bin, {
      'serve status --json': { out: session({ AllowFunnel: { [`${BOX}:443`]: true } }) },
    });
    await refused(/Tailscale Funnel opens port 443 of box\..* to the internet/);
    onNet(bin, { 'serve status --json': { out: session({}) } });
    await refused(
      /A tailscale serve that runs in a terminal has port 443 of box\..*End it, then run this again\./,
    );
    expect(tailscaleCalls(bin).filter((call) => call.startsWith('serve --'))).toEqual([]);
  });

  it('says so when Tailscale answers something that is not what it serves', async () => {
    for (const call of ['status --json', 'serve status --json']) {
      onNet(bin, { [call]: { out: 'Warning: client version != tailscaled server version\n{' } });
      expect(await run(...ME, '--domain', BOX)).toBe(1);
      expect(err).toMatch(/Tailscale answers something that this command cannot read/);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    }
  });

  it('takes an answer without a word for one that it cannot read: nothing goes on or off by it', async () => {
    const silent = { 'serve status --json': { out: '' } };
    // Nothing is published on it, and nothing is made.
    onNet(bin, silent);
    expect(await run(...ME, '--domain', BOX)).toBe(1);
    expect(err).toMatch(/Tailscale answers something that this command cannot read/);
    expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    // The server stops. Its address stays written down as its own, for the next command to take off.
    onNet(bin, silent, { keeps: true, among: true });
    tailscaleCalls(bin);
    expect(await other('down')).toBe(1);
    expect(err).toMatch(
      /may still be on your tailnet[\s\S]*Tailscale answers something that this command cannot read/,
    );
    expect(changes()).toEqual([]);
    expect(told()).toEqual(note(8787));
    expect(leads(bin)).toEqual(at(8787));
    // Nor does the server move to this machine alone, where the API would have the port it leads to.
    expect(await run('--domain', '')).toBe(1);
    expect(err).toMatch(/Tailscale answers something that this command cannot read/);
    expect(changes()).toEqual([]);
    expect(settings().domain).toBe(BOX);
    expect(told()).toEqual(note(8787));
    expect(leads(bin)).toEqual(at(8787));
    onNet(bin, {}, { keeps: true, among: true });
    expect(await other('down'), err).toBe(0);
    expect(leads(bin)).toEqual({});
    expect(told()).toBeNull();
  });

  it('reads past a session of Tailscale that holds nothing', async () => {
    const there = SERVED('http://127.0.0.1:3000');
    // Beside one that has the port, which is refused as ever.
    onNet(bin, {
      'serve status --json': { out: `{"Foreground":{"ended":null,"a-session":${there}}}` },
    });
    expect(await run(...ME, '--domain', BOX)).toBe(1);
    expect(err).toMatch(/Port 443 of .* leads to http:\/\/127\.0\.0\.1:3000 already/);
    // One that is no list of what a session serves is an answer that it cannot read.
    onNet(bin, { 'serve status --json': { out: '{"Foreground":{"a-session":3}}' } });
    expect(await run(...ME, '--domain', BOX)).toBe(1);
    expect(err).toMatch(/Tailscale answers something that this command cannot read/);
    onNet(bin, { 'serve status --json': { out: '{"Foreground":{"ended":null}}' } });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    expect(tailscaleCalls(bin)).toContain(to(8787));
    expect(await other('down'), err).toBe(0);
  });

  /** What a command says last while the address is on the tailnet and Caddy does not have its port. */
  const ADRIFT = `https://${BOX} is still on your tailnet, and nothing of One Brain answers there now: it leads to port 8787 of this machine, which any program here can take. This takes it off: npx @useonebrain/cli server down (and this brings the server back: npx @useonebrain/cli server up)`;
  /** Docker stopped the server, and not `down`: Caddy has no port, and the backup's file is not read. */
  const STOPPED: [string, Answer][] = [
    ['port caddy 80$', NO_PORT],
    ['backup\\.json', { code: 1, err: 'service "backup" is not running' }],
  ];

  const DISK = () => join(home, 'disk');
  const RUNNING = ['postgres', 'api', 'worker', 'backup', 'caddy']
    .map((Service) => JSON.stringify({ Service, State: 'running' }))
    .join('\n');
  /** Docker says that every service runs, and not that Caddy has its port. */
  const NO_PORT_ALONE: [string, Answer][] = [
    ['port caddy 80$', NO_PORT],
    ['ps --all --format json', { out: RUNNING }],
    ['backup\\.json', { out: '{}' }],
    ['ps --quiet --status running postgres', { out: 'an-id\n' }],
  ];
  const keeps = (answers = {}) => onNet(bin, answers, { keeps: true, among: true });
  type End = {
    /** What is wrong on the machine beside the stopped server. */
    breaks?: () => void;
    command: () => Promise<number>;
    code: number;
    /** What the command says on stderr before the line. */
    says: RegExp;
    line?: string;
  };
  it.each<[string, End]>([
    ['status', { command: () => other('status'), code: 1, says: /^$/ }],
    [
      'link',
      {
        command: () => other('link'),
        code: 1,
        says: /^error: One Brain is not running\. Start it: npx @useonebrain\/cli server up\n$/,
      },
    ],
    [
      'up, when Docker does not answer',
      {
        breaks: () =>
          answers(...STOPPED, ['^info', { code: 1, err: 'Cannot connect to the Docker daemon' }]),
        command: () => run(),
        code: 1,
        says: /^error: this step failed: Checking Docker, memory and disk\n[\s\S]*run the same command again\.\n$/,
      },
    ],
    [
      'up, when a value is refused',
      {
        command: () => run('--port', 'abc'),
        code: 1,
        says: /^error: The port is not valid: a whole number from 1 to 65535\.\n$/,
      },
    ],
    [
      'up, when Tailscale is refused at the first look',
      {
        breaks: () => keeps({ 'status --json': { out: '{"BackendState":"Stopped"}' } }),
        command: () => run(),
        code: 1,
        says: /^error: this step failed: Looking at Tailscale\n[\s\S]*run the same command again\.\n$/,
      },
    ],
    [
      'up, when its backup folder is gone',
      {
        breaks: () => rmSync(DISK(), { recursive: true }),
        command: () => run(),
        code: 1,
        says: /^error: The backup folder .*disk is gone\. Is its disk mounted\?\n$/,
      },
    ],
    [
      'status, when Docker says that every service runs: it is not well with that',
      {
        breaks: () => answers(...NO_PORT_ALONE),
        command: () => other('status'),
        code: 1,
        says: /^$/,
      },
    ],
    [
      'link, when it makes one',
      {
        breaks: () => answers(...NO_PORT_ALONE),
        command: () => other('link'),
        code: 0,
        says: /^It opens the admin page, once, within 15 minutes\.\n$/,
      },
    ],
    [
      'status, when Tailscale does not say what it serves: it may still be there',
      {
        breaks: () => keeps({ 'serve status --json': { code: 1, err: 'failed to connect\n' } }),
        command: () => other('status'),
        code: 1,
        says: /^$/,
        line: ADRIFT.replace('is still', 'may still be (Tailscale does not say)'),
      },
    ],
    [
      "status, when Docker's answer about the services is no JSON: one sentence, no crash",
      {
        breaks: () =>
          answers(...STOPPED, ['ps --all --format json', { out: 'WARNING: daemon is busy\n' }]),
        command: () => other('status'),
        code: 1,
        says: /^error: Docker's answer about the services is not one that this command can read:\nWARNING: daemon is busy\n$/,
      },
    ],
    [
      "status, when the backup's word on how it goes is empty, which is no JSON either",
      {
        breaks: () =>
          answers(
            ['port caddy 80$', NO_PORT],
            ['ps --all --format json', { out: RUNNING }],
            ['backup\\.json', { out: '' }],
          ),
        command: () => other('status'),
        code: 1,
        says: /^error: The backup's word on how it goes is not one that this command can read: it is empty\.\n$/,
      },
    ],
    ...['null', '5', '"well"', '[]'].map((word): [string, End] => [
      `status, when the backup's word on how it goes is JSON and no object: ${word}`,
      {
        breaks: () =>
          answers(
            ['port caddy 80$', NO_PORT],
            ['ps --all --format json', { out: RUNNING }],
            ['backup\\.json', { out: `${word}\n` }],
          ),
        command: () => other('status'),
        code: 1,
        says: /^error: The backup's word on how it goes is not one that this command can read:\n(null|5|"well"|\[\])\n$/,
      },
    ]),
    ...[
      ['null alone', 'null'],
      ['a list with null', '[null]'],
      ['null after the services', `${RUNNING}\nnull`],
    ].map(([what, said]): [string, End] => [
      `status, when Docker's answer about the services is JSON and has one that is no object: ${what}`,
      {
        breaks: () => answers(...STOPPED, ['ps --all --format json', { out: `${said}\n` }]),
        command: () => other('status'),
        code: 1,
        says: /^error: Docker's answer about the services is not one that this command can read:\n\[?null\]?\n$/,
      },
    ]),
    [
      "status, when the backup's word holds characters that steer a terminal: they are written out",
      {
        breaks: () =>
          answers(
            ['port caddy 80$', NO_PORT],
            ['ps --all --format json', { out: RUNNING }],
            [
              'backup\\.json',
              { out: 'gone\n\u001b[2Jone\ttab\r\n\u009b31mtwo\u0007\u0000\nthree\u007f\n' },
            ],
          ),
        command: () => other('status'),
        code: 1,
        // The last three lines, as before. Only the tab and the ends of the lines are left as they are.
        says: /^error: The backup's word on how it goes is not one that this command can read:\n\\u001b\[2Jone\ttab\\u000d\n\\u009b31mtwo\\u0007\\u0000\nthree\\u007f\n$/,
      },
    ],
    [
      'down, when Tailscale does not take it off',
      {
        breaks: () => keeps({ [OFF]: { code: 1, err: 'serve config denied\n' } }),
        command: () => other('down'),
        code: 1,
        says: /^The server's address may still be on your tailnet[\s\S]*serve config denied[\s\S]* off\n$/,
      },
    ],
  ])(
    'says last that its address is on the tailnet with nothing of One Brain behind it: %s',
    async (_, { breaks, command, code, says, line = ADRIFT }) => {
      keeps();
      expect(await run(...ME, '--domain', BOX, '--backup', DISK()), err).toBe(0);
      expect(err).toBe('');
      // Docker stopped the server, and not `down`: the address still leads to the port Caddy had.
      answers(...STOPPED);
      breaks?.();
      tailscaleCalls(bin);
      expect(await command()).toBe(code);
      expect(err.endsWith(`${line}\n`), err).toBe(true);
      expect(err.slice(0, -line.length - 1)).toMatch(says);
      // One question to Tailscale for it, after all that the command itself asks.
      expect(tailscaleCalls(bin).at(-1)).toBe('serve status --json');
      expect(leads(bin)).toEqual(at(8787));
    },
  );

  it('waits ten seconds for Tailscale at the last look, and not as long as for a change', async () => {
    keeps();
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    answers(...STOPPED);
    // Tailscale gives no answer for a minute: the command is over by then, and has said its line.
    keeps({ 'serve status --json': { hangs: true } });
    const began = Date.now();
    expect(await other('status')).toBe(1);
    expect(err).toBe(`${ADRIFT.replace('is still', 'may still be (Tailscale does not say)')}\n`);
    expect(Date.now() - began).toBeLessThan(45_000);
  }, 120_000);

  it('has nothing more to say of an address once down took it off, and asks nothing', async () => {
    keeps();
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    answers(...STOPPED);
    tailscaleCalls(bin);
    expect(await other('status')).toBe(1);
    expect(out).toContain('Start it: npx @useonebrain/cli server up\n');
    expect(err).toBe(`${ADRIFT}\n`);
    // The one question of the look: status itself asks Tailscale nothing.
    expect(tailscaleCalls(bin)).toEqual(['serve status --json']);
    expect(await other('down'), err).toBe(0);
    expect(err).toBe('');
    expect(leads(bin)).toEqual({});
    tailscaleCalls(bin);
    expect(await other('status')).toBe(1);
    expect(err).toBe('');
    expect(tailscaleCalls(bin)).toEqual([]);
    // Nor of one that leads to a Caddy that has its port.
    answers();
    expect(await run(), err).toBe(0);
    expect(err).toBe('');
    answers(['backup\\.json', { out: '{}' }], ['ps --all --format json', { out: RUNNING }]);
    expect(await other('status'), err).toBe(0);
    expect(err).toBe('');
  });

  it('asks Tailscale nothing and adds no word when a command was not understood', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    answers(...STOPPED);
    tailscaleCalls(bin);
    for (const wrong of [['--backup'], ['--server-image', 'mine/server:1'], ['--no-such-flag']]) {
      expect(await run(...wrong), wrong.join(' ')).toBe(2);
      expect(err, wrong.join(' ')).not.toContain('still on your tailnet');
    }
    for (const wrong of [['status', '--no-such-flag'], ['restart'], ['restore']]) {
      expect(await other(...wrong), wrong.join(' ')).toBe(2);
      expect(err, wrong.join(' ')).not.toContain('still on your tailnet');
    }
    expect(tailscaleCalls(bin)).toEqual([]);
  });

  it.each([
    ['ports and names that are no lists', '{"TCP":"x","Web":7}'],
    ['a port that is nothing', '{"TCP":{"443":null}}'],
    ['a name that is nothing', `{"TCP":{"443":{"HTTPS":true}},"Web":{"${BOX}:443":null}}`],
    [
      'a handler that is nothing',
      `{"TCP":{"443":{"HTTPS":true}},"Web":{"${BOX}:443":{"Handlers":{"/":null}}}}`,
    ],
    [
      'a number where it leads',
      `{"TCP":{"443":{"HTTPS":true}},"Web":{"${BOX}:443":{"Handlers":{"/":{"Proxy":8787}}}}}`,
    ],
    ['a number where a port is handed on', '{"TCP":{"443":{"TCPForward":8787}}}'],
    ['a port open to the internet that is no yes or no', `{"AllowFunnel":{"${BOX}:443":"yes"}}`],
  ])(
    'takes what Tailscale serves for an answer it cannot read when that is built another way: %s',
    async (_, shape) => {
      onNet(bin, {}, { keeps: true, among: true });
      expect(await run(...ME, '--domain', BOX), err).toBe(0);
      onNet(bin, { 'serve status --json': { out: shape } }, { keeps: true, among: true });
      tailscaleCalls(bin);
      // Not "nothing is served": the server stops, its address stays written down as its own, and
      // the command does not end well.
      expect(await other('down')).toBe(1);
      expect(err).toMatch(
        /may still be on your tailnet[\s\S]*Tailscale answers something that this command cannot read/,
      );
      expect(err).not.toContain('TypeError');
      expect(out).not.toContain('off your tailnet');
      expect(changes()).toEqual([]);
      expect(told()).toEqual(note(8787));
      expect(leads(bin)).toEqual(at(8787));
      // Nor is anything published by it.
      expect(await run()).toBe(1);
      expect(err).toMatch(/Tailscale answers something that this command cannot read/);
      expect(changes()).toEqual([]);
    },
  );

  it('reads no name of this machine from an answer that holds something else in its place', async () => {
    const says = (Self: unknown, more = {}) => ({
      out: JSON.stringify({ BackendState: 'Running', Self, CertDomains: [BOX], ...more }),
    });
    const odd = [says({ DNSName: 7 }), says(7), says({ DNSName: `${BOX}.` }, { CertDomains: BOX })];
    for (const answer of odd) {
      onNet(bin, { 'status --json': answer });
      expect(await run(...ME, '--domain', BOX), answer.out).toBe(1);
      expect(err, answer.out).toMatch(/Tailscale answers something that this command cannot read/);
      expect(existsSync(join(dir(), 'secrets.json'))).toBe(false);
    }
    // The same when it asks for the name to take an address off under it: the address stays its own.
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    const served = { out: SERVED('http://127.0.0.1:8787') };
    onNet(bin, { 'status --json': says({ DNSName: 7 }), 'serve status --json': served });
    tailscaleCalls(bin);
    expect(await other('down')).toBe(1);
    expect(err).toMatch(
      /may still be on your tailnet[\s\S]*Tailscale answers something that this command cannot read/,
    );
    expect(err).not.toContain('is not a function');
    expect(changes()).toEqual([]);
    expect(told()).toEqual(note(8787));
  });

  it('says both when Caddy loses its port and Tailscale does not take the address off', async () => {
    onNet(bin, {}, { keeps: true, among: true });
    expect(await run(...ME, '--domain', BOX), err).toBe(0);
    onNet(bin, { [OFF]: { code: 1, err: 'serve config denied\n' } }, { keeps: true, among: true });
    answers(
      ['port caddy 80$', { out: '127.0.0.1:8787\n', once: true }],
      ['port caddy 80$', NO_PORT],
      [CADDY_STARTS, { code: 1, err: 'port is already allocated' }],
    );
    expect(await run()).toBe(1);
    expect(err).toContain('this step failed: Starting One Brain\n');
    expect(err).toContain('port is already allocated');
    // Where that leaves the address, in Tailscale's own words, and what takes it off by hand.
    expect(err).toContain(
      `\nhttps://${BOX} may still be on your tailnet, and Caddy is not at the port that it leads to:\nTailscale did not take https://${BOX} off your tailnet, where it leads to http://127.0.0.1:8787:\nserve config denied\n`,
    );
    // And last, as at every end with the address there and Caddy not at its port: what takes it off.
    expect(
      err.endsWith(
        `\nThis takes it off: tailscale serve --https=443 --set-path=/ off\n${ADRIFT}\n`,
      ),
      err,
    ).toBe(true);
    expect(leads(bin)).toEqual(at(8787));
    // Nor is it lost when Tailscale does not say what it serves at that moment: the third time that
    // this run asks, after the first look and the one before the migration.
    onNet(bin, {}, { keeps: true, among: true });
    answers();
    expect(await run(), err).toBe(0);
    const silent = { code: 1, err: 'failed to connect\n', from: 3 };
    onNet(bin, { 'serve status --json': silent }, { keeps: true, among: true });
    answers(['--force-recreate', { code: 1, err: 'no space left on device' }]);
    tailscaleCalls(bin);
    expect(await run()).toBe(1);
    expect(err).toContain('this step failed: Starting One Brain\n');
    expect(err).toContain(
      `\nTailscale does not say where https://${BOX} leads now:\nTailscale does not say what it serves. Is it running?\nfailed to connect`,
    );
    expect(leads(bin)).toEqual(at(8787));
  });

  it('says how this user may publish, and leaves a server that the same command finishes', async () => {
    onNet(bin, {
      'serve status --json': { out: 'null' },
      'serve --bg --https=443 http://127.0.0.1:8787': { code: 1, err: 'serve config denied\n' },
    });
    expect(await run(...ME, '--domain', BOX)).toBe(1);
    expect(err).toMatch(/serve config denied\n.*sudo tailscale set --operator=\$USER/);
    onNet(bin);
    expect(await run(), err).toBe(0);
    around.answers = async () => false;
    expect(await run()).toBe(1);
    expect(err).toContain('The first certificate can take some minutes');
  });

  it('starts from the npm command, and says what it can do', () => {
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const command = (...args: string[]) =>
      spawnSync(process.execPath, [entry, 'server', ...args], { encoding: 'utf8', env });
    const usage = command('--help');
    expect(usage.status, usage.stderr).toBe(0);
    for (const word of ['up', 'down', 'status', 'link']) expect(usage.stdout).toContain(word);
    expect(command('restart').status).toBe(2);
  });
});

it('keeps the server in one folder, or the one a flag names', () => {
  expect(serverDir('/home/ann')).toBe(join('/home/ann', '.onebrain-server'));
  expect(serverDir('/home/ann', '/srv/brain')).toMatch(/srv.brain$/);
});

it('names no key in a question that is not hidden', async () => {
  const asked: [string, boolean][] = [];
  const ask: Ask = async (question, options) => {
    asked.push([question, options?.secret ?? false]);
    return /model/i.test(question) ? 'openai' : /safe place/.test(question) ? 'yes' : 'x';
  };
  around.ask = ask;
  await run(...ME, '--domain', '', '--backup', 's3://acme-backups', '--s3-region', 'eu').catch(
    () => {},
  );
  for (const [question, hidden] of asked) {
    expect([question, hidden]).toEqual([question, /not shown/.test(question)]);
  }
  expect(asked.filter(([, hidden]) => hidden).length).toBeGreaterThan(0);
});
