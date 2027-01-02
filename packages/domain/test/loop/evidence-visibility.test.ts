// Task 26: who may read a loop proposal (packages/db/sql/82-evidence-visibility.sql). On task 19's
// fixture: kenso with admin, a (editor, in acme-team), b (editor, no group), c (viewer, view on
// clients/acme) and a's agent a-claude; clients/acme is restricted with edit for acme-team.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { dismissImprovement } from '../../src/improvements/dismiss.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { listImprovements } from '../../src/improvements/list.ts';
import { getMemory } from '../../src/memories/get.ts';
import { type Fixture, lifecycleFixture } from './lifecycle-fixture.ts';

const ACME = { folder: 'clients/acme' };
const STATUSES = ['pending', 'accepted', 'dismissed', 'superseded'] as const;
let fx: Fixture;
beforeAll(async () => {
  fx = await lifecycleFixture();
});
afterAll(() => fx?.close());

/** Every improvement id the caller's lists show, in any status. */
const listed = async (caller: Caller): Promise<string[]> => {
  const ids: string[] = [];
  for (const status of STATUSES) {
    const { data } = await listImprovements(fx.ctx, caller, { status });
    ids.push(...data.map((item) => item.id));
  }
  return ids;
};

/** Whether the caller sees the proposal. A plain select through the policy and GET improvements/{id} must agree. */
const sees = async (caller: Caller, id: string): Promise<boolean> => {
  const rows = await withPrincipal(fx.app, caller, (tx) =>
    tx.execute(sql`select id from improvements where id = ${id}`),
  );
  let opens = true;
  try {
    await getImprovement(fx.ctx, caller, { id });
  } catch (error) {
    if ((error as { code?: string }).code !== 'not_found') throw error;
    opens = false;
  }
  expect(opens, 'the policy and GET improvements/{id} disagree').toBe(rows.length === 1);
  return opens;
};

/** A file in clients/acme that b may view, though b reads none of the folder's memories. */
const fileForB = async (path: string): Promise<string> => {
  const node = await fx.file(path);
  await fx.grant(path, 'principal', fx.asB.principalId, 'view');
  return node;
};

describe('a loop proposal', () => {
  it('is hidden from a reader of the file who cannot read a memory it cites: absent from every list, 404 to read, accept and dismiss', async () => {
    await fileForB('clients/acme/hidden.md');
    const id = await fx.propose('clients/acme/hidden.md', await fx.memories(2, ACME));
    expect(await listed(fx.asB)).not.toContain(id);
    expect(await sees(fx.asB, id)).toBe(false);
    await expect(acceptImprovement(fx.ctx, fx.asB, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(dismissImprovement(fx.ctx, fx.asB, { id })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await fx.statusOf(id)).toBe('pending');
    // The rule hides the proposal, not the file, and not from the loop.
    const file = await withPrincipal(fx.app, fx.asB, (tx) =>
      tx.execute(sql`select id from nodes where path = 'clients/acme/hidden.md'`),
    );
    expect(file).toHaveLength(1);
    const forLoop = await withLoop(fx.loop, fx.ws, (tx) =>
      tx.execute(sql`select id from improvements where id = ${id}`),
    );
    expect(forLoop).toHaveLength(1);
  });

  it("shows to everyone who reads its memories; accepting it is then task 19's 409 evidence_restricted", async () => {
    await fileForB('clients/acme/readers.md');
    const id = await fx.propose('clients/acme/readers.md', await fx.memories(2, ACME));
    for (const caller of [fx.asA, fx.asAgent, fx.asAdmin, fx.asC]) {
      expect(await sees(caller, id)).toBe(true);
    }
    expect(await listed(fx.asA)).toContain(id);
    // b's grant on the file restricts the evidence: a sees the proposal and task 19's check refuses it.
    await expect(acceptImprovement(fx.ctx, fx.asA, { id })).rejects.toMatchObject({
      code: 'evidence_restricted',
    });
    expect(await fx.statusOf(id)).toBe('pending');
  });

  it('shows again once the reader may read the memories, and hides again when that grant goes: nothing is stored', async () => {
    await fileForB('clients/acme/later.md');
    const id = await fx.propose('clients/acme/later.md', await fx.memories(1, ACME));
    expect(await sees(fx.asB, id)).toBe(false);
    await fx.grant('clients/acme', 'principal', fx.asB.principalId, 'view');
    try {
      expect(await sees(fx.asB, id)).toBe(true);
    } finally {
      await fx.seed`delete from grants where grantee_id = ${fx.asB.principalId}
                     and node_id = ${await fx.nodeId('clients/acme')}`;
    }
    expect(await sees(fx.asB, id)).toBe(false);
  });

  it('is hidden in every status, accepted included', async () => {
    const ids: string[] = [];
    for (const status of STATUSES) {
      const path = `clients/acme/status-${status}.md`;
      await fileForB(path);
      const id = await fx.propose(path, await fx.memories(1, ACME));
      await fx.seed`update improvements set status = ${status} where id = ${id}`;
      ids.push(id);
    }
    const forB = await listed(fx.asB);
    const forA = await listed(fx.asA);
    for (const id of ids) {
      expect(forB).not.toContain(id);
      expect(forA).toContain(id);
      expect(await sees(fx.asB, id)).toBe(false);
      expect(await sees(fx.asA, id)).toBe(true);
    }
  });

  it('reads memory citations only; one whose memory is gone or whose ref is not an id hides it; a retired memory counts as its folder says', async () => {
    for (const name of ['none', 'others', 'gone', 'bad', 'retired']) {
      await fileForB(`clients/acme/refs-${name}.md`);
    }
    const none = await fx.propose('clients/acme/refs-none.md', []);
    const others = await fx.propose('clients/acme/refs-others.md', []);
    await fx.seed`update improvements set citations = ${JSON.stringify([
      { kind: 'source', ref: randomUUID() },
      { kind: 'file', ref: 'clients/acme/overview.md' },
    ])}::jsonb where id = ${others}`;
    const [kept, lost] = (await fx.memories(2, ACME)) as [string, string];
    const gone = await fx.propose('clients/acme/refs-gone.md', [kept, lost]);
    await fx.seed`delete from memories where id = ${lost}`;
    const bad = await fx.propose('clients/acme/refs-bad.md', []);
    await fx.seed`update improvements set citations = ${JSON.stringify([
      { kind: 'memory', ref: 'not-an-id' },
    ])}::jsonb where id = ${bad}`;
    const [old] = (await fx.memories(1, ACME)) as [string];
    const retired = await fx.propose('clients/acme/refs-retired.md', [old]);
    await fx.seed`update memories set status = 'retired', valid_to = now() where id = ${old}`;

    // No memory to check: the file decides.
    for (const id of [none, others]) expect(await sees(fx.asB, id)).toBe(true);
    // Nobody reads a memory that is not there.
    for (const id of [gone, bad]) {
      for (const caller of [fx.asA, fx.asAdmin, fx.asB]) expect(await sees(caller, id)).toBe(false);
    }
    await expect(acceptImprovement(fx.ctx, fx.asA, { id: gone })).rejects.toMatchObject({
      code: 'not_found',
    });
    // Forget retires a memory and never deletes it: its folder still decides.
    expect(await sees(fx.asA, retired)).toBe(true);
    expect(await sees(fx.asB, retired)).toBe(false);
  });
});

describe('left to the file, as before', () => {
  it('a proposal by a person or by another agent, citing the same memories', async () => {
    await fileForB('clients/acme/by-agent.md');
    await fileForB('clients/acme/by-person.md');
    const cited = await fx.memories(1, ACME);
    const byAgent = await fx.propose('clients/acme/by-agent.md', cited, { by: fx.asAgent });
    const byPerson = await fx.propose('clients/acme/by-person.md', cited, { by: fx.asA });
    expect(await sees(fx.asB, byAgent)).toBe(true);
    expect(await sees(fx.asB, byPerson)).toBe(true);
  });

  it('a proposal its owner shared shows to every reader of the file; a private one only to its owner (task 21)', async () => {
    const a = fx.asA.principalId;
    await fileForB('clients/acme/shared.md');
    await fileForB('clients/acme/private.md');
    const mine = await fx.memories(2, { owner: a });
    const shared = await fx.propose('clients/acme/shared.md', mine, { sharedBy: a });
    const held = await fx.propose('clients/acme/private.md', mine, { privateTo: a });
    for (const caller of [fx.asA, fx.asAdmin, fx.asB, fx.asC]) {
      expect(await sees(caller, shared)).toBe(true);
    }
    for (const id of mine) {
      await expect(getMemory(fx.ctx, fx.asB, { id })).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(await sees(fx.asA, held)).toBe(true);
    expect(await sees(fx.asAgent, held)).toBe(true);
    for (const caller of [fx.asAdmin, fx.asB, fx.asC]) {
      expect(await sees(caller, held)).toBe(false);
    }
  });

  // The test above holds without private_to in the policy: nobody else reads the memories it cites.
  it('a private proposal shows only to its owner when what it cites is there for everyone, or it cites nothing', async () => {
    const a = fx.asA.principalId;
    const cited = await fx.memories(1, ACME);
    const held = async (name: string, ids: string[], opts: { by?: Caller; sharedBy?: string }) => {
      await fileForB(`clients/acme/private-${name}.md`);
      return fx.propose(`clients/acme/private-${name}.md`, ids, { ...opts, privateTo: a });
    };
    const readable = await held('readable', cited, {});
    const ids = [
      readable,
      await held('nothing', [], {}),
      await held('by-agent', cited, { by: fx.asAgent }),
      await held('shared', cited, { sharedBy: a }),
    ];
    for (const caller of [fx.asAdmin, fx.asC]) {
      const read = await withPrincipal(fx.app, caller, (tx) =>
        tx.execute(sql`select id from memories where id = ${cited[0]}`),
      );
      expect(read, 'the cited memory is there for them').toHaveLength(1);
    }
    for (const id of ids) {
      for (const caller of [fx.asA, fx.asAgent]) expect(await sees(caller, id)).toBe(true);
      for (const caller of [fx.asAdmin, fx.asB, fx.asC]) {
        expect(await sees(caller, id), caller.displayName).toBe(false);
      }
    }
    for (const caller of [fx.asAdmin, fx.asB, fx.asC]) {
      const shown = await listed(caller);
      for (const id of ids) expect(shown).not.toContain(id);
    }
    await expect(dismissImprovement(fx.ctx, fx.asAdmin, { id: readable })).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  'Parent Relationship'?: string;
  'Subplan Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: PlanNode[];
};
const scans = (node: PlanNode, table: string): boolean =>
  node['Relation Name'] === table || (node.Plans ?? []).some((child) => scans(child, table));

describe('the cost', () => {
  it('checks a list in one statement that builds each set once, however many loop proposals it holds', async () => {
    const node = await fileForB('clients/acme/many.md');
    const first = await fx.propose('clients/acme/many.md', await fx.memories(5, ACME));
    // Twenty-nine more rows like it, ciphertext and all, so the statement meets thirty.
    await fx.seed`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, citations, proposed_by, status)
      select i.workspace_id, i.node_id, i.base_version, i.title_enc, i.why_enc,
             i.new_body_enc, i.citations, i.proposed_by, 'superseded'
        from improvements i cross join generate_series(1, 29)
       where i.id = ${first}`;
    const count = (caller: Caller) =>
      withPrincipal(fx.app, caller, async (tx) => {
        const [row] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from improvements where node_id = ${node}`,
        );
        return row?.n;
      });
    expect(await count(fx.asA)).toBe(30);
    expect(await count(fx.asB)).toBe(0);

    const plan = await withPrincipal(fx.app, fx.asA, async (tx) => {
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (analyze, format json) select id from improvements where node_id = ${node}`,
      );
      const raw = row?.['QUERY PLAN'];
      return (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    });
    const nodes: PlanNode[] = [];
    const walk = (n: PlanNode) => {
      nodes.push(n);
      for (const child of n.Plans ?? []) walk(child);
    };
    walk((plan[0] as { Plan: PlanNode }).Plan);
    // The rule reads memories, as the caller ...
    const memories = nodes.filter((n) => n['Relation Name'] === 'memories');
    expect(memories.length).toBeGreaterThan(0);
    // ... one cited memory per probe, by id: never every memory the caller can see, per proposal
    // (an anti join the planner may choose does that; 82's offset 0 keeps the probe) ...
    for (const n of memories) {
      expect(n['Actual Rows'], 'memories read per probe').toBeLessThanOrEqual(1);
    }
    // ... and every set the two policies build (readable_node_ids(), loop_agent_id() and the rest)
    // is built at most once: only the check that reads memories runs per loop proposal.
    const once = nodes.filter(
      (n) =>
        (n['Parent Relationship'] === 'InitPlan' || n['Parent Relationship'] === 'SubPlan') &&
        !scans(n, 'memories'),
    );
    expect(once.length).toBeGreaterThan(0);
    for (const n of once) {
      expect(n['Actual Loops'], n['Subplan Name'] ?? 'a subplan').toBeLessThanOrEqual(1);
    }
  });

  it('finds each cited memory by its id through the index, never by reading every memory (DEV-15109)', async () => {
    // A probe that reads every memory of the workspace still returns one row, so "Actual Rows"
    // above cannot tell it from a lookup by id, and in a large workspace each list of improvements
    // then runs for a very long time. The plan says which it is. With sequential and bitmap
    // scans off the planner takes an index wherever one fits, at any table size, so the probe's
    // index condition shows whether row-level security let it use the id (250-improvement-probe.sql).
    // Postgres 17.11 still let 98's cast into the index condition; 17.12, which the images and CI
    // run, does not, so on 17.11 this passes with 98's rule too.
    const node = await fileForB('clients/acme/probe.md');
    await fx.propose('clients/acme/probe.md', await fx.memories(3, ACME));
    // With a few memories, reading every one of the workspace costs no more than one lookup by id,
    // and the planner took the narrowest index that holds workspace_id first instead
    // (memories_valid_from_idx, 343-search-time-range.sql), the id left to a filter. A
    // large workspace holds over a million, where it never would: these rows and their statistics make
    // the planner price the two as it does there.
    await fx.seed`
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key)
      select ${fx.ws}, ${await fx.nodeId('clients/acme')}, ${Buffer.from([0])}, ${fx.agentId},
             gen_random_uuid()::text
        from generate_series(1, 1000)`;
    await fx.seed`analyze memories`;
    const plan = await withPrincipal(fx.app, fx.asA, async (tx) => {
      await tx.execute(sql`select set_config('enable_seqscan', 'off', true),
                                  set_config('enable_bitmapscan', 'off', true)`);
      const [row] = await tx.execute<{ 'QUERY PLAN': unknown }>(
        sql`explain (format json) select id from improvements where node_id = ${node}`,
      );
      const raw = row?.['QUERY PLAN'];
      return (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
    });
    const memories: PlanNode[] = [];
    const walk = (n: PlanNode) => {
      if (n['Relation Name'] === 'memories') memories.push(n);
      for (const child of n.Plans ?? []) walk(child);
    };
    walk((plan[0] as { Plan: PlanNode }).Plan);
    expect(memories.length).toBeGreaterThan(0);
    for (const n of memories) {
      expect(n['Node Type']).toMatch(/^Index (Only )?Scan$/);
      expect(n['Index Cond'], 'the probe looks memories up by id').toMatch(/\(id = /);
    }
  });
});

describe('the file', () => {
  it('runs again after 78 as the migration role, changes only the read half, and adds no policy', async () => {
    const file = (name: string) =>
      readFileSync(new URL(`../../../db/sql/${name}`, import.meta.url), 'utf8');
    type Rule = { qual: string; with_check: string };
    const rules: Rule[] = [];
    await fx.seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
      const rule = () => tx<Rule[]>`
        select qual, with_check from pg_policies
         where schemaname = 'public' and tablename = 'improvements' and policyname = 'improvements_app'`;
      await tx.unsafe(file('78-private-improvements.sql'));
      rules.push(...(await rule()));
      await tx.unsafe(file('82-evidence-visibility.sql'));
      await tx.unsafe(file('82-evidence-visibility.sql'));
      rules.push(...(await rule()));
    });
    const [after78, after82] = rules as [Rule, Rule];
    expect(after82.with_check).toBe(after78.with_check); // the write half is task 21's
    expect(after82.qual).not.toBe(after78.qual);
    expect(after82.qual).toContain('loop_agent_id()');
    expect(after82.qual).toContain('private_to'); // task 21's clause is still in the read half
    const policies = await fx.seed`
      select policyname from pg_policies
       where schemaname = 'public' and tablename = 'improvements' order by policyname`;
    expect(policies.map((p) => p.policyname)).toEqual([
      'improvements_app',
      'improvements_loop',
      'improvements_worker',
    ]);
  });
});
