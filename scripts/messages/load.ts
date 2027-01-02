// Step 15 of the acceptance test of agent messages: 2,000 open lines and 50 messages a second for 10
// minutes, at the step's size (4 CPUs and 16 GB for the API
// and the worker, the same for Postgres). `node scripts/messages/load.ts --full` is that step;
// `--only 60` is the same for as long as you say, to compare two versions, and never a pass; without
// either it is a small run that only looks at the messages. It makes a Postgres, an API, a worker
// and the data for itself, and takes them all away again. Prints numbers, ids and SQL without its
// values.
//
// A send and a search start by the clock, whatever the ones before are doing, and a time counts from
// when it was due: a generator that waits for an answer before it asks again would hide a stall.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent } from 'node:http';
import { createServer } from 'node:net';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startTestIssuer } from '../../apps/api/test/issuer.ts';
import { createTestDatabase, type TestDatabase } from '../../packages/db/src/testing.ts';
import { bootstrap } from '../../packages/domain/src/bootstrap.ts';
import { LocalKeyStore } from '../../packages/domain/src/crypto/local-key-store.ts';
import { caller, each, madeUpAgents, need, timesOf } from './agents.ts';
import {
  inMs,
  Missing,
  percentile,
  readOptions,
  runScript,
  table,
  type Undo,
  type Verdict,
} from './numbers.ts';
import { largestParts, type Profile, profiler } from './profile.ts';

const USAGE = `Usage: node scripts/messages/load.ts [--full | --only <seconds>] [--profile] [--lines 200] [--rate 10] [--seconds 30] [--searches 4] [--memories 500] [--keys 6] [--turns 0] [--database given]
--full      the acceptance test: always 2,000 lines, 50 messages, 4 searches and 30 changes of state a second, 600 seconds, 5,000 memories
--only      the same for this many seconds, with 1,000 memories, which are there sooner: to compare two versions. 60 take about 3 minutes. Never a pass
--profile   also what the API's thread spent its time on: its ten largest parts, and the whole profile in a file that stays
--rate      messages a second; --searches and --turns (a session says idle or working) too
--keys      agent keys the sessions are spread over, as each machine has one
--database  given: the Postgres of the tests (README, "Check it") and not one of the step's size`;

const DEFAULTS = {
  full: false,
  only: 0,
  profile: false,
  lines: 200,
  rate: 10,
  seconds: 30,
  searches: 4,
  memories: 500,
  keys: 6,
  turns: 0,
  database: '',
};
const FULL = {
  lines: 2_000,
  rate: 50,
  seconds: 600,
  searches: 4,
  memories: 5_000,
  keys: 6,
  turns: 30,
};
const FAST_MS = 1_000;
/** The share of the messages, in percent, that must arrive within FAST_MS. */
const NEEDED = 95;
/** What a search may take at its 95th percentile, against what it takes alone. */
const SLOWER = 1.1;
/** The load for each CPU of this machine over which its times say nothing. */
const BUSY = 1.5;
/** The statements a message may cost the server before the script remarks on it. */
const MANY = 50;
const FILES = 4_096;
const ALONE = 100;
/** Sent before those, uncounted: the first ones on a connection cost more. */
const WARM_UP = 20;
/** A connection that rests keeps its last commits to itself for up to 10 seconds. */
const SETTLED_MS = 11_000;

const root = fileURLToPath(new URL('../../', import.meta.url));
const run = promisify(execFile);
const hex = () => randomBytes(4).toString('hex');

/** What to run. The numbers of --full are fixed, and --only has the same but for time and memories. */
export function settingsOf(argv: string[]) {
  const typed = readOptions(argv, USAGE, DEFAULTS);
  const { full, only, database } = typed;
  const isWhole = full || only > 0;
  if (!['', 'given'].includes(database) || typed.lines < 2 || (full && only > 0)) {
    throw new Missing(USAGE);
  }
  if (isWhole && database !== '') {
    throw new Missing(
      "--full and --only are for a Postgres of the step's size: leave --database given out",
    );
  }
  const short = only > 0 ? { seconds: only, memories: 1_000 } : {};
  return { ...typed, ...(isWhole ? FULL : {}), ...short };
}

export type Measured = {
  /** From when a message was due to its arrival, Infinity for one that never came. */
  messages: number[];
  /** What came to another agent than it was for, not as it was sent, or as a second message. */
  wrong: number;
  /** Messages that came, and the server never took the word that they did: it sends them again. */
  unconfirmed: number;
  /** What the server did not take, by what it was and what it said. The senders know. */
  refused: Record<string, number>;
  /** Lines that ended in the middle. */
  ended: number;
  /** Searches before the messages, with them and after them. */
  before: number[];
  during: number[];
  after: number[];
  /** The highest load of the machine, for each CPU. */
  busy: number;
  /** Whether the API and the worker were kept to the step's CPUs and memory. */
  limited: boolean;
  full: boolean;
  /** The seconds of --only, else 0. */
  only: number;
};

export function judge(measured: Measured): Verdict {
  const { messages, wrong, unconfirmed, refused, ended, before, during, after } = measured;
  const { busy, limited, full, only } = measured;
  // What is broken however busy the machine is.
  if (wrong > 0) {
    return `fail: ${wrong} messages came to another agent, or not as they were sent`;
  }
  const lost = messages.filter((time) => time === Number.POSITIVE_INFINITY).length;
  if (lost > 0) return `fail: ${lost} of ${messages.length} messages were lost`;
  if (unconfirmed > 0) {
    return `fail: the server never took the confirmation of ${unconfirmed} messages, so it sends them again`;
  }
  const isWhole = full || only > 0;
  const [first, last] = [percentile(before, 95), percentile(after, 95)];
  const [quicker, slower] = [Math.min(first, last), Math.max(first, last)];
  const loaded = percentile(during, 95);
  if (isWhole && loaded > slower * SLOWER) {
    const none = during.filter((time) => time === Number.POSITIVE_INFINITY).length;
    if (loaded === Number.POSITIVE_INFINITY) {
      return `fail: with messages ${none} of ${during.length} searches did not find their memory, or got no answer`;
    }
    return `fail: with messages 95 of 100 searches took up to ${inMs(loaded)}, and without at most ${inMs(slower)}`;
  }
  // Before the times, and what was refused after a wait: on a machine this busy they are the machine's.
  if (isWhole && busy > BUSY) {
    return `unclear: the machine had a load of ${busy.toFixed(1)} for each CPU, too busy to tell`;
  }
  const what = Object.entries(refused).map(([kind, n]) => `${n} x ${kind}`);
  if (what.length > 0) return `fail: the server refused ${what.join(', ')}`;
  if (ended > 0) return `fail: ${ended} lines ended in the middle`;
  const fast = messages.filter((time) => time <= FAST_MS).length;
  if (fast * 100 < NEEDED * messages.length) {
    return `fail: only ${fast} of ${messages.length} messages arrived within ${FAST_MS} ms`;
  }
  if (!isWhole) return 'pass';
  if (!(slower <= quicker * SLOWER)) {
    return `unclear: searches alone took ${inMs(first)} before and ${inMs(last)} after, so the machine was too busy to tell`;
  }
  const ratio = loaded / percentile([...before, ...after], 95);
  if (!(ratio <= SLOWER)) {
    return `fail: search took ${ratio.toFixed(2)} times as long with messages as without`;
  }
  if (!limited) return 'unclear: the API and the worker ran without the limits of the step';
  if (full) return 'pass';
  return `unclear: nothing was wrong in ${only} seconds, but step 15 takes --full`;
}

// The server.

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** What a Postgres of that size is set to, as far as it counts here: 4 GB is a quarter of its 16. */
const POSTGRES = [
  'shared_buffers=4GB',
  'effective_cache_size=12GB',
  'work_mem=32MB',
  'random_page_cost=1.1',
  'jit=off',
  'max_wal_size=16GB',
  'min_wal_size=1GB',
  'checkpoint_timeout=15min',
  'wal_compression=lz4',
  'shared_preload_libraries=pg_stat_statements',
];

/** A Postgres of the step's size in a container. Answers its admin's URL. */
async function startPostgres(undo: Undo): Promise<string> {
  const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
  const image = /image: (\S+)/.exec(compose)?.[1] as string;
  const password = randomBytes(16).toString('hex');
  const name = `onebrain-load-${hex()}`;
  let starting: Promise<unknown> = Promise.resolve();
  const remove = () => run('docker', ['rm', '--force', '--volumes', name]);
  undo(async () => {
    await starting.catch(() => {}); // stopped in the middle of it, there may be one yet
    await remove();
  });
  for (let tries = 1; ; tries += 1) {
    const port = await freePort();
    const size = ['--cpus', '4', '--memory', '16g', '--shm-size', '2g'];
    const user = ['-e', 'POSTGRES_USER=onebrain', '-e', 'POSTGRES_PASSWORD'];
    const place = ['--name', name, '-p', `127.0.0.1:${port}:5432`];
    const settings = POSTGRES.flatMap((setting) => ['-c', setting]);
    starting = run(
      'docker',
      ['run', '-d', '--rm', ...size, ...user, ...place, image, ...settings],
      {
        env: { ...process.env, POSTGRES_PASSWORD: password },
      },
    );
    try {
      await starting;
    } catch (error) {
      if (tries < 3 && (error as { code?: unknown }).code !== 'ENOENT') {
        await remove().catch(() => {});
        continue;
      }
      throw new Missing('Docker did not start a Postgres. Without it, take --database given');
    }
    // With the address: without one it answers while the image still sets the database up.
    const ready = ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'onebrain'];
    await until('Postgres', 60, () =>
      run('docker', ready).then(
        () => true,
        () => false,
      ),
    );
    return `postgres://onebrain:${password}@127.0.0.1:${port}/onebrain`;
  }
}

async function until(what: string, seconds: number, isSo: () => Promise<boolean>): Promise<void> {
  for (const end = performance.now() + seconds * 1_000; !(await isSo()); await sleep(100)) {
    if (performance.now() > end) throw new Error(`${what} was not ready after ${seconds} seconds`);
  }
}

/** The real API and worker as processes of their own, in the CPUs and memory of the step. */
async function startServers(
  undo: Undo,
  env: Record<string, string>,
  folder: string,
  apiArgs: string[],
) {
  const slice = `onebrainload${hex()}.slice`;
  const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args]);
  const limits = ['CPUQuota=400%', 'MemoryMax=16G'];
  const limited = await systemctl('set-property', '--runtime', slice, ...limits).then(
    () => true,
    () => false,
  );
  if (limited) {
    undo(async () => {
      await systemctl('stop', slice);
      await systemctl('revert', slice);
    });
  }
  const { PATH, HOME, TMPDIR, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS } = process.env;
  const own = { PATH, HOME, TMPDIR, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS };
  const start = (what: string, more: string[] = []) => {
    const node = [process.execPath, ...more, `apps/${what}/src/index.ts`];
    // It becomes the command it is given, so its process id is the server's.
    const inSlice = ['systemd-run', '--user', '--scope', '-q', `--slice=${slice}`, ...node];
    const [command, ...args] = limited ? inSlice : node;
    const log = openSync(join(folder, `${what}.log`), 'w', 0o600);
    const child = spawn(command as string, args, {
      cwd: root,
      env: { ...own, ...env },
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    const gone = new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
    undo(async () => {
      child.kill('SIGTERM');
      await Promise.race([gone, sleep(5_000, undefined, { ref: false })]);
      child.kill('SIGKILL');
      await gone;
    });
    return child;
  };
  const [api, worker] = [start('api', apiArgs), start('worker')];
  await until('The API', 60, async () => {
    if (api.exitCode !== null || worker.exitCode !== null) {
      const what = api.exitCode === null ? 'worker' : 'api';
      const said = readFileSync(join(folder, `${what}.log`), 'utf8')
        .trim()
        .split('\n')
        .slice(-3);
      throw new Error(`The ${what} did not start: ${said.join(' ')}`);
    }
    return fetch(`${env.PUBLIC_URL}/healthz`).then(
      (reply) => reply.ok,
      () => false,
    );
  });
  return { api: api.pid as number, worker: worker.pid as number, limited };
}

// The run.

/** Starts `work` `rate` times a second by the clock, and waits for all of them. */
async function byTheClock(rate: number, seconds: number, work: (due: number) => Promise<void>) {
  const start = performance.now();
  const running: Promise<void>[] = [];
  for (let i = 0; i < rate * seconds; i += 1) {
    const due = start + (i * 1_000) / rate;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    running.push(work(due));
  }
  await Promise.all(running);
}

// What it costs.

type Sql = ReturnType<TestDatabase['connect']>['$client'];

const memoryOf = (pid: number): number => {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    return Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]) / 1_024;
  } catch {
    return Number.NaN; // no /proc on this machine, or the process is gone
  }
};

/** The CPU time a process has used, in seconds: /proc counts it in hundredths. */
const cpuOf = (pid: number): number => {
  try {
    const [user, system] = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ').slice(13);
    return (Number(user) + Number(system)) / 100;
  } catch {
    return Number.NaN;
  }
};

type Counts = { statements: number; commits: number };

/** Until every connection that rests has written its counts. */
export const settled = () => sleep(SETTLED_MS);

/**
 * Stops the worker where it is, and answers what lets it go on. Once a minute it tidies its queues with
 * nine statements to a commit, and Postgres does not say whose commit one is: so it makes none while
 * the API's are counted. Not in the middle of a transaction: whoever waits for a lock of it would wait
 * for good.
 */
export async function holdStill(sql: Sql, worker: number): Promise<() => void> {
  const goOn = () => {
    try {
      process.kill(worker, 'SIGCONT');
    } catch {} // it is gone
  };
  await until('A worker without a transaction', 30, async () => {
    process.kill(worker, 'SIGSTOP');
    await sleep(100); // what it had sent is there by then
    const [row] = await sql`
      select count(*)::int as busy from pg_stat_activity
       where datname = current_database() and usename = 'onebrain_worker' and state <> 'idle'`;
    if (row?.busy !== 0) goOn();
    return row?.busy === 0;
  });
  return goOn;
}

/**
 * The statements of the API and the commits of the database so far, or null where nobody counts.
 * Without those of `sql` itself. The worker has to hold still.
 */
export async function counted(sql: Sql): Promise<Counts | null> {
  await settled();
  const [row] = await sql<Counts[]>`
    select (sum(s.calls) filter (where r.rolname = 'onebrain_app'))::int as statements,
           (d.xact_commit - sum(s.calls) filter (where r.rolname = current_user))::int as commits
      from pg_stat_database d
      join pg_stat_statements s on s.dbid = d.datid
      join pg_roles r on r.oid = s.userid
     where d.datname = current_database() group by d.xact_commit`.catch(() => []);
  return row ?? null;
}

/** Statements are counted from here on. Of this database alone: others on the server count too. */
export const countAnew = (sql: Sql) =>
  sql`select pg_stat_statements_reset(0, (select oid from pg_database
                                           where datname = current_database()), 0)`.catch(() => {});

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 110);

/** The five statements Postgres spent the most time on since the last reset. No values in them. */
const longest = async (sql: Sql): Promise<string[]> =>
  (
    await sql`
      select query, calls::int, total_exec_time as total, mean_exec_time as mean
        from pg_stat_statements where dbid = (select oid from pg_database
             where datname = current_database())
       order by total_exec_time desc limit 5`
  ).map(
    ({ query, calls, total, mean }) =>
      `  ${(total / 1_000).toFixed(1)} s in ${calls} calls of ${mean.toFixed(2)} ms: ${oneLine(query)}`,
  );

const questions = (): string[] =>
  readFileSync(join(root, 'scripts/eval/sets/search-questions.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).question);

/** The searches, each with its place in the list: `note` gives it the memories it has to find. */
type Asked = { question: string; place: number; of: number };
export const finds = (data: unknown, { place, of }: Asked): boolean =>
  [...JSON.stringify(data ?? null).matchAll(/Note (\d+): /g)].some(
    ([, n]) => Number(n) % of === place,
  );

/** The words of a question in another order: as near to it as a memory gets, and never the same. */
function note(n: number, asked: string[]): string {
  const words = (asked[n % asked.length] as string).split(' ');
  const from = 1 + (n % (words.length - 1));
  return `Note ${n}: ${[...words.slice(from), ...words.slice(0, from)].join(' ')}`;
}

export function main(argv: string[]): Promise<number> {
  const began = performance.now();
  const say = (what: string) =>
    console.log(`${Math.round((performance.now() - began) / 1_000)} s: ${what}`);
  return runScript(async (undo) => {
    const given = settingsOf(argv);
    const { full, only, lines, rate, seconds, searches, memories, turns } = given;
    const files = Number(execFileSync('sh', ['-c', 'ulimit -n'], { encoding: 'utf8' }));
    if (files < FILES) {
      throw new Missing(`ulimit -n is ${files} here, and the lines need ${FILES} open files`);
    }

    // The server and the data.
    const folder = mkdtempSync(join(tmpdir(), 'onebrain-load-'));
    undo(() => rmSync(folder, { recursive: true, force: true }));
    const before = process.env.DATABASE_URL;
    if (given.database === '') process.env.DATABASE_URL = await startPostgres(undo);
    const database = await createTestDatabase().finally(() => {
      if (before === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = before;
    });
    undo(database.drop);
    const issuer = await startTestIssuer();
    undo(issuer.stop);
    const kekFile = join(folder, 'kek.key');
    writeFileSync(kekFile, randomBytes(32).toString('base64'), { mode: 0o600 });
    const [port, workerPort] = [await freePort(), await freePort()];
    const url = `http://127.0.0.1:${port}`;
    const profiling = given.profile ? profiler(folder) : null;
    const { api, worker, limited } = await startServers(
      undo,
      {
        DATABASE_APP_URL: database.appUrl,
        DATABASE_WORKER_URL: database.workerUrl,
        PORT: String(port),
        WORKER_PORT: String(workerPort),
        PUBLIC_URL: url,
        EMBED_URL: `http://127.0.0.1:${workerPort}/embed`,
        OIDC_ISSUER: issuer.issuer,
        OIDC_AUDIENCE: issuer.audience,
        ONEBRAIN_KEK_FILE: kekFile,
        EMBEDDINGS: 'fake',
        WORKER_EMBED_TOKEN: randomBytes(32).toString('hex'),
        CHUNK_CONCURRENCY: '8', // as after a restore: the memories are there sooner
        RATE_LIMIT_SEARCHES_PER_MINUTE: '0',
        RATE_LIMIT_WRITES_PER_MINUTE: '0',
      },
      folder,
      profiling?.args ?? [],
    );
    say(
      `API and worker (processes ${api} and ${worker}): ${limited ? '4 CPUs and 16 GB' : 'NO limit, systemd took none'}. Postgres: ${given.database === '' ? '4 CPUs and 16 GB' : 'the given one'}.`,
    );
    const owner = 'admin@test';
    const keyStore = new LocalKeyStore(kekFile);
    const org = { org: 'Kenso', ownerEmail: owner, workspace: 'kenso' };
    await bootstrap({ databaseUrl: database.url, keys: keyStore, ...org });
    const connections = new Agent({ keepAlive: true });
    undo(() => connections.destroy());
    const call = caller(url, connections);
    const token = await issuer.token(owner);
    const setting = { agentMessages: true };
    await need(call('PATCH', '/v1/workspaces/kenso', token, setting), 'Switching messages on');
    const keys: string[] = [];
    for (let i = 0; i < given.keys; i += 1) {
      const made = await need(call('POST', 'agents', token, { name: `m-${i}`, owner }), 'An agent');
      const { key } = await need(call('POST', `agents/${made.id}/keys`, token, {}), 'A key');
      keys.push(key as string);
    }
    const keyAt = (i: number) => keys[i % keys.length] as string;
    const listed = questions();
    const notes = Array.from({ length: memories }, (_, n) => note(n, listed));
    await each(notes, (text, i) => need(call('POST', 'memories', keyAt(i), { text }), 'A memory'));
    say(`${memories} memories are saved. Waiting until search has them.`);
    const admin = database.connect('admin').$client;
    // All of them, and not the last one: the worker has several in hand at once.
    await until('The search', 600, async () => {
      const [row] = await admin`
        select count(distinct c.owner_id)::int as n from chunks c
          join chunk_embeddings e on e.chunk_id = c.id where c.owner_kind = 'memory'`;
      return row?.n === memories;
    });
    await admin`vacuum analyze`; // as autovacuum does, but not in the middle of the run
    await admin`create extension if not exists pg_stat_statements`.catch(() => {});
    // One that finds nothing costs less, and then nobody sees when search stops finding.
    const asked: Asked[] = [];
    await each(listed, async (question, place) => {
      const one = { question, place, of: listed.length };
      const { data } = await need(
        call('POST', 'search', keyAt(0), { query: question }),
        'A search',
      );
      if (finds(data, one)) asked.push(one);
    });
    if (asked.length === 0) throw new Error('No question finds its memory');
    say(
      `${memories} memories are there, and ${asked.length} of ${listed.length} questions find theirs: only those are asked. One message at a time, ${ALONE} of them.`,
    );

    // 1. One message at a time, for what it costs.
    const agents = madeUpAgents(url, call, keys);
    undo(agents.close);
    const { count, refused, refuse } = agents;
    const pair = [await agents.alone(), await agents.alone()] as const;
    let start: Counts | null = null;
    const goOn = await holdStill(admin, worker);
    undo(goOn); // stopped, it would not hear that it has to end
    for (let i = -WARM_UP; i < ALONE; i += 1) {
      if (i === 0) start = await counted(admin);
      const one = await agents.send(performance.now(), pair);
      await agents.settle();
      const broken =
        (one.refused && 'the server refused a message') ||
        (count.wrong > 0 && 'a message came to another agent, or not as it was sent') ||
        (one.at === null && 'a message was lost') ||
        (agents.unconfirmed() > 0 && 'the server did not take a confirmation');
      if (broken) return `fail: ${broken}, with nothing else going on`;
    }
    const end = await counted(admin);
    goOn();
    const alone = timesOf(agents.sent.slice(WARM_UP));

    // 2. Searches alone.
    let busiest = 0;
    const look = () => {
      busiest = Math.max(busiest, (loadavg()[0] as number) / cpus().length);
    };
    look();
    const looking = setInterval(look, 5_000);
    undo(() => clearInterval(looking));
    let next = 0;
    const searchFor = async (duration: number, times: number[]) =>
      byTheClock(searches, duration, async (due) => {
        next += 1;
        const one = asked[next % asked.length] as Asked;
        const { status, body } = await call('POST', 'search', keyAt(next), { query: one.question });
        const isThere = status === 200 && finds(body.data, one);
        if (!isThere) refuse('search', status === 200 ? 'its memory was not found' : status);
        times.push(isThere ? performance.now() - due : Number.POSITIVE_INFINITY);
      });
    const quiet = seconds / 5;
    const searched = { before: [] as number[], during: [] as number[], after: [] as number[] };
    say(`Searches alone, for ${quiet} seconds.`);
    await searchFor(quiet, searched.before);

    // 3. The lines.
    const memory = [memoryOf(api)];
    await agents.start(lines);
    memory.push(memoryOf(api));
    await countAnew(admin);

    // 4. Messages and searches.
    say(`${lines} lines are open. Messages and searches, for ${seconds} seconds.`);
    const cpu = { used: cpuOf(api), at: performance.now() };
    profiling?.start(api);
    const turned: number[] = [];
    await Promise.all([
      searchFor(seconds, searched.during),
      byTheClock(rate, seconds, agents.message),
      byTheClock(turns, seconds, async (due) => {
        const isTaken = await agents.turn();
        turned.push(isTaken ? performance.now() - due : Number.POSITIVE_INFINITY);
      }),
    ]);
    const busyApi = (cpuOf(api) - cpu.used) / ((performance.now() - cpu.at) / 1_000);
    const profile = await profiling?.stop(api);
    await agents.settle();
    const sent = agents.sent.slice(WARM_UP + ALONE);
    const messages = timesOf(sent);
    const unconfirmed = agents.unconfirmed();
    const spent = end && (await longest(admin));
    const { ended } = count;

    // 5. Searches alone again.
    agents.close();
    await sleep(5_000);
    say(`The lines are closed. Searches alone again, for ${quiet} seconds.`);
    await searchFor(quiet, searched.after);

    // What came out.
    const p95 = (times: number[]) => percentile(times, 95);
    const ratio = p95(searched.during) / p95([...searched.before, ...searched.after]);
    const lost = messages.filter((time) => time === Number.POSITIVE_INFINITY).length;
    const slow = messages.filter((time) => time > FAST_MS).length;
    const [empty, filled] = memory as [number, number];
    const statements = start && end ? (end.statements - start.statements) / ALONE : 0;
    const commits = start && end ? (end.commits - start.commits) / ALONE : 0;
    const report = [
      '',
      table({
        'one message at a time': alone,
        [`a message, ${rate} a second`]: messages,
        'a search alone, before': searched.before,
        'a search with messages': searched.during,
        'a search alone, after': searched.after,
        ...(turns > 0 ? { [`idle or working, ${turns} a second`]: turned } : {}),
      }),
      '',
      `Messages: ${sent.length} sent, ${sent.length - messages.length} refused, ${lost} lost, ${slow - lost} later than ${FAST_MS} ms, ${count.wrong} came wrong, ${count.twice} came twice, ${unconfirmed} never confirmed`,
      `Of them ${count.questions} questions and ${count.answers} answers`,
      `Refused: ${
        Object.entries(refused)
          .map(([kind, n]) => `${n} x ${kind}`)
          .join(', ') || 'nothing'
      }. Lines that ended: ${ended}`,
      start && end
        ? `One message costs ${statements.toFixed(1)} statements and ${commits.toFixed(1)} commits${statements > MANY ? `. That is more than ${MANY}: look at what was added` : ''}`
        : 'What one message costs: nobody counts on this Postgres (pg_stat_statements)',
      `The API: ${empty.toFixed(0)} MB before the lines, ${filled.toFixed(0)} MB with them, ${(((filled - empty) * 1_024) / lines).toFixed(0)} KB for each`,
      `The API used ${busyApi.toFixed(2)} of a CPU with messages. Its JavaScript has one thread, so 1 is about its limit`,
      `Search with messages: ${Number.isFinite(ratio) ? `${ratio.toFixed(2)} times what it takes alone, at the 95th percentile` : 'more than 1 in 20 failed'}${full || only > 0 ? '' : '. Only --full judges it'}`,
      `Highest load of the machine: ${busiest.toFixed(2)} for each CPU`,
      ...(spent ? ['Where Postgres spent its time with messages:', ...spent] : []),
      ...(profile ? describeProfile(profile, sent.length) : []),
      '',
    ];
    console.log(report.join('\n'));
    return judge({
      ...{ messages, wrong: count.wrong, unconfirmed, refused, ended, ...searched },
      ...{ busy: busiest, limited, full, only },
    });
  });
}

/** The profile in ten lines, and the file with all of it, for the DevTools of Chrome. */
function describeProfile(profile: Profile, messages: number): string[] {
  const { worked, parts } = largestParts(profile, root);
  const file = join(tmpdir(), `onebrain-load-${hex()}.cpuprofile`);
  writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  return [
    `The API's thread worked ${worked.toFixed(1)} s with messages, ${((worked * 1_000) / messages).toFixed(1)} ms for each with the searches in it. Its largest parts:`,
    ...parts.map(({ share, what, where }) => `  ${(share * 100).toFixed(1)}% ${what}, ${where}`),
    `The whole profile, which stays: ${file}`,
  ];
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(), 5_000).unref();
  });
}
