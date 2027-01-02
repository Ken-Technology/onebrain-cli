// DEV-16061: reads the loop runs many times an hour, each of which read every memory of the
// workspace. Each test records the statement the real code sends (no copy of its SQL
// here) and explains it as onebrain_loop with withLoop's app.* settings, on a workspace of 6,000
// memories. Seq scans are off, so "cannot use the index" does not hide behind "prefers a seq scan
// on a small table". The rows each read answers are the job of untargeted.test.ts, merge*.test.ts
// and queue-checks.test.ts. The indexes are in packages/db/sql/302-loop-reads.sql, the tick
// target search's second one in 309-checked-untargeted.sql (DEV-16861) and the grouping pool's in
// 311-checked-targeted.sql (DEV-17070).
import { type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localModelId } from '../../src/embeddings/settings.ts';
import { untargetedMemories } from '../../src/loop/cluster.ts';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { queuePrivateDrafts } from '../../src/loop/tick/draft-private.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { settleProposals } from '../../src/loop/tick/lifecycle.ts';
import { queueNewFiles } from '../../src/loop/tick/new-files.ts';
import { queueNewSkills } from '../../src/loop/tick/new-skills.ts';
import { queueChecks } from '../../src/loop/tick/queue-checks.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';
import { addFile } from './propose-helpers.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
};

const MEMORIES = 6_000; // the bulk rows, besides what each test adds
const READ_LIMIT = 2_000; // untargetedMemories' limit
const BYTE = sql`decode('00', 'hex')`;
const dialect = new PgDialect();

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  // 6,000 live memories of the shared folder that the target search looked at and found nothing
  // for, each with a chunk, one every 10 seconds back from an hour ago. Every other one is a
  // procedure, every tenth one waits for the verifier. Their vectors come last (untargetedMemories
  // below): 6,000 equal vectors crowd the HNSW walk of the merge's and the verifier's searches.
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            kind, targeted_at, verify_state, created_at)
      select ${fx.kenso}, ${fx.folderId}, ${BYTE}, ${fx.adminId}, 'bulk-' || i,
             case when i % 2 = 0 then 'procedure' else 'fact' end, now(),
             case when i % 10 = 0 then 'waiting' else 'supported' end,
             now() - interval '1 hour' - make_interval(secs => i * 10)
      from generate_series(1, ${MEMORIES}) as i
      returning id, folder_node_id
    )
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select ${fx.kenso}, 'memory', m.id, m.folder_node_id, 0, ${BYTE}, ''::tsvector from m`);
  await fx.admin.execute(sql`analyze memories, chunks`);
});
afterAll(() => fx?.close());

/**
 * fx.deps whose transactions note each statement whose text matches `pattern`, and run every
 * statement as they would.
 */
function recording(pattern: RegExp): { deps: LoopDeps; seen: SQL[] } {
  const seen: SQL[] = [];
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop === 'execute') {
          return (query: SQL) => {
            if (pattern.test(dialect.sqlToQuery(query).sql)) seen.push(query);
            return target.execute(query);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  const db = new Proxy(fx.deps.db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'transaction') {
        return (run: (tx: Tx) => Promise<unknown>, config?: unknown) =>
          target.transaction((tx) => run(wrap(tx)), config as never);
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { deps: { ...fx.deps, db }, seen };
}

/** EXPLAIN ANALYZE of `query` as onebrain_loop in kenso, with `off` planner methods switched off. */
async function explain(query: SQL, off: string[]): Promise<PlanNode> {
  return withLoop(fx.deps.db, fx.kenso, async (tx) => {
    for (const method of off) await tx.execute(sql.raw(`set local enable_${method} = off`));
    const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
      sql`explain (analyze, buffers, format json) ${query}`,
    );
    const raw = row?.['QUERY PLAN'];
    const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    return (plan[0] as { Plan: PlanNode }).Plan;
  });
}

const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];
const onMemories = (node: PlanNode) => node['Relation Name'] === 'memories';
/** The memory rows a plan's scans of memories looked at, kept or not. */
const memoriesRead = (node: PlanNode) =>
  walk(node)
    .filter(onMemories)
    .reduce(
      (sum, n) =>
        sum +
        ((n['Actual Rows'] ?? 0) +
          (n['Rows Removed by Filter'] ?? 0) +
          (n['Rows Removed by Index Recheck'] ?? 0)) *
          (n['Actual Loops'] ?? 1),
      0,
    );

/** The one statement `run` sent that matches `pattern`, run once with fresh recording deps. */
async function statementOf(pattern: RegExp, run: (deps: LoopDeps) => Promise<unknown>) {
  const { deps, seen } = recording(pattern);
  await run(deps);
  expect(seen, `statements matching ${pattern}`).toHaveLength(1);
  return seen[0] as SQL;
}

describe("a merge's lock of the memories it names and of each text's live memory", () => {
  it('reads those rows by memories_dedupe_idx and the primary key, never every memory', async () => {
    // A live memory, then a session whose one candidate sits near it and the model calls the same:
    // the lock names that memory by id (the named half) and the candidate's key (the repeated half).
    const text = 'Wayne renews in May.';
    const sourceItemId = await fx.addSource(`saved: ${text}`, { kind: 'agent_save' });
    const { memoryId: named } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      saveLoopMemory(tx, fx.deps, agentId, {
        text,
        kind: 'fact',
        folderNodeId: fx.folderId,
        ownerPrincipalId: null,
        sourceItemId,
        quote: text,
      }),
    );
    await fx.index({ kind: 'memory', id: named });
    await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: named }, axisVector(120));
    const candidate = 'Wayne renews each May.';
    fx.vectors.set(candidate, axisVector(120, 0.2));
    const session = await fx.addSource(`user: news?\nassistant: ${candidate}`, {});
    await queueExtractions(fx.deps, await fx.state());
    const { id: extractionId } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${session}`,
    );
    fx.provider.script([
      { answer: { items: [{ text: candidate, quote: candidate, kind: 'fact' }] } },
      { answer: { decision: 'same', memoryId: named } },
    ]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId });

    const query = await statementOf(/m\.dedupe_key in[\s\S]*for update/, (deps) =>
      mergeExtraction(deps, { workspaceId: fx.kenso, extractionId }),
    );
    expect(dialect.sqlToQuery(query).params).toContain(named);
    const plan = await explain(query, ['seqscan']);
    const indexes = walk(plan).flatMap((n) => (n['Index Name'] ? [n['Index Name']] : []));
    expect(indexes).toContain('memories_dedupe_idx');
    // The named memory and the candidate's live one at most, of 6,000 and more.
    expect(memoriesRead(plan)).toBeLessThanOrEqual(2);
  });
});

describe("the tick's checks (DEV-33675)", () => {
  const deps = (d: LoopDeps, full: boolean): LoopDeps => ({
    ...d,
    checkScans: new Map(full ? [] : [[fx.kenso, d.now().getTime()]]),
  });
  const planOf = async (full: boolean, off: string[] = []) => {
    fx.sent.length = 0;
    const query = await statementOf(/with shown as/, async (d) =>
      queueChecks(deps(d, full), await fx.state()),
    );
    const plan = await explain(query, off);
    const scan = (table: string) => walk(plan).filter((n) => n['Relation Name'] === table);
    return {
      pages: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0),
      memories: memoriesRead(plan),
      loops: ['item_usage', 'memories', 'usage_events'].map((t) => scan(t)[0]?.['Actual Loops']),
      indexes: walk(plan).flatMap((n) => n['Index Name'] ?? []),
      queued: fx.sent.filter((job) => job.name === 'memory-verify').length,
    };
  };
  let size: number; // the pages of item_usage
  beforeAll(async () => {
    // 2,100 that wait, and 1,500 shown and checked a month ago with three events each.
    await fx.admin.execute(sql`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            source_tier, targeted_at, verify_state, created_at)
      select ${fx.kenso}, ${fx.folderId}, ${BYTE}, ${fx.adminId}, 'waits-' || i, 4, now(), 'waiting',
             now() - interval '2 days' from generate_series(1, 1500) as i`);
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, shown, updated_at)
      select workspace_id, 'memory', id, 3, now() - interval '1 month' from memories
      where workspace_id = ${fx.kenso} and verify_state = 'supported' and dedupe_key like 'bulk-%'
      limit 1500`);
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, rolled_at)
      select workspace_id, 'memory', item_id, ${fx.a}, 'shown', now()
      from item_usage cross join generate_series(1, 3)`);
    await fx.sql`vacuum analyze memories`;
    await fx.sql`vacuum analyze item_usage`;
    await fx.sql`vacuum analyze usage_events`;
    size = (
      await fx.one<{ n: number }>(
        sql`select relpages as n from pg_class where relname = 'item_usage'`,
      )
    ).n;
  });

  it('with nothing shown since, read none of the memories that wait', async () => {
    const idle = await planOf(false);
    expect(idle).toMatchObject({ memories: 0, queued: 0 });
    expect(idle.indexes).toContain('usage_events_unrolled_idx');
    expect(idle.pages).toBeLessThan(size + 10);
  });

  it('read the full lists once each, not a page for each memory that waits', async () => {
    // However the planner joins them: with very many waiting it chose a look per shown memory.
    const full = await planOf(true, ['seqscan', 'hashjoin', 'mergejoin']);
    expect(full).toMatchObject({ loops: [1, 1, 1], queued: 0 });
    expect(full.indexes).toContain('memories_verify_wait_idx');
    expect(full.memories).toBeLessThan(2_200); // those that wait, and none of the 1,500 checked
  });

  it('with 300 shown since, read those 300', async () => {
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      select workspace_id, 'memory', id, ${fx.a}, 'shown' from memories
      where workspace_id = ${fx.kenso} and dedupe_key like 'waits-%' limit 300`);
    const busy = await planOf(false);
    expect(busy.queued).toBe(300);
    expect(busy.pages).toBeLessThan(size + 20 + 300 * 5);
  });
});

describe('untargetedMemories', () => {
  let held: string[]; // three bulk rows the first pass held, their hold over
  beforeAll(async () => {
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select c.workspace_id, c.id, c.node_id, ${localModelId(fx.deps.env)},
             ${`[${axisVector(0).join(',')}]`}::halfvec(1024)
      from chunks c join memories m on m.id = c.owner_id
      where c.owner_kind = 'memory' and m.dedupe_key like 'bulk-%'`);
    held = (
      await fx.admin.execute<{ id: string }>(sql`
        update memories set regroup_at = now() - interval '1 minute'
        where workspace_id = ${fx.kenso} and dedupe_key in ('bulk-1000', 'bulk-3000', 'bulk-5000')
        returning id`)
    ).map((row) => row.id);
    await fx.admin.execute(sql`analyze memories, chunk_embeddings`);
  });

  /** The vectors read outside the picks (the Limits), to send back: one per picked memory. */
  const vectorsSent = (plan: PlanNode) => {
    const picks = new Set(walk(plan).flatMap((n) => (n['Node Type'] === 'Limit' ? walk(n) : [])));
    const outside = walk(plan).filter(
      (n) => n['Relation Name'] === 'chunk_embeddings' && !picks.has(n),
    );
    expect(outside).toHaveLength(1);
    return (outside[0]?.['Actual Rows'] ?? 0) * (outside[0]?.['Actual Loops'] ?? 1);
  };

  // The tick's two steps read with the arguments they pass: since the loop was first switched on
  // (here a day ago, so every bulk row counts), and the skill step only procedures and corrections.
  const aDayAgo = async () => ({
    ...(await fx.state()),
    firstEnabledAt: new Date(Date.now() - 24 * 3_600_000),
  });
  it.each<[string, string, (deps: LoopDeps) => Promise<unknown>]>([
    ['the new-file step', 'memories_targeted_idx', async (d) => queueNewFiles(d, await aDayAgo())],
    [
      'the new-skill step',
      'memories_targeted_skills_idx',
      async (d) => queueNewSkills(d, await aDayAgo()),
    ],
  ])('for %s, walks %s newest first and stops at its limit', async (_, index, step) => {
    const query = await statementOf(/e\.embedding::text/, step);
    const plan = await explain(query, ['seqscan', 'bitmapscan']);
    const scans = walk(plan).filter(onMemories);
    // Those made since the first switch-on, down the index from the newest; the older ones checked
    // since, by the index the planner prices lower (no memory is older here, so either reads none:
    // the test below has some); and the held ones.
    expect(scans).toHaveLength(3);
    expect(scans.map((n) => n['Index Name'])).toEqual(
      expect.arrayContaining([index, 'memories_regroup_idx']),
    );
    for (const scan of scans) expect(scan['Index Cond']).toMatch(/workspace_id.*created_at/);
    // It stops once the limit is met: never all 6,000, and no sort of them.
    expect(memoriesRead(plan)).toBeLessThanOrEqual(2 * READ_LIMIT);
    expect(vectorsSent(plan)).toBe(READ_LIMIT);
  });

  it('for the first pass, walks memories_targeted_idx and stops at its limit', async () => {
    const query = await statementOf(/e\.embedding::text/, (deps) =>
      withLoop(deps.db, fx.kenso, (tx) => untargetedMemories(tx, fx.deps, {})),
    );
    const plan = await explain(query, ['seqscan', 'bitmapscan']);
    expect(
      walk(plan)
        .filter(onMemories)
        .map((n) => n['Index Name']),
    ).toEqual(['memories_targeted_idx']);
    expect(memoriesRead(plan)).toBeLessThanOrEqual(2 * READ_LIMIT);
    expect(vectorsSent(plan)).toBe(READ_LIMIT);
  });

  it('with none made since the first switch-on, reads the held ones and not the 6,000 older', async () => {
    const { deps, seen } = recording(/e\.embedding::text/);
    const found = await withLoop(deps.db, fx.kenso, (tx) =>
      untargetedMemories(tx, fx.deps, { firstEnabledAt: new Date() }),
    );
    expect(found.map((memory) => memory.id).sort()).toEqual([...held].sort());
    const plan = await explain(seen[0] as SQL, ['seqscan', 'bitmapscan']);
    expect(memoriesRead(plan)).toBeLessThanOrEqual(held.length);
  });

  it('with three older ones checked since the first switch-on, reads them down memories_checked_targeted_idx and not the 6,000 older (DEV-17070)', async () => {
    const firstEnabledAt = new Date(Date.now() - 60_000);
    const checked = (
      await fx.admin.execute<{ id: string }>(sql`
        update memories set verified_at = now()
        where workspace_id = ${fx.kenso} and dedupe_key in ('bulk-2001', 'bulk-4001', 'bulk-5999')
        returning id`)
    ).map((row) => row.id);
    try {
      const { deps, seen } = recording(/e\.embedding::text/);
      const found = await withLoop(deps.db, fx.kenso, (tx) =>
        untargetedMemories(tx, fx.deps, { firstEnabledAt }),
      );
      expect(found.map((memory) => memory.id).sort()).toEqual([...held, ...checked].sort());
      const plan = await explain(seen[0] as SQL, ['seqscan', 'bitmapscan']);
      const scan = walk(plan).find((n) => n['Index Name'] === 'memories_checked_targeted_idx');
      expect(scan?.['Index Cond']).toMatch(/workspace_id.*verified_at.*created_at/);
      expect(memoriesRead(plan)).toBeLessThanOrEqual(held.length + checked.length);
    } finally {
      await fx.admin.execute(
        sql`update memories set verified_at = null where id = any (${`{${checked.join(',')}}`}::uuid[])`,
      );
    }
  });
});

describe("the tick's target search", () => {
  it('reads those made or checked since the first switch-on, never every old memory the first pass left (DEV-16861)', async () => {
    // 3,000 memories the first pass never looked at, a month older than the first switch-on, with
    // vectors, and three of them checked since: the read takes those three and none of the rest.
    const checked = (
      await fx.admin.execute<{ id: string }>(sql`
        with m as (
          insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id,
                                dedupe_key, kind, source_tier, verify_state, verified_at, created_at)
          select ${fx.kenso}, ${fx.folderId}, ${BYTE}, ${fx.adminId}, 'old-' || i, 'fact', 4,
                 case when i % 1000 = 0 then 'supported' else 'waiting' end,
                 case when i % 1000 = 0 then now() end,
                 now() - interval '30 days' - make_interval(secs => i * 10)
          from generate_series(1, 3000) as i
          returning id, folder_node_id, verify_state
        ), c as (
          insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
          select ${fx.kenso}, 'memory', m.id, m.folder_node_id, 0, ${BYTE}, ''::tsvector from m
          returning id, node_id
        ), e as (
          insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
          select ${fx.kenso}, c.id, c.node_id, ${localModelId(fx.deps.env)},
                 ${`[${axisVector(400).join(',')}]`}::halfvec(1024)
          from c
        )
        select id from m where verify_state = 'supported'`)
    ).map((row) => row.id);
    expect(checked).toHaveLength(3);
    await fx.admin.execute(sql`analyze memories, chunks, chunk_embeddings`);
    const state = await fx.state();

    const query = await statementOf(
      /select m\.id from memories m\s+where m\.workspace_id = \$\d+ and m\.targeted_at is null/,
      (deps) => findTargets(deps, state),
    );
    // It ran: the three checked ones were looked at.
    const looked = await fx.admin.execute<{ id: string }>(sql`
      select id from memories where targeted_at is not null and id = any (${`{${checked.join(',')}}`}::uuid[])`);
    expect(looked).toHaveLength(3);
    const plan = await explain(query, ['seqscan']);
    // A BitmapOr of the two: a bitmap index scan names no relation, so the indexes are found by name.
    const indexes = walk(plan).flatMap((n) =>
      n['Index Name']?.startsWith('memories_') ? [n['Index Name']] : [],
    );
    expect(indexes.sort()).toEqual(['memories_checked_untargeted_idx', 'memories_untargeted_idx']);
    for (const scan of walk(plan).filter((n) => n['Index Name']?.startsWith('memories_'))) {
      expect(scan['Index Cond']).toContain('workspace_id');
    }
    // The few made or checked since the switch-on, of 3,000 waiting: never a walk of them all.
    expect(memoriesRead(plan)).toBeLessThan(100);
  });
});

describe("the tick's reads of waiting rows: private drafts and the replaced check (DEV-17070)", () => {
  // 50 bulk memories wait on one file, under a pending loop proposal older than their rows. Each
  // read takes a memory made or checked since the first switch-on through its row: never a walk
  // of the workspace's memories.
  const ROWS = 50;
  beforeAll(async () => {
    const node = await addFile(fx, 'clients/acme/plans.md', '# Plans\nNone yet.');
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score)
      select ${fx.kenso}, id, ${node}, 'waiting', 0.9 from memories
      where workspace_id = ${fx.kenso} and dedupe_key like 'bulk-%'
      order by id limit ${ROWS}`);
    await fx.admin.execute(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                                status, proposed_by, created_at)
      values (${fx.kenso}, ${node}, 1, ${BYTE}, ${BYTE}, ${BYTE}, 'pending', ${await fx.agentId()},
              now() - interval '1 minute')`);
    await fx.admin.execute(sql`analyze memory_targets, improvements`);
  });

  it.each<[string, RegExp, (deps: LoopDeps) => Promise<unknown>]>([
    [
      'the private draft step',
      /owner_can_read\(d\.owner/,
      async (d) => queuePrivateDrafts(d, await fx.state()),
    ],
    [
      'the replaced check',
      /t\.memory_id <> all/,
      async (d) => settleProposals(d, await fx.state()),
    ],
  ])('%s reads memories by key, one per waiting row at most', async (_, pattern, step) => {
    const plan = await explain(await statementOf(pattern, step), ['seqscan', 'bitmapscan']);
    for (const scan of walk(plan).filter(onMemories)) expect(scan['Index Name']).toBeDefined();
    expect(memoriesRead(plan)).toBeLessThanOrEqual(ROWS);
  });
});
