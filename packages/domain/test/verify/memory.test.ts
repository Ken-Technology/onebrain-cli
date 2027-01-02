// S-tier task 15: the verifier on an agent's save (D8, D9).
import type { Caller } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remember } from '../../src/memories/remember.ts';
import { verifyMemory } from '../../src/verify/memory.ts';
import { queueVerify } from '../../src/verify/queue.ts';
import { testCaller } from '../helpers.ts';
import {
  axisVector,
  countingDb,
  type LoopFixture,
  loopFixture,
  recordingDb,
  setEmbedding,
} from '../loop/helpers.ts';
import { addFile, addMemory, addRestrictedFolder } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let asAgent: Caller;
let axis = 10;
/** Each test takes its own axes, so no two tests' vectors meet. */
const nextAxis = () => (axis += 3);
const answer = (supported: boolean, confidence: number) => ({
  answer: { supported, confidence, reason: 'REASON-TEXT quoted in the pricing file.' },
});

beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  asAgent = testCaller({
    principalId: id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: fx.kenso,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
    scopes: ['read', 'write', 'remember'],
    pathPrefix: null,
    via: 'rest',
  });
});
afterAll(() => fx?.close());

/** An agent's save in clients/acme; the fake embedder gives its text `vector`. */
const save = async (text: string, vector: number[], as: Caller = asAgent) => {
  fx.vectors.set(text, vector);
  const { memory } = await remember(fx.ctx, as, { text, folder: 'clients/acme' });
  return memory.id;
};
/** A file whose one chunk has `vector`. */
const fileNear = async (path: string, body: string, vector: number[], as = fx.asA) => {
  await addFile(fx, path, body, as);
  const { id } = await fx.one<{ id: string }>(sql`
    select v.id from file_versions v join nodes n on n.id = v.node_id
    where n.path = ${path} and n.deleted_at is null and v.version = 1`);
  await fx.index({ kind: 'file_version', id }, vector);
};
/** A loop memory in clients/acme at `tier`, indexed with `vector`. */
const memoryNear = async (text: string, vector: number[], tier: number | null) => {
  const id = await addMemory(fx, text);
  await fx.admin.execute(sql`update memories set source_tier = ${tier} where id = ${id}`);
  await fx.index({ kind: 'memory', id }, vector);
  return id;
};
const row = (id: string) =>
  fx.one<{
    verify_state: string | null;
    verified_at: Date | null;
    verifier_confidence: number | null;
  }>(sql`select verify_state, verified_at, verifier_confidence from memories where id = ${id}`);
const verifyEvents = async (id: string) =>
  (
    await fx.admin.execute<{ detail: unknown }>(
      sql`select detail from audit_events where action = 'memory.verify' and resource_id = ${id} order by seq`,
    )
  ).map((event) => event.detail);
const run = (id: string, deps = fx.deps) =>
  verifyMemory(deps, { workspaceId: fx.kenso, memoryId: id });
const uncalibrated = () => ({
  ...fx.deps,
  env: {
    ...fx.deps.env,
    MODEL_ENDPOINTS: fx.deps.env.MODEL_ENDPOINTS.map(({ verifier: _old, ...entry }) => entry),
  },
});

describe('verifyMemory', () => {
  it('checks a save against the nearest passages its readers may read, and stores supported', async () => {
    const a = nextAxis();
    const id = await save('Quillfen Orchards pays 25 euros per sensor each month.', axisVector(a));
    expect(await row(id)).toMatchObject({ verify_state: 'waiting', verified_at: null });
    await fileNear(
      'clients/acme/pricing.md',
      '# Pricing\nQuillfen Orchards pays 25 euros per sensor each month since March.',
      axisVector(a, 0.5),
    );
    await fileNear(
      'clients/acme/travel.md',
      '# Travel\nThe team meets in Lisbon in May.',
      axisVector(a + 1),
    );
    await memoryNear('The Quillfen contract sets 25 euros a sensor.', axisVector(a, 0.3), 3);
    await memoryNear('Someone heard Quillfen might pay 30 euros.', axisVector(a, 0.2), null); // tier 4
    await addRestrictedFolder(fx, 'secret');
    await fileNear(
      'secret/plan.md',
      '# Plan\nQuillfen will pay 40 euros next year.',
      axisVector(a, 0.1),
      fx.asAdmin,
    );

    const before = fx.provider.calls.length;
    fx.provider.script([answer(true, 0.9)]);
    await run(id);

    expect(fx.provider.calls).toHaveLength(before + 1);
    const sent = JSON.stringify(fx.provider.calls.at(-1));
    expect(sent).toContain('since March');
    expect(sent).toContain('The Quillfen contract sets 25 euros a sensor.');
    expect(sent).not.toContain('Lisbon');
    expect(sent).not.toContain('30 euros');
    expect(sent).not.toContain('40 euros');
    const after = await row(id);
    expect(after.verify_state).toBe('supported');
    expect(after.verifier_confidence).toBeCloseTo(0.9, 5);
    expect(after.verified_at).not.toBeNull();
    expect(await verifyEvents(id)).toEqual([{ state: 'supported', confidence: 0.9 }]);
    const all = await fx.admin.execute<{ detail: string }>(
      sql`select detail::text as detail from audit_events`,
    );
    expect(all.map((event) => event.detail).join('\n')).not.toContain('REASON-TEXT');
  });

  it('checks the cap once for a save it checks: before it reads, and not again at the call (DEV-16060)', async () => {
    const a = nextAxis();
    const id = await save('Brindlewood pays 12 euros per seat each month.', axisVector(a));
    await fileNear(
      'clients/acme/brindlewood.md',
      '# Brindlewood\nBrindlewood pays 12 euros per seat each month.',
      axisVector(a, 0.5),
    );
    const { db, statements } = recordingDb(fx.deps.db);
    const before = fx.provider.calls.length;
    fx.provider.script([answer(true, 0.9)]);
    await run(id, { ...fx.deps, db });
    expect(fx.provider.calls).toHaveLength(before + 1);
    expect((await row(id)).verify_state).toBe('supported');
    // Each cap check reads the month's spend once.
    expect(statements.filter((s) => s.sql.includes('from model_usage_days'))).toHaveLength(1);
  });

  it('opens six transactions for an answered check, and only those that decrypt or write take a transaction id (DEV-17157)', async () => {
    const a = nextAxis();
    const id = await save('Tamsworth pays 40 euros per hive each month.', axisVector(a));
    await fileNear(
      'clients/acme/tamsworth.md',
      '# Tamsworth\nTamsworth pays 40 euros per hive each month.',
      axisVector(a, 0.5),
    );
    const { db, committed, single } = countingDb(fx.deps.db);
    fx.provider.script([answer(true, 0.9)]);
    await run(id, { ...fx.deps, db });
    expect((await row(id)).verify_state).toBe('supported');
    // The loop's state with the cap, the memory, its passages, the state again before the call,
    // the usage row, and the verdict with the drain's read. The calibration is the endpoint's
    // own (MODEL_ENDPOINTS), so nothing else is read.
    expect(committed).toHaveLength(6);
    expect(single()).toBe(0);
    // Only the two that decrypt (the memory, the passages) and the two that write take an id: so
    // only they write a commit record and wait for the WAL's flush. The two reads run read only.
    expect(committed.filter((t) => t.xid)).toHaveLength(4);
    expect(committed.filter((t) => !t.xid).every((t) => t.readOnly)).toBe(true);
    expect(committed.filter((t) => t.readOnly)).toHaveLength(2);
  });

  it('stores unsupported for a confident no, and no_evidence for an unsure answer either way', async () => {
    for (const [supported, confidence, state] of [
      [false, 0.9, 'unsupported'],
      [true, 0.5, 'no_evidence'],
      [false, 0.6, 'no_evidence'],
    ] as const) {
      const a = nextAxis();
      const id = await save(`Corrowby Farms ordered ${a} soil sensors.`, axisVector(a));
      await fileNear(
        `clients/acme/order-${a}.md`,
        `# Order\nCorrowby Farms ordered ${a} soil sensors.`,
        axisVector(a, 0.5),
      );
      fx.provider.script([answer(supported, confidence)]);
      await run(id);
      expect(await row(id)).toMatchObject({ verify_state: state });
      expect((await row(id)).verifier_confidence).toBeCloseTo(confidence, 5);
      expect(await verifyEvents(id)).toEqual([{ state, confidence }]);
    }
  });

  it('a related neighbour that says nothing about the save is no_evidence, one that contradicts it unsupported (I6)', async () => {
    // For a memory the prompt asks for confidence 0 when no quote states or contradicts the claim,
    // so a correct new fact next to a silent file is not capped as contradicted.
    for (const [neighbour, confidence, state] of [
      ['# Quillfen\nQuillfen Orchards has 6 orchards in the Fenmoor valley.', 0, 'no_evidence'],
      ['# Quillfen\nQuillfen Orchards has no weather station anywhere.', 0.9, 'unsupported'],
    ] as const) {
      const a = nextAxis();
      const id = await save(`Quillfen Orchards put up a weather station (${a}).`, axisVector(a));
      await fileNear(`clients/acme/quillfen-${a}.md`, neighbour, axisVector(a, 0.5));
      fx.provider.script([answer(false, confidence)]);
      await run(id);
      const sent = fx.provider.calls.at(-1);
      expect(sent?.messages[0]?.content).toMatch(
        new RegExp(`<quote>[^<]*${neighbour.split('\n')[1]}[^<]*</quote>`),
      );
      expect(sent?.system).toMatch(/neither state nor contradict[^.]*confidence 0/);
      expect(await row(id)).toMatchObject({ verify_state: state });
      expect(await verifyEvents(id)).toEqual([{ state, confidence }]);
    }
  });

  it('with nothing near, stores no_evidence without a call', async () => {
    const id = await save('Pellwick moved the stand-up to 9:30.', axisVector(nextAxis()));
    const before = fx.provider.calls.length;
    await run(id);
    expect(fx.provider.calls).toHaveLength(before);
    expect(await row(id)).toMatchObject({ verify_state: 'no_evidence', verifier_confidence: null });
    expect((await row(id)).verified_at).not.toBeNull();
    expect(await verifyEvents(id)).toEqual([{ state: 'no_evidence', confidence: null }]);
  });

  it('a wrong answer is no_evidence', async () => {
    const a = nextAxis();
    const id = await save('Pellwick ships the alert service on Fridays.', axisVector(a));
    await fileNear(
      `clients/acme/ship-${a}.md`,
      '# Shipping\nThe alert service ships on Fridays.',
      axisVector(a, 0.5),
    );
    fx.provider.script([{ answer: { items: [] } }]);
    await run(id);
    expect(await row(id)).toMatchObject({ verify_state: 'no_evidence', verifier_confidence: null });
  });

  it('at the cap stores capped with no call, once, and settles the row when the cap lifts', async () => {
    const a = nextAxis();
    const id = await save('Quillfen renews in April.', axisVector(a));
    await fileNear(
      `clients/acme/renewal-${a}.md`,
      '# Renewal\nQuillfen renews in April.',
      axisVector(a, 0.5),
    );
    await fx.admin.execute(
      sql`update loop_settings set monthly_cap_cents = 0 where workspace_id = ${fx.kenso}`,
    );
    try {
      const before = fx.provider.calls.length;
      await run(id);
      await run(id);
      expect(fx.provider.calls).toHaveLength(before);
      expect(await row(id)).toMatchObject({ verify_state: 'capped', verified_at: null });
      expect(await verifyEvents(id)).toEqual([{ state: 'capped', confidence: null }]);
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set monthly_cap_cents = 500 where workspace_id = ${fx.kenso}`,
      );
    }
    fx.provider.script([answer(true, 0.8)]);
    await run(id);
    expect(await row(id)).toMatchObject({ verify_state: 'supported' });
  });

  it('with the loop off, or no calibration, the row stays waiting and nothing is called', async () => {
    const a = nextAxis();
    const id = await save('Quillfen pays by bank transfer.', axisVector(a));
    await fileNear(
      `clients/acme/billing-${a}.md`,
      '# Billing\nQuillfen pays by bank transfer.',
      axisVector(a, 0.5),
    );
    const before = fx.provider.calls.length;
    await run(id, uncalibrated());
    await fx.admin.execute(
      sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`,
    );
    try {
      await run(id);
    } finally {
      await fx.admin.execute(
        sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`,
      );
    }
    expect(fx.provider.calls).toHaveLength(before);
    expect(await row(id)).toMatchObject({ verify_state: 'waiting', verified_at: null });
    expect(await verifyEvents(id)).toEqual([]);
  });

  it("leaves alone a row that is not waiting or capped: a person's save, a settled one, a forgotten one", async () => {
    const own = await save('a@test prefers calls before noon.', axisVector(nextAxis()), fx.asA);
    expect(await row(own)).toMatchObject({ verify_state: null }); // tier 1: never queued
    const settled = await save('Quillfen has 40 orchards.', axisVector(nextAxis()));
    await fx.admin.execute(
      sql`update memories set verify_state = 'supported', verified_at = now() where id = ${settled}`,
    );
    const gone = await save('Quillfen used to have 30 orchards.', axisVector(nextAxis()));
    await fx.admin.execute(
      sql`update memories set status = 'retired', valid_to = now() where id = ${gone}`,
    );
    const before = fx.provider.calls.length;
    for (const id of [own, settled, gone]) await run(id);
    expect(fx.provider.calls).toHaveLength(before);
    expect(await row(own)).toMatchObject({ verify_state: null });
    expect(await row(settled)).toMatchObject({ verify_state: 'supported' });
    expect(await row(gone)).toMatchObject({ verify_state: 'waiting' });
  });

  it('leaves alone a row with no tier yet, waiting or never checked: 223 gives it one first', async () => {
    const a = nextAxis();
    const never = await save('Corrowby pays 30 euros per sensor.', axisVector(a));
    const waiting = await save('Corrowby pays 35 euros per sensor.', axisVector(a, 0.1));
    await fx.admin.execute(
      sql`update memories set source_tier = null, verify_state = null where id = ${never}`,
    );
    await fx.admin.execute(sql`update memories set source_tier = null where id = ${waiting}`);
    await fileNear(
      `clients/acme/corrowby-${a}.md`,
      '# Corrowby\nCorrowby pays 20 euros per sensor.',
      axisVector(a, 0.5),
    );
    const before = fx.provider.calls.length;
    fx.provider.script([answer(false, 0.9), answer(false, 0.9)]);
    await run(never);
    await run(waiting);
    expect(fx.provider.calls).toHaveLength(before);
    expect(await row(never)).toMatchObject({ verify_state: null, verified_at: null });
    expect(await row(waiting)).toMatchObject({ verify_state: 'waiting', verified_at: null });
    expect([...(await verifyEvents(never)), ...(await verifyEvents(waiting))]).toEqual([]);
  });

  it('after an answer, queues no other memory that waits, shown or not (DEV-33675)', async () => {
    const other = await save('Backlog item of Pellwick.', axisVector(nextAxis()));
    await save('Another backlog item of Pellwick.', axisVector(nextAxis()));
    await fx.admin.execute(
      sql`update memories set created_at = now() - interval '1 hour' where verify_state = 'waiting'`,
    );
    await fx.admin.execute(sql`
      insert into usage_events (workspace_id, item_kind, item_id, principal_id, event)
      values (${fx.kenso}, 'memory', ${other}, ${fx.a}, 'shown')`);
    const a = nextAxis();
    const id = await save('Quillfen signs in June.', axisVector(a));
    await fileNear(
      `clients/acme/signing-${a}.md`,
      '# Signing\nQuillfen signs in June.',
      axisVector(a, 0.5),
    );
    fx.sent.length = 0;
    fx.provider.script([answer(true, 0.9)]);
    await run(id);
    expect(await row(id)).toMatchObject({ verify_state: 'supported' });
    expect(fx.sent.filter((job) => job.name === 'memory-verify')).toEqual([]);
  });

  /** A save with a file near it, checked with an embedder that counts its calls. */
  const checkCounted = async (stored: (id: string, near: number[], far: number[]) => unknown) => {
    const a = nextAxis();
    const text = `Harrowgate pays ${a} euros per gate each month.`;
    const id = await save(text, axisVector(a));
    await fileNear(`clients/acme/harrowgate-${a}.md`, `# Gates\n${text}`, axisVector(a, 0.5));
    await stored(id, axisVector(a), axisVector(a + 2));
    const { db, committed } = countingDb(fx.deps.db);
    const embedded: string[] = [];
    fx.provider.script([answer(true, 0.9)]);
    await run(id, {
      ...fx.deps,
      db,
      embedder: async () => ({
        modelId: 'fake',
        embed: async (asked) => {
          embedded.push(asked);
          return axisVector(a);
        },
      }),
    });
    // The file is near the memory's own vector alone, so the check read the passages with that one.
    expect(await row(id)).toMatchObject({ verify_state: 'supported' });
    expect(committed).toHaveLength(6);
    return { text, embedded };
  };
  const setStored = (id: string, set: SQL) =>
    fx.admin.execute(sql`
      update chunk_embeddings set ${set}
      where chunk_id in (select id from chunks where owner_kind = 'memory' and owner_id = ${id})`);

  it("reads the passages with the memory's stored vector and asks the embedder nothing (DEV-32899)", async () => {
    const { embedded } = await checkCounted((id, near) => fx.index({ kind: 'memory', id }, near));
    expect(embedded).toEqual([]);
  });

  it('takes the vector of the current model while one of an old model is there too (DEV-32899)', async () => {
    const { embedded } = await checkCounted(async (id, near, far) => {
      await fx.index({ kind: 'memory', id }, far);
      await setStored(id, sql`model_id = 'old-model'`);
      await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, near);
    });
    expect(embedded).toEqual([]);
  });

  it('embeds the text once when its vector is missing, refused (null) or of another model (DEV-32899)', async () => {
    const missing = await checkCounted(() => undefined);
    expect(missing.embedded).toEqual([missing.text]);
    const refused = await checkCounted(async (id, near) => {
      await fx.index({ kind: 'memory', id }, near);
      await setStored(id, sql`embedding = null`);
    });
    expect(refused.embedded).toEqual([refused.text]);
    const old = await checkCounted(async (id, _near, far) => {
      await fx.index({ kind: 'memory', id }, far);
      await setStored(id, sql`model_id = 'old-model'`);
    });
    expect(old.embedded).toEqual([old.text]);
  });
});

describe('queueVerify', () => {
  it('sends memory-verify keyed by the memory id, and an agent save sends it after the commit', async () => {
    fx.sent.length = 0;
    await queueVerify(fx.ctx, fx.kenso, fx.a);
    expect(fx.sent).toEqual([
      expect.objectContaining({
        name: 'memory-verify',
        data: { workspaceId: fx.kenso, memoryId: fx.a },
        options: { singletonKey: fx.a },
      }),
    ]);
    fx.sent.length = 0;
    const id = await save('Quillfen wants a call on Tuesday.', axisVector(nextAxis()));
    expect(fx.sent.filter((job) => job.name === 'memory-verify')).toEqual([
      expect.objectContaining({ data: { workspaceId: fx.kenso, memoryId: id }, committed: true }),
    ]);
    fx.sent.length = 0;
    await save('a@test owns the Quillfen account.', axisVector(nextAxis()), fx.asA);
    expect(fx.sent.filter((job) => job.name === 'memory-verify')).toEqual([]);
  });
});
