import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import {
  createQueue,
  type Env,
  JOB_PAYLOADS,
  type KeyStore,
  loadEnv,
  openOriginals,
  QUEUES,
  type QueueName,
  sendJob,
} from '@onebrain/core';
import { closeDb, createDb, type Db, type Sql } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import {
  authenticateAgentKey,
  type Ctx,
  createEmbedder,
  decryptField,
  type Improvement,
  LocalKeyStore,
  rollupActivity,
  rollupQuality,
} from '@onebrain/domain';
import { createOneBrainClient, type OneBrainClient } from '@useonebrain/sdk';
import { expect } from 'vitest';
import { bootstrap } from '../../../../packages/domain/src/bootstrap.ts';
import { testCaller } from '../../../../packages/domain/test/helpers.ts';
import { storeProposal } from '../../../../packages/domain/test/improvements/fixture.ts';
import {
  type StoredChange,
  storeLoopChange,
} from '../../../../packages/domain/test/loop/stored-change.ts';
import {
  fakeModelClient,
  startFakeModel,
} from '../../../../packages/domain/test/models/fake-model.ts';
import { jobs } from '../../../worker/src/jobs/index.ts';
import { closeLoopDeps, getLoopDeps } from '../../../worker/src/loop.ts';
import type { JobDeps } from '../../../worker/src/work.ts';
import { createApp } from '../../src/app.ts';
import { createOidcIdentityProvider } from '../../src/auth.ts';
import { startTestIssuer } from '../issuer.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

export type FakeModel = Awaited<ReturnType<typeof startFakeModel>>;
/** The prices of both fake endpoints, in USD per million tokens. boot-image.sh sets the same. */
export const FAKE_MODEL_PRICES = { input: 1, cachedInput: 0.5, output: 2 };
/** The calibration the `fake` entry carries as a verifier (S-tier D8). boot-image.sh sets the same. */
const FAKE_CALIBRATION = { precision: 0.95, items: 100, measuredAt: '2026-11-22' };
/**
 * MODEL_ENDPOINTS for a fake model at `url`: `fake`, calibrated as a verifier;
 * `fake-uncalibrated`, the same server with no calibration; and `fake-down`, which always
 * answers 503.
 */
const modelEndpoints = (url: string) =>
  JSON.stringify(
    (
      [
        ['fake', '/v1', true],
        ['fake-uncalibrated', '/v1', false],
        ['fake-down', '/down/v1', false],
      ] as const
    ).map(([name, path, calibrated]) => ({
      name,
      url: `${url}${path}`,
      shape: 'openai',
      model: 'fake-model',
      keyEnv: 'FAKE_MODEL_KEY',
      batch: 'openai',
      prices: FAKE_MODEL_PRICES,
      ...(calibrated ? { verifier: FAKE_CALIBRATION } : {}),
    })),
  );

export type Stack = {
  url: string;
  /**
   * `client`: the token's azp, the web app's unless given, null for none. `issuedAt`: its iat in
   * seconds, now unless given. Both in process only.
   */
  token(
    email: string,
    options?: { client?: string | null; issuedAt?: number; subject?: string },
  ): Promise<string>;
  api(token: string): OneBrainClient;
  bootstrap(
    org: string,
    ownerEmail: string,
    workspaceSlug?: string,
  ): Promise<{ organizationId: string }>;
  runJobs(): Promise<void>;
  /** The fake model: script its answers, read the calls it received. */
  model: FakeModel;
  /** Runs one loop-tick, then every job it queued (extract, merge, chunk, ...), until none is left. */
  tick(): Promise<void>;
  /**
   * Runs the daily audit-anchor job now: the worker appends each workspace's head to the anchor
   * file, which the API reads in GET audit/verify. Only this writes anchors in a test.
   */
  anchor(): Promise<void>;
  /**
   * Runs one queue now: when its job takes the empty payload (activity-rollup, originals-sweep,
   * loop-tick, ...), that job once; then every queued job until none is left. For a queue whose
   * job needs a payload (chunk), only the draining: runQueue('chunk') is "wait until indexed".
   * activity-rollup and quality-rollup count here, not through their queue: the worker retired both
   * jobs (DEV-32597), and the routes that read the counts still answer, so a test still fills them.
   */
  runQueue(name: QueueName): Promise<void>;
  adminSql: Sql;
  /** Admin connection to the stack's database. */
  adminUrl: string;
  /** The same database as onebrain_app. */
  appUrl: string;
  /** The same database as onebrain_worker. */
  workerUrl: string;
  /** The same database as onebrain_loop. */
  loopUrl: string;
  /**
   * One encrypted column value in the clear, read with the stack's own key file: what a test
   * compares when no route returns the value yet. `column` is '<table>.<column>', `rowId` the id
   * of the row the value was read from.
   */
  decrypt(workspaceId: string, column: string, rowId: string, bytes: Uint8Array): Promise<string>;
  /**
   * Stores a proposal as a write with this token or key made one until DEV-32642, and answers it:
   * what a test of the proposals already stored starts from. No route makes one any more. The
   * workspace is kenso unless named.
   */
  propose(
    bearer: string,
    input: Parameters<typeof storeProposal>[2],
    workspace?: string,
  ): Promise<Improvement>;
  /**
   * Stores a change as the loop made one until DEV-32643, runs the job an applied one queues, and
   * answers its id: what a test of the changes already stored starts from. No tick makes one any
   * more. The loop must have been switched on. The workspace is kenso unless named.
   */
  loopChange(change: StoredChange, workspace?: string): Promise<string>;
  /** The API's own context, in process only: a test can build a second app on it. */
  ctx?: Ctx;
  stop(): Promise<void>;
};

/**
 * A database, the test issuer, the API on a local port and the worker's job handlers, all in this
 * process. With ONEBRAIN_ACCEPTANCE_API_URL set, it attaches to a running API and worker instead.
 * The API has the test issuer's client id (OIDC_WEB_CLIENT_ID), so a browser can sign in to the
 * admin page: the browser tests' stack, apps/web/e2e/stack.ts.
 */
export async function startStack(): Promise<Stack> {
  if (process.env.ONEBRAIN_ACCEPTANCE_API_URL) return attachStack();
  const database = await createTestDatabase();
  const issuer = await startTestIssuer();
  const folders: string[] = [];
  const makeFolder = (name: string) => {
    const folder = mkdtempSync(join(tmpdir(), name));
    folders.push(folder);
    return folder;
  };
  const kekFile = join(makeFolder('onebrain-kek-'), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  // The worker's handlers append to it and the API reads it, as on the server. Absent until anchor().
  const anchorFile = join(makeFolder('onebrain-anchors-'), 'audit-anchors.log');
  // The originals' directory, one per stack: the API writes it and the worker's handlers sweep it.
  const originalsDir = makeFolder('onebrain-originals-');

  // Listening first, so PUBLIC_URL can name the port. The app is built right after.
  let app: ReturnType<typeof createApp> | undefined;
  let server: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve(
      {
        fetch: (request) => (app as ReturnType<typeof createApp>).fetch(request),
        port: 0,
        hostname: '127.0.0.1',
      },
      (info) => resolve(info.port),
    );
  });
  const url = `http://127.0.0.1:${port}`;

  // The loop's only model endpoint here. serverKey() reads the key from the process at call time,
  // and it is never a literal in a file.
  const model = await startFakeModel();
  process.env.FAKE_MODEL_KEY = ['fake', 'model', randomBytes(6).toString('hex')].join('-');
  const env = loadEnv({
    DATABASE_URL: database.url,
    DATABASE_APP_URL: database.appUrl,
    DATABASE_WORKER_URL: database.workerUrl,
    DATABASE_LOOP_URL: database.loopUrl,
    MODEL_ENDPOINTS: modelEndpoints(model.url),
    MODEL_DEFAULT: 'fake',
    MODEL_ALLOW_PRIVATE: 'true',
    PUBLIC_URL: url,
    OIDC_ISSUER: issuer.issuer,
    OIDC_AUDIENCE: issuer.audience,
    ONEBRAIN_KEK_FILE: kekFile,
    EMBEDDINGS: 'fake',
    AUDIT_ANCHOR_FILE: anchorFile,
    ORIGINALS_DIR: originalsDir,
    ORIGINALS_MIN_FREE_BYTES: '0', // no floor: a test must not depend on the machine's disk
    // The client people sign in with: issuer.token() stamps it as azp, so a test's person is on 'rest' (tier 1).
    OIDC_WEB_CLIENT_ID: issuer.clientId,
    // Every page of the browser tests comes from 127.0.0.1, so the per-address limit of the
    // session routes would count the whole suite as one visitor. session.test.ts turns it on.
    RATE_LIMIT_SESSION_PER_MINUTE: '0',
  });

  // Small pools that database.drop() closes: many test files share one Postgres.
  const admin = database.connect('admin');
  const appDb = database.connect('app');
  const workerDb = database.connect('worker');
  const keys = new LocalKeyStore(kekFile);
  const files = await openOriginals(env);
  const pending: { name: string; data: unknown }[] = [];
  // Records what the API and the jobs send instead of talking to pg-boss; runJobs() plays it back.
  const send = async (name: string, data?: unknown) => {
    pending.push({ name, data });
    return 'job';
  };
  // Many jobs in one statement (a folder delete's): each recorded as send records it.
  const insert = async (name: string, jobs: { data?: unknown }[]) => {
    for (const job of jobs) await send(name, job.data);
    return null;
  };
  const ctx: Ctx = {
    db: appDb,
    queue: { send, insert } as unknown as Ctx['queue'],
    keys,
    identity: createOidcIdentityProvider(env),
    embed: createEmbedder(env),
    env,
    ...(files ? { files } : {}),
  };
  // With the recording queue, so what a loop job sends (the next job of its chain) is played back too.
  const workerDeps = {
    db: workerDb,
    keys,
    env,
    queue: { send, insert },
    ...(files ? { files } : {}),
  } as unknown as JobDeps;
  // Runs every job sent so far, in order, through the worker's own handlers, and the jobs those send.
  const runJobs = async () => {
    for (let job = pending.shift(); job; job = pending.shift()) {
      await jobs[job.name as QueueName](workerDeps, job.data);
    }
  };

  app = createApp({ ctx });

  return {
    url,
    token: issuer.token,
    api: (token) => createOneBrainClient({ baseUrl: url, token }),
    bootstrap: (org, ownerEmail, workspaceSlug) =>
      bootstrap({
        databaseUrl: database.url,
        keys,
        org,
        ownerEmail,
        ...(workspaceSlug ? { workspace: workspaceSlug } : {}),
      }),
    runJobs,
    model,
    tick: async () => {
      await jobs[QUEUES.loopTick](workerDeps, {});
      await runJobs();
    },
    anchor: () => jobs[QUEUES.auditAnchor](workerDeps, {}),
    runQueue: async (name) => {
      if (!(await countRetired(name, workerDeps)) && JOB_PAYLOADS[name].safeParse({}).success) {
        await jobs[name](workerDeps, {});
      }
      await runJobs();
    },
    adminSql: admin.$client,
    adminUrl: database.url,
    appUrl: database.appUrl,
    workerUrl: database.workerUrl,
    loopUrl: database.loopUrl,
    decrypt: (workspaceId, column, rowId, bytes) =>
      admin.transaction((tx) => decryptField(tx, { keys }, workspaceId, column, rowId, bytes)),
    propose: (...proposal) => proposeAs(admin.$client, ctx, ...proposal),
    loopChange: async (...change) => {
      const id = await changeAsLoop(admin.$client, workerDeps, ...change);
      await runJobs();
      return id;
    },
    ctx,
    stop: async () => {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      await issuer.stop();
      await model.stop();
      await closeLoopDeps(); // the loop handlers' own pool
      await database.drop();
      for (const folder of folders) rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** Stack.propose for both modes: signs the bearer in to the workspace and stores the row. */
async function proposeAs(
  adminSql: Sql,
  parts: Pick<Ctx, 'db' | 'keys' | 'env'>,
  bearer: string,
  input: Parameters<typeof storeProposal>[2],
  workspace = 'kenso',
): Promise<Improvement> {
  // Storing a proposal queues nothing, embeds nothing and signs nobody in.
  const ctx = parts as Ctx;
  if (bearer.startsWith('ob_')) {
    const agent = await authenticateAgentKey(ctx, bearer, workspace, 'rest');
    return (await storeProposal(ctx, agent, input)).improvement;
  }
  // The test issuer's own token: its email names the person, and nothing here needs it verified.
  const claims = JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString());
  const [person] = await adminSql`
    select p.id, m.role, m.workspace_id from principals p
      join workspace_members m on m.principal_id = p.id
      join workspaces w on w.id = m.workspace_id
     where p.email = ${claims.email} and w.slug = ${workspace}`;
  if (!person) throw new Error(`${claims.email} is not a member of ${workspace}`);
  const caller = testCaller({
    principalId: person.id,
    email: claims.email,
    workspaceId: person.workspace_id,
    role: person.role,
  });
  return (await storeProposal(ctx, caller, input)).improvement;
}

/** Stack.loopChange for both modes, on the loop's own pool, which stop() closes. */
async function changeAsLoop(
  adminSql: Sql,
  parts: JobDeps,
  change: StoredChange,
  workspace = 'kenso',
): Promise<string> {
  const deps = getLoopDeps(parts);
  const [found] = await adminSql`select id from workspaces where slug = ${workspace}`;
  if (!deps || !found) throw new Error(`no loop in ${workspace}`);
  return storeLoopChange(deps, found.id, change);
}

const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/**
 * Runs `run` again when Postgres refused it over a lock: a deadlock (40P01) or a lock timeout
 * (55P03). Waits `waitMs` between tries and throws the last error after `tries`. Any other error
 * is thrown at once.
 */
export async function retryOnDeadlock<T>(
  run: () => Promise<T>,
  { tries, waitMs }: { tries: number; waitMs: number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (attempt >= tries || (code !== '40P01' && code !== '55P03')) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/** The two counts no job runs any more, on the worker's connection; false for any other queue. */
async function countRetired(name: QueueName, deps: { db: Db; env: Env; keys: KeyStore }) {
  if (name === QUEUES.activityRollup) await rollupActivity(deps);
  else if (name === QUEUES.qualityRollup) await rollupQuality(deps);
  else return false;
  return true;
}

/**
 * Empties every table in public and every queued job, so each file starts as on a new database.
 * The image's worker may still run a loop job of the file before: its transaction and the
 * truncate can each hold a lock the other waits for, and Postgres then kills one of them. The
 * statement changes nothing until it commits, so it is safe to run again.
 */
async function emptyDatabase(adminSql: Sql): Promise<void> {
  const again = { tries: 10, waitMs: 200 };
  await retryOnDeadlock(
    () =>
      adminSql.unsafe(`do $$
    declare tables text;
    begin
      select string_agg(format('%I.%I', schemaname, tablename), ', ') into tables
        from pg_tables where schemaname = 'public';
      if tables is not null then execute 'truncate table ' || tables || ' cascade'; end if;
    end $$`),
    again,
  );
  await retryOnDeadlock(() => adminSql.unsafe('delete from pgboss.job'), again);
}

// A loop handler sends the next job of its chain before it returns, so the count never reaches
// zero while work is left.
const WAITED = [
  'audit-anchor',
  'chunk',
  'rebuild-index',
  'key-revoke',
  'loop-tick',
  'loop-extract',
  'loop-merge',
  'loop-propose',
  'loop-batch',
  'loop-run',
  'loop-source', // a capture's: it sends loop-extract before it returns (DEV-32621)
  'originals-sweep',
  'activity-rollup',
  'memory-verify',
  'usage-rollup',
  'dream-tick',
  'dream-folder',
  'quality-judge',
  'quality-rollup',
  'erasure',
  'digest-email',
  'chunk-context',
  'loop-settle',
  'folder-profiles',
  // The rules' (DEV-32619). A job of a rule that goes on in a new one sends it before it returns.
  'access-check',
  'access-apply',
  'message-check-older', // DEV-34665: the same of the messages from before a rule
  'message-check-board', // it sends message-check-older before it returns
  'message-summary-tick', // it sends message-summary before it returns (DEV-33779)
  'message-summary',
];

/** The image's worker runs the jobs; wait until it has done them all. */
async function waitForJobs(adminSql: Sql): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const [row] = await adminSql`select count(*)::int as n from pgboss.job
      where name = any(${WAITED}) and state in ('created', 'retry', 'active')`;
    if (row?.n === 0) break;
    if (Date.now() > deadline) throw new Error('queued jobs did not finish within 60 seconds');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const failed = await adminSql`select name from pgboss.job
    where name = any(${WAITED}) and state = 'failed'`;
  if (failed.length > 0)
    throw new Error(`failed jobs: ${failed.map((job) => job.name).join(', ')}`);
}

/** The external mode: the image's API and worker, the standalone issuer, the job's database. */
async function attachStack(): Promise<Stack> {
  const url = need('ONEBRAIN_ACCEPTANCE_API_URL').replace(/\/+$/, '');
  const issuerUrl = need('ONEBRAIN_ACCEPTANCE_ISSUER_URL').replace(/\/+$/, '');
  const adminUrl = need('DATABASE_URL');
  const appUrl = need('DATABASE_APP_URL');
  // Printed by boot-image.sh for this process only: the containers get their own settings.
  const workerUrl = need('ONEBRAIN_ACCEPTANCE_WORKER_URL');
  const loopUrl = need('ONEBRAIN_ACCEPTANCE_LOOP_URL');
  const keys = new LocalKeyStore(need('ONEBRAIN_KEK_FILE'));
  // No TestDatabase owns this database, so the stack opens and closes its own small pool.
  const admin = createDb(adminUrl, { max: 2 });
  // The image's worker schedules loop-tick and loop-batch itself. Every loop test drives tick() on
  // its own, so no scheduled one may land between two of its steps (a grant and an accept, say).
  // The same for the daily audit-anchor: only anchor() writes anchors in a test.
  // The same for the originals sweep and the activity rollup: only runQueue() runs them in a test.
  // The six scheduled S-tier jobs too, and loop-settle: only runQueue() settles where the loop is off.
  // And the verifier calibration, which would call the fake model, and the folder profiles, which
  // would tune a folder map between two steps of a test. And the message board's two minutes, its
  // summaries and its check of the messages (DEV-36092), which would take the answers a test scripted.
  // Deleted before the jobs, so none is queued after. The worker writes them again only when it starts.
  await admin.$client`delete from pgboss.schedule where name = any(${[
    QUEUES.loopTick,
    QUEUES.loopBatch,
    QUEUES.loopSettle,
    QUEUES.auditAnchor,
    QUEUES.originalsSweep,
    QUEUES.activityRollup,
    QUEUES.usageRollup,
    QUEUES.dreamTick,
    QUEUES.chunkContext,
    QUEUES.qualityJudge,
    QUEUES.qualityRollup,
    QUEUES.digestEmail,
    QUEUES.verifierCalibrate,
    QUEUES.folderProfiles,
    QUEUES.messageSummaryTick,
    QUEUES.messageCheckBoard,
  ]})`;
  await emptyDatabase(admin.$client);
  // boot-image.sh started the fake model. It outlives a test file: start clean.
  const model = fakeModelClient(need('ONEBRAIN_ACCEPTANCE_MODEL_URL').replace(/\/+$/, ''));
  await model.reset();
  // Sends as the API does. Started on first use, stopped with the stack.
  let sender: ReturnType<typeof createQueue> | undefined;
  const queue = async () => {
    if (!sender) {
      sender = createQueue(appUrl, 'sender');
      sender.on('error', () => {});
      await sender.start();
    }
    return sender;
  };
  // As the API's role, for propose(). Opened on first use, closed with the stack.
  let proposer: Db | undefined;
  return {
    url,
    token: async (email) => {
      const response = await fetch(`${issuerUrl}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      if (!response.ok) throw new Error(`the test issuer answered ${response.status}`);
      return ((await response.json()) as { access_token: string }).access_token;
    },
    api: (token) => createOneBrainClient({ baseUrl: url, token }),
    bootstrap: (org, ownerEmail, workspaceSlug) =>
      bootstrap({
        databaseUrl: adminUrl,
        keys,
        org,
        ownerEmail,
        ...(workspaceSlug ? { workspace: workspaceSlug } : {}),
      }),
    runJobs: () => waitForJobs(admin.$client),
    model,
    // The loop's schedules are deleted above, so only this tick runs.
    tick: async () => {
      await sendJob(await queue(), QUEUES.loopTick, {});
      await waitForJobs(admin.$client);
    },
    // The image's worker appends to the file its API reads (boot-image.sh mounts one volume in both).
    anchor: async () => {
      await sendJob(await queue(), QUEUES.auditAnchor, {});
      await waitForJobs(admin.$client);
    },
    // The image's worker runs it: its API and worker share one originals directory (boot-image.sh).
    runQueue: async (name) => {
      const db = createDb(workerUrl, { max: 1 });
      const counted = await countRetired(name, { db, env: loadEnv({}), keys }).finally(() =>
        closeDb(db),
      );
      if (!counted && JOB_PAYLOADS[name].safeParse({}).success) {
        await sendJob(await queue(), name as typeof QUEUES.originalsSweep, {});
      }
      await waitForJobs(admin.$client);
    },
    adminSql: admin.$client,
    adminUrl,
    appUrl,
    workerUrl,
    loopUrl,
    decrypt: (workspaceId, column, rowId, bytes) =>
      admin.transaction((tx) => decryptField(tx, { keys }, workspaceId, column, rowId, bytes)),
    propose: (...proposal) => {
      proposer ??= createDb(appUrl, { max: 1 });
      return proposeAs(admin.$client, { db: proposer, keys, env: loadEnv({}) }, ...proposal);
    },
    // Straight to the database as the loop's role; the image's worker runs the chunk job.
    loopChange: async (...change) => {
      const parts = { keys, env: loadEnv({ DATABASE_LOOP_URL: loopUrl }), queue: await queue() };
      const id = await changeAsLoop(admin.$client, parts as unknown as JobDeps, ...change);
      await waitForJobs(admin.$client);
      return id;
    },
    stop: async () => {
      await sender?.stop({ graceful: false });
      if (proposer) await closeDb(proposer);
      await closeLoopDeps(); // loopChange()'s pool
      await closeDb(admin);
    },
  };
}

// biome-ignore lint/suspicious/noExplicitAny: acceptance tests read JSON loosely and check it with expect
export type Json = any;

/**
 * GET audit/verify's `anchors` for a workspace no anchor() covered: null while the stack's anchor
 * file does not exist yet, else none of this workspace's lines. The image's file outlives a test
 * file, so a later file sees the other.
 */
export const unanchored = () =>
  expect.toBeOneOf([null, { checked: 0, lastSeq: null, lastAt: null }]);
export type Reply = { status: number; body: Json; headers: Headers };
export type Rest = {
  get(path: string): Promise<Reply>;
  post(path: string, body?: unknown): Promise<Reply>;
  put(path: string, body: unknown): Promise<Reply>;
  patch(path: string, body: unknown): Promise<Reply>;
  del(path: string): Promise<Reply>;
};

/** Plain HTTP against the stack, so a step checks status codes and bodies as the spec states them. */
export function rest(stack: Stack, token: string | null, workspace = 'kenso'): Rest {
  const send = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const url = path.startsWith('/')
      ? `${stack.url}${path}`
      : `${stack.url}/v1/workspaces/${workspace}/${path}`;
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Json = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Not JSON (a zip, an empty 204): keep the text.
    }
    return { status: response.status, body: parsed, headers: response.headers };
  };
  return {
    get: (path) => send('GET', path),
    post: (path, body) => send('POST', path, body),
    put: (path, body) => send('PUT', path, body),
    patch: (path, body) => send('PATCH', path, body),
    del: (path) => send('DELETE', path),
  };
}

/**
 * Runs the onebrain CLI against the stack in a clean environment. Asynchronous on purpose: the
 * API may run in this process, and a synchronous spawn would block it.
 */
export function runCli(
  stack: Stack,
  args: string[],
  options: {
    token?: string;
    apiKey?: string;
    home?: string;
    workspace?: string;
    /** What the command reads from its standard input, such as a key. */
    stdin?: string;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: options.home ?? mkdtempSync(join(tmpdir(), 'onebrain-cli-')),
    ONEBRAIN_URL: stack.url,
  };
  if (options.apiKey) env.ONEBRAIN_API_KEY = options.apiKey;
  if (options.token) {
    env.ONEBRAIN_TOKEN = options.token;
    env.ONEBRAIN_WORKSPACE = options.workspace ?? 'kenso';
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'apps/cli/src/index.ts'), ...args], {
      cwd: repoRoot,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
  });
}

/**
 * The setup of the loop's acceptance test: workspace kenso with admin@test, the editors a@test and
 * b@test, the group acme-team with a@test, the restricted folder clients/acme with edit for the
 * group, and clients/acme/overview.md saying "Renewal is in March." The loop stays off. Answers the
 * three tokens.
 */
export async function setupKenso(stack: Stack): Promise<{ admin: string; a: string; b: string }> {
  await stack.bootstrap('Kenso', 'admin@test');
  const [admin, a, b] = (await Promise.all(
    ['admin@test', 'a@test', 'b@test'].map((email) => stack.token(email)),
  )) as [string, string, string];
  const commands = [
    ['admin', 'workspace', 'create', 'kenso'],
    ['admin', 'members', 'add', 'a@test', '--role', 'editor'],
    ['admin', 'members', 'add', 'b@test', '--role', 'editor'],
    ['admin', 'groups', 'create', 'acme-team'],
    ['admin', 'groups', 'add', 'acme-team', 'a@test'],
  ];
  for (const args of commands) {
    const result = await runCli(stack, args, { token: admin });
    if (result.code !== 0) throw new Error(`${args.join(' ')}: ${result.stderr}`);
  }
  const check = (what: string, reply: Reply, status: number) => {
    if (reply.status !== status) {
      throw new Error(`${what}: ${reply.status} ${JSON.stringify(reply.body)}`);
    }
  };
  check(
    'folder',
    await rest(stack, admin).post('folders', {
      path: 'clients/acme',
      access: 'restricted',
      // Every loop file that has a person decide a proposal works in this folder (S-tier D1: with
      // no policy a folder is direct).
      writePolicy: 'review',
    }),
    201,
  );
  check(
    'grant',
    await rest(stack, admin).put('grants', {
      path: 'clients/acme',
      group: 'acme-team',
      role: 'edit',
    }),
    200,
  );
  check(
    'overview',
    await rest(stack, a).put('files', {
      path: 'clients/acme/overview.md',
      body: '# Acme\nRenewal is in March.',
      baseVersion: 0,
    }),
    200,
  );
  await stack.runJobs();
  return { admin, a, b };
}

/** POST sources as the session-end hook does: multipart, a session (or an upload) into a folder, or private to the caller. */
export async function postSession(
  stack: Stack,
  token: string,
  content: string,
  options: {
    folder?: string;
    private?: boolean;
    kind?: 'session' | 'upload';
    workspace?: string;
    /** The repository the session was worked in (DEV-20545): the folder map files it by this. */
    repo?: string;
  } = {},
): Promise<Reply> {
  const form = new FormData();
  form.append('kind', options.kind ?? 'session');
  if (options.folder) form.append('folder', options.folder);
  if (options.private) form.append('visibility', 'private');
  if (options.repo) form.append('repo', options.repo);
  form.append('content', new File([content], 'session.txt', { type: 'text/plain' }));
  const response = await fetch(
    `${stack.url}/v1/workspaces/${options.workspace ?? 'kenso'}/sources`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form },
  );
  return { status: response.status, body: await response.json(), headers: response.headers };
}
