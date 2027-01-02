// DEV-33894: an agent key signs in with one statement, on its own (authenticateAgentKey) or as the
// first of several that go out at once (askWithKey). The cases both refuse are asked of both here;
// agent-keys.test.ts and key-pause.test.ts hold what a key may do.
import {
  asPrincipal,
  type Caller,
  closeDb,
  createDb,
  type Db,
  literal,
  withPrincipal,
} from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  askWithKey,
  authenticateAgentKey,
  type Credentials,
  issueKey,
} from '../src/agents/keys.ts';
import { askWithCredentials } from '../src/identity/sign-in.ts';
import type { Ctx } from '../src/index.ts';
import { type LoopFixture, loopFixture } from './loop/helpers.ts';
import { wire } from './wire.ts';

let fx: LoopFixture;
let ctx: Ctx;
let owned: { id: string; key: string; keyId: string }; // an agent of A's
let shared: { id: string; key: string; keyId: string }; // the workspace's own

const rows = async <T extends Record<string, unknown>>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];

let agents = 0;
const agent = async (owner: Caller | null) => {
  const [row] = await rows<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${`agent-${++agents}`}, ${fx.kenso}, ${owner ? 'user' : 'workspace'},
            ${owner?.principalId ?? null}) returning id`);
  const id = row?.id as string;
  const by = owner ?? fx.asAdmin;
  const { row: made, key } = await withPrincipal(fx.ctx.db, by, (tx) =>
    issueKey(tx, by, { agentId: id }),
  );
  return { id, key, keyId: made.keyId };
};

const as = (bearer: string, workspaceSlug: string | null = 'kenso'): Credentials => ({
  bearer,
  workspaceSlug,
  via: 'mcp',
});
const alone = (by: Credentials) => authenticateAgentKey(ctx, by.bearer, by.workspaceSlug, by.via);
/** An event that says a statement behind a sign-in ran. */
const NOTE = sql`
  insert into audit_events (workspace_id, actor_principal_id, action, resource_kind, request_id,
                            outcome, via)
  values (app_workspace_id(), app_principal_id(), 'test.ran', 'agent', 'test', 'ok', 'mcp')
  returning 1`;
const events = async () =>
  (await rows(sql`select 1 from audit_events where action = 'test.ran'`)).length;
/** The two ways to sign in. The second says whether the statement behind it ran, by what it wrote. */
const both = async (by: Credentials) => {
  const before = await events();
  const answers = await Promise.allSettled([
    alone(by),
    askWithKey(ctx, by, [NOTE]).then(({ caller }) => caller),
  ]);
  return { answers, ran: (await events()) > before };
};
const refusedAs = async (by: Credentials, error: { code: string; message: string }) => {
  const { answers, ran } = await both(by);
  for (const answer of answers) {
    expect(answer).toMatchObject({ status: 'rejected', reason: error });
  }
  expect(ran).toBe(false);
};
const INVALID = { code: 'unauthorized', message: 'The agent key is not valid' };

/** Opens the pool's one connection: signing in to Postgres takes trips too. */
const warm = (db: Db) => db.execute(sql`select ${literal('')}`);

const lastUsed = async (keyId: string) => {
  const [row] = await rows<{ at: string | null }>(sql`
    select last_used_at::text as at from agent_keys where key_id = ${keyId}`);
  return row?.at ?? null;
};
const usedAgo = (keyId: string, seconds: number | null) =>
  rows(sql`update agent_keys
              set last_used_at = now() - make_interval(secs => ${seconds}::int) where key_id = ${keyId}`);

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = fx.ctx;
  owned = await agent(fx.asA);
  shared = await agent(null);
}, 120_000);
afterAll(() => fx?.close());

describe('a key signs in', () => {
  it('as the same caller both ways, with the switch of the messages in it', async () => {
    for (const on of [true, false]) {
      await rows(sql`update workspaces set agent_messages = ${on} where id = ${fx.kenso}`);
      for (const { id, key, keyId } of [owned, shared]) {
        const mine = id === owned.id;
        const { answers, ran } = await both(as(key));
        expect(ran).toBe(true);
        for (const answer of answers) {
          expect(answer).toMatchObject({
            status: 'fulfilled',
            value: {
              principalId: id,
              workspaceId: fx.kenso,
              role: mine ? 'editor' : null,
              ownerPrincipalId: mine ? fx.a : null,
              actsAs: mine ? fx.a : id,
              scopes: ['read', 'write', 'remember'],
              keyId,
              agentMessages: on,
            },
          });
          expect(answer).not.toHaveProperty('value.keyPausedAt');
        }
      }
    }
  });

  it('in one statement, and scopes the statements behind it as withPrincipal does', async () => {
    const scope = sql`
      select current_setting('app.workspace_id') as workspace,
             current_setting('app.principal_id') as principal,
             current_setting('app.acts_as') as acts_as,
             current_setting('app.request_id') as request`;
    for (const { key, keyId } of [owned, shared]) {
      await usedAgo(keyId, 5);
      const through = await wire(fx.database.appUrl);
      const db = createDb(through.url, { max: 1 });
      try {
        await warm(db);
        through.reset();
        await authenticateAgentKey({ ...ctx, db }, key, 'kenso', 'mcp');
        expect(through.sent()).toEqual([expect.stringContaining('from sign_in_agent_key(')]);
        expect([through.commits(), through.trips()]).toEqual([1, 1]);

        through.reset();
        const { caller, answers } = await askWithKey({ ...ctx, db }, as(key), [
          scope,
          sql`select 2`,
        ]);
        expect(through.sent()).toEqual([
          expect.stringContaining('sign_in_agent_key('),
          expect.stringContaining("current_setting('app.workspace_id')"),
          'select 2',
        ]);
        expect([through.commits(), through.trips()]).toEqual([1, 1]);
        expect(answers[0]).toEqual([
          ...(await withPrincipal(db, caller, (tx) => tx.execute(scope))),
        ]);
        // And nothing of it stays on the connection.
        const [after] = await db.execute(
          sql`select current_setting('app.workspace_id', true) as id`,
        );
        expect(after?.id).toBe('');
      } finally {
        await closeDb(db);
        through.close();
      }
    }
  });

  it('with the rows resolve_agent_key answers, which the API before this one still asks', async () => {
    const at = async (keyId: string) => {
      const [before] = await rows(sql`select * from resolve_agent_key(${keyId})`);
      const [now] = await rows(sql`
        select key_id, secret_hash, scopes, path_prefix, agent_id, agent_name, workspace_id,
               workspace_slug, owner_kind, owner_principal_id, owner_role
          from sign_in_agent_key(${keyId})`);
      return { before, now };
    };
    for (const keyId of [owned.keyId, shared.keyId]) {
      const { before, now } = await at(keyId);
      expect(now).toBeDefined();
      expect(now).toEqual(before);
    }
    expect(await at('nobodysKey00')).toEqual({ before: undefined, now: undefined });
  });
});

describe('a key is refused both ways, and no statement behind it runs', () => {
  it('when it is malformed, unknown or has another secret', async () => {
    for (const bearer of ['ob_short', `${owned.key}x`, ` ${owned.key}`, 'ob_', 'nothing']) {
      await refusedAs(as(bearer), INVALID);
    }
    await refusedAs(as(owned.key.replace(owned.keyId, 'nobodysKey00')), INVALID);
    const last = owned.key.at(-1) === 'a' ? 'b' : 'a';
    await refusedAs(as(`${owned.key.slice(0, -1)}${last}`), INVALID);
  });

  // The check's finding 3. The statement above needs a workspace, so without one it fails by itself.
  // These need none: before the sign-in stopped them, each ran for a key that was refused, and stayed.
  it('whatever the statement is: one that needs no workspace takes no effect either', async () => {
    const last = owned.key.at(-1) === 'a' ? 'b' : 'a';
    const refused: [Credentials, { code: string; message: string }][] = [
      [as(owned.key.replace(owned.keyId, 'nobodysKey00')), INVALID],
      [as(`${owned.key.slice(0, -1)}${last}`), INVALID],
      [as(owned.key, 'other'), { code: 'not_found', message: 'No such workspace' }],
    ];
    const behind = [
      // The queue's tables have no workspace: the API's role writes a job into them as it is.
      sql`insert into pgboss.warning (type, message) values ('test.ran', 'behind a sign-in')`,
      sql`select touch_agent_key(${literal(owned.keyId)})`,
      // For the session, not the transaction: the next request on this connection would be inside.
      sql`select set_config('app.workspace_id', ${literal(fx.kenso)}, false)`,
    ];
    const took = async (db: Db) => ({
      queued: (await rows(sql`select 1 from pgboss.warning where type = 'test.ran'`)).length,
      used: await lastUsed(owned.keyId),
      workspace: (await db.execute(sql`select current_setting('app.workspace_id', true) as id`))[0]
        ?.id as string | null,
    });
    await usedAgo(owned.keyId, null);
    const db = createDb(fx.database.appUrl, { max: 1 }); // one connection: what stays on it shows
    try {
      for (const [by, error] of refused) {
        for (const statements of [...behind.map((one) => [one]), behind]) {
          await expect(askWithKey({ ...ctx, db }, by, statements)).rejects.toMatchObject(error);
          await expect(askWithCredentials({ ...ctx, db }, by, statements)).rejects.toMatchObject(
            error,
          );
        }
        const after = await took(db);
        expect({ ...after, workspace: after.workspace || null }).toEqual({
          queued: 0,
          used: null,
          workspace: null,
        });
      }
      // And each of them does take effect behind a key that signs in.
      await askWithKey({ ...ctx, db }, as(owned.key), behind);
      expect(await took(db)).toEqual({ queued: 1, used: expect.any(String), workspace: fx.kenso });
    } finally {
      await closeDb(db);
      await rows(sql`delete from pgboss.warning where type = 'test.ran'`);
      await usedAgo(owned.keyId, null);
    }
  });

  it('by an error of its own, and what fails behind a key that signed in is no refused key', async () => {
    const code = async (query: Promise<unknown>) =>
      query.then(
        () => null,
        (error: { code?: string; cause?: { code?: string } }) => error.cause?.code ?? error.code,
      );
    // OB401 stops what was sent behind the sign-in. It is no OB001, which says that code forgot its
    // workspace (sql/01-settings.sql). Only the API's role signs a key in.
    expect(await code(fx.ctx.db.execute(sql`select refuse_sign_in()`))).toBe('OB401');
    for (const role of ['worker', 'loop'] as const) {
      expect(await code(fx.database.connect(role).execute(sql`select refuse_sign_in()`))).toBe(
        '42501',
      );
    }
    const before = await events();
    const unscoped = [sql`select set_config('app.workspace_id', '', true)`, NOTE];
    expect(await code(askWithKey(ctx, as(owned.key), unscoped))).toBe('OB001');
    expect(await events()).toBe(before);
  });

  it('for the workspace of another slug, and none is needed', async () => {
    await refusedAs(as(owned.key, 'other'), { code: 'not_found', message: 'No such workspace' });
    expect((await both(as(owned.key, null))).ran).toBe(true);
  });

  // Each holds from the very next request on: the same key signs in just before.
  const from = (what: string, change: (key: Awaited<ReturnType<typeof agent>>) => SQL) =>
    it(`from the request after ${what}`, async () => {
      const key = await agent(fx.asA);
      expect((await both(as(key.key))).ran).toBe(true);
      await rows(change(key));
      await refusedAs(as(key.key), INVALID);
    });
  from(
    'it was revoked',
    ({ keyId }) => sql`
    update agent_keys set revoked_at = now() where key_id = ${keyId}`,
  );
  from(
    'it expired',
    ({ keyId }) => sql`
    update agent_keys set expires_at = now() - interval '1 second' where key_id = ${keyId}`,
  );
  from(
    'its agent was deleted',
    ({ id }) => sql`
    update principals set deleted_at = now() where id = ${id}`,
  );

  it('from the request after its person left the workspace, or is no more', async () => {
    const [who] = await rows<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 'Eve', 'eve@test') returning id`);
    const id = who?.id as string;
    const join = sql`insert into workspace_members (workspace_id, principal_id, role)
                     values (${fx.kenso}, ${id}, 'editor')`;
    await rows(join);
    const eve = { ...fx.asA, principalId: id, actsAs: id };
    const { key } = await agent(eve);
    expect((await both(as(key))).ran).toBe(true);
    await rows(sql`delete from workspace_members where principal_id = ${id}`);
    await refusedAs(as(key), INVALID);
    await rows(join);
    expect((await both(as(key))).ran).toBe(true);
    await rows(sql`update principals set deleted_at = now() where id = ${id}`);
    await refusedAs(as(key), INVALID);
  });
});

describe('what changed about a key holds from the next request on', () => {
  it('its role, scopes and folder, and its pause, which still reads', async () => {
    const { key, keyId } = await agent(fx.asB);
    const now = async () => {
      const { answers } = await both(as(key));
      const [one, two] = answers.map((answer) =>
        answer.status === 'fulfilled' ? { ...answer.value, requestId: '' } : answer,
      );
      expect(two).toEqual(one);
      return one as Caller;
    };
    expect(await now()).toMatchObject({ role: 'editor', pathPrefix: null });
    const role = (to: string) =>
      rows(sql`update workspace_members set role = ${to} where principal_id = ${fx.b}`);
    await role('viewer');
    expect((await now()).role).toBe('viewer');
    await role('editor');
    await rows(sql`update agent_keys set scopes = '{read}', path_prefix = 'clients',
                          paused_at = '2026-11-20T10:00:00Z', pause_reason = 'large_deletions'
                    where key_id = ${keyId}`);
    expect(await now()).toMatchObject({
      role: 'editor',
      scopes: ['read'],
      pathPrefix: 'clients',
      keyPausedAt: '2026-11-20T10:00:00.000Z',
    });
  });
});

describe('the use of a key', () => {
  beforeEach(() => usedAgo(owned.keyId, null));
  const ways = [
    ['alone', () => alone(as(owned.key))],
    ['with statements behind it', () => askWithKey(ctx, as(owned.key), [sql`select 1`])],
  ] as const;

  it.each(ways)('is noted once a minute: %s', async (_, signIn) => {
    await signIn();
    const first = await lastUsed(owned.keyId);
    expect(first).not.toBeNull();
    await signIn();
    expect(await lastUsed(owned.keyId)).toBe(first);
    await usedAgo(owned.keyId, 61);
    const old = await lastUsed(owned.keyId);
    await signIn();
    expect(await lastUsed(owned.keyId)).not.toBe(old);
  });

  it('is never noted for a key that is refused', async () => {
    await refusedAs(as(owned.key, 'other'), { code: 'not_found', message: 'No such workspace' });
    await refusedAs(as(`${owned.key.slice(0, -4)}zzzz`), INVALID);
    expect(await lastUsed(owned.keyId)).toBeNull();
  });

  it.each(ways)('waits for no request that holds the row: %s', async (_, signIn) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = fx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from agent_keys where key_id = ${owned.keyId} for update`);
      locked();
      await held;
    });
    try {
      await isLocked;
      const late = new Promise((resolve) => setTimeout(resolve, 5_000, 'it waited'));
      expect(await Promise.race([signIn().then(() => 'signed in'), late])).toBe('signed in');
    } finally {
      release();
      await holder;
    }
    expect(await lastUsed(owned.keyId)).toBeNull(); // the next request notes it
    await signIn();
    expect(await lastUsed(owned.keyId)).not.toBeNull();
  });
});

describe('askWithCredentials', () => {
  it('asks as the key, and passes on what refuses it and what fails', async () => {
    const who = [sql`select app_principal_id() as id`];
    const { caller, answers } = await askWithCredentials(ctx, as(owned.key), who);
    expect([caller.keyId, answers]).toEqual([owned.keyId, [[{ id: owned.id }]]]);
    await expect(askWithCredentials(ctx, as('ob_nothing'), who)).rejects.toMatchObject(INVALID);
    const fails = askWithCredentials(ctx, as(owned.key), [sql`select 1 / 0`]);
    await expect(fails).rejects.toThrow('division by zero');
  });
});

describe('asPrincipal', () => {
  it('scopes one statement in one trip and one commit, and leaves nothing on the connection', async () => {
    const through = await wire(fx.database.appUrl);
    const db = createDb(through.url, { max: 1 });
    try {
      await warm(db);
      through.reset();
      const seen = await asPrincipal(
        db,
        fx.asA,
        sql`
        select app_workspace_id() as workspace, current_setting('app.principal_id') as principal`,
      );
      expect(seen).toEqual([{ workspace: fx.kenso, principal: fx.a }]);
      expect([through.sent().length, through.commits(), through.trips()]).toEqual([2, 1, 1]);
      await expect(db.execute(sql`select app_workspace_id()`)).rejects.toThrow();

      // The statement fails after it wrote: nothing of it stays, nor of the scope.
      const failing = asPrincipal(
        db,
        fx.asA,
        sql`
        with made as (insert into audit_events (workspace_id, actor_principal_id, action,
                                                resource_kind, request_id, outcome, via)
                      values (app_workspace_id(), ${fx.a}::uuid, 'test.half', 'agent',
                              'half', 'ok', 'rest') returning seq)
        select 1 / (seq - seq) from made`,
      );
      await expect(failing).rejects.toThrow('division by zero');
      expect(await rows(sql`select 1 from audit_events where action = 'test.half'`)).toEqual([]);
      await expect(db.execute(sql`select app_workspace_id()`)).rejects.toThrow();
    } finally {
      await closeDb(db);
      through.close();
    }
  });
});
