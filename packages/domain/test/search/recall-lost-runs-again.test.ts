// DEV-32571, from the second security review of usage/lost.ts: what starts a second run and what does not,
// what the second run reads again, what a rolled back run leaves behind, and what it costs. As in
// recall-lost-at-write.test.ts, a change is committed right after a statement Postgres ran.
import { log } from '@onebrain/core';
import { type Caller, createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { DomainError, fromDatabaseError } from '../../src/errors.ts';
import type { Ctx } from '../../src/index.ts';
import { getMemory } from '../../src/memories/get.ts';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { againWhenLost, USE_TRIES } from '../../src/usage/lost.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';
const MANY = 5_100;
const REFUSED = 'new row violates row-level security policy for table "usage_events"';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];
let shown = ''; // near the prompt, in clients/acme
let other = ''; // as near, in clients/beta
let agent = '';
let key = '';
let someone = '';
let rule = '';
const row = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const run = (...statements: SQL[]) =>
  fx.admin.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  });
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`;
const near = async (text: string, folder: string, similarity: number, axis: number) => {
  const id = await fx.memory(text, folder, 'accepted');
  const vector = basis(axis).map((v, i) =>
    i === 0 ? similarity : v * Math.sqrt(1 - similarity ** 2),
  );
  await run(
    sql`update memories set source_tier = 1 where id = ${id}`,
    sql`insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        select workspace_id, id, node_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
          from chunks where owner_id = ${id}`,
  );
  return id;
};

let embeds = 0;
let sends: string[] = [];
const embed = async () => {
  embeds += 1;
  return { embedding: basis(0), modelId: MODEL };
};
const ctxOf = (more: Partial<Ctx> = {}): Ctx => ({
  ...fx.ctx,
  db,
  embed,
  queue: {
    send: async (name: string, data: { memoryId?: string }) => {
      sends.push(`${name}:${data.memoryId ?? ''}`);
      return 'job-id';
    },
    insert: async () => null,
  } as unknown as Ctx['queue'],
  ...more,
});
const recallFull = (caller: Caller, more: Partial<Ctx> = {}) =>
  search(ctxOf(more), caller, { query: 'ferry renewal', mode: 'recall' as const });
const recall = async (caller: Caller) => (await recallFull(caller)).data.map((hit) => hit.id);

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('clients/beta/x.md', 'start');
  await fx.file('vault/x.md', 'start');
  await run(sql`update nodes set access = 'restricted' where id = ${node('vault')}`);
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  await fx.file('notes/x.md', 'start');
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${fx.a}, 'far ' || i, 1
        from nodes f, generate_series(1, ${MANY}) i
       where f.workspace_id = ${fx.kenso} and f.path = 'notes'
      returning id, workspace_id, folder_node_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00'::bytea,
             to_tsvector('english', 'renewal') from m
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${`[${basis(900).join(',')}]`}::halfvec(1024) from c`);
  shown = await near('The ferry renewal is in March', 'clients/acme', 0.8, 1);
  other = await near('The ferry timetable renewal is in June', 'clients/beta', 0.8, 2);
  await run(
    sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 5)`),
    sql`analyze`,
  );
  agent = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'bot', ${fx.kenso}, 'workspace') returning id`)
  ).id;
  someone = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 's@test', 's@test') returning id`)
  ).id;
  await run(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${someone}, 'editor')`);
  rule = (
    await row<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${someone}}`}::uuid[]) returning id`)
  ).id;
  const role = (is: string) =>
    sql`update workspace_members set role = ${is} where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`;
  await run(role('admin'));
  ({ key } = await createKey(
    fx.ctx,
    { ...fx.asA, role: 'admin' },
    { agentId: agent, scopes: ['read'] },
  ));
  await run(role('editor'));
  const { name } = await row<{ name: string }>(sql`select current_database() as name`);
  await fx.admin.execute(sql.raw(`alter database ${name} set hnsw.max_scan_tuples = 1000`));
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  await recall(fx.asA);
}, 240_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

// A request that ran again logs one line. A test reads it here, and it stays out of the run's output.
beforeEach(() => {
  vi.spyOn(log, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const grant = (path: string) => sql`
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  values (${fx.kenso}, ${node(path)}, 'principal', ${agent}::uuid, 'view')`;
const take = (path: string) =>
  sql`delete from grants where node_id = ${node(path)} and grantee_id = ${agent}`;
const none = () => [sql`delete from grants where workspace_id = ${fx.kenso}`];
const signedIn = () => authenticateAgentKey(fx.ctx, key, null, 'cli');
const newDay = (...memories: string[]) =>
  run(sql`delete from usage_events where item_id in (${sql.join(memories, sql`, `)})`);
const isRanking = (text: string) => text.includes('from memories m left join item_usage');

/** Everything a request can leave in the database, counted. */
const counts = async () =>
  row<{ usage: number; audit: number; searches: number; kept: number }>(sql`
    select (select count(*) from usage_events)::int as usage,
           (select count(*) from audit_events
             where action not like 'access.%' and action not like 'key.%'
               and action not like 'agent.%' and action not like 'member.%')::int as audit,
           (select count(*) from audit_events where action = 'search')::int as searches,
           (select count(*) from item_usage)::int as kept`);
const less = (
  now: Awaited<ReturnType<typeof counts>>,
  had: Awaited<ReturnType<typeof counts>>,
) => ({
  usage: now.usage - had.usage,
  audit: now.audit - had.audit,
  searches: now.searches - had.searches,
  kept: now.kept - had.kept,
});
const usageOf = async (id: string) =>
  (
    await fx.admin.execute<{ event: string; principal_id: string }>(
      sql`select event, principal_id from usage_events where item_id = ${id} order by at`,
    )
  ).map((one) => one.event);
const lastSearch = async () =>
  row<{ detail: { resultIds: string[]; count: number }; actor: string }>(sql`
    select detail, actor_principal_id as actor from audit_events
     where workspace_id = ${fx.kenso} and action = 'search' order by seq desc limit 1`);

/**
 * Runs `asked` with `steps[n]` committed right after the n-th ranking, and `between[n]` right after the
 * n-th rollback (before the next try begins). Answers what it gave and how often it ranked.
 */
const placed = async <T>(
  steps: (SQL[] | undefined)[],
  between: (SQL[] | undefined)[],
  asked: () => Promise<T>,
) => {
  let ranked = 0;
  let undone = 0;
  through.reset();
  through.after(async (text) => {
    if (isRanking(text)) {
      const change = steps[ranked];
      ranked += 1;
      if (change) await run(...change);
    } else if (text === 'rollback') {
      const change = between[undone];
      undone += 1;
      if (change) await run(...change);
    }
    return undefined;
  });
  try {
    const got = await asked().then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    return { ...got, ranked, undone, sent: through.sent() };
  } finally {
    through.after();
  }
};

describe('1. what starts a second run', () => {
  const pg = (code: string, message: string) => Object.assign(new Error(message), { code });
  const triesOf = async (error: unknown) => {
    let tries = 0;
    const thrown = await againWhenLost('search', async () => {
      tries += 1;
      throw error;
    }).catch((caught: unknown) => caught);
    expect(thrown).toBe(error); // the error itself comes out, not a new one
    return tries;
  };

  it('only the one refusal by usage_events, as Postgres words it', async () => {
    expect(await triesOf(pg('42501', REFUSED))).toBe(USE_TRIES);
    // Drizzle's wrapper around it.
    expect(
      await triesOf(Object.assign(new Error('Failed query'), { cause: pg('42501', REFUSED) })),
    ).toBe(USE_TRIES);
    const once = [
      pg('42501', 'permission denied for table usage_events'), // a lost grant
      pg('42501', 'permission denied for function record_file_read'),
      pg('42501', 'permission denied for function usage_shown_today'),
      pg('42501', 'new row violates row-level security policy for table "audit_events"'),
      pg('42501', 'new row violates row-level security policy for table "memories"'),
      pg(
        '42501',
        'new row violates row-level security policy "usage_events_app_insert" for table "usage_events"',
      ),
      pg(
        '42501',
        'new row violates row-level security policy (USING expression) for table "usage_events"',
      ),
      pg('42501', `${REFUSED} extra`),
      pg('P0001', REFUSED), // the words under another code
      pg('OB403', REFUSED),
      pg('23505', 'duplicate key value violates unique constraint'),
      pg('40001', 'could not serialize access'),
      new DomainError('forbidden', REFUSED),
      new DomainError('not_found', 'No such memory'),
      new Error(REFUSED), // no code
      new DOMException('gone', 'AbortError'),
    ];
    for (const error of once) expect(await triesOf(error), String(error)).toBe(1);
  });

  it('a value that is not an error, and a request that answers, run once', async () => {
    let tries = 0;
    expect(
      await againWhenLost('search', async () => {
        tries += 1;
        return 'answer';
      }),
    ).toBe('answer');
    expect(tries).toBe(1);
  });

  // A policy that a bad migration broke refuses every row: default deny says the same words. It is then
  // asked three times and comes out as the 403 of before. The log says once that it was asked again.
  it('a policy that refuses everything: three runs, then the refusal of before, and one log line', async () => {
    const { check } = await row<{ check: string }>(
      sql`select with_check as check from pg_policies where policyname = 'usage_events_app_insert'`,
    );
    const warn = vi.spyOn(log, 'warn');
    const info = vi.spyOn(log, 'info');
    const error = vi.spyOn(log, 'error');
    await fx.admin.execute(
      sql.raw('alter policy usage_events_app_insert on usage_events with check (false)'),
    );
    try {
      const had = await counts();
      through.reset();
      const thrown = await getMemory(ctxOf(), fx.asA, { id: shown }).catch(
        (caught: unknown) => caught,
      );
      const writes = through.sent().filter((text) => text.includes('insert into usage_events'));
      expect(writes).toHaveLength(USE_TRIES);
      expect(
        (thrown as { cause?: { message?: string } }).cause?.message ?? (thrown as Error).message,
      ).toContain(REFUSED);
      expect(fromDatabaseError(thrown)).toMatchObject({
        code: 'forbidden',
        message: 'You may not change this',
      });
      expect(less(await counts(), had)).toEqual({ usage: 0, audit: 0, searches: 0, kept: 0 });
      expect([warn.mock.calls, info.mock.calls, error.mock.calls]).toEqual([
        [],
        [['A request ran again', { route: 'memory', runs: USE_TRIES }]],
        [],
      ]);
    } finally {
      await fx.admin.execute(
        sql.raw(`alter policy usage_events_app_insert on usage_events with check (${check})`),
      );
      warn.mockRestore();
      info.mockRestore();
      error.mockRestore();
    }
    expect((await getMemory(ctxOf(), fx.asA, { id: shown })).id).toBe(shown);
  }, 120_000);

  it('a role that lost its grant: one run, and the missing grant comes out (a 500, not a 403)', async () => {
    await fx.admin.execute(sql.raw('revoke insert on usage_events from onebrain_app'));
    try {
      through.reset();
      const thrown = await getMemory(ctxOf(), fx.asA, { id: shown }).catch(
        (caught: unknown) => caught,
      );
      const writes = through.sent().filter((text) => text.includes('insert into usage_events'));
      expect(writes).toHaveLength(1);
      expect(fromDatabaseError(thrown)).toBeNull();
      expect(
        JSON.stringify([(thrown as Error).message, (thrown as { cause?: Error }).cause?.message]),
      ).toContain('permission denied for table usage_events');
    } finally {
      await fx.admin.execute(sql.raw('grant insert on usage_events to onebrain_app'));
    }
  }, 120_000);
});

describe('2. what the second run reads again', () => {
  it('taken after the first ranking and given back before the second: shown once, one row, one event', async () => {
    await run(grant('clients/acme'), grant('notes'));
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      const had = await counts();
      embeds = 0;
      const got = await placed([[take('clients/acme')]], [[grant('clients/acme')]], () =>
        recall(caller),
      );
      expect(got.error).toBeUndefined();
      expect(got.value).toEqual([shown]);
      expect([got.ranked, got.undone]).toEqual([2, 1]);
      expect(await usageOf(shown)).toEqual(['shown']);
      expect(less(await counts(), had)).toEqual({ usage: 1, audit: 1, searches: 1, kept: 0 });
      expect(await lastSearch()).toMatchObject({
        detail: { resultIds: [shown], count: 1 },
        actor: agent,
      });
      expect(embeds, 'the embedding is asked for once, whatever runs again').toBe(1);
    } finally {
      await run(...none());
    }
  }, 120_000);

  it('taken twice: the third run answers without it', async () => {
    await run(grant('clients/acme'), grant('notes'));
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      const had = await counts();
      const got = await placed(
        [[take('clients/acme')], [take('clients/acme')]],
        [[grant('clients/acme')]],
        () => recall(caller),
      );
      expect(got.error).toBeUndefined();
      expect(got.value).toEqual([]);
      // The third run finds nothing near, so it sends no ranking statement: two rankings, two rollbacks.
      expect([got.ranked, got.undone]).toEqual([2, 2]);
      expect(await usageOf(shown)).toEqual([]);
      expect(less(await counts(), had)).toEqual({ usage: 0, audit: 1, searches: 1, kept: 0 });
      expect(await lastSearch()).toMatchObject({ detail: { resultIds: [], count: 0 } });
    } finally {
      await run(...none());
    }
  }, 120_000);

  // The second answer is of its own ranking: what the caller was given meanwhile is in it, what they
  // lost is not, and nothing of the first run's list is carried over.
  it('one folder taken and another given after the first ranking: the second run shows the new one alone', async () => {
    await run(grant('clients/acme'), grant('notes'));
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      const had = await counts();
      const got = await placed([[take('clients/acme'), grant('clients/beta')]], [], () =>
        recall(caller),
      );
      expect(got.value).toEqual([other]);
      expect(got.ranked).toBe(2);
      expect([await usageOf(shown), await usageOf(other)]).toEqual([[], ['shown']]);
      expect(less(await counts(), had)).toEqual({ usage: 1, audit: 1, searches: 1, kept: 0 });
      expect(await lastSearch()).toMatchObject({ detail: { resultIds: [other], count: 1 } });
    } finally {
      await run(...none());
    }
  }, 120_000);

  it('a kept one beside a lost one: the kept one has one row, not two', async () => {
    await run(grant('clients/acme'), grant('clients/beta'), grant('notes'));
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      expect((await recall(caller)).sort()).toEqual([shown, other].sort());
      await newDay(shown, other);
      const had = await counts();
      const got = await placed([[take('clients/acme')]], [], () => recall(caller));
      expect(got.value).toEqual([other]);
      expect([await usageOf(shown), await usageOf(other)]).toEqual([[], ['shown']]);
      expect(less(await counts(), had)).toEqual({ usage: 1, audit: 1, searches: 1, kept: 0 });
    } finally {
      await run(...none());
    }
  }, 120_000);

  it('the workspace key revoked between the runs: the second run answers 423 and writes nothing', async () => {
    await run(grant('clients/acme'), grant('notes'));
    const revoke = sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`;
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      const had = await counts();
      // Revoked after the first run was undone, so it is the second run's own check that answers.
      const got = await placed([[take('clients/acme')]], [[revoke]], () => recall(caller));
      expect(got.error).toMatchObject({ code: 'key_revoked' });
      // One ranking, and two rollbacks: the refused first run's, and the second run's after its 423.
      expect([got.ranked, got.undone]).toEqual([1, 2]);
      expect(less(await counts(), had)).toEqual({ usage: 0, audit: 0, searches: 0, kept: 0 });
    } finally {
      await run(
        sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
        ...none(),
      );
    }
  }, 120_000);

  // The sign-in is not asked again: the Caller is the one the request came with. Row-level security
  // knows nothing of an agent key's state, so the second run still reads as that agent.
  it('the agent key revoked between the runs: the second run still answers, as the agent', async () => {
    await run(grant('clients/acme'), grant('clients/beta'), grant('notes'));
    const revoke = sql`update agent_keys set revoked_at = now() where agent_principal_id = ${agent}`;
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      const had = await counts();
      const got = await placed([[take('clients/acme')]], [[revoke]], () => recallFull(caller));
      // Measured, not wished for: the request signed in before the revoke, as one slow run would have.
      expect(got.error).toBeUndefined();
      expect(got.value?.data.map((hit) => hit.id)).toEqual([other]);
      expect(got.ranked).toBe(2);
      expect(less(await counts(), had)).toEqual({ usage: 1, audit: 1, searches: 1, kept: 0 });
      expect(await lastSearch()).toMatchObject({ actor: agent });
      await expect(signedIn()).rejects.toMatchObject({ code: 'unauthorized' });
    } finally {
      await run(
        sql`update agent_keys set revoked_at = null where agent_principal_id = ${agent}`,
        ...none(),
      );
    }
  }, 120_000);

  it('a member removed between the runs: the second run shows nothing, an open folder included', async () => {
    const out = sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`;
    try {
      await newDay(shown, other);
      expect((await recall(fx.asA)).sort()).toEqual([shown, other].sort());
      await newDay(shown, other);
      const had = await counts();
      // Lost by a rule first, so the write is refused; the member goes in the same commit.
      const covers = sql`update memories set access_keys = array[${rule}::uuid] where id = ${shown}`;
      const got = await placed([[covers, out]], [], () => recall(fx.asA));
      expect(got.error).toBeUndefined();
      expect(got.value).toEqual([]);
      expect(less(await counts(), had)).toMatchObject({ usage: 0, searches: 1 });
    } finally {
      await run(
        sql`update memories set access_keys = '{}' where id = ${shown}`,
        sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${fx.a}, 'editor')
            on conflict do nothing`,
      );
    }
  }, 120_000);
});

describe('3 and 4. what a rolled back run leaves, and what it costs', () => {
  it('no job, one log line, one embedding; three times the statements at most', async () => {
    await run(grant('clients/acme'), grant('clients/beta'), grant('notes'));
    // Old, one source, tier 4, never checked: a recall that shows it queues the verifier (D40).
    await run(sql`
      update memories set source_tier = 4, created_at = now() - interval '900 days', verified_at = null
       where id in (${shown}, ${other})`);
    const warn = vi.spyOn(log, 'warn');
    const info = vi.spyOn(log, 'info');
    const error = vi.spyOn(log, 'error');
    try {
      const caller = await signedIn();
      await newDay(shown, other);
      sends = [];
      embeds = 0;
      const plain = await placed([], [], () => recallFull(caller));
      const plainSent = plain.sent.length;
      expect(sends).toHaveLength(2); // both are due, so a lost one's job would be seen below

      await newDay(shown, other);
      sends = [];
      embeds = 0;
      const lost = await placed([[take('clients/acme')]], [], () => recallFull(caller));
      expect(lost.value?.data.map((hit) => hit.id)).toEqual([other]);
      // The lost memory's verifier job is not queued, and the kept one's at most once.
      expect(sends.filter((one) => one.endsWith(shown))).toEqual([]);
      expect(sends.filter((one) => one.endsWith(other)).length).toBeLessThanOrEqual(1);
      expect(embeds).toBe(1);
      expect(lost.sent.length).toBeLessThanOrEqual(plainSent * 2 + 2);
      expect([warn.mock.calls, info.mock.calls, error.mock.calls]).toEqual([
        [],
        [['A request ran again', { route: 'search', runs: 2 }]],
        [],
      ]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
      error.mockRestore();
      await run(
        sql`update memories set source_tier = 1, created_at = now() where id in (${shown}, ${other})`,
        ...none(),
      );
    }
  }, 120_000);

  it('a hybrid search runs again too, and embeds the query once', async () => {
    const find = () =>
      search(ctxOf(), fx.asA, {
        query: 'ferry renewal',
        mode: 'hybrid',
        folder: 'clients',
      });
    await fx.file('clients/acme/ferry.md', 'The ferry renewal dates');
    const ids = (await find()).data.map((hit) => hit.id);
    expect(ids).toContain(shown);
    await newDay(...ids);
    embeds = 0;
    const covers = sql`update memories set access_keys = array[${rule}::uuid] where id = ${shown}`;
    try {
      const got = await placed([[covers]], [], find);
      expect(got.error).toBeUndefined();
      expect(got.value?.data.map((hit) => hit.id)).not.toContain(shown);
      expect(got.ranked).toBe(2);
      expect(embeds).toBe(1);
    } finally {
      await run(sql`update memories set access_keys = '{}' where id = ${shown}`);
    }
  }, 120_000);
});
