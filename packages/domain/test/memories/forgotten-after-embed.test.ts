// S-tier task 176 (D16): a save the embedder gave no vector is checked against what was forgotten
// by its dedupe key alone, so a reworded forgotten statement gets through. Once the chunk job or
// the sweep's fill pass stores its vector, it is checked again by that vector, and one-brain
// forgets it when it restates a forget that came before it. A person's own save in the web app
// lifts the forget instead (task 189).
import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { indexOwner } from '../../src/chunks/index-owner.ts';
import { fillEmbeddings } from '../../src/embeddings/reembed.ts';
import { localModelId } from '../../src/embeddings/settings.ts';
import { FORGETS_READ_WHOLE, retireRestatedSaves } from '../../src/loop/forgotten.ts';
import { forget } from '../../src/memories/forget.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { testCaller } from '../helpers.ts';
import {
  axisVector,
  type LoopFixture,
  loopFixture,
  recordingDb,
  setEmbedding,
} from '../loop/helpers.ts';

vi.mock('../../src/verify/queue.ts', () => ({ queueVerify: vi.fn(async () => {}) }));

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test, every scope

beforeAll(async () => {
  fx = await loopFixture();
  const [agent] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`;
  asAgent = testCaller({
    principalId: agent?.id as string,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });
});
afterAll(() => fx?.close());

const row = async (id: string) =>
  (await fx.sql`select status, prior_status, valid_to from memories where id = ${id}`)[0];
const forgets = async (id: string) =>
  fx.sql`
    select actor_principal_id as actor, detail from audit_events
     where action = 'memory.forget' and resource_id = ${id} order by seq`;

/**
 * An embedder that is down, for a save (remember's embedForSave catches it and checks the key
 * alone) and for the chunk job (which leaves the chunks for full text).
 */
const embedDown = async (): Promise<never> => {
  throw new Error('The embedder is down');
};
/** `text` saved in `folder` (clients/acme) by `who`, while the embedder is down. */
async function saved(who: Caller, text: string, folder = 'clients/acme'): Promise<string> {
  const { memory, created } = await remember({ ...fx.ctx, embed: embedDown }, who, {
    text,
    folder,
  });
  expect(created).toBe(true);
  return memory.id;
}
/** A memory a@test saved in `folder` (clients/acme), chunked with `vector`, and then forgot. */
async function forgottenWith(
  text: string,
  vector: number[],
  folder = 'clients/acme',
): Promise<string> {
  const id = await saved(fx.asA, text, folder);
  await fx.index({ kind: 'memory', id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, vector);
  await forget(fx.ctx, fx.asA, { id, reason: 'Not true any more' });
  return id;
}

describe('a save checked by its key alone is checked again by its first vector (task 176)', () => {
  it('the chunk job: one-brain forgets a reworded forgotten statement, an unrelated save and a correction stay live, and only a person in the web app brings it back', async () => {
    const forgotten = await forgottenWith('Initech pays by card.', axisVector(100));
    // Saved while the embedder is down: only the key was checked, so all three are created.
    const restating = await saved(asAgent, 'Initech settles its bills by card.');
    const unrelated = await saved(asAgent, 'Initech renews in April.');
    const correction = await saved(asAgent, 'Initech does not pay by card.');
    // The chunk job, with the embedder back.
    await fx.index({ kind: 'memory', id: restating }, axisVector(100, 0.3), { loop: true });
    await fx.index({ kind: 'memory', id: unrelated }, axisVector(300), { loop: true });
    // 0.958, over FORGOTTEN_VECTOR_ONLY: the facts are compared, and "not" is on one side only.
    await fx.index({ kind: 'memory', id: correction }, axisVector(100, 0.3), { loop: true });

    expect(await row(restating)).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect((await row(restating))?.valid_to).not.toBeNull();
    expect(await forgets(restating)).toEqual([
      { actor: await fx.agentId(), detail: { restates: forgotten } },
    ]);
    for (const live of [unrelated, correction]) {
      expect(await row(live)).toMatchObject({ status: 'unreviewed', valid_to: null });
      expect(await forgets(live)).toEqual([]);
    }
    // Its chunks go with the chunk job queued after the commit, as after a forget.
    expect(fx.sent.some((job) => job.name === 'chunk' && job.data.ownerId === restating)).toBe(
      true,
    );
    await fx.index({ kind: 'memory', id: restating });

    // No agent, nor a person outside the web app, undoes one-brain's forget.
    for (const caller of [asAgent, { ...fx.asA, via: 'mcp' as const }]) {
      await expect(restoreMemory(fx.ctx, caller, restating)).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    // A person in the web app does, and the chunk job that embeds it again leaves it live.
    expect((await restoreMemory(fx.ctx, fx.asA, restating)).status).toBe('unreviewed');
    await fx.index({ kind: 'memory', id: restating }, axisVector(100, 0.3), { loop: true });
    expect(await row(restating)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await forgets(restating)).toHaveLength(1);
  });

  it('the fill pass: checks a memory it embeds first; a forget made after the save does not count', async () => {
    const forgotten = await forgottenWith('Initech has two offices.', axisVector(110));
    const restating = await saved(asAgent, 'Initech runs two offices.');
    // Saved before what it restates was forgotten: the save was right then, so it stays.
    const earlier = await saved(asAgent, 'Initech runs its mail on Google.');
    await forgottenWith('Initech hosts its mail on Google.', axisVector(115));
    // The chunk job finds the embedder down: chunks, and no vectors.
    const worker = { db: fx.worker, keys: fx.keys, env: fx.deps.env, loop: fx.deps };
    for (const id of [restating, earlier]) {
      await indexOwner(
        { ...worker, modelId: 'fake', embed: embedDown },
        { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: id },
      );
      expect(await row(id)).toMatchObject({ status: 'unreviewed' });
    }
    const vectors = new Map([
      ['Initech runs two offices.', axisVector(110, 0.3)],
      ['Initech runs its mail on Google.', axisVector(115, 0.3)],
    ]);
    const embedder = {
      modelId: 'fake',
      embed: async (text: string) => vectors.get(text) ?? axisVector(1023),
    };
    await fillEmbeddings(worker, embedder, fx.kenso, { settleMs: 0 });

    expect(await row(restating)).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(await forgets(restating)).toEqual([
      { actor: await fx.agentId(), detail: { restates: forgotten } },
    ]);
    expect(await row(earlier)).toMatchObject({ status: 'unreviewed', valid_to: null });
  });

  it("a forget whose memory's row is gone: the text it kept is compared by its facts, as for a live row", async () => {
    const forgotten = await forgottenWith('Acme uses the Vercel Pro plan.', axisVector(130));
    await fx.sql`delete from memories where id = ${forgotten}`; // as a deleted source takes it
    const restating = await saved(asAgent, 'Acme is on the Vercel Pro plan.');
    const correction = await saved(asAgent, 'Acme does not use the Vercel Pro plan.');
    // 0.894: under FORGOTTEN_VECTOR_ONLY, so only the kept text's facts retire it.
    await fx.index({ kind: 'memory', id: restating }, axisVector(130, 0.5), { loop: true });
    // 0.958: over FORGOTTEN_VECTOR_ONLY, and the kept text's facts keep it live.
    await fx.index({ kind: 'memory', id: correction }, axisVector(130, 0.3), { loop: true });

    expect(await row(restating)).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
    expect(await forgets(restating)).toEqual([
      { actor: await fx.agentId(), detail: { restates: forgotten } },
    ]);
    expect(await row(correction)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await forgets(correction)).toEqual([]);
  });

  it("a person's own save in the web app, saved while the embedder was down, lifts the forget it restates once its vector arrives (task 189)", async () => {
    const forgotten = await forgottenWith('Hooli pays by card.', axisVector(160));
    // The loop lifts only for a person's save in the web app, not for an agent's.
    const byAgent = await saved(asAgent, 'Hooli settles every bill by card.');
    const lifted = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      tx.execute(sql`select loop_lift_forgotten(${byAgent}::uuid, array[${forgotten}::uuid]) as n`),
    );
    expect(lifted).toEqual([{ n: 0 }]);
    // The person's save is checked by its key alone, which lifts nothing.
    const confirmed = await saved(fx.asA, 'Hooli settles its bills by card.');
    await fx.index({ kind: 'memory', id: confirmed }, axisVector(160, 0.3), { loop: true });

    expect(await row(confirmed)).toMatchObject({ status: 'unreviewed', valid_to: null });
    expect(await forgets(confirmed)).toEqual([]);
    expect(await fx.sql`select 1 from forgotten_memories where memory_id = ${forgotten}`).toEqual(
      [],
    );
    // An agent saying the fact the person confirmed is no longer refused.
    const embed = async () => ({ embedding: axisVector(160, 0.2), modelId: 'fake' });
    await expect(
      remember({ ...fx.ctx, embed }, asAgent, {
        text: 'Hooli pays its invoices by card.',
        folder: 'clients/acme',
      }),
    ).resolves.toMatchObject({ memory: expect.anything() });
  });

  it('in a workspace where the loop was never on: makes the one-brain agent where a forget is kept, and retires a reworded save (task 200)', async () => {
    const off = await loopFixture({ on: false });
    try {
      const agent = async (name: string) => {
        const [made] = await off.sql`
          insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
          values ('agent', ${name}, ${off.kenso}, 'user', ${off.a}) returning id`;
        return testCaller({
          principalId: made?.id as string,
          kind: 'agent',
          displayName: name,
          email: null,
          workspaceId: off.kenso,
          workspaceSlug: 'kenso',
          role: 'editor',
          ownerPrincipalId: off.a,
          actsAs: off.a,
        });
      };
      const [first, second] = [await agent('a-claude'), await agent('a-cursor')];
      const save = async (who: Caller, text: string) =>
        (await remember({ ...off.ctx, embed: embedDown }, who, { text, folder: 'clients/acme' }))
          .memory.id;
      const loopAgent = async () =>
        off.sql`
          select s.enabled, s.agent_id, p.display_name from loop_settings s
            join principals p on p.id = s.agent_id where s.workspace_id = ${off.kenso}`;

      // Nothing forgotten yet: a memory's first vector makes no agent.
      const plain = await save(first, 'Acme renews in June.');
      await off.index({ kind: 'memory', id: plain }, axisVector(200), { loop: true });
      expect(await loopAgent()).toEqual([]);

      // One agent forgets; during an embedder outage another says it in other words.
      const forgotten = await save(first, 'Acme pays net 60.');
      await off.index({ kind: 'memory', id: forgotten });
      await setEmbedding(off.sql, off.kenso, { kind: 'memory', id: forgotten }, axisVector(210));
      await forget(off.ctx, first, { id: forgotten, reason: 'Not true any more' });
      const restating = await save(second, "Acme's terms are net 60.");
      await off.index({ kind: 'memory', id: restating }, axisVector(210, 0.3), { loop: true });

      const [made] = await loopAgent();
      expect(made).toMatchObject({ enabled: false, display_name: 'one-brain' });
      const [state] = await off.sql`
        select status, prior_status, valid_to from memories where id = ${restating}`;
      expect(state).toMatchObject({ status: 'retired', prior_status: 'unreviewed' });
      expect(state?.valid_to).not.toBeNull();
      expect(
        await off.sql`
          select actor_principal_id as actor, detail from audit_events
           where action = 'memory.forget' and resource_id = ${restating}`,
      ).toEqual([{ actor: made?.agent_id, detail: { restates: forgotten } }]);
    } finally {
      await off.close();
    }
  });

  it('costs one probe where nothing was forgotten, and reads the nearest forgets through their HNSW index (task 189)', async () => {
    // a@test's private place holds no forget.
    const { memory } = await remember({ ...fx.ctx, embed: embedDown }, asAgent, {
      text: 'Hooli has an office in Lisbon.',
    });
    await fx.index({ kind: 'memory', id: memory.id }, axisVector(170));
    const quiet = recordingDb(fx.deps.db);
    const quietDeps = { ...fx.deps, db: quiet.db };
    expect(await retireRestatedSaves(quietDeps, fx.kenso, [memory.id])).toEqual([]);
    const read = quiet.statements.map((statement) => statement.sql);
    expect(read.filter((text) => text.includes('forgotten_memories'))).toHaveLength(1);
    expect(
      read.filter((text) => /pg_advisory_xact_lock|for update|chunk_embeddings/.test(text)),
    ).toEqual([]);

    /**
     * A save restating `forgotten` (at `axis`), checked once its vector is stored: retired, and the
     * plan of the check's nearest read with sequential scans and sorts priced out.
     */
    const nearestPlan = async (forgotten: string, restated: string, axis: number) => {
      await forgottenWith(forgotten, axisVector(axis));
      const restating = await saved(asAgent, restated);
      await fx.index({ kind: 'memory', id: restating }, axisVector(axis, 0.3));
      const checked = recordingDb(fx.deps.db);
      const checkedDeps = { ...fx.deps, db: checked.db };
      expect(await retireRestatedSaves(checkedDeps, fx.kenso, [restating])).toEqual([restating]);
      const nearest = checked.statements.find((statement) => statement.sql.includes('<=>'));
      if (!nearest) throw new Error('The check read no nearest forgets');
      const plan = await fx.sql.begin(async (tx) => {
        await tx.unsafe('set local enable_seqscan = off');
        await tx.unsafe('set local enable_sort = off');
        return tx.unsafe(`explain ${nearest.sql}`, nearest.params as never[]);
      });
      return plan.map((line) => line['QUERY PLAN']).join('\n');
    };

    // In clients/acme the check runs. With a few forgets there it reads them all down the place
    // index, however cheap the walk of the vector index is priced (task 212): that walk over
    // every workspace's forgets could end before it met this place's.
    const few = await nearestPlan(
      'Hooli ships from Rotterdam.',
      'Hooli sends its orders from Rotterdam.',
      180,
    );
    expect(few).toContain('forgotten_memories_place_idx');
    expect(few).not.toContain('forgotten_memories_embedding_hnsw_idx');
    // With more than FORGETS_READ_WHOLE there, it can walk the vector index, which a shared CTE
    // ordered afterwards could not (a large table makes that the cheaper plan).
    await fx.sql`
      insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, dedupe_key,
                                      folder_node_id)
      select ${fx.kenso}, gen_random_uuid(), ${localModelId(fx.deps.env)},
             ${`[${axisVector(900).join(',')}]`}::halfvec(1024), 'bulk-' || i, ${fx.folderId}
        from generate_series(1, ${FORGETS_READ_WHOLE}) as i`;
    const many = await nearestPlan(
      'Hooli has a depot in Antwerp.',
      'Hooli runs a depot in Antwerp.',
      190,
    );
    expect(many).toContain('forgotten_memories_embedding_hnsw_idx');
  });
});

describe('whether a forget is live again is two lookups, never a read of every memory (DEV-22327)', () => {
  it("asks memories_dedupe_idx and the forgotten memory's own row, in both reads of the check", async () => {
    // Its own folder, so the place holds a few forgets whatever ran before (clients/acme holds
    // over FORGETS_READ_WHOLE by now), as most places do.
    const [clients] = await fx.sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`;
    const [hooli] = await fx.sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${fx.kenso}, ${clients?.id}, 'folder', 'hooli', 'clients/hooli',
              ${`{${clients?.id}}`}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
      returning id`;
    // Enough live memories, counted by ANALYZE, that reading them all costs more than two lookups
    // a forget: a small table is read whole whatever the query says. In a large workspace every live
    // memory was read for the forgets on every check while the condition was one `not exists`
    // with `l.status <> 'archived' or l.id = f.memory_id`, which memories_dedupe_idx (its
    // predicate holds status <> 'archived') cannot answer: a hash anti join over a sequential
    // scan of memories.
    await fx.sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key)
      select ${fx.kenso}, ${hooli?.id}, decode('00', 'hex'), 'unreviewed', ${fx.a}, 'live-' || g
        from generate_series(1, 10000) g`;
    await fx.sql`analyze memories`;
    await fx.sql`analyze forgotten_memories`;

    await forgottenWith('Hooli bills in euros.', axisVector(200), 'clients/hooli');
    const restating = await saved(asAgent, 'Hooli invoices in euros.', 'clients/hooli');
    await fx.index({ kind: 'memory', id: restating }, axisVector(200, 0.3));
    const checked = recordingDb(fx.deps.db);
    const checkedDeps = { ...fx.deps, db: checked.db };
    expect(await retireRestatedSaves(checkedDeps, fx.kenso, [restating])).toEqual([restating]);
    const check = checked.statements.find((statement) => statement.sql.includes('<=>'));
    if (!check) throw new Error('The check read no nearest forgets');
    const plan = (await fx.sql.unsafe(`explain ${check.sql}`, check.params as never[])).map(
      (line) => line['QUERY PLAN'] as string,
    );

    // Each read of memories, near the vector and with the save's key, is a lookup down an index:
    // no sequential scan, and no bitmap over the whole table.
    const reads = plan.filter((line) => / on memories /.test(line));
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read).toMatch(/Index (Only )?Scan using memories_\w+ on memories /);
    }
    expect(reads.filter((read) => read.includes('using memories_dedupe_idx '))).toHaveLength(2);
  });
});
