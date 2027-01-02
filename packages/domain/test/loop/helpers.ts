import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JobInserter, loadEnv } from '@onebrain/core';
import type { Caller, Db, Sql, Tx } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { getTableName, type SQL, sql, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { createWorkspaceKey, encryptField, LocalKeyStore } from '../../src/crypto/index.ts';
import { loadLoopState } from '../../src/loop/guard.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { createFakeProvider } from '../../src/models/fake.ts';
import type { Ctx, LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export const FAKE_PRICES = { input: 1, cachedInput: 0.5, output: 2 };

/**
 * A 1,024-long unit vector near one axis. With no tilt it is the axis itself. With tilt t it leans
 * toward the next axis, and its cosine with axisVector(axis) is 1 / sqrt(1 + t * t): 0.5 gives
 * 0.894, 1 gives 0.707, 2 gives 0.447. Two different axes have cosine 0.
 */
export function axisVector(axis: number, tilt = 0): number[] {
  const norm = Math.hypot(1, tilt);
  return Array.from({ length: 1024 }, (_, i) =>
    i === axis ? 1 / norm : i === (axis + 1) % 1024 ? tilt / norm : 0,
  );
}

/**
 * Gives every chunk of a memory or a file version this vector, under the workspace's embedding
 * model. The owner must be indexed first (the chunk job ran: stack.runJobs() or stack.tick() in an
 * acceptance test, fx.index(owner) in a unit test), so its chunks are exactly the chunk job's.
 *
 * A row that already holds this vector is left alone. An update writes a second row version, and
 * the HNSW index keeps the old vector as an entry until a vacuum: when the chunk job had written
 * another vector first, every file then left a dead entry at that one point, and on some of the
 * index's random graphs the walk no longer reached a file a test looked for (DEV-19728).
 */
export async function setEmbedding(
  sql: Sql,
  workspaceId: string,
  owner: { kind: 'memory' | 'file_version'; id: string },
  vector: number[],
): Promise<void> {
  const [found] = await sql`
    select count(*)::int as n from chunks
    where workspace_id = ${workspaceId} and owner_kind = ${owner.kind} and owner_id = ${owner.id}`;
  if (!found?.n) {
    throw new Error(
      `setEmbedding: ${owner.kind} ${owner.id} has no chunks. Run the chunk job for it first.`,
    );
  }
  await sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
    select c.workspace_id, c.id, c.node_id, c.owner_principal_id,
           coalesce((select model_id from embedding_settings s where s.workspace_id = c.workspace_id), 'fake'),
           ${`[${vector.join(',')}]`}::halfvec(1024)
    from chunks c
    where c.workspace_id = ${workspaceId} and c.owner_kind = ${owner.kind} and c.owner_id = ${owner.id}
    on conflict (chunk_id, model_id) do update set embedding = excluded.embedding
      where chunk_embeddings.embedding is distinct from excluded.embedding`;
}

/** A connection withPrincipalReading holds for one transaction: all it sends goes through these two. */
export type Held = {
  unsafe: (text: string, params?: unknown[], options?: unknown) => PromiseLike<unknown[]>;
  batch: (queries: unknown[]) => Promise<unknown[]>;
};

/** `db`, with `hold` between withPrincipalReading and each connection it takes. */
export function holdingDb(db: Db, hold: (held: Held) => Partial<Held>): Db {
  const client = new Proxy(db.$client, {
    get(target, prop) {
      if (prop !== 'reserve') return Reflect.get(target, prop);
      return async () => {
        const held = await target.reserve();
        const over: Record<string | symbol, unknown> = hold(held as unknown as Held);
        return new Proxy(held, { get: (own, key) => over[key] ?? Reflect.get(own, key) });
      };
    },
  });
  return new Proxy(db, {
    get: (target, prop, receiver) =>
      prop === '$client' ? client : Reflect.get(target, prop, receiver),
  });
}

/** One statement a transaction sent: its SQL with white space collapsed, and its parameters. */
export type Statement = { sql: string; params: unknown[] };

/**
 * `db` with every statement its transactions send written down in order: each `execute` as its
 * SQL and parameters, each `insert` and recordAudit's as `insert into <table>`. For a test of
 * the order in which a function takes its locks, read without racing two transactions. With
 * `selects` also each `select` as `select from <table>`: a workspace's key is read that way.
 */
export function recordingDb(
  db: Db,
  options: { selects?: boolean } = {},
): { db: Db; statements: Statement[] } {
  const statements: Statement[] = [];
  const dialect = new PgDialect();
  // An event and the read of a workspace's key by their short names, as from Drizzle. BEGIN and COMMIT,
  // which only a connection of withPrincipalReading shows, are left out.
  const note = (asked: string, params: unknown[] = []) => {
    const text = asked.replace(/\s+/g, ' ').trim();
    if (/^(begin|commit|rollback)$/.test(text)) return;
    const [, does, table] =
      /^(insert into|select .* from) "(audit_events|workspace_keys)"/.exec(text) ?? [];
    if (does === undefined) {
      const plain = params.map((param) =>
        param !== null && typeof param === 'object' && 'value' in param ? param.value : param,
      );
      statements.push({ sql: text, params: plain });
    } else if (does === 'insert into') {
      statements.push({ sql: `insert into ${table}`, params: [] });
    } else if (options.selects) {
      statements.push({ sql: `select from ${table}`, params: [] });
    }
  };
  const recording = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (query: SQL) => {
            const { sql: asked, params } = dialect.sqlToQuery(query);
            note(asked, params);
            return target.execute(query);
          };
        }
        if (prop === 'insert') {
          return (table: Table) => {
            statements.push({ sql: `insert into ${getTableName(table)}`, params: [] });
            return target.insert(table as never);
          };
        }
        if (prop === 'select' && options.selects) {
          return (fields: never) => ({
            from: (table: Table) => {
              statements.push({ sql: `select from ${getTableName(table)}`, params: [] });
              return target.select(fields).from(table as never);
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  const reading = holdingDb(db, ({ unsafe }) => ({
    unsafe: (text, params, options) => {
      note(text, params);
      return unsafe(text, params, options);
    },
  }));
  const recorded = new Proxy(reading, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => fn(recording(tx)), config);
    },
  });
  return { db: recorded, statements };
}

/**
 * One transaction a database handle committed, as Postgres saw it at the end: whether it ran read
 * only, and whether it took a transaction id. Only one with an id writes a commit record to the WAL
 * and waits for its flush (DEV-17157).
 */
export type Committed = { readOnly: boolean; xid: boolean };

/**
 * `db` with every transaction it commits written down (Committed), and every statement sent
 * outside one counted: each is a transaction of its own. A transaction that throws is not
 * written down: it rolls back.
 */
export function countingDb(db: Db): { db: Db; committed: Committed[]; single: () => number } {
  const committed: Committed[] = [];
  let single = 0;
  const counting = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return (query: SQL) => {
          single += 1;
          return target.execute(query);
        };
      }
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction(async (tx) => {
          const result = await fn(tx);
          const [end] = await tx.execute<{ xid: string | null; read_only: string }>(sql`
            select pg_current_xact_id_if_assigned()::text as xid,
                   current_setting('transaction_read_only') as read_only`);
          committed.push({ readOnly: end?.read_only === 'on', xid: end?.xid != null });
          return result;
        }, config);
    },
  });
  return { db: counting, committed, single: () => single };
}

export type LoopFixture = Awaited<ReturnType<typeof loopFixture>>;

/**
 * One organization, workspaces kenso and other with keys; in kenso an admin, the editors a@test and
 * b@test, the open folder clients/acme (clients is a review folder), and (unless `on: false`) the
 * loop switched on in `mode` (default direct) on the endpoint `fake` with a cap of 500 cents, which
 * creates the one-brain agent. `deps` runs as onebrain_loop on the in-process fake provider; `ctx`
 * as onebrain_app.
 */
export async function loopFixture(
  options: {
    on?: boolean;
    mode?: 'direct' | 'batch';
    env?: Record<string, string>;
    /** The endpoint `fake` carries a verifier calibration (S-tier D8), so the gate may apply. */
    calibrated?: boolean;
  } = {},
) {
  const database = await createTestDatabase();
  const admin = database.connect('admin');
  const app = database.connect('app');
  const worker = database.connect('worker');
  const loop = database.connect('loop');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  // serverKey() reads the variable at call time. Built here: never a key-shaped literal in a file.
  process.env.FAKE_MODEL_KEY = ['fake', 'model', randomBytes(6).toString('hex')].join('-');
  const endpoint = (name: string) => ({
    name,
    url: 'http://127.0.0.1:9/v1', // never called: the provider below is the in-process fake
    shape: 'openai',
    model: 'fake-model',
    keyEnv: 'FAKE_MODEL_KEY',
    batch: 'openai',
    prices: FAKE_PRICES,
  });
  const env = loadEnv({
    EMBEDDINGS: 'fake',
    MODEL_ENDPOINTS: JSON.stringify([
      {
        ...endpoint('fake'),
        ...(options.calibrated
          ? { verifier: { precision: 0.95, items: 100, measuredAt: '2026-11-22' } }
          : {}),
      },
      endpoint('fake-two'),
    ]),
    MODEL_DEFAULT: 'fake',
    MODEL_ALLOW_PRIVATE: 'true',
    ...options.env,
  });

  const one = async <T>(query: SQL) => (await admin.execute(query))[0] as T;
  // Each job as it was sent, and whether what it names was already committed at that moment.
  const sent: {
    name: string;
    data: Record<string, string>;
    options?: unknown;
    committed: boolean;
  }[] = [];
  const committed = async (name: string, data: Record<string, string>) => {
    if (name === 'chunk') {
      const found = await admin.execute(sql`select 1 from memories where id = ${data.ownerId}`);
      return found.length === 1;
    }
    if (name === 'loop-merge') {
      const row = await one<{ state: string } | undefined>(
        sql`select state from extractions where id = ${data.extractionId}`,
      );
      return row?.state === 'extracted';
    }
    if (name === 'loop-run') {
      const row = await one<{ enabled: boolean } | undefined>(
        sql`select enabled from loop_settings where workspace_id = ${data.workspaceId}`,
      );
      return row?.enabled === true;
    }
    return true;
  };
  const send = async (name: string, data: Record<string, string>, sendOptions?: unknown) => {
    sent.push({ name, data, options: sendOptions, committed: await committed(name, data) });
    return 'job-id';
  };
  const queue = {
    send,
    insert: async (name: string, jobs: { data: Record<string, string> }[]) => {
      for (const job of jobs) await send(name, job.data);
      return null;
    },
  } as unknown as JobInserter;

  const provider = createFakeProvider();
  const clock = { now: new Date() };
  const vectors = new Map<string, number[]>(); // a test sets the vector of a text here
  const deps: LoopDeps = {
    db: loop,
    keys,
    env,
    queue,
    embedder: async () => ({
      modelId: 'fake',
      embed: async (text) => vectors.get(text) ?? axisVector(1023),
    }),
    provider: () => provider,
    now: () => clock.now,
  };
  const ctx: Ctx = {
    db: app,
    queue,
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env,
  };

  const { id: orgId } = await one<{ id: string }>(
    sql`insert into organizations (name, region) values ('Test', 'eu') returning id`,
  );
  const workspace = async (slug: string) => {
    const { id } = await one<{ id: string }>(
      sql`insert into workspaces (organization_id, name, slug) values (${orgId}, ${slug}, ${slug}) returning id`,
    );
    await admin.transaction((tx) => createWorkspaceKey(tx, ctx, id));
    return id;
  };
  const kenso = await workspace('kenso');
  const other = await workspace('other');
  const person = async (email: string, role: 'admin' | 'editor') => {
    const { id } = await one<{ id: string }>(sql`
      insert into principals (kind, display_name, email, current_workspace_id)
      values ('user', ${email}, ${email}, ${kenso}) returning id`);
    await admin.execute(
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${kenso}, ${id}, ${role})`,
    );
    return id;
  };
  const adminId = await person('admin@test', 'admin');
  const a = await person('a@test', 'editor');
  const b = await person('b@test', 'editor');
  const caller = (principalId: string, email: string, role: 'admin' | 'editor'): Caller =>
    testCaller({
      principalId,
      actsAs: principalId,
      displayName: email,
      email,
      workspaceId: kenso,
      workspaceSlug: 'kenso',
      role,
    });
  const asAdmin = caller(adminId, 'admin@test', 'admin');
  const asA = caller(a, 'a@test', 'editor');
  const asB = caller(b, 'b@test', 'editor');

  const folder = async (
    path: string,
    parent: { id: string; ancestors: string[] } | null,
    policy: 'review' | 'inherit' = 'inherit',
  ) => {
    const ancestors = parent ? [...parent.ancestors, parent.id] : [];
    const { id } = await one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${kenso}, ${parent?.id ?? null}, 'folder', ${path.split('/').pop() as string}, ${path},
              ${`{${ancestors.join(',')}}`}::uuid[], ${adminId}, 'workspace', 'open', ${policy}) returning id`);
    return { id, ancestors };
  };
  // clients is a review folder, said here and not left to the default: the tests that have a
  // proposal wait for a person rest on it. clients/acme inherits it (privateFixture's reset()
  // sets clients/acme back to inherit, so the pin sits one level up).
  const folderId = (await folder('clients/acme', await folder('clients', null, 'review'))).id;

  /** A source in kenso: in clients/acme, or private to `owner` when `folderId` is null. `ageMinutes` backdates it. */
  const addSource = async (
    content: string,
    opts: {
      kind?: string;
      folderId?: string | null;
      owner?: string;
      workspaceId?: string;
      ageMinutes?: number;
    } = {},
  ) =>
    admin.transaction(async (tx) => {
      const workspaceId = opts.workspaceId ?? kenso;
      const inFolder = opts.folderId === undefined ? folderId : opts.folderId;
      const id = randomUUID();
      const enc = Buffer.from(
        await encryptField(tx, ctx, workspaceId, 'source_items.content_enc', id, content),
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into source_items (id, workspace_id, kind, folder_node_id, owner_principal_id, content_enc, content_hash, created_at)
        values (${id}, ${workspaceId}, ${opts.kind ?? 'session'}, ${inFolder}, ${inFolder ? null : (opts.owner ?? a)}, ${enc},
                ${randomUUID()}, now() - make_interval(mins => ${opts.ageMinutes ?? 0})) returning id`);
      return (row as { id: string }).id;
    });
  /**
   * Runs the chunk job for one owner, as the worker, with the fake embedder, or one that answers
   * `vector`. With `loop`, as the worker runs it where the loop runs: a memory's new vector is
   * checked against what was forgotten in its place (task 176).
   */
  const index = (
    owner: { kind: 'memory' | 'file_version'; id: string },
    vector?: number[],
    options: { loop?: boolean } = {},
  ) =>
    indexOwner(
      {
        db: worker,
        keys,
        env,
        modelId: 'fake',
        embed: async () => vector ?? axisVector(1023),
        ...(options.loop ? { loop: deps } : {}),
      },
      { workspaceId: kenso, ownerKind: owner.kind, ownerId: owner.id },
    );

  if (options.on !== false) {
    await putLoopSettings(ctx, asAdmin, {
      enabled: true,
      mode: options.mode ?? 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    sent.length = 0; // the first switch-on's loop-run job
  }
  const state = async () => {
    const found = await loadLoopState(deps, kenso);
    if (!found) throw new Error('the loop is not on in this fixture');
    return found;
  };
  const agentId = async () =>
    (
      await one<{ id: string }>(
        sql`select agent_id as id from loop_settings where workspace_id = ${kenso}`,
      )
    ).id;

  return {
    database, // its URLs, for a test that starts a real queue or the worker's own loop connection
    keys,
    admin,
    worker, // the worker's connection, for a test that runs a worker pass itself
    sql: admin.$client,
    ctx,
    deps,
    provider,
    sent,
    clock,
    vectors,
    one,
    kenso,
    other,
    adminId,
    a,
    b,
    asAdmin,
    asA,
    asB,
    folderId,
    addSource,
    index,
    state,
    agentId,
    close: () => database.drop(), // closes every pool too
  };
}
