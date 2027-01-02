import { log } from '@onebrain/core';
import { SQL, StringChunk, sql } from 'drizzle-orm';
import { PgDialect, type PgTransactionConfig } from 'drizzle-orm/pg-core';
import { drizzle, PostgresJsSession, PostgresJsTransaction } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Scope } from './scopes.ts';

/** Who is calling, resolved once per request by the auth middleware or once per job. */
export type Caller = {
  principalId: string; // who is calling
  kind: 'user' | 'agent';
  displayName: string;
  email: string | null; // users only
  workspaceId: string;
  workspaceSlug: string;
  role: 'admin' | 'editor' | 'viewer' | null; // the role of actsAs in the workspace; null for a workspace-owned agent
  ownerPrincipalId: string | null; // set for an agent owned by a person
  actsAs: string; // ownerPrincipalId ?? principalId: whose access applies
  scopes: Scope[]; // a person's own sign-in has those of their role (domain's agents/scopes.ts)
  pathPrefix: string | null; // agent keys only
  via: string; // 'rest' (the web app) | 'api' | 'mcp' | 'cli' | 'desktop' | 'worker'
  requestId: string;
  keyId?: string; // agent keys only: agent_keys.key_id, the public 12-character id
  keyPausedAt?: string; // agent keys only, while paused: agent_keys.paused_at, ISO 8601
  agentMessages?: boolean; // whether the workspace had agent messages on at sign-in; a job's caller has none
  machineId?: string; // a person whose session came through their machine (onebrain page): its agent
  app?: true; // a person signed in by an app of theirs with OAuth (an MCP client), told by the token's client
  board?: true; // a person who signed in from the board of a self-hosted server: an editor at most
};

/** Each pool's name in the wait line (logWait), by its postgres.js client. */
const poolNames = new WeakMap<object, string>();

/** Postgres's type `unknown`: the server works the parameter's type out from the statement. */
const UNKNOWN = 705;
const BYTEA = 17;

const PREPARED_TEXT = '/* prepared */';
/**
 * Last in a statement that is always the same text and takes longer to plan than to run: Postgres
 * then keeps its plan for the connection. Not for a text that grows with its values: each length
 * would be one more statement every connection holds.
 */
export const PREPARED = sql.raw(PREPARED_TEXT);

/**
 * `client` with every string parameter sent as `unknown`: without a type postgres.js first asks the
 * server for it, a second round trip. Strings only: the driver writes other values by the type it
 * is told. Only for Drizzle, which makes a jsonb value text itself. A statement that ends in
 * PREPARED is prepared here, as Drizzle cannot ask for that.
 */
function oneTrip<C extends postgres.Sql | postgres.TransactionSql | postgres.ReservedSql>(
  client: C,
): C {
  return new Proxy(client, {
    get(target, key) {
      const member = Reflect.get(target, key) as (...args: unknown[]) => unknown;
      if (key === 'unsafe') {
        return (text: string, params: unknown[] = [], ...options: unknown[]) =>
          member(
            text,
            params.map((param) =>
              typeof param === 'string' ? target.typed(param, UNKNOWN) : param,
            ),
            ...(text.endsWith(PREPARED_TEXT) ? [{ prepare: true }] : options),
          );
      }
      if (key === 'begin' || key === 'savepoint') {
        return (...args: unknown[]) =>
          member(
            ...args.map((arg) =>
              typeof arg === 'function' ? (tx: postgres.TransactionSql) => arg(oneTrip(tx)) : arg,
            ),
          );
      }
      return member;
    },
  });
}

/**
 * `db.$client` is the raw postgres.js client, not the one oneTrip wraps. `name` labels the pool in
 * the wait line.
 */
export function createDb(url: string, options: { max?: number; name?: string } = {}) {
  const client = postgres(url, { max: options.max ?? 10, onnotice: () => {} });
  poolNames.set(client, options.name ?? 'shared');
  // The driver loads its type table before it sends a type it has no serializer for, over a
  // connection beside the pool's, and the statement waits for good when that one is refused.
  client.options.serializers[UNKNOWN] = String;
  // Without the schema: only `db.query` needs it, which nothing here uses, and each transaction would
  // make a query builder for every table of it.
  const db = drizzle(oneTrip(client), { casing: 'snake_case' });
  db.$client = client;
  return db;
}

// postgres.js has `typed` on a client alone, and needs no connection for it: this one never opens any.
const { typed } = postgres();

/**
 * A value that goes out in one round trip where oneTrip does not see to it: bytes, and a string
 * sent over the raw client. The string is typed as a quoted literal is, so the statement decides
 * what it is.
 */
export const literal = (value: string | Buffer) =>
  typed(value, typeof value === 'string' ? UNKNOWN : BYTEA);

export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Sql = Db['$client'];

export function closeDb(db: Db): Promise<void> {
  return db.$client.end({ timeout: 5 });
}

/** A transaction that waited this long to begin is logged. */
const WAIT_LOG_MS = 1_000;

/**
 * Logs a transaction that waited `WAIT_LOG_MS` or more for a connection. `pool` is its pool as it
 * got one, so `waiting` counts those still in line. Ids and numbers only.
 */
function logWait(db: Db, asked: number, who: { requestId: string; via?: string }): void {
  const waitMs = Math.round(performance.now() - asked);
  if (waitMs < WAIT_LOG_MS) return;
  log.warn('Waited for a database connection', {
    waitMs,
    requestId: who.requestId,
    via: who.via,
    poolName: poolNames.get(db.$client) ?? 'shared',
    pool: db.$client.stats,
  });
}

/** Scopes the rest of the transaction to a workspace and a caller, for row-level security. */
const scopeTo = (workspaceId: Value, principalId: Value, actsAs: Value, requestId: Value) => sql`
  set_config('app.workspace_id', ${workspaceId}::text, true),
  set_config('app.principal_id', ${principalId}::text, true),
  set_config('app.acts_as', ${actsAs}::text, true),
  set_config('app.request_id', ${requestId}::text, true)`;
type Value = SQL | ReturnType<typeof literal>;
/**
 * Set for a board alone: the database then takes its own answers as an editor's at most (app_board,
 * sql/01-settings.sql).
 */
const BOARD = sql`, set_config('app.board', 'on', true)`;
const scopeOf = ({ workspaceId, principalId, actsAs, requestId, board }: Caller) => {
  const scope = scopeTo(
    literal(workspaceId),
    literal(principalId),
    literal(actsAs),
    literal(requestId),
  );
  return board ? sql`${scope}${BOARD}` : scope;
};

/**
 * Runs `fn` in a transaction that row-level security scopes to one workspace and one caller. All
 * tenant data access in the API goes through here. `signal` is for work nobody needs once its
 * caller has gone: once aborted no further statement starts, nothing is kept and an AbortError
 * comes back; a transaction whose last statement had started still commits. Never hand it to a
 * save.
 */
export async function withPrincipal<T>(
  db: Db,
  caller: Caller,
  fn: (tx: Tx) => Promise<T>,
  config?: PgTransactionConfig,
  signal?: AbortSignal,
): Promise<T> {
  const asked = performance.now();
  const work = db.transaction(async (tx) => {
    logWait(db, asked, caller);
    if (signal) endWith(tx, signal);
    // access.change events record app.request_id (sql/92-access-audit.sql).
    await tx.execute(sql`select ${scopeOf(caller)}`);
    return fn(tx);
  }, config);
  if (!signal) return work;
  try {
    return await work;
  } catch (error) {
    throw signal.aborted ? gone() : error;
  }
}

/** What a request whose caller has left ends with. */
const gone = () => new DOMException('The request ended before its work was done', 'AbortError');

/**
 * No statement of `tx` starts once `signal` has aborted: the next one fails before it is sent,
 * which rolls back, in a savepoint too. The running one is never cancelled: Postgres cancels by
 * connection, so a late cancel would end the next request's statement. Drizzle takes no signal, so
 * this replaces its transaction's client.
 */
function endWith(tx: Tx, signal: AbortSignal): void {
  const session = (tx as unknown as { session: { client: postgres.TransactionSql } }).session;
  session.client = stoppedBy(session.client, signal);
}

function stoppedBy<C extends postgres.TransactionSql | postgres.ReservedSql>(
  client: C,
  signal: AbortSignal,
): C {
  return new Proxy(client, {
    get: (target, key) => {
      if (key === 'unsafe') {
        return (...statement: Parameters<postgres.TransactionSql['unsafe']>) => {
          if (signal.aborted) throw gone();
          return (target as postgres.TransactionSql).unsafe(...statement);
        };
      }
      if (key === 'savepoint' && 'savepoint' in target) {
        // Drizzle passes the function alone. Its statements go through the savepoint's own client.
        return (fn: (inner: postgres.TransactionSql) => unknown) => {
          if (signal.aborted) throw gone();
          return target.savepoint((inner) => fn(stoppedBy(inner, signal)));
        };
      }
      return Reflect.get(target, key);
    },
  });
}

const Typed = literal('').constructor;

/**
 * The text of a statement of ours, its values in `params`: text, values and pieces of both. Undefined
 * when there is anything else in it (a column, a table, a select that Drizzle built, a list).
 */
function textOf(chunks: unknown[], params: unknown[]): string | undefined {
  let text = '';
  for (const chunk of chunks) {
    if (chunk instanceof StringChunk) {
      text += chunk.value.length === 1 ? chunk.value[0] : chunk.value.join('');
    } else if (chunk instanceof SQL) {
      const { shouldInlineParams } = chunk as unknown as { shouldInlineParams: boolean };
      const piece = shouldInlineParams ? undefined : textOf(chunk.queryChunks, params);
      if (piece === undefined) return undefined;
      text += piece;
    } else if (chunk === null || typeof chunk !== 'object' || chunk instanceof Typed) {
      if (chunk !== undefined) text += `$${params.push(chunk)}`;
    } else {
      return undefined;
    }
  }
  return text;
}

/**
 * Drizzle's dialect for the hot paths: textOf builds our own statements in a fraction of the time
 * Drizzle takes.
 */
export class HotDialect extends PgDialect {
  override sqlToQuery(statement: SQL, invokeSource?: 'indexes') {
    const params: unknown[] = [];
    const text = textOf([statement], params);
    return text === undefined ? super.sqlToQuery(statement, invokeSource) : { sql: text, params };
  }
}

const dialect = new HotDialect({ casing: 'snake_case' });
type Rows = Record<string, unknown>[];

/** What a client sends for these: strings go out as `literal` does (oneTrip). */
const built = (client: { unsafe: Sql['unsafe'] }, statements: SQL[]) =>
  statements.map((statement) => {
    const { sql: text, params } = dialect.sqlToQuery(statement);
    return client.unsafe<Rows>(text, params as never[]);
  });

/**
 * Statements that go out at once: one transaction with no BEGIN and no COMMIT, one round trip. A
 * wait for a connection does not show from here.
 */
const atOnce = (db: Db, statements: SQL[]): Promise<Rows[]> =>
  db.$client.batch(built(oneTrip(db.$client), statements));

/** SQLSTATE of a statement that Postgres did not run: one before it in its transaction had failed. */
const NOT_RUN = '25P02';

/**
 * Promise.all for statements of one transaction. After one fails Postgres answers each one behind
 * it 25P02, which Promise.all may throw first. This waits for all and throws the failed statement's
 * own error.
 */
export async function together<T extends readonly unknown[]>(
  asked: readonly [...T],
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const answers = await Promise.allSettled(asked);
  const errors: unknown[] = answers.flatMap((one) =>
    one.status === 'rejected' ? [one.reason] : [],
  );
  // Drizzle keeps the error of Postgres as the cause of its own.
  type Failed = { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const state = (error: Failed) => error?.cause?.code ?? error?.code;
  const own = errors.findIndex((error) => state(error as Failed) !== NOT_RUN);
  if (errors.length > 0) throw errors[Math.max(own, 0)];
  return answers.map((one) => (one as PromiseFulfilledResult<unknown>).value) as never;
}

/** The last statements of a transaction, and its COMMIT. Once, and with nothing after it. */
export type Last = (statements: SQL[]) => Promise<Rows[]>;

/**
 * withPrincipal for a hot path: BEGIN and the scope go out with what `read` asks, and COMMIT with
 * the statements `fn` gives to `last`, each in one round trip. Locks are then free as soon as
 * Postgres is done, not when this busy process gets to send COMMIT (every search and send of a
 * workspace waits for the lock of its log, sql/03-audit.sql).
 *
 * Otherwise the same transaction: statements run in order, one failure undoes all, and an answer of
 * `last` is committed. `tx` has no savepoints. Without `last` it commits after `fn`. Once `signal`
 * aborts nothing more goes out, the commit included.
 */
export async function withPrincipalReading<R, T>(
  db: Db,
  caller: Caller,
  read: (tx: Tx) => Promise<R>,
  fn: (tx: Tx, found: R, last: Last) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const asked = performance.now();
  const reserved = await db.$client.reserve();
  const own = oneTrip(reserved);
  const on = signal ? stoppedBy(own, signal) : own;
  // As Drizzle makes one in db.transaction, but for the savepoints, which only the client of a begin has.
  const session = new PostgresJsSession(on as unknown as Sql, dialect, undefined);
  const tx = new PostgresJsTransaction(dialect, session as never, undefined) as unknown as Tx;
  let isOver = false;
  const last: Last = async (statements) => {
    const answers = await reserved.batch(built(on, [...statements, sql`commit`]));
    isOver = true;
    // After a statement that failed, and whose error `fn` kept to itself, COMMIT undoes all.
    const { command } = answers.pop() as unknown as { command: string };
    if (command !== 'COMMIT') throw new Error('The transaction was undone: a statement had failed');
    return answers;
  };
  try {
    logWait(db, asked, caller);
    // Sent in this order: `execute` queues a statement now, and those of `read` come behind.
    const begun = own.unsafe('begin').execute();
    // access.change events record app.request_id (sql/92-access-audit.sql).
    const [scoped] = built(own, [sql`select ${scopeOf(caller)}`]);
    const [, , found] = await together([begun, scoped?.execute(), read(tx)]);
    const result = await fn(tx, found, last);
    if (!isOver) await last([]);
    return result;
  } catch (error) {
    // Behind whatever is still on its way. On a connection that is gone Postgres did it already.
    if (!isOver) await own.unsafe('rollback').catch(() => {});
    throw signal?.aborted ? gone() : error;
  } finally {
    reserved.release();
  }
}

/** withPrincipal for statements that need nothing of each other: scoped, run and committed at once. */
export async function askAsPrincipal(db: Db, caller: Caller, statements: SQL[]): Promise<Rows[]> {
  return (await atOnce(db, [sql`select ${scopeOf(caller)}`, ...statements])).slice(1);
}

/** askAsPrincipal for one statement. */
export async function asPrincipal<T extends Record<string, unknown>>(
  db: Db,
  caller: Caller,
  statement: SQL,
): Promise<T[]> {
  return (await askAsPrincipal(db, caller, [statement]))[0] as T[];
}

/** The columns of a sign-in's row that say what is scoped to it. */
export type SignInRow = {
  workspace_id: string;
  agent_id: string;
  owner_kind: 'user' | 'workspace';
  owner_principal_id: string | null;
};

/** SQLSTATE of refuse_sign_in (sql/431-key-sign-in.sql): the key did not sign in. */
const NOT_SIGNED_IN = 'OB401';

/**
 * askAsPrincipal for an agent key that signs in with the first statement, which scopes the others
 * to the key `signIn` answers. Without one that statement fails in Postgres (refuse_sign_in): the
 * others are sent already, and only an error keeps them from running. The caller says who was
 * refused.
 */
export async function askSigningIn<Row extends SignInRow>(
  db: Db,
  requestId: string,
  signIn: SQL,
  statements: SQL[],
): Promise<{ row: Row | undefined; answers: Rows[] }> {
  const actsAs = sql`(case when k.owner_kind = 'user' then k.owner_principal_id else k.agent_id end)`;
  // A refused key has no row, and the left join one of nulls: the workspace then is the error.
  const workspace = sql`coalesce(k.workspace_id, refuse_sign_in())`;
  const scope = scopeTo(workspace, sql`k.agent_id`, actsAs, literal(requestId));
  const [rows, ...answers] = await atOnce(db, [
    sql`select k.*, ${scope} from (select) one left join (${signIn}) k on true`,
    ...statements,
  ]).catch((error: { code?: unknown }): Rows[] => {
    if (error.code !== NOT_SIGNED_IN) throw error;
    return [];
  });
  return { row: rows?.[0] as Row | undefined, answers };
}

/**
 * For routes outside a workspace: the caller is known, no workspace is. Sets app.request_id as
 * withPrincipal does, so a change made here is audited with the request's id, never 'sql'.
 */
export function withUser<T>(
  db: Db,
  who: { principalId: string; requestId: string; via?: string; board?: true },
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const asked = performance.now();
  return db.transaction(async (tx) => {
    logWait(db, asked, who);
    await tx.execute(sql`select
      set_config('app.principal_id', ${who.principalId}, true),
      set_config('app.acts_as', ${who.principalId}, true),
      set_config('app.request_id', ${who.requestId}, true)${who.board ? BOARD : sql``}`);
    return fn(tx);
  });
}

/** For worker jobs: scoped to a workspace, acting for no person. */
export function withWorkspaceWorker<T>(
  db: Db,
  workspaceId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
    return fn(tx);
  });
}

/** withWorkspaceWorker for statements that need nothing of each other: scoped, run and committed at once. */
export async function askAsWorkspaceWorker(
  db: Db,
  workspaceId: string,
  statements: SQL[],
): Promise<Rows[]> {
  const scope = sql`select set_config('app.workspace_id', ${workspaceId}, true)`;
  return (await atOnce(db, [scope, ...statements])).slice(1);
}

/**
 * Thrown by withLoop before `fn` runs: the workspace has no live one-brain agent, or its key is not
 * active. The message holds the workspace id and nothing else.
 */
export class LoopNotReady extends Error {
  readonly reason: 'no_agent' | 'key_not_active';
  constructor(workspaceId: string, reason: 'no_agent' | 'key_not_active' = 'no_agent') {
    super(
      reason === 'no_agent'
        ? `Workspace ${workspaceId} has no loop agent`
        : `Workspace ${workspaceId} has no active key`,
    );
    this.name = 'LoopNotReady';
    this.reason = reason;
  }
}

/**
 * A transaction as onebrain_loop for one workspace, acting as its one-brain agent, for loop jobs
 * only (`db` is DATABASE_LOOP_URL). The agent `fn` gets is the only actor the loop role may audit
 * as (sql/71-loop-role.sql). Throws LoopNotReady first.
 *
 * `readOnly` is for a transaction that writes and decrypts nothing. It reads the key's state
 * without the lock, so it takes no transaction id and its commit waits for no WAL flush; a revoke
 * does not wait for it.
 */
export function withLoop<T>(
  db: Db,
  workspaceId: string,
  fn: (tx: Tx, agentId: string) => Promise<T>,
  options: { readOnly?: boolean } = {},
): Promise<T> {
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
      // The key row is locked for share until the transaction ends: a revoke waits for this
      // transaction, or this one sees the revoke and runs nothing (sql/47-worker-policies.sql).
      // This is the loop's one key check.
      const [row] = await tx.execute<{ state: string | null; id: string | null }>(
        options.readOnly
          ? sql`select (select state from workspace_keys where workspace_id = app_workspace_id())
                  as state, loop_agent_id() as id`
          : sql`select lock_workspace_key() as state, loop_agent_id() as id`,
      );
      if (row?.state !== 'active') {
        throw new LoopNotReady(workspaceId, 'key_not_active');
      }
      const agentId = row.id;
      if (!agentId) {
        throw new LoopNotReady(workspaceId);
      }
      await tx.execute(sql`select
        set_config('app.principal_id', ${agentId}, true),
        set_config('app.acts_as', ${agentId}, true)`);
      return fn(tx, agentId);
    },
    options.readOnly ? { accessMode: 'read only' } : undefined,
  );
}
