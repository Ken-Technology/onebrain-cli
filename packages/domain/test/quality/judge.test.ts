// The daily accuracy judge (S-tier D37): a sample of the day's memories and applied changes,
// one label each in quality_samples, quality.judge with the count.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { putLoopSettings } from '../../src/loop/settings.ts';
import { judgeQuality } from '../../src/quality/judge.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import type { ConfidenceFactors, LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addFile, addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let fileId = '';
const right = (n: number) => Array.from({ length: n }, () => ({ answer: { label: 'right' } }));

beforeAll(async () => {
  fx = await loopFixture();
  fileId = await addFile(fx, 'clients/acme/pricing.md', '# Pricing\nThe plan costs 30 dollars.');
});
afterAll(() => fx?.close());

/** A loop change to clients/acme/pricing.md (or the file `nodeId`), applied (or dropped) now, citing `cites`. */
const change = async (opts: { applied: boolean; cites: string[]; nodeId?: string }) => {
  const id = randomUUID();
  const agentId = await fx.agentId();
  await fx.admin.transaction(async (tx) => {
    const enc = async (column: string, text: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, id, text));
    await tx.execute(sql`
      insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, citations, status, proposed_by, decided_by,
                                decided_at, origin, applied_version, drop_reason)
      values (${id}, ${fx.kenso}, ${opts.nodeId ?? fileId}, 1,
              ${await enc('improvements.title_enc', 'Change the price')},
              ${await enc('improvements.why_enc', '1 memory says 25 dollars')},
              ${await enc('improvements.new_body_enc', '# Pricing\nThe plan costs 25 dollars.')},
              ${JSON.stringify(opts.cites.map((ref) => ({ kind: 'memory', ref })))}::jsonb,
              ${opts.applied ? 'accepted' : 'dropped'}, ${agentId}, ${agentId}, now(), 'draft',
              ${opts.applied ? 2 : null}, ${opts.applied ? null : 'unsupported'})`);
  });
  return id;
};

const samples = () =>
  fx.admin.execute<{
    item_kind: string;
    item_id: string;
    folder_node_id: string | null;
    label: string;
    writer_kind: string;
    source_kind: string | null;
    endpoint: string;
  }>(sql`select item_kind, item_id, folder_node_id, label, writer_kind, source_kind, endpoint
           from quality_samples where workspace_id = ${fx.kenso}`);

/** Who recorded feedback_wrong on the memory, one entry per event. */
const wrongVotes = async (memoryId: string) =>
  (
    await fx.admin.execute<{ principal_id: string }>(sql`
      select principal_id from usage_events
       where workspace_id = ${fx.kenso} and item_kind = 'memory' and item_id = ${memoryId}
         and event = 'feedback_wrong'`)
  ).map((row) => row.principal_id);

describe('judgeQuality', () => {
  it('labels the new memories and applied changes, with folder, writer, source and endpoint', async () => {
    const byLoop = await addMemory(fx, 'Acme renews in April.');
    const byPerson = await addMemory(fx, 'Acme pays yearly.');
    const byAgent = await addMemory(fx, 'Acme has 40 seats.');
    const privateOne = await addMemory(fx, 'I keep Acme notes short.', {
      folderId: null,
      owner: fx.a,
    });
    const { id: agent } = await fx.one<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
    await fx.admin.execute(
      sql`update memories set author_principal_id = ${fx.a} where id = ${byPerson}`,
    );
    await fx.admin.execute(
      sql`update memories set author_principal_id = ${agent} where id = ${byAgent}`,
    );
    const applied = await change({ applied: true, cites: [byLoop] });
    fx.provider.script(right(5));

    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 5 });

    const rows = Object.fromEntries((await samples()).map((row) => [row.item_id, row]));
    const expected = (
      id: string,
      writer: string,
      folder: string | null,
      source: string | null,
      kind = 'memory',
    ) => ({
      item_kind: kind,
      item_id: id,
      folder_node_id: folder,
      label: 'right',
      writer_kind: writer,
      source_kind: source,
      endpoint: 'fake',
    });
    expect(rows).toEqual({
      [byLoop]: expected(byLoop, 'loop', fx.folderId, 'session'),
      [byPerson]: expected(byPerson, 'user', fx.folderId, 'session'),
      [byAgent]: expected(byAgent, 'agent', fx.folderId, 'session'),
      [privateOne]: expected(privateOne, 'loop', null, 'session'),
      [applied]: expected(applied, 'loop', fx.folderId, null, 'improvement'),
    });
    const usage = await fx.one<{ n: number }>(
      sql`select count(*)::int as n from model_usage where workspace_id = ${fx.kenso} and job_kind = 'judge'`,
    );
    expect(usage.n).toBe(5);
    const [event] = await fx.admin.execute<{
      actor_principal_id: string;
      resource_kind: string;
      detail: unknown;
    }>(sql`
      select actor_principal_id, resource_kind, detail from audit_events
       where action = 'quality.judge' order by seq desc limit 1`);
    expect(event).toEqual({
      actor_principal_id: await fx.agentId(),
      resource_kind: 'workspace',
      detail: { sampled: 5 },
    });
  });

  it('gives the judge the change with the memories it cites', async () => {
    const lastChange = fx.provider.calls.find((call) =>
      call.messages[0]?.content.includes('<item kind="change">'),
    );
    const text = lastChange?.messages[0]?.content ?? '';
    expect(text).toContain('Change the price');
    expect(text).toContain('The plan costs 25 dollars.');
    expect(text).toContain('Acme renews in April.'); // the memory it cites
  });

  it('samples an item once', async () => {
    const calls = fx.provider.calls.length;
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 0 });
    expect(fx.provider.calls.length).toBe(calls);
  });

  it('samples a change to a top-level file, with no folder', async () => {
    const top = await addFile(
      fx,
      'pricing.md',
      '# Pricing\nThe plan costs 30 dollars.',
      fx.asAdmin,
    );
    const applied = await change({ applied: true, cites: [], nodeId: top });
    fx.provider.script(right(1));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 1 });
    expect((await samples()).find((row) => row.item_id === applied)).toMatchObject({
      item_kind: 'improvement',
      folder_node_id: null,
      label: 'right',
    });
  });

  it('leaves out memories older than a day, memories not live, and changes not applied', async () => {
    const old = await addMemory(fx, 'Acme moved to Berlin.');
    await fx.admin.execute(
      sql`update memories set created_at = now() - interval '2 days' where id = ${old}`,
    );
    const gone = await addMemory(fx, 'Acme uses Slack.');
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${gone}`,
    );
    await change({ applied: false, cites: [] });
    const calls = fx.provider.calls.length;
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 0 });
    expect(fx.provider.calls.length).toBe(calls);
  });

  it('takes at most judgeMemories a day, and the next run takes the rest', async () => {
    for (const text of ['Acme wants SSO.', 'Acme has a new buyer.', 'Acme signs in May.']) {
      await addMemory(fx, text);
    }
    const one = { ...fx.deps, env: { ...fx.deps.env, LOOP_THRESHOLDS: { judgeMemories: 1 } } };
    fx.provider.script(right(1));
    expect(await judgeQuality(one)).toEqual({ sampled: 1 });
    fx.provider.script(right(2));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 2 });
  });

  it('skips an item whose answer cannot be used, so a later run takes it', async () => {
    await addMemory(fx, 'Acme prefers email.');
    fx.provider.script([{ text: 'not json' }]);
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 0 });
    fx.provider.script(right(1));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 1 });
  });

  it('shows the judge the nearest memories of the same place, by the memory own vector', async () => {
    const mine = await addMemory(fx, 'Acme buys through a reseller.');
    const close = await addMemory(fx, 'Acme buys via a partner.');
    const elsewhere = await addMemory(fx, 'Acme buys from a distributor.', {
      folderId: null,
      owner: fx.a,
    });
    await fx.index({ kind: 'memory', id: mine }, axisVector(5));
    await fx.index({ kind: 'memory', id: close }, axisVector(5, 0.5));
    await fx.index({ kind: 'memory', id: elsewhere }, axisVector(5, 0.1)); // closer, other place
    fx.provider.script(right(3));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 3 });
    const call = fx.provider.calls.find((request) =>
      request.messages[0]?.content.includes('\nAcme buys through a reseller.\n</item>'),
    );
    const nearby = call?.messages[0]?.content.split('<nearby_memories>')[1] ?? '';
    expect(nearby).toContain('<memory>\nAcme buys via a partner.\n</memory>');
    expect(nearby).not.toContain('Acme buys from a distributor.');
    expect(nearby).not.toContain('Acme buys through a reseller.');
  });

  it('shows no neighbour by a missing vector: none for a memory without one, never one without one', async () => {
    const bare = await addMemory(fx, 'Acme pays by card.');
    const near = await addMemory(fx, 'Acme pays by wire.');
    const blank = await addMemory(fx, 'Acme pays by cheque.');
    await fx.index({ kind: 'memory', id: bare }, axisVector(6));
    await fx.index({ kind: 'memory', id: near }, axisVector(6, 0.5));
    await fx.index({ kind: 'memory', id: blank }, axisVector(6, 0.1));
    // The endpoint refused their text: a null vector (schema.ts, chunk_embeddings.embedding).
    await fx.admin.execute(sql`
      update chunk_embeddings e set embedding = null from chunks c
       where c.id = e.chunk_id and c.owner_kind = 'memory' and c.owner_id in (${bare}, ${blank})`);
    fx.provider.script(right(3));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 3 });
    const nearbyOf = (text: string) => {
      const call = fx.provider.calls.find((request) =>
        request.messages[0]?.content.includes(`\n${text}\n</item>`),
      );
      expect(call).toBeDefined();
      return call?.messages[0]?.content.split('<nearby_memories>')[1] ?? '';
    };
    expect(nearbyOf('Acme pays by card.')).not.toContain('<memory>');
    // Its two embedded neighbours of the earlier test fill two of the three places, and no more.
    const nearby = nearbyOf('Acme pays by wire.');
    expect(nearby).toContain('<memory>\nAcme buys via a partner.\n</memory>');
    expect(nearby).not.toContain('Acme pays by card.');
    expect(nearby).not.toContain('Acme pays by cheque.');
  });

  it('reads past a citation that is not a memory id', async () => {
    const cited = await addMemory(fx, 'Acme pays 25 dollars now.');
    const applied = await change({ applied: true, cites: ['not-a-uuid', cited] });
    fx.provider.script(right(2));
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 2 });
    expect((await samples()).map((row) => row.item_id)).toContain(applied);
    const call = fx.provider.calls
      .filter((request) => request.messages[0]?.content.includes('<item kind="change">'))
      .at(-1);
    expect(call?.messages[0]?.content).toContain('<quote>\nAcme pays 25 dollars now.\n</quote>');
  });

  it('writes no label for an item deleted while the judge read it', async () => {
    const memory = await addMemory(fx, 'Acme closes its Paris office.');
    const applied = await change({ applied: true, cites: [] });
    const deleting: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async (request, schema) => {
          await fx.admin.execute(sql`delete from memories where id = ${memory}`);
          await fx.admin.execute(sql`delete from improvements where id = ${applied}`);
          return fx.provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script(right(2));
    expect(await judgeQuality(deleting)).toEqual({ sampled: 0 });
    const ids = (await samples()).map((row) => row.item_id);
    expect(ids).not.toContain(memory);
    expect(ids).not.toContain(applied);
  });

  it('writes no label for an item whose delete has run its trigger and not committed yet', async () => {
    const memory = await addMemory(fx, 'Acme moves its office to Lyon.');
    let deleted = () => {};
    const isDeleted = new Promise<void>((resolve) => {
      deleted = resolve;
    });
    let commit = () => {};
    const committed = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let deleting: Promise<unknown> = Promise.resolve();
    // purge_deleted at the wrong moment: the delete and its trigger (111-stier-lifecycle.sql) run
    // while the judge reads, and the delete commits only after the judge tried to write its label.
    const racing: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async (request, schema) => {
          deleting = fx.admin.transaction(async (tx) => {
            await tx.execute(sql`delete from memories where id = ${memory}`);
            deleted();
            await committed;
          });
          await Promise.race([isDeleted, deleting]);
          return fx.provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script(right(1));
    let done = false;
    const judging = judgeQuality(racing).finally(() => {
      done = true;
    });
    // The judge either waits for the delete's row lock or has written its label and finished.
    // Polls; never sleeps on a guess.
    for (let tries = 0; !done; tries++) {
      const [row] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`);
      if ((row?.n ?? 0) > 0) break;
      if (tries >= 400) throw new Error('The judge neither finished nor waited for the delete');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    commit();
    await deleting;
    expect(await judging).toEqual({ sampled: 0 });
    expect((await samples()).map((row) => row.item_id)).not.toContain(memory);
  });

  it('labels a memory moved while the judge read it under the folder it is in now', async () => {
    const memory = await addMemory(fx, 'Acme opens a Berlin office.');
    const { id: elsewhere } = await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, 'folder', 'judged-elsewhere', 'judged-elsewhere', '{}'::uuid[], ${fx.adminId}, 'workspace', 'open', 'direct')
      returning id`);
    // POST memories/move lands while the model answers.
    const moving: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async (request, schema) => {
          await fx.admin.execute(
            sql`update memories set folder_node_id = ${elsewhere} where id = ${memory}`,
          );
          return fx.provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script(right(1));
    expect(await judgeQuality(moving)).toEqual({ sampled: 1 });
    expect((await samples()).find((row) => row.item_id === memory)?.folder_node_id).toBe(elsewhere);
  });

  it('records a wrong memory as one feedback_wrong by the one-brain agent (M12)', async () => {
    const memory = await addMemory(fx, 'Acme was founded in 1802.');
    fx.provider.script([{ answer: { label: 'wrong' } }]);
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 1 });
    expect(await wrongVotes(memory)).toEqual([await fx.agentId()]);
  });

  it("stores a memory's confidence when judged, before its own wrong vote, and none for a change (task 198)", async () => {
    const memory = await addMemory(fx, 'Acme was founded in 1803.');
    // A person's earlier doubt counts toward the confidence the judge sees.
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, wrong, wrong_principals)
      values (${fx.kenso}, 'memory', ${memory}, 1, array[${fx.b}]::uuid[])`);
    const factors = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      loadFactors(tx, [{ kind: 'memory', id: memory }]),
    );
    const before = confidenceOf(factors.get(`memory:${memory}`) as ConfidenceFactors, new Date());
    const applied = await change({ applied: true, cites: [] });
    fx.provider.script([{ answer: { label: 'wrong' } }, { answer: { label: 'right' } }]);
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 2 });
    const stored = await fx.admin.execute<{ item_id: string; confidence: number | null }>(sql`
      select item_id, confidence from quality_samples where item_id in (${memory}, ${applied})`);
    const by = Object.fromEntries(stored.map((row) => [row.item_id, row.confidence]));
    expect(by[memory]).toBeCloseTo(before.value, 3);
    expect(by[applied]).toBeNull();
  });

  it('votes once when two runs label the same memory wrong', async () => {
    const memory = await addMemory(fx, 'Acme has 9,000 offices.');
    let second: { sampled: number } | undefined;
    // A second run samples the memory, labels it and commits while the first waits on its answer;
    // the first then finds the label written.
    const racing: LoopDeps = {
      ...fx.deps,
      provider: () => ({
        ...fx.provider,
        complete: async (request, schema) => {
          second ??= await judgeQuality(fx.deps);
          return fx.provider.complete(request, schema);
        },
      }),
    };
    fx.provider.script([{ answer: { label: 'wrong' } }, { answer: { label: 'wrong' } }]);
    expect(await judgeQuality(racing)).toEqual({ sampled: 0 });
    expect(second).toEqual({ sampled: 1 });
    expect(await wrongVotes(memory)).toEqual([await fx.agentId()]);
  });

  it('records no use for the other labels, nor for a wrong change', async () => {
    const memories = [];
    for (const text of ['Acme sells boats.', 'Acme sells ships.', 'Acme hires.', 'Acme is old.']) {
      memories.push(await addMemory(fx, text));
    }
    const applied = await change({ applied: true, cites: [] });
    fx.provider.script(
      // Not stale: the LoopWait test below counts the stale labels.
      ['right', 'duplicate', 'sensitive', 'right', 'wrong'].map((label) => ({ answer: { label } })),
    );
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 5 });
    const [row] = await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from usage_events
       where workspace_id = ${fx.kenso} and item_id = any(${`{${[...memories, applied].join(',')}}`}::uuid[])`);
    expect(row?.n).toBe(0);
  });

  it('writes its labels in id order, the order a move locks memories in, whatever the sample order', async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 8; i++) ids.push(await addMemory(fx, `Acme lock order fact ${i}.`));
    // The order the labels are written in: a column only this test's database has.
    await fx.admin.execute(
      sql`alter table quality_samples add column written bigint generated always as identity`,
    );
    try {
      fx.provider.script(right(8));
      expect(await judgeQuality(fx.deps)).toEqual({ sampled: 8 });
      const written = await fx.admin.execute<{ item_id: string }>(sql`
        select item_id from quality_samples
         where workspace_id = ${fx.kenso} and item_id = any(${`{${ids.join(',')}}`}::uuid[])
         order by written`);
      expect(written.map((row) => row.item_id)).toEqual([...ids].sort());
    } finally {
      await fx.admin.execute(sql`alter table quality_samples drop column written`);
    }
  });

  // Endpoint trouble marks the fake endpoint as failing: only the loop-off test may follow.
  it('stops a workspace at a LoopWait and keeps what was labeled', async () => {
    await addMemory(fx, 'Acme has two offices.');
    await addMemory(fx, 'Acme pays in euros.');
    fx.provider.script([{ answer: { label: 'stale' } }, { fail: 'server' }]);
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 1 });
    expect((await samples()).filter((row) => row.label === 'stale')).toHaveLength(1);
  });

  it('does nothing where the loop is off', async () => {
    await putLoopSettings(fx.ctx, fx.asAdmin, {
      enabled: false,
      mode: 'direct',
      endpoint: 'fake',
      monthlyCapCents: 500,
    });
    await addMemory(fx, 'Acme opened a US office.');
    const calls = fx.provider.calls.length;
    expect(await judgeQuality(fx.deps)).toEqual({ sampled: 0 });
    expect(fx.provider.calls.length).toBe(calls);
  });
});
