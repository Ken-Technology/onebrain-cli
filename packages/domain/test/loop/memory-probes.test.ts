// DEV-16059: four statements find a memory by its id through the index instead of reading every
// memory the role can see. The read policies on memory_evidence and memory_targets
// (packages/db/sql/300-evidence-targets-probe.sql), the revert tick (loop/tick/revert.ts) and a
// path-prefixed key's check of a loop proposal (loop/hooks/key-prefix.ts). On the task 26 fixture:
// kenso with admin, a (editor, in acme-team), b (editor, no group) and a's agent a-claude;
// clients/acme is restricted with edit for acme-team, notes is open.
//
// Each plan test runs EXPLAIN as the real role with the real app.* settings, with sequential and
// bitmap scans off: the planner then takes an index wherever one fits, at any table size, so the
// probe's index condition shows whether row-level security let it use the id. Postgres 17.11 let a
// non-leakproof cast into an index condition under row-level security; 17.12, which the images and
// CI run, does not.
import { randomUUID } from 'node:crypto';
import { type Caller, type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drawnOutsidePrefix } from '../../src/loop/hooks/key-prefix.ts';
import { dueReverts } from '../../src/loop/tick/revert.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { testCaller } from '../helpers.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
};

/** Every plan node under `node`, itself first. */
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

const plansOf = (row: { 'QUERY PLAN': unknown } | undefined): PlanNode[] => {
  const raw = row?.['QUERY PLAN'];
  return ((typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[]).map(
    (entry) => entry.Plan,
  );
};

/** Index scans only, and work_mem too small to hash a subplan, as in a large workspace. */
const indexOnly = (tx: Tx) =>
  tx.execute(sql`select set_config('enable_seqscan', 'off', true),
                        set_config('enable_bitmapscan', 'off', true),
                        set_config('work_mem', '64kB', true)`);

/** A transaction whose execute explains each statement instead of running it, and answers no rows. */
const explaining = (tx: Tx, plans: PlanNode[]): Tx =>
  ({
    execute: async (query: SQL) => {
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (format json) ${query}`,
      );
      plans.push(...plansOf(row));
      return [];
    },
  }) as unknown as Tx;

/** Whether a scan of memories looks one memory up by its id through an index. */
const probesById = (n: PlanNode, column = /\bid = /) =>
  /^Index (Only )?Scan$/.test(n['Node Type']) && column.test(n['Index Cond'] ?? '');

const ACME = { folder: 'clients/acme' };
const NOTES = { folder: 'notes' };
let fx: Fixture;
let source = '';

beforeAll(async () => {
  fx = await lifecycleFixture();
  const [row] = await fx.seed`
    insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash)
    values (${fx.ws}, 'session', ${await fx.nodeId('notes')}, ${Buffer.from([0])}, ${randomUUID()})
    returning id`;
  source = row?.id;
  // Ten thousand memories, analyzed: too many for a subplan to hash them in 64kB of work_mem, as
  // a million are for the default 4MB. A table of a few rows is planned as one hashed scan of
  // every memory, whatever the policy says.
  await fx.seed`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
    select ${fx.ws}, ${await fx.nodeId('notes')}, '\\x00'::bytea, ${fx.agentId}, 'seed-' || n
      from generate_series(1, 10000) n`;
  await fx.seed`analyze memories`;
});
afterAll(() => fx?.close());

/** One evidence row for each memory, from the one source. */
const evidence = async (memoryIds: string[]) => {
  for (const id of memoryIds) {
    await fx.seed`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${fx.ws}, ${id}, ${source}, ${Buffer.from([0])})`;
  }
};

describe('the read policies on memory_evidence and memory_targets', () => {
  /**
   * Every scan of memories that a policy on memory_evidence or memory_targets makes: the plan
   * hangs a policy's subplan under the scan of its table.
   */
  const policyProbes = (plans: PlanNode[]): PlanNode[] =>
    plans
      .flatMap(walk)
      .filter(
        (n) => n['Relation Name'] === 'memory_evidence' || n['Relation Name'] === 'memory_targets',
      )
      .flatMap((n) => (n.Plans ?? []).flatMap(walk))
      .filter((n) => n['Relation Name'] === 'memories');

  it("look each row's memory up by its id in loadFactors, never read every memory the caller can see", async () => {
    // loadFactors runs under every list, get, search, brief, why and digest of memories. With the
    // memory's id in "memory_id in (select id from memories)" the policy read every memory the
    // caller can see, and in a large workspace could not hash them: seconds for 100 memories.
    const node = await fx.file('clients/acme/factors.md');
    const ids = await fx.memories(3, ACME);
    await evidence(ids);
    const improvement = await fx.propose('clients/acme/factors.md', ids);
    await fx.seed`update improvements set status = 'accepted' where id = ${improvement}`;
    for (const id of ids) await fx.target(id, node, 'cited', improvement);

    const plans: PlanNode[] = [];
    await withPrincipal(fx.app, fx.asA, async (tx) => {
      await indexOnly(tx);
      await loadFactors(
        explaining(tx, plans),
        ids.map((id) => ({ kind: 'memory' as const, id })),
      );
    });
    const probes = policyProbes(plans);
    // One under memory_evidence and one under memory_targets.
    expect(probes.length).toBeGreaterThanOrEqual(2);
    for (const n of probes) {
      expect(probesById(n), `${n['Node Type']} ${n['Index Cond'] ?? ''}`).toBe(true);
    }
  });

  it("look the memory up by its id in a single memory's evidence and targets, as GET memory, why and the graph read them", async () => {
    const [id] = (await fx.memories(1, ACME)) as [string];
    await evidence([id]);
    await fx.target(id, await fx.nodeId('clients/acme/overview.md'));
    const plans: PlanNode[] = [];
    await withPrincipal(fx.app, fx.asA, async (tx) => {
      await indexOnly(tx);
      const x = explaining(tx, plans);
      await x.execute(sql`select source_item_id from memory_evidence where memory_id = ${id}`);
      await x.execute(sql`select node_id from memory_targets where memory_id = ${id}`);
      await x.execute(sql`select t.node_id, count(*) from memory_targets t
                           where t.workspace_id = ${fx.ws} and t.state = 'cited' group by 1`);
    });
    const probes = policyProbes(plans);
    expect(probes.length).toBeGreaterThanOrEqual(3);
    for (const n of probes) {
      expect(probesById(n), `${n['Node Type']} ${n['Index Cond'] ?? ''}`).toBe(true);
    }
  });

  it('still show a row only to a caller who reads its memory, and a target only to one who reads its file too', async () => {
    const restricted = await fx.file('clients/acme/secret.md');
    const open = await fx.nodeId('notes/readme.md');
    const [acme] = (await fx.memories(1, ACME)) as [string];
    const [notes] = (await fx.memories(1, NOTES)) as [string];
    const [mine] = (await fx.memories(1, { owner: fx.asA.principalId })) as [string];
    await evidence([acme, notes, mine]);
    await fx.target(acme, open);
    await fx.target(notes, open);
    await fx.target(notes, restricted);
    await fx.target(mine, open);

    const read = (caller: Caller, table: 'memory_evidence' | 'memory_targets') =>
      withPrincipal(fx.app, caller, async (tx) => {
        const rows = await tx.execute<{ memory_id: string; node_id: string | null }>(sql`
          select memory_id, ${sql.raw(table === 'memory_targets' ? 'node_id' : 'null')} as node_id
            from ${sql.raw(table)}
           where memory_id in (${acme}, ${notes}, ${mine})`);
        return rows.map((r) => (r.node_id ? `${r.memory_id}:${r.node_id}` : r.memory_id)).sort();
      });

    // a reads the acme and notes memories, its own private one and both files.
    expect(await read(fx.asA, 'memory_evidence')).toEqual([acme, notes, mine].sort());
    expect(await read(fx.asA, 'memory_targets')).toEqual(
      [`${acme}:${open}`, `${notes}:${open}`, `${notes}:${restricted}`, `${mine}:${open}`].sort(),
    );
    // b reads notes only: not the acme memory, not a's private one, not the restricted file.
    expect(await read(fx.asB, 'memory_evidence')).toEqual([notes]);
    expect(await read(fx.asB, 'memory_targets')).toEqual([`${notes}:${open}`]);
    // The admin reads every folder, and no one's private memory.
    expect(await read(fx.asAdmin, 'memory_evidence')).toEqual([acme, notes].sort());
    expect(await read(fx.asAdmin, 'memory_targets')).toEqual(
      [`${acme}:${open}`, `${notes}:${open}`, `${notes}:${restricted}`].sort(),
    );
    // Another workspace sees none of it.
    const outsider = testCaller({ ...fx.asAdmin, workspaceId: fx.otherWs, workspaceSlug: 'other' });
    expect(await read(outsider, 'memory_evidence')).toEqual([]);
    expect(await read(outsider, 'memory_targets')).toEqual([]);
  });
});

describe("the revert tick's cited memories", () => {
  it('are looked up by id through the index as the loop role, never by reading every memory per change', async () => {
    // The ref's cast to a uuid sat in the join with memories, which row-level security keeps out of
    // an index on 17.12: each applied change in the 90-day window read every memory of the
    // workspace, every tick (23 s a tick at 60 changes and a million memories).
    await fx.file('clients/acme/reverted.md');
    const change = await fx.propose('clients/acme/reverted.md', await fx.memories(2, ACME));
    await fx.seed`update improvements set status = 'accepted', origin = 'draft',
                    applied_version = 2, decided_at = now() where id = ${change}`;
    // Fifty thousand events on five thousand memories, analyzed: too many to hash in 64kB, as a
    // large workspace's 90 days of shown and read events are.
    await fx.seed`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, at)
      select ${fx.ws}, 'memory', md5('item-' || (n % 5000))::uuid, ${fx.agentId}, 'shown',
             now() - make_interval(mins => n * 3)
        from generate_series(1, 50000) n`;
    await fx.seed`analyze usage_events`;
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const plans = await withLoop(fx.loop, fx.ws, async (tx, agentId) => {
      await indexOnly(tx);
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (format json) ${dueReverts(fx.ws, agentId, since, 2)}`,
      );
      return plansOf(row);
    });
    const cited = plans
      .flatMap(walk)
      .filter((n) => n['Relation Name'] === 'memories' && n.Alias === 'm');
    expect(cited.length).toBeGreaterThan(0);
    for (const n of cited) {
      expect(probesById(n), `${n['Node Type']} ${n['Index Cond'] ?? ''}`).toBe(true);
    }
    // Task 170: a change of any age is due, so the window bounds the events instead. Each cited
    // memory's events are one range of the item index from the window's start: an old change
    // reads only the window's events, never every event its memories ever had.
    const events = plans.flatMap(walk).filter((n) => n['Relation Name'] === 'usage_events');
    expect(events.length).toBeGreaterThan(0);
    for (const n of events) {
      const at = `${n['Node Type']} ${n['Index Name'] ?? ''} ${n['Index Cond'] ?? ''}`;
      expect(n['Index Name'], at).toBe('usage_events_item_idx');
      expect(n['Index Cond'], at).toMatch(/item_id = /);
      expect(n['Index Cond'], at).toMatch(/\bat >= /);
    }
  });

  it('read the marks since the last scan as one range of the item index per cited memory, and the held check looks memories up by id (task 187)', async () => {
    // Runs after the test above, on its change and its fifty thousand events.
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const from = new Date(Date.now() - 3_600_000).toISOString();
    const plans = await withLoop(fx.loop, fx.ws, async (tx, agentId) => {
      await indexOnly(tx);
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (format json) ${dueReverts(fx.ws, agentId, since, 2, { from, hold: true })}`,
      );
      return plansOf(row);
    });
    const nodes = plans.flatMap(walk);
    // Two reads of usage_events: the marks since the last scan (w), and the window's events of
    // the changes found there (u). Each a range of the item index by memory and time.
    const events = nodes.filter((n) => n['Relation Name'] === 'usage_events');
    expect(new Set(events.map((n) => n.Alias))).toEqual(new Set(['w', 'u']));
    for (const n of events) {
      const at = `${n.Alias} ${n['Node Type']} ${n['Index Name'] ?? ''} ${n['Index Cond'] ?? ''}`;
      expect(n['Index Name'], at).toBe('usage_events_item_idx');
      expect(n['Index Cond'], at).toMatch(/item_id = /);
      expect(n['Index Cond'], at).toMatch(/\bat >= /);
    }
    // The held check reads the file's earlier loop changes by node, and each memory they cite by id.
    const earlier = nodes.filter((n) => n['Relation Name'] === 'improvements' && n.Alias === 'p');
    expect(earlier.length).toBeGreaterThan(0);
    for (const n of earlier) {
      expect(probesById(n, /node_id = /), `${n['Node Type']} ${n['Index Cond'] ?? ''}`).toBe(true);
    }
    // Each memory they cite is looked up inside memory_off_files (task 209,
    // packages/db/sql/94-loop-outdated.sql), which a plan does not show: its body, explained as the
    // loop role with one id for its memory.
    const inside = await withLoop(fx.loop, fx.ws, async (tx) => {
      await indexOnly(tx);
      const [fn] = await tx.execute<{ body: string }>(
        sql`select prosrc as body from pg_proc where proname = 'memory_off_files'`,
      );
      const body = (fn?.body ?? '')
        .replaceAll('p_moved', `'{}'::uuid[]`)
        .replaceAll('p_memory', `'${randomUUID()}'::uuid`);
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql.raw(`explain (format json) ${body}`),
      );
      return plansOf(row).flatMap(walk);
    });
    const gone = inside.filter((n) => n['Relation Name'] === 'memories' && n.Alias === 'm');
    expect(gone.length).toBeGreaterThan(0);
    for (const n of gone) {
      expect(probesById(n), `${n['Node Type']} ${n['Index Cond'] ?? ''}`).toBe(true);
    }
  });
});

describe("a path-prefixed key's check of a loop proposal", () => {
  it('looks each cited memory up by id through the index, never by reading every memory per citation', async () => {
    // drawnInsidePrefix compared m.id with the ref cast to a uuid, which row-level security keeps
    // out of an index on 17.12: each cited memory of each listed proposal read every memory the
    // key's person can see (17 s for one proposal on a million memories).
    await fx.file('clients/acme/prefixed.md');
    const proposal = await fx.propose('clients/acme/prefixed.md', await fx.memories(3, ACME));
    const prefixed = testCaller({ ...fx.asAgent, pathPrefix: 'clients' });
    const plans: PlanNode[] = [];
    await withPrincipal(fx.app, prefixed, async (tx) => {
      await indexOnly(tx);
      await drawnOutsidePrefix(explaining(tx, plans), prefixed, proposal);
    });
    // The improvements policy probes memories too (alias m, 98 or 250): the key's probe is the one
    // whose index condition is its own ref.
    const probes = plans
      .flatMap(walk)
      .filter(
        (n) => n['Relation Name'] === 'memories' && probesById(n, /\(id = drawn\.memory_id\)/),
      );
    expect(probes).toHaveLength(1);
  });

  it('still hides a proposal drawn from outside the prefix, and shows one drawn from inside', async () => {
    /** A loop proposal on a file of its own in clients/acme, citing the memories. */
    const proposal = async (name: string, memoryIds: string[]) => {
      await fx.file(`clients/acme/${name}.md`);
      return fx.propose(`clients/acme/${name}.md`, memoryIds);
    };
    const fromAcme = await proposal('from-acme', await fx.memories(2, ACME));
    const fromNotes = await proposal('from-notes', await fx.memories(2, NOTES));
    const mixed = await proposal('mixed', [
      ...(await fx.memories(1, ACME)),
      ...(await fx.memories(1, NOTES)),
    ]);
    // a's private memory sits in no folder: outside every prefix.
    const fromPrivate = await proposal('from-private', [
      ...(await fx.memories(1, ACME)),
      ...(await fx.memories(1, { owner: fx.asA.principalId })),
    ]);
    const outside = (caller: Caller, id: string) =>
      withPrincipal(fx.app, caller, (tx) => drawnOutsidePrefix(tx, caller, id));
    const clients = testCaller({ ...fx.asAgent, pathPrefix: 'clients' });
    const notes = testCaller({ ...fx.asAgent, pathPrefix: 'notes/' });
    expect(await outside(clients, fromAcme)).toBe(false);
    expect(await outside(clients, fromNotes)).toBe(true);
    expect(await outside(clients, mixed)).toBe(true);
    expect(await outside(clients, fromPrivate)).toBe(true);
    expect(await outside(notes, fromNotes)).toBe(false);
    expect(await outside(notes, fromAcme)).toBe(true);
    expect(await outside(notes, mixed)).toBe(true);
    // A key with no prefix is not checked.
    expect(await outside(fx.asAgent, mixed)).toBe(false);
  });
});
