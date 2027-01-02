// The hourly dream check (S-tier D12): which places are due, one dream_runs row and one
// dream-folder job each, nothing where the loop is off.
import { log } from '@onebrain/core';
import { type Db, LoopNotReady, type Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DREAM_PLACES_PER_TICK, dreamTick, NEWEST_LOOK } from '../../src/dream/tick.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { numbers, oneOf } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());

// Every test starts with no live memory and no run in kenso.
beforeEach(async () => {
  await fx.admin.execute(sql`delete from dream_runs where workspace_id = ${fx.kenso}`);
  await fx.admin.execute(sql`
    update memories set status = 'retired', valid_to = now()
     where workspace_id = ${fx.kenso} and valid_to is null`);
  fx.sent.length = 0;
});

/** Moves memories back in time by `minutes`. */
const age = (ids: string[], minutes: number) =>
  fx.admin.execute(sql`
    update memories set created_at = now() - make_interval(mins => ${minutes})
     where id = any(${`{${ids.join(',')}}`}::uuid[])`);

/** A run of clients/acme in `state`, created `hours` ago. */
const pastRun = (state: string, hours: number) =>
  fx.admin.execute(sql`
    insert into dream_runs (workspace_id, folder_node_id, state, created_at)
    values (${fx.kenso}, ${fx.folderId}, ${state}, now() - make_interval(hours => ${hours}))`);

const runs = () =>
  fx.admin.execute<{
    id: string;
    folder_node_id: string | null;
    owner_principal_id: string | null;
    state: string;
  }>(sql`
    select id, folder_node_id, owner_principal_id, state from dream_runs
     where workspace_id = ${fx.kenso} order by created_at, folder_node_id nulls last`);

const dreamJobs = () => fx.sent.filter((job) => job.name === 'dream-folder');

/**
 * `n` new folders that are all due: each holds one memory from 5 days ago, and its last pass was a
 * day and as many hours ago as its place in the list, from 1. Answers their ids in that order.
 */
const dueFolders = async (n: number): Promise<string[]> => {
  const rows = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id)
    select ${fx.kenso}, 'folder', x.name, x.name, ${fx.adminId}
      from (select 'due-' || gen_random_uuid() as name from generate_series(1, ${n}::int)) x
    returning id`);
  const ids = rows.map((r) => r.id);
  const folders = sql`unnest(${`{${ids.join(',')}}`}::uuid[]) with ordinality as f(id, i)`;
  await fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, created_at)
    select ${fx.kenso}, f.id, decode('00', 'hex'), ${fx.adminId}, f.id::text, now() - interval '5 days'
      from ${folders}`);
  await fx.admin.execute(sql`
    insert into dream_runs (workspace_id, folder_node_id, state, created_at)
    select ${fx.kenso}, f.id, 'done', now() - make_interval(hours => 24 + f.i::int) from ${folders}`);
  return ids;
};

/** `n` new folders with no memory and no run. */
const newFolders = async (n: number): Promise<string[]> => {
  const rows = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id)
    select ${fx.kenso}, 'folder', x.name, x.name, ${fx.adminId}
      from (select 'new-' || gen_random_uuid() as name from generate_series(1, ${n}::int)) x
    returning id`);
  return rows.map((r) => r.id);
};

/**
 * `each` memories in each of `folders`, or in no folder and private to one person, live or retired,
 * saved between `minutes` and a minute before that, in an order that is not that of their times.
 */
const addMany = (
  place: { folders: string[] } | { owner: string },
  each: number,
  minutes: number,
  live = true,
) =>
  fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                          valid_to, author_principal_id, dedupe_key, created_at)
    select ${fx.kenso}, p.folder, p.owner, decode('00', 'hex'),
           ${live ? 'unreviewed' : 'retired'}, ${live ? null : new Date().toISOString()}::timestamptz,
           ${fx.adminId}, gen_random_uuid()::text,
           now() - make_interval(mins => ${minutes}) - random() * interval '1 minute'
      from generate_series(1, ${each}::int),
           ${
             'owner' in place
               ? sql`(select null::uuid as folder, ${place.owner}::uuid as owner) p`
               : sql`(select f as folder, null::uuid as owner
                        from unnest(${`{${place.folders.join(',')}}`}::uuid[]) f) p`
           }`);

/** fx.deps with `around` called in place of the statement that picks the due places: it sends it. */
const aroundTheCheck = (
  around: (tx: Tx, send: () => Promise<unknown>) => Promise<unknown>,
): typeof fx.deps => {
  const dialect = new PgDialect();
  const watched = (tx: Tx) =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'execute') return typeof value === 'function' ? value.bind(target) : value;
        return (query: SQL) =>
          dialect.sqlToQuery(query).sql.includes('insert into dream_runs')
            ? around(target, async () => target.execute(query))
            : target.execute(query);
      },
    });
  const db = new Proxy(fx.deps.db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
      return (run: (tx: Tx) => Promise<unknown>) => target.transaction((tx) => run(watched(tx)));
    },
  });
  return { ...fx.deps, db };
};

/** What the check read of `memories`: its rows, and the pages of the table and its indexes. */
const memoriesRead = async (queued: number): Promise<{ rows: number; pages: number }> => {
  const read = async (tx: Tx) => {
    const [row] = await tx.execute<{ rows: number; pages: number }>(sql`
      select (seq_tup_read + idx_tup_fetch)::int as rows,
             (select sum(pg_stat_get_xact_blocks_fetched(oid))::int
                from (select 'memories'::regclass as oid
                      union all select indexrelid from pg_index
                       where indrelid = 'memories'::regclass) t) as pages
        from pg_stat_xact_user_tables where relname = 'memories'`);
    return row ?? { rows: 0, pages: 0 };
  };
  let answer = { rows: 0, pages: 0 };
  const deps = aroundTheCheck(async (tx, send) => {
    const before = await read(tx);
    const sent = await send();
    const after = await read(tx);
    answer = { rows: after.rows - before.rows, pages: after.pages - before.pages };
    return sent;
  });
  expect(await dreamTick(deps)).toEqual({ queued, archived: 0 });
  return answer;
};

/**
 * The places the check picked until DEV-38858, in its order: it grouped every memory of the
 * workspace. Its statement as it was, but for the thresholds, which are parameters here, and its
 * end, which answers the places and inserts nothing. The reference for the statement that asks the
 * index folder by folder.
 */
const placesAsBefore = (tx: Tx, minNew: number) =>
  tx.execute<{ folder_id: string | null; owner_id: string | null }>(sql`
    with runs as materialized (
      select distinct on (place_id) coalesce(r.folder_node_id, r.owner_principal_id) as place_id,
             bool_or(r.state in ('queued', 'running')) over place as in_flight,
             max(r.created_at) over place as last_pass,
             (r.merge_after_id is not null or r.links_after_id is not null
              or r.contradictions_after_id is not null)
             and r.started_at <= now() - make_interval(hours => 1) as backlog
        from dream_runs r
       where r.workspace_id = ${fx.kenso}
      window place as (partition by coalesce(r.folder_node_id, r.owner_principal_id))
       order by place_id, r.started_at desc nulls last
    ), places as (
      select m.folder_node_id as folder_id,
             case when m.folder_node_id is null then m.owner_principal_id end as owner_id,
             max(m.created_at) as newest, min(m.created_at) as oldest,
             max(r.last_pass) as last_pass, bool_or(r.backlog) as backlog,
             count(*) filter (where m.created_at > r.last_pass) as fresh
        from memories m
        left join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
        left join runs r on r.place_id = coalesce(m.folder_node_id, m.owner_principal_id)
       where m.workspace_id = ${fx.kenso}
         and m.status in ('unreviewed', 'accepted') and m.valid_to is null
         and (m.folder_node_id is null or n.deleted_at is null)
         and (m.folder_node_id is not null or m.owner_principal_id is not null)
         and r.in_flight is not true
       group by 1, 2
    ), due as (
      select p.folder_id, p.owner_id
        from places p
       where p.backlog
          or ((p.newest <= now() - make_interval(mins => 60)
               or coalesce(p.last_pass, p.oldest) <= now() - make_interval(hours => 72))
              and (p.last_pass is null
                   or p.last_pass <= now() - make_interval(hours => 24)
                   or p.fresh >= ${minNew}))
       order by p.last_pass nulls first, p.folder_id nulls last, p.owner_id
       limit ${DREAM_PLACES_PER_TICK}
    )
    select folder_id, owner_id from due`);

describe('dreamTick', () => {
  it('queues one run per quiet place, a folder and a private place, with ids only', async () => {
    const acme = await addMemory(fx, 'Acme renews in April.');
    const mine = await addMemory(fx, 'I keep notes short.', { folderId: null, owner: fx.a });
    await age([acme, mine], 120);

    expect(await dreamTick(fx.deps)).toEqual({ queued: 2, archived: 0 });

    const rows = await runs();
    expect(rows.map((r) => [r.folder_node_id, r.owner_principal_id, r.state])).toEqual(
      expect.arrayContaining([
        [fx.folderId, null, 'queued'],
        [null, fx.a, 'queued'],
      ]),
    );
    expect(rows).toHaveLength(2);
    expect(dreamJobs().map((job) => job.data)).toEqual(
      expect.arrayContaining(rows.map((r) => ({ workspaceId: fx.kenso, runId: r.id }))),
    );
    expect(dreamJobs().every((job) => job.committed)).toBe(true);
  });

  it('waits while a save landed in the place within dreamQuietMinutes', async () => {
    const old = await addMemory(fx, 'Acme pays yearly.');
    await age([old], 120);
    await addMemory(fx, 'Acme pays by card.'); // just now

    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });
    expect(await runs()).toEqual([]);
  });

  it('skips a place with a run in flight, and fails a run lost for 2 hours', async () => {
    const id = await addMemory(fx, 'Acme has 40 seats.');
    await age([id], 120);
    await pastRun('running', 1);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    await fx.admin.execute(sql`delete from dream_runs where workspace_id = ${fx.kenso}`);
    await pastRun('queued', 3);
    // The lost run is failed, and a failed run is a pass: 3 hours ago is inside 24 hours.
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });
    const [lost] = await fx.admin.execute<{ state: string; finished_at: Date | null }>(
      sql`select state, finished_at from dream_runs where workspace_id = ${fx.kenso}`,
    );
    expect(lost?.state).toBe('failed');
    expect(lost?.finished_at).not.toBeNull();
  });

  it('runs a place again once dreamEveryHours passed since its last pass', async () => {
    const id = await addMemory(fx, 'Acme uses the EU region.');
    await age([id], 26 * 60);
    await pastRun('done', 23);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    await fx.admin.execute(sql`
      update dream_runs set created_at = now() - interval '25 hours' where workspace_id = ${fx.kenso}`);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
  });

  it('runs a place that never goes quiet once 3 times dreamEveryHours passed since its last pass', async () => {
    const old = await addMemory(fx, 'Acme renews in April.');
    await age([old], 80 * 60);
    // Just now, as a save lands every hour: the place is never quiet for 60 minutes.
    await addMemory(fx, 'Acme pays by card.');
    await pastRun('done', 71);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    await fx.admin.execute(sql`
      update dream_runs set created_at = now() - interval '73 hours' where workspace_id = ${fx.kenso}`);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
  });

  it('runs a place that never goes quiet and never had a pass once its oldest memory is 3 times dreamEveryHours old', async () => {
    const old = await addMemory(fx, 'Acme renews in April.');
    await age([old], 71 * 60);
    await addMemory(fx, 'Acme pays by card.'); // just now
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    await age([old], 73 * 60);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
  });

  it('runs a place early when dreamMinNew memories are new since its last pass', async () => {
    const deps = { ...fx.deps, env: { ...fx.deps.env, LOOP_THRESHOLDS: { dreamMinNew: 2 } } };
    const first = await addMemory(fx, 'Acme signed in May.');
    await age([first], 180);
    await pastRun('done', 2);
    expect(await dreamTick(deps)).toEqual({ queued: 0, archived: 0 }); // nothing new since the pass

    const second = await addMemory(fx, 'Acme has a new buyer.');
    const third = await addMemory(fx, 'Acme wants SSO.');
    await age([second, third], 90); // after the pass 2 hours ago, quiet for 90 minutes
    expect(await dreamTick(deps)).toEqual({ queued: 1, archived: 0 });
  });

  it("counts towards dreamMinNew only the place's own live memories saved after its last pass", async () => {
    const deps = { ...fx.deps, env: { ...fx.deps.env, LOOP_THRESHOLDS: { dreamMinNew: 2 } } };
    const save = async (text: string, minutes: number, owner?: string) => {
      const id = await addMemory(fx, text, owner ? { folderId: null, owner } : {});
      await age([id], minutes);
      return id;
    };
    await pastRun('done', 2);
    await fx.admin.execute(sql`
      insert into dream_runs (workspace_id, owner_principal_id, state, created_at)
      select ${fx.kenso}, id, 'done', now() - interval '2 hours'
        from unnest(${`{${fx.a},${fx.b}}`}::uuid[]) id`);
    // One new memory each: in the folder, of a and of b.
    await save('Acme has a new buyer.', 90);
    await save('I keep notes short.', 90, fx.a);
    await save('I write in the morning.', 90, fx.b);
    // Not new in the folder: one of the pass's own time, a refused one and a closed one.
    const same = await save('Acme signed in May.', 90);
    const refused = await save('Acme wants a refund.', 90);
    const closed = await save('Acme has 40 seats.', 90);
    await fx.admin.execute(sql`
      update memories set created_at = (select created_at from dream_runs
                                         where folder_node_id = ${fx.folderId})
       where id = ${same}`);
    await fx.admin.execute(sql`update memories set status = 'rejected' where id = ${refused}`);
    await fx.admin.execute(sql`update memories set valid_to = now() where id = ${closed}`);
    expect(await dreamTick(deps)).toEqual({ queued: 0, archived: 0 });

    await save('I like lists.', 80, fx.a);
    expect(await dreamTick(deps)).toEqual({ queued: 1, archived: 0 });
    expect((await runs()).find((r) => r.state === 'queued')?.owner_principal_id).toBe(fx.a);
  });

  it('runs a place again an hour after its last pass stopped short of the newest memory in a step', async () => {
    const id = await addMemory(fx, 'Acme renews in April.');
    await age([id], 6 * 60);
    /** A done pass of clients/acme that started `minutes` ago, with the points its steps stored. */
    const stopped = (
      minutes: number,
      links: string | null,
      contradictions: string | null,
      merge: string | null = null,
    ) =>
      fx.admin.execute(sql`
        insert into dream_runs (workspace_id, folder_node_id, state, created_at, started_at,
                                finished_at, links_after_at, links_after_id,
                                contradictions_after_at, contradictions_after_id,
                                merge_after_at, merge_after_id)
        values (${fx.kenso}, ${fx.folderId}, 'done', now() - make_interval(mins => ${minutes}),
                now() - make_interval(mins => ${minutes}), now() - make_interval(mins => ${minutes}),
                now() - interval '6 hours', ${links}::uuid,
                now() - interval '6 hours', ${contradictions}::uuid,
                now() - interval '6 hours', ${merge}::uuid)`);
    const clear = () =>
      fx.admin.execute(sql`delete from dream_runs where workspace_id = ${fx.kenso}`);

    // Every step read to the newest memory: today's rules, and 2 hours is inside 24.
    await stopped(120, null, null);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    // The links step stopped at its budget 2 hours ago: due again.
    await clear();
    await stopped(120, id, null);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
    expect(dreamJobs()).toHaveLength(1);

    // The contradictions step stopped short too: due again.
    await clear();
    await stopped(120, null, id);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });

    // Only the merge step stopped short (its budget, the signal or a wait), 2 hours ago: due again.
    await clear();
    await stopped(120, null, null, id);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });

    // A pass that stopped 10 minutes ago waits for the hour.
    await clear();
    await stopped(10, id, id);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });
    await clear();
    await stopped(10, null, null, id);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    // The latest pass decides: an older one that stopped short does not count once a pass read all.
    await clear();
    await stopped(180, id, null);
    await stopped(120, null, null);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    // The latest pass that started, that is: a lost run after it that never did changes nothing.
    await clear();
    await stopped(180, id, null);
    await pastRun('failed', 2);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });

    // A run in flight holds the place back, stopped short or not.
    await clear();
    await stopped(120, id, null);
    await pastRun('queued', 1);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    // Quiet or not: a save just now does not hold a backlog back.
    await clear();
    await stopped(120, id, null);
    await addMemory(fx, 'Acme pays by card.');
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
  });

  it('takes the places that never had a pass first, then the oldest passes, up to the limit', async () => {
    const mine = await addMemory(fx, 'I keep notes short.', { folderId: null, owner: fx.a });
    const acme = await addMemory(fx, 'Acme renews in April.');
    await age([mine, acme], 120);
    const folders = await dueFolders(DREAM_PLACES_PER_TICK);

    expect(await dreamTick(fx.deps)).toEqual({ queued: DREAM_PLACES_PER_TICK, archived: 0 });
    const place = new Map(
      (await runs()).map((r) => [r.id, r.folder_node_id ?? r.owner_principal_id]),
    );
    // The two folders with the latest passes wait for the next check.
    expect(dreamJobs().map((job) => place.get(job.data.runId as string))).toEqual([
      fx.folderId,
      fx.a,
      ...folders.slice(2).reverse(),
    ]);
  });

  it('reads dream_runs as many times for 40 places as for 2', async () => {
    // Scans this connection started and has not reported yet, the table's and its indexes'.
    const scans = async (tx: Tx) => {
      const [row] = await tx.execute<{ n: number }>(sql`
        select (seq_scan + idx_scan)::int as n from pg_stat_xact_user_tables
         where relname = 'dream_runs'`);
      return row?.n ?? 0;
    };
    let read = 0;
    const db = new Proxy(fx.deps.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
        return (run: (tx: Tx) => Promise<unknown>) =>
          target.transaction(async (tx) => {
            const before = await scans(tx);
            const answer = await run(tx);
            read += (await scans(tx)) - before;
            return answer;
          });
      },
    });
    const check = async (places: number) => {
      await dueFolders(places);
      read = 0;
      expect(await dreamTick({ ...fx.deps, db })).toEqual({ queued: places, archived: 0 });
      return read;
    };
    const two = await check(2);
    expect(two).toBeGreaterThan(0);
    expect(await check(40)).toBe(two); // the first 2 have a run in flight now
  });

  it('reads as many memories for folders of 1,000 as for folders of 100', async () => {
    const check = async (each: number) => {
      const folders = await newFolders(10);
      await addMany({ folders }, each, 5 * 24 * 60);
      // A pass 2 hours ago and nothing new since: no folder is due, so both checks see 10 places.
      await fx.admin.execute(sql`
        insert into dream_runs (workspace_id, folder_node_id, state, created_at)
        select ${fx.kenso}, f, 'done', now() - interval '2 hours'
          from unnest(${`{${folders.join(',')}}`}::uuid[]) f`);
      await fx.admin.execute(sql`analyze memories`);
      const { rows } = await memoriesRead(0);
      await fx.admin.execute(
        sql`delete from memories where folder_node_id = any(${`{${folders.join(',')}}`}::uuid[])`,
      );
      return rows;
    };
    const small = await check(100);
    expect(small).toBeGreaterThan(0);
    expect(await check(1000)).toBe(small);
  });

  it('reads a folder where every memory is retired a page at a time, not a row at a time', async () => {
    const [dead, live] = (await newFolders(2)) as [string, string];
    const retired = 10 * NEWEST_LOOK;
    await addMany({ folders: [dead] }, retired, 5 * 24 * 60, false);
    // As many live ones elsewhere: so the planner expects one soon in each folder, as on a server.
    await addMany({ folders: [live] }, retired, 5 * 24 * 60);
    await fx.admin.execute(sql`
      insert into dream_runs (workspace_id, folder_node_id, state, created_at)
      values (${fx.kenso}, ${live}, 'done', now() - interval '2 hours')`);
    // Vacuum too: the rows the test before deleted are still in the indexes, a page each to pass over.
    await fx.admin.execute(sql`vacuum (analyze) memories`);
    // One page a row for the newest NEWEST_LOOK, then the table's few hundred pages once.
    expect((await memoriesRead(0)).pages).toBeLessThan(retired / 4);
  });

  it('passes over a folder with only retired memories, and goes by the newest live one elsewhere', async () => {
    const [dead, quiet, busy, deep] = (await newFolders(4)) as [string, string, string, string];
    await addMany({ folders: [dead] }, 3, 120, false);
    // Its newest memory is from now but retired: the newest live one is 2 hours old, so it is quiet.
    await addMany({ folders: [quiet] }, 1, 120);
    await addMany({ folders: [quiet] }, 1, 0, false);
    // A live one from now under a retired one of 2 hours ago: not quiet.
    await addMany({ folders: [busy] }, 1, 0);
    await addMany({ folders: [busy] }, 1, 120, false);
    // Its one live memory lies under more retired ones than the check looks through.
    await addMany({ folders: [deep] }, 1, 180);
    await addMany({ folders: [deep] }, NEWEST_LOOK + 1, 120, false);

    expect(await dreamTick(fx.deps)).toEqual({ queued: 2, archived: 0 });
    expect((await runs()).map((r) => r.folder_node_id).sort()).toEqual([quiet, deep].sort());
  });

  it('counts only live memories as the oldest of a place that never had a pass and never goes quiet', async () => {
    const [folder] = (await newFolders(1)) as [string];
    await addMany({ folders: [folder] }, 1, 80 * 60, false); // past the 72 hours, but retired
    await addMany({ folders: [folder] }, 1, 70 * 60);
    await addMany({ folders: [folder] }, 1, 0);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });

    await addMany({ folders: [folder] }, 1, 73 * 60);
    expect(await dreamTick(fx.deps)).toEqual({ queued: 1, archived: 0 });
  });

  it('picks the same places in the same order as the statement that read every memory', async () => {
    const minNew = 3;
    const env = { ...fx.deps.env, LOOP_THRESHOLDS: { dreamMinNew: minNew } };
    const seen = { folders: 0, people: 0, full: 0 };
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = numbers(seed);
      const chance = (p: number) => random() < p;
      const now = Date.now();
      /** `minutes` ago. Few values, so times tie, and one minute either side of each limit. */
      const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
      const limits = [0, 30, 59, 61, 90, 119, 121, 600, 4319, 4321, 9000];
      const folders = await newFolders(oneOf(random, [1, 5, 12, 250]));
      const memories: object[] = [];
      const passes: object[] = [];
      const places = [
        ...folders.map((id) => ({ folder_node_id: id, owner_principal_id: null })),
        ...[fx.a, fx.b, fx.adminId].map((id) => ({ folder_node_id: null, owner_principal_id: id })),
      ];
      for (const place of places) {
        const dead = chance(0.15); // every memory of the place is retired
        const ages = chance(0.5) ? limits : limits.slice(3); // the second: quiet for sure
        for (let i = Math.floor(random() * 8); i > 0; i -= 1) {
          const status = dead
            ? 'retired'
            : oneOf(random, ['unreviewed', 'unreviewed', 'accepted', 'rejected', 'retired']);
          const closed = status === 'retired' || chance(0.1);
          memories.push({
            ...place,
            status,
            created_at: ago(oneOf(random, ages)),
            valid_to: closed ? ago(0) : null,
          });
        }
        if (chance(0.3)) continue; // never had a pass
        for (let i = 1 + Math.floor(random() * 3); i > 0; i -= 1) {
          const state = oneOf(random, ['done', 'done', 'done', 'failed', 'running', 'queued']);
          const inFlight = state === 'running' || state === 'queued';
          if (inFlight && chance(0.6)) continue;
          const at = inFlight
            ? oneOf(random, [10, 119, 121]) // one lost for 2 hours is failed first
            : oneOf(random, [30, 59, 61, 121, 1439, 1441, 1441, 4319, 4321]);
          passes.push({
            ...place,
            state,
            created_at: ago(at),
            // Apart, so one pass is the latest that started: a tie there was never decided.
            started_at: state === 'queued' ? null : ago(at + i / 100),
            links_after_id: chance(0.2) ? place.folder_node_id : null,
          });
        }
      }
      await fx.admin.execute(sql`
        insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                              valid_to, author_principal_id, dedupe_key, created_at)
        select ${fx.kenso}, x.folder_node_id, x.owner_principal_id, decode('00', 'hex'), x.status,
               x.valid_to, ${fx.adminId}, gen_random_uuid()::text, x.created_at
          from jsonb_to_recordset(${JSON.stringify(memories)}::text::jsonb)
            as x(folder_node_id uuid, owner_principal_id uuid, status text, valid_to timestamptz,
                 created_at timestamptz)`);
      await fx.admin.execute(sql`
        insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, created_at,
                                started_at, links_after_id)
        select ${fx.kenso}, x.folder_node_id, x.owner_principal_id, x.state, x.created_at,
               x.started_at, x.links_after_id
          from jsonb_to_recordset(${JSON.stringify(passes)}::text::jsonb)
            as x(folder_node_id uuid, owner_principal_id uuid, state text, created_at timestamptz,
                 started_at timestamptz, links_after_id uuid)`);
      const list = sql`any(${`{${folders.join(',')}}`}::uuid[])`;
      await fx.admin.execute(sql`
        update nodes set deleted_at = now()
         where id = ${list} and ${chance(0.5)} and get_byte(uuid_send(id), 0) % 5 = 0`);
      // A folder's live memories under more retired ones than the check looks through.
      if (seed % 8 === 0) {
        await addMany({ folders: folders.slice(0, 1) }, NEWEST_LOOK + 1, 0, false);
      }

      let before: (string | null)[] = [];
      fx.sent.length = 0;
      await dreamTick({
        ...aroundTheCheck(async (tx, send) => {
          // In the check's own transaction, so both read the same rows at the same now().
          before = (await placesAsBefore(tx, minNew)).map((p) => p.folder_id ?? p.owner_id);
          return send();
        }),
        env,
      });
      const queued = new Map((await runs()).map((r) => [r.id, r]));
      const picked = dreamJobs().map((job) => queued.get(job.data.runId as string));
      expect(
        picked.map((r) => r?.folder_node_id ?? r?.owner_principal_id),
        `workspace ${seed}`,
      ).toEqual(before);

      seen.folders += picked.filter((r) => r?.folder_node_id).length;
      seen.people += picked.filter((r) => r?.owner_principal_id).length;
      if (picked.length === DREAM_PLACES_PER_TICK) seen.full += 1;
      await fx.admin.execute(sql`delete from dream_runs where workspace_id = ${fx.kenso}`);
      await fx.admin.execute(sql`
        delete from memories where workspace_id = ${fx.kenso}
           and (folder_node_id = ${list} or folder_node_id is null)`);
    }
    // Folders and people were due, and at least once more than the limit takes.
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(0);
  });

  it('passes over a deleted folder', async () => {
    const id = await addMemory(fx, 'Acme moved offices.');
    await age([id], 120);
    await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fx.folderId}`);
    try {
      expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });
    } finally {
      await fx.admin.execute(sql`update nodes set deleted_at = null where id = ${fx.folderId}`);
    }
  });

  it('a send that throws skips only its own job: the next sends still go', async () => {
    const acme = await addMemory(fx, 'Acme renews in April.');
    const mine = await addMemory(fx, 'I keep notes short.', { folderId: null, owner: fx.a });
    await age([acme, mine], 120);
    let sends = 0;
    const queue = {
      ...fx.deps.queue,
      send: async (...args: Parameters<typeof fx.deps.queue.send>) => {
        sends += 1;
        if (sends === 1) throw new Error('queue down');
        return fx.deps.queue.send(...args);
      },
    } as typeof fx.deps.queue;
    const errors = vi.spyOn(log, 'error');
    try {
      expect(await dreamTick({ ...fx.deps, queue })).toEqual({ queued: 1, archived: 0 });
      expect(errors).toHaveBeenCalledWith(
        'Dream job send failed',
        expect.objectContaining({ workspaceId: fx.kenso, name: 'Error' }),
      );
    } finally {
      errors.mockRestore();
    }
    expect(sends).toBe(2);
    expect(dreamJobs()).toHaveLength(1);
    expect((await runs()).map((r) => r.state)).toEqual(['queued', 'queued']);
  });

  it('a key revoked after the loop check is no error: the workspace is passed over', async () => {
    const id = await addMemory(fx, 'Acme renews in May.');
    await age([id], 120);
    // The first transaction (loadLoopState) passes; the second (the inserts) meets the revoke.
    let transactions = 0;
    const db = new Proxy(fx.deps.db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'transaction') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: Parameters<Db['transaction']>) => {
          transactions += 1;
          if (transactions === 2) throw new LoopNotReady(fx.kenso, 'key_not_active');
          return target.transaction(...args);
        };
      },
    });
    const errors = vi.spyOn(log, 'error');
    try {
      expect(await dreamTick({ ...fx.deps, db })).toEqual({ queued: 0, archived: 0 });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(transactions).toBe(2);
    expect(await runs()).toEqual([]);
  });

  // Last: it switches the loop off for the rest of the file.
  it('does nothing where the loop is off', async () => {
    const id = await addMemory(fx, 'Acme renews in June.');
    await age([id], 120);
    await putLoopSettings(fx.ctx, fx.asAdmin, {
      enabled: false,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    expect(await dreamTick(fx.deps)).toEqual({ queued: 0, archived: 0 });
    expect(await runs()).toEqual([]);
  });
});
