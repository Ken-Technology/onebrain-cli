import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withLoop, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { targetsFor } from '../../src/loop/targets.ts';
import { findTargets } from '../../src/loop/tick/find-targets.ts';
import { remember } from '../../src/memories/remember.ts';
import { axisVector, type LoopFixture, loopFixture } from './helpers.ts';
import { embedAt, fileAt, memoryAt } from './vectors.ts';

let fx: LoopFixture;
let handbook: string; // the open folder handbook
const node: Record<string, string> = {}; // file node ids by short name
// Memory ids by short name. Keyed by name, so `memory.m1` is a string under noUncheckedIndexedAccess.
type MemoryName = 'm1' | 'm2' | 'm3' | 'm4' | 'm5' | 'm6' | 'm7' | 'm8' | 'm9' | 'm14';
const memory = {} as Record<MemoryName, string>;

const nameOf = (id: string) => Object.keys(node).find((name) => node[name] === id) ?? id;
const run = async () => findTargets(fx.deps, await fx.state());

/** A memory's rows, best first, with the files' short names. */
async function targets(memoryId: string) {
  const rows = await fx.admin.execute<{ node_id: string; state: string; score: number }>(sql`
    select node_id, state, score from memory_targets where memory_id = ${memoryId}
    order by score desc, node_id`);
  return Array.from(rows, (row) => ({
    name: nameOf(row.node_id),
    state: row.state,
    score: Number(row.score),
  }));
}
const names = async (memoryId: string) => (await targets(memoryId)).map((row) => row.name);
const targetedAt = async (memoryId: string) =>
  (
    await fx.one<{ targeted_at: unknown }>(
      sql`select targeted_at from memories where id = ${memoryId}`,
    )
  ).targeted_at;
async function events(memoryId: string) {
  const rows = await fx.admin.execute<Record<string, unknown>>(sql`
    select actor_principal_id, on_behalf_of, resource_kind, detail from audit_events
    where action = 'loop.targets' and resource_id = ${memoryId} order by seq`);
  return Array.from(rows, (row) => ({ ...row }));
}
const count = async (query: SQL) => Number((await fx.one<{ n: number }>(query)).n);

/** A memory saved by a person through core's remember, placed at `vector` (left unindexed when null). */
async function remembered(caller: Caller, text: string, folder: string, vector: number[] | null) {
  const { memory: saved } = await remember(fx.ctx, caller, { text, folder });
  if (vector) await embedAt(fx, { kind: 'memory', id: saved.id }, vector);
  return saved.id;
}

/**
 * `n` memories written straight into the tables (nothing decrypts them), each with one chunk and
 * `vector` under the model fake, created one second apart from now. Their ids, oldest first.
 */
async function bulkMemories(
  workspaceId: string,
  n: number,
  place: { folderId: string | null; ownerId: string | null },
  vector: number[],
): Promise<string[]> {
  const tag = `bulk-${randomUUID()}-`;
  await fx.sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, author_principal_id, dedupe_key, created_at)
      select ${workspaceId}::uuid, ${place.folderId}::uuid, ${place.ownerId}::uuid, decode('00', 'hex'),
             ${fx.adminId}::uuid, ${tag}::text || i, now() + make_interval(secs => i)
      from generate_series(1, ${n}::int) as i
      returning id, folder_node_id, owner_principal_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal, text_enc, search)
      select ${workspaceId}::uuid, 'memory', m.id, m.folder_node_id, m.owner_principal_id, 0, decode('00', 'hex'), ''::tsvector
      from m
      returning id, node_id, owner_principal_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
    select ${workspaceId}::uuid, c.id, c.node_id, c.owner_principal_id, 'fake', ${`[${vector.join(',')}]`}::halfvec(1024)
    from c`;
  const rows =
    await fx.sql`select id from memories where dedupe_key like ${`${tag}%`} order by created_at`;
  return rows.map((row) => row.id as string);
}

beforeAll(async () => {
  fx = await loopFixture();
  // clients/acme: the admin and a.
  await fx.sql`update nodes set access = 'restricted' where id = ${fx.folderId}`;
  await fx.sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
               values (${fx.kenso}, ${fx.folderId}, 'principal', ${fx.a}, 'edit')`;
  const put = async (
    name: string,
    path: string,
    vector: number[],
    options: { body?: string; caller?: Caller } = {},
  ) => {
    node[name] = (await fileAt(fx, path, vector, options)).nodeId;
  };
  // Axis 10: Acme's renewal.
  await put('overview', 'clients/acme/overview.md', axisVector(10, 0.5), {
    body: 'Renewal is in March.',
  });
  await put('pricing', 'clients/acme/pricing.md', axisVector(10, 0.3));
  await put('handbook', 'handbook/acme.md', axisVector(10), {
    body: '# Acme\n\nOne.\n\n## Renewal\n\nTwo.\n\n## Billing\n\nThree.',
  });
  await put('far', 'handbook/far.md', axisVector(10, 1.2));
  await put('below', 'handbook/below.md', axisVector(10, 2));
  // Axis 20: plans, private and shared.
  await put('vault', 'vault/secret.md', axisVector(20));
  await put('journal', 'me/journal.md', axisVector(20, 0.2), { caller: fx.asB });
  await put('plan', 'me/plan.md', axisVector(20, 0.5), { caller: fx.asA });
  await put('acmePlan', 'clients/acme/plan.md', axisVector(20, 0.8));
  // Axis 30: a skill.
  await put('skill', 'clients/acme/skills/pricing-answers/SKILL.md', axisVector(30, 0.5), {
    body: '---\nname: pricing-answers\ndescription: How to answer a question about pricing.\n---\n\n# Steps\n\nQuote the list price first.',
  });
  await put('reference', 'clients/acme/skills/pricing-answers/reference.md', axisVector(30));
  // Axis 40: files that are not there any more, and one that is.
  await put('gone', 'handbook/gone.md', axisVector(40));
  await put('oldX', 'handbook/old/x.md', axisVector(40, 0.1));
  await put('stale', 'handbook/stale.md', axisVector(40, 0.2));
  await put('zero', 'handbook/zero.md', axisVector(40, 0.3));
  await put('live', 'handbook/live.md', axisVector(40, 0.6));
  // Axes 50 to 80: one file each.
  await put('later', 'handbook/later.md', axisVector(50, 0.5));
  await put('model', 'handbook/model.md', axisVector(60, 0.5));
  await put('seventy', 'handbook/seventy.md', axisVector(70, 0.5));
  await put('eighty', 'handbook/eighty.md', axisVector(80, 2));

  await fx.sql`update nodes set access = 'restricted'
               where workspace_id = ${fx.kenso} and path = 'vault' and kind = 'folder'`;
  await fx.sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
               values (${fx.kenso}, ${node.pricing as string}, 'principal', ${fx.b}, 'view')`;
  // Written by hand, so the chunks stay behind: the search itself must leave these out.
  await fx.sql`update nodes set deleted_at = now() where id = ${node.gone as string}`;
  await fx.sql`update nodes set deleted_at = now()
               where workspace_id = ${fx.kenso} and path = 'handbook/old' and kind = 'folder'`;
  await fx.sql`update nodes set current_version = current_version + 1 where id = ${node.stale as string}`;
  await fx.sql`update nodes set current_version = 0 where id = ${node.zero as string}`;
  // Fifty more chunks of the deleted gone.md, all nearer than live.md. The access functions would
  // refuse gone.md anyway; this proves the search leaves it out before it counts its 50 nearest,
  // or these would take every place and push live.md out.
  await fx.sql`
    with c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select fv.workspace_id, 'file_version', fv.id, fv.node_id, i, decode('00', 'hex'), ''::tsvector
      from file_versions fv cross join generate_series(1, 50) as i
      where fv.node_id = ${node.gone as string}
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select c.workspace_id, c.id, c.node_id, 'fake', ${`[${axisVector(40).join(',')}]`}::halfvec(1024)
    from c`;
  handbook = (
    await fx.one<{ id: string }>(sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = 'handbook' and visibility = 'workspace'`)
  ).id;
  // With statistics the search walks the HNSW index over file chunks, as it does in production.
  // Without them it read every row and sorted, until autovacuum analyzed the table at some point of
  // the file and the walk began mid-way: so every test here walks the index, not only some runs.
  await fx.sql`analyze chunk_embeddings`;
});
afterAll(() => fx?.close());

describe('findTargets', () => {
  it('gives an extracted memory the file about its topic, and not a nearer one that more people can read', async () => {
    memory.m1 = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'The Acme renewal moved to April.',
      axisVector(10),
    );
    expect(await run()).toBe(1);
    // handbook/acme.md (1) and pricing.md (0.958) each have a reader, b, who cannot read clients/acme.
    const rows = await targets(memory.m1);
    expect(rows).toEqual([{ name: 'overview', state: 'waiting', score: expect.closeTo(0.894, 2) }]);
    expect(await targetedAt(memory.m1)).not.toBeNull();
  });

  it('gives a memory saved through remember its three nearest files, one row per file, above the floor', async () => {
    expect(
      await count(sql`select count(*)::int as n from chunks where node_id = ${node.handbook}`),
    ).toBe(3);
    memory.m2 = await remembered(fx.asA, 'Acme renews every spring.', 'handbook', axisVector(10));
    expect(await run()).toBe(1);
    // An open memory may feed narrower files. far.md (0.640) is fourth; below.md (0.447) is under the floor.
    expect(await targets(memory.m2)).toEqual([
      { name: 'handbook', state: 'waiting', score: expect.closeTo(1, 2) },
      { name: 'pricing', state: 'waiting', score: expect.closeTo(0.958, 2) },
      { name: 'overview', state: 'waiting', score: expect.closeTo(0.894, 2) },
    ]);
  });

  it('gives a private memory the files its person can read, their own me/ among them, and nothing else', async () => {
    memory.m3 = await memoryAt(
      fx,
      { folderNodeId: null, ownerPrincipalId: fx.a },
      'My plan is to call Acme first.',
      axisVector(20),
    );
    memory.m5 = await remembered(
      fx.asA,
      'My plan is to call Acme before noon.',
      'me',
      axisVector(20),
    );
    expect(await run()).toBe(2);
    // vault/secret.md (1): a cannot read it. b's me/journal.md (0.981): never.
    expect(await names(memory.m3)).toEqual(['plan', 'acmePlan']);
    // A memory in a folder under me/ is private to that folder's owner in the same way.
    expect(await names(memory.m5)).toEqual(['plan', 'acmePlan']);
  });

  it('never gives a shared memory a file under anyone me/, even one whose only reader reads the memory', async () => {
    memory.m4 = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'The plan for every account is a call first.',
      axisVector(20),
    );
    expect(await run()).toBe(1);
    // vault/secret.md has fewer readers than handbook, so it may be fed. a's plan.md and b's journal.md are under me/.
    expect(await names(memory.m4)).toEqual(['vault', 'acmePlan']);
  });

  it('gives a memory the SKILL.md of a skill, never another file of the skill', async () => {
    memory.m6 = await memoryAt(
      fx,
      { folderNodeId: fx.folderId },
      'Pricing answers start with the list price.',
      axisVector(30),
      'procedure',
    );
    expect(await run()).toBe(1);
    expect(await names(memory.m6)).toEqual(['skill']); // reference.md is nearer
  });

  it('never gives a deleted file, a file under a deleted folder, or a file whose current version has no chunks', async () => {
    memory.m7 = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Old notes say little.',
      axisVector(40),
    );
    expect(await run()).toBe(1);
    expect(await names(memory.m7)).toEqual(['live']);
  });

  it('leaves a memory with no vector yet for a later tick', async () => {
    memory.m8 = await remembered(fx.asB, 'Acme asked for a later call.', 'handbook', null);
    expect(await run()).toBe(0);
    expect(await targetedAt(memory.m8)).toBeNull();
    expect(await targets(memory.m8)).toEqual([]);
    expect(await events(memory.m8)).toEqual([]);
    await embedAt(fx, { kind: 'memory', id: memory.m8 }, axisVector(50));
    expect(await run()).toBe(1);
    expect(await names(memory.m8)).toEqual(['later']);
  });

  it('waits while the workspace re-embeds, and for a vector of the current model', async () => {
    memory.m9 = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'The model file is the one to read.',
      axisVector(60),
    );
    await fx.sql`insert into embedding_settings (workspace_id, provider, model_id, reindexing)
                 values (${fx.kenso}, 'local', 'fake', true)`;
    try {
      expect(await run()).toBe(0);
      await fx.sql`update embedding_settings set model_id = 'other-model', reindexing = false
                   where workspace_id = ${fx.kenso}`;
      expect(await run()).toBe(0); // its vector is of the model the workspace left
      expect(await targetedAt(memory.m9)).toBeNull();
    } finally {
      await fx.sql`delete from embedding_settings where workspace_id = ${fx.kenso}`;
    }
    expect(await run()).toBe(1);
    expect(await names(memory.m9)).toEqual(['model']);
  });

  it('looks only at live memories created since the loop was switched on', async () => {
    const before = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy one: from before the switch-on.',
      axisVector(70),
    );
    const rejected = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy two: rejected by a reviewer.',
      axisVector(70),
    );
    const retired = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy three: replaced since.',
      axisVector(70),
    );
    const fresh = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy four: still true.',
      axisVector(70),
    );
    await fx.sql`update memories set created_at = (select enabled_at from loop_settings where workspace_id = ${fx.kenso}) - interval '1 hour'
                 where id = ${before}`;
    await fx.sql`update memories set status = 'rejected' where id = ${rejected}`;
    await fx.sql`update memories set valid_to = now() - interval '1 minute' where id = ${retired}`;
    expect(await run()).toBe(1);
    expect(await names(fresh)).toEqual(['seventy']);
    for (const id of [before, rejected, retired]) {
      expect(await targetedAt(id)).toBeNull();
      expect(await targets(id)).toEqual([]);
    }
    // targetsFor itself picks no memory: task 24's first pass calls it for memories from before switch-on.
    const found = await withLoop(fx.deps.db, fx.kenso, (tx) => targetsFor(tx, fx.deps, before));
    expect(found.map((target) => nameOf(target.nodeId))).toEqual(['seventy']);
  });

  it('takes a memory made at the instant of the first switch-on or in its millisecond, and not one made before that millisecond', async () => {
    // The tick's line is the millisecond of the first switch-on, inclusive: the loop's state
    // carries first_enabled_at to the millisecond, and the tick takes created_at at or after it.
    // The first pass (unfoldedMemories in first-pass.ts, not run here) takes created_at before the
    // same value, enabled_at as the state carries it, which is first_enabled_at until a second
    // switch-on: so a memory made at the switch-on is one side's, never neither's. A change to
    // either line must move the other with it, and this test. The times are set in the database
    // from loop_settings, to the microsecond, not by a clock here.
    const at = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Ninety: made at the switch-on.',
      axisVector(90),
    );
    const sameMillisecond = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Ninety one: made in the millisecond of the switch-on, before it.',
      axisVector(90),
    );
    const before = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Ninety two: made a microsecond before that millisecond.',
      axisVector(90),
    );
    const first = sql`(select first_enabled_at from loop_settings where workspace_id = ${fx.kenso})`;
    await fx.admin.execute(sql`update memories set created_at = ${first} where id = ${at}`);
    await fx.admin.execute(
      sql`update memories set created_at = date_trunc('milliseconds', ${first}) where id = ${sameMillisecond}`,
    );
    await fx.admin.execute(
      sql`update memories set created_at = date_trunc('milliseconds', ${first}) - interval '1 microsecond'
          where id = ${before}`,
    );
    expect(await run()).toBe(2);
    expect(await targetedAt(at)).not.toBeNull();
    expect(await targetedAt(sameMillisecond)).not.toBeNull();
    expect(await targetedAt(before)).toBeNull();
  });

  it('after the loop is switched off and on again, looks at a memory saved while it was off, and leaves one from before the first switch-on to the first pass', async () => {
    const older = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy five: from before the first switch-on.',
      axisVector(70),
    );
    await fx.sql`update memories set created_at = (select first_enabled_at from loop_settings where workspace_id = ${fx.kenso}) - interval '1 hour'
                 where id = ${older}`;
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: false });
    const whileOff = await remembered(
      fx.asAdmin,
      'Seventy six: saved while the loop was off.',
      'handbook',
      axisVector(70),
    );
    await putLoopSettings(fx.ctx, fx.asAdmin, { enabled: true });
    const [settings] = await fx.sql`
      select enabled_at > first_enabled_at as moved from loop_settings where workspace_id = ${fx.kenso}`;
    expect(settings?.moved).toBe(true); // the memory saved while off is older than the latest switch-on

    expect(await run()).toBe(1);
    expect(await names(whileOff)).toEqual(['seventy']);
    expect(await targetedAt(whileOff)).not.toBeNull();
    expect(await targetedAt(older)).toBeNull();
    expect(await targets(older)).toEqual([]);
  });

  it('marks a memory with nothing above the floor as looked at, with no row', async () => {
    memory.m14 = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Eighty: almost nothing like it.',
      axisVector(80),
    );
    expect(await run()).toBe(1);
    expect(await targetedAt(memory.m14)).not.toBeNull();
    expect(await targets(memory.m14)).toEqual([]);
  });

  it('records each look as one-brain, with the count and nothing else', async () => {
    const agentId = await fx.agentId();
    const event = (onBehalfOf: string | null, found: number) => ({
      actor_principal_id: agentId,
      on_behalf_of: onBehalfOf,
      resource_kind: 'memory',
      detail: { targets: found },
    });
    expect(await events(memory.m1)).toEqual([event(null, 1)]);
    expect(await events(memory.m3)).toEqual([event(fx.a, 2)]);
    // A memory in a's me/ has a folder and no owner; the event names a, as saveLoopMemory does for such a place.
    expect(await events(memory.m5)).toEqual([event(fx.a, 2)]);
    expect(await events(memory.m14)).toEqual([event(null, 0)]);
  });

  it('shows the rows to the people who can read the memory, and to nobody else', async () => {
    const seen = async (caller: Caller) =>
      new Set(
        Array.from(
          await withPrincipal(fx.ctx.db, caller, (tx) =>
            tx.execute<{ memory_id: string }>(sql`select memory_id from memory_targets`),
          ),
          (row) => row.memory_id,
        ),
      );
    const asB = await seen(fx.asB);
    expect(asB.has(memory.m2 as string)).toBe(true); // handbook: every member
    expect(asB.has(memory.m1 as string)).toBe(false); // clients/acme: not b
    expect(asB.has(memory.m3 as string)).toBe(false); // private to a
    const asAdmin = await seen(fx.asAdmin);
    expect(asAdmin.has(memory.m1 as string)).toBe(true);
    expect(asAdmin.has(memory.m3 as string)).toBe(false); // an admin does not read a person's private memory
    expect(asAdmin.has(memory.m5 as string)).toBe(false); // nor one in their me/
    const asA = await seen(fx.asA);
    expect([memory.m1, memory.m3, memory.m5].every((id) => asA.has(id as string))).toBe(true);
  });

  it('never looks at a memory of another workspace', async () => {
    const [other] = await bulkMemories(
      fx.other,
      1,
      { folderId: null, ownerId: fx.adminId },
      axisVector(10),
    );
    expect(await run()).toBe(0);
    expect(await targetedAt(other as string)).toBeNull();
    expect(
      await count(
        sql`select count(*)::int as n from memory_targets where workspace_id = ${fx.other}`,
      ),
    ).toBe(0);
  });

  it('looks at each memory once when two ticks run at the same time', async () => {
    const ids = [
      await memoryAt(fx, { folderNodeId: handbook }, 'Eighty five: one.', axisVector(85)),
      await memoryAt(fx, { folderNodeId: handbook }, 'Eighty five: two.', axisVector(85)),
      await memoryAt(fx, { folderNodeId: handbook }, 'Eighty five: three.', axisVector(85)),
    ];
    const [first, second] = await Promise.all([run(), run()]);
    expect((first as number) + (second as number)).toBe(3);
    for (const id of ids) expect(await events(id)).toHaveLength(1);
  });

  it('adds nothing on a second run or for a memory already marked looked at, and a memory looked at again keeps the rows it has', async () => {
    const rows = () => count(sql`select count(*)::int as n from memory_targets`);
    const looks = () =>
      count(sql`select count(*)::int as n from audit_events where action = 'loop.targets'`);
    const [rowsBefore, looksBefore] = [await rows(), await looks()];
    expect(await run()).toBe(0);
    expect([await rows(), await looks()]).toEqual([rowsBefore, looksBefore]);

    // The acceptance files of tasks 19, 20 and 22 set targeted_at by hand: such a memory is never looked at.
    const marked = await memoryAt(
      fx,
      { folderNodeId: handbook },
      'Seventy five: marked by hand.',
      axisVector(70),
    );
    await fx.sql`update memories set targeted_at = now() where id = ${marked}`;
    expect(await run()).toBe(0);
    expect([await rows(), await looks()]).toEqual([rowsBefore, looksBefore]);

    // As if a second tick had picked m1 while the first was writing: what is there stays.
    await fx.sql`update memory_targets set state = 'cited' where memory_id = ${memory.m1 as string}`;
    await fx.sql`update memories set targeted_at = null where id = ${memory.m1 as string}`;
    expect(await run()).toBe(1);
    expect(await rows()).toBe(rowsBefore);
    expect(await targets(memory.m1 as string)).toEqual([
      { name: 'overview', state: 'cited', score: expect.closeTo(0.894, 2) },
    ]);
  });
});

describe('targetsFor', () => {
  it('takes its floor and its number of targets from the settings', async () => {
    const env = loadEnv({
      EMBEDDINGS: 'fake',
      LOOP_THRESHOLDS: JSON.stringify({ targetFloor: 0.4, targetsPerMemory: 4 }),
    });
    const deps = { ...fx.deps, env };
    const found = await withLoop(fx.deps.db, fx.kenso, async (tx) => ({
      m2: await targetsFor(tx, deps, memory.m2 as string),
      m14: await targetsFor(tx, deps, memory.m14 as string),
    }));
    expect(found.m2.map((target) => nameOf(target.nodeId))).toEqual([
      'handbook',
      'pricing',
      'overview',
      'far',
    ]);
    expect(found.m14.map((target) => nameOf(target.nodeId))).toEqual(['eighty']);
  });

  it('is empty for an unknown id and for a memory whose folder was deleted', async () => {
    await fileAt(fx, 'me/drafts/d.md', axisVector(95), { caller: fx.asA });
    const inDrafts = await remembered(
      fx.asA,
      'Drafts: call Acme about the plan.',
      'me/drafts',
      axisVector(20),
    );
    const before = await withLoop(fx.deps.db, fx.kenso, (tx) => targetsFor(tx, fx.deps, inDrafts));
    expect(before.map((target) => nameOf(target.nodeId))).toEqual(['plan', 'acmePlan']);
    await fx.sql`update nodes set deleted_at = now()
                 where workspace_id = ${fx.kenso} and owner_principal_id = ${fx.a} and path = 'me/drafts' and kind = 'folder'`;
    await withLoop(fx.deps.db, fx.kenso, async (tx) => {
      expect(await targetsFor(tx, fx.deps, inDrafts)).toEqual([]);
      expect(await targetsFor(tx, fx.deps, randomUUID())).toEqual([]);
    });
  });
});

describe('at size', () => {
  it('looks at no more than 200 memories a tick, oldest first', async () => {
    const ids = await bulkMemories(
      fx.kenso,
      201,
      { folderId: fx.folderId, ownerId: null },
      axisVector(900),
    );
    // The same loop connection, wrapped in a counter: the transactions it opens, and the statements
    // sent in them. The time limit below only trips on a slow runner; these trip on a regression
    // in round trips per memory, whatever the runner's speed.
    const statements: string[] = [];
    let transactions = 0;
    const counted = drizzle(fx.deps.db.$client, {
      casing: 'snake_case',
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as Db;
    const transaction = counted.transaction.bind(counted);
    counted.transaction = ((...args: Parameters<typeof transaction>) => {
      transactions += 1;
      return transaction(...args);
    }) as typeof counted.transaction;
    const started = performance.now();
    expect(await findTargets({ ...fx.deps, db: counted }, await fx.state())).toBe(200);
    const ms = performance.now() - started;
    const waiting = await fx.admin.execute<{ id: string }>(sql`
      select id from memories where targeted_at is null and id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})`);
    expect(Array.from(waiting, (row) => row.id)).toEqual([ids.at(-1)]);
    expect(await run()).toBe(1);
    console.log(
      `findTargets over 200 memories: ${Math.round(ms)} ms, ${transactions} transactions, ${statements.length} statements`,
    );
    // One transaction for the list and one per memory, with slack for a retry or a second list.
    expect(transactions).toBeGreaterThanOrEqual(201);
    expect(transactions).toBeLessThanOrEqual(220);
    // Measured: 2,206 statements, 11 per memory and a few for the list. Room for two more per
    // memory; a statement per memory per file (an N+1) goes far past it.
    expect(statements.length).toBeLessThanOrEqual(200 * 13 + 50);
    // Measured: 3 to 6 s on a dev machine, 20 to 22 s on loaded CI runners. Three times 22 s.
    expect(ms).toBeLessThan(66_000);
  }, 90_000);
});

describe('74-loop-targets.sql', () => {
  it('keeps an index of the memories still to look at, and can run again', async () => {
    const file = new URL('../../../db/sql/74-loop-targets.sql', import.meta.url);
    await fx.sql.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner');
      await tx.unsafe(readFileSync(file, 'utf8'));
    });
    const [index] = await fx.sql`
      select indexdef from pg_indexes where schemaname = 'public' and indexname = 'memories_untargeted_idx'`;
    expect(index?.indexdef).toContain('(workspace_id, created_at) WHERE (targeted_at IS NULL)');
  });
});
