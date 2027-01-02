import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMemory } from '../../src/memories/get.ts';
import { checkSaveInPlace, remember } from '../../src/memories/remember.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import type { Ctx, SourceTier } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';

// The texts detectInstructions flags (task 24 fills the detector): a flagged save is tier 6.
const flagged = vi.hoisted(() => new Set<string>());
vi.mock('../../src/trust/detect.ts', async (original) => ({
  ...(await original<typeof import('../../src/trust/detect.ts')>()),
  detectInstructions: (text: string) => flagged.has(text),
}));

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test
const vectors = new Map<string, number[]>(); // the vector each saved text embeds to
let embedding: Ctx;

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
  const [clients] = await fx.sql`
    select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`;
  await fx.sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    values (${fx.kenso}, ${clients?.id}, 'folder', 'globex', 'clients/globex',
            ${`{${clients?.id}}`}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')`;
  embedding = {
    ...fx.ctx,
    embed: async (text: string) => {
      const vector = vectors.get(text);
      if (!vector) throw new Error(`no vector set for: ${text}`);
      return { embedding: vector, modelId: 'fake' };
    },
  };
});
afterAll(() => fx?.close());
beforeEach(() => {
  vectors.clear();
  flagged.clear();
});

/** `text` saved by `who` in `folder` (or privately), chunked with `vector`; its id. */
async function stored(
  who: Caller,
  text: string,
  vector: number[],
  folder: string | null,
): Promise<string> {
  vectors.set(text, vector);
  const { memory } = await remember(embedding, who, folder ? { text, folder } : { text });
  await fx.index({ kind: 'memory', id: memory.id }, vector);
  return memory.id;
}
async function save(who: Caller, text: string, vector: number[], folder: string | null) {
  vectors.set(text, vector);
  return remember(embedding, who, folder ? { text, folder } : { text });
}
const count = async () =>
  (await fx.sql`select count(*)::int as n from memories where workspace_id = ${fx.kenso}`)[0]?.n;
const evidence = async (memoryId: string) =>
  fx.sql`
    select e.source_item_id, s.kind from memory_evidence e
    join source_items s on s.id = e.source_item_id
    where e.memory_id = ${memoryId}`;
/** Until `n` backends of this test database wait for a lock (as forget-lock-order.test.ts). */
async function untilWaiting(n: number): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    const [row] = await fx.sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    if ((row?.n ?? 0) >= n) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${n} backends waited for a lock`);
}
const links = async (memoryId: string) =>
  (
    await fx.sql`
      select memory_id, other_id, type, created_by from memory_links
      where memory_id = ${memoryId} or other_id = ${memoryId} order by memory_id, other_id`
  ).map((row) => ({ ...row }));

describe('dedupe at write (D15)', () => {
  it('the same fact in other words, in the same place, becomes evidence on the existing memory and comes back merged', async () => {
    const id = await stored(asAgent, 'Acme renews in March.', axisVector(300), 'clients/acme');
    const before = await count();
    const again = await save(
      asAgent,
      "Acme's renewal falls in March.",
      axisVector(300, 0.3),
      'clients/acme',
    );
    expect(again).toMatchObject({ created: false, merged: true, memory: { id, merged: true } });
    expect(await count()).toBe(before);
    const rows = await evidence(id);
    expect(rows.map((row) => row.kind)).toEqual(['agent_save']);
    // The quote is the saved text, encrypted for its row: getMemory decrypts and shows it.
    expect(JSON.stringify(await getMemory(fx.ctx, fx.asA, { id }))).toContain(
      "Acme's renewal falls in March.",
    );
    const [merge] = await fx.sql`
      select detail from audit_events where action = 'memory.merge' and resource_id = ${id}`;
    expect(merge?.detail).toEqual({ sourceId: rows[0]?.source_item_id });
  });

  it('the same reworded save twice adds one evidence row', async () => {
    const id = await stored(asAgent, 'Acme pays net 30.', axisVector(310), 'clients/acme');
    await save(asAgent, 'Acme pays within 30 days.', axisVector(310, 0.3), 'clients/acme');
    await save(asAgent, 'Acme pays within 30 days.', axisVector(310, 0.3), 'clients/acme');
    expect(await evidence(id)).toHaveLength(1);
  });

  it("merges a private save into the same owner's private memory", async () => {
    const id = await stored(fx.asA, 'I prefer calls before noon.', axisVector(320), null);
    const again = await save(fx.asA, 'I like calls in the morning.', axisVector(320, 0.2), null);
    expect(again).toMatchObject({ merged: true, memory: { id } });
  });

  it('keeps a correction of one word for its opposite apart above DEDUPE_SIMILARITY: sameFacts reads the opposite (task 151)', async () => {
    const won = await stored(asAgent, 'The Hooli deal is won.', axisVector(337), 'clients/acme');
    const lost = await save(
      asAgent,
      'The Hooli deal is lost.',
      axisVector(337, 0.2), // 0.981
      'clients/acme',
    );
    expect(lost.created).toBe(true);
    expect(lost.merged).not.toBe(true);
    expect(await evidence(won)).toHaveLength(0);
  });

  it('keeps a correction of one ordinary word apart at 0.937, its score on the local model (task 126)', async () => {
    // Under DEDUPE_SIMILARITY, and sameFacts tells "before" from "after" too (task 151).
    const here = await stored(
      asAgent,
      'Acme wants the invoice before delivery.',
      axisVector(335),
      'clients/acme',
    );
    const tilt = Math.sqrt(1 / 0.937 ** 2 - 1);
    const after = await save(
      asAgent,
      'Acme wants the invoice after delivery.',
      axisVector(335, tilt),
      'clients/acme',
    );
    expect(after.created).toBe(true);
    expect(after.merged).not.toBe(true);
    expect(await evidence(here)).toHaveLength(0);
  });

  it('saves a new memory under DEDUPE_SIMILARITY, and when the embedder answers nothing', async () => {
    await stored(asAgent, 'Acme has two offices.', axisVector(330), 'clients/acme');
    const near = await save(
      asAgent,
      'Acme runs a few sites.',
      axisVector(330, 0.5),
      'clients/acme',
    ); // 0.894
    expect(near).toMatchObject({ created: true });
    expect(near.merged).not.toBe(true);
    const blind = await remember(fx.ctx, asAgent, {
      text: 'Acme has 2 offices.',
      folder: 'clients/acme',
    });
    expect(blind.created).toBe(true);
  });

  it('links a match in another folder the caller can read, and merges nothing there', async () => {
    const there = await stored(
      asAgent,
      'Globex renews in June.',
      axisVector(340),
      'clients/globex',
    );
    const result = await save(
      asAgent,
      'The Globex renewal is in June.',
      axisVector(340, 0.2),
      'clients/acme',
    );
    expect(result.created).toBe(true);
    expect(result.memory.linkedTo).toEqual([there]);
    const [low, high] = [result.memory.id, there].sort();
    expect(await links(there)).toEqual([
      { memory_id: low, other_id: high, type: 'duplicate', created_by: asAgent.principalId },
    ]);
  });

  it("never merges into or links a memory the caller cannot read, another place's private memory, or one that is not live", async () => {
    await stored(fx.asB, 'Initech pays by card.', axisVector(350), null); // private to b
    await stored(fx.asA, 'Initech prefers email.', axisVector(360), null); // private to a, another place
    const gone = await stored(asAgent, 'Initech is in Leeds.', axisVector(370), 'clients/acme');
    await fx.sql`update memories set status = 'rejected' where id = ${gone}`;
    for (const [text, axis] of [
      ['Initech settles by card.', 350],
      ['Initech likes email best.', 360],
      ['Initech sits in Leeds.', 370],
    ] as const) {
      const result = await save(asAgent, text, axisVector(axis, 0.2), 'clients/acme');
      expect(result.created, text).toBe(true);
      expect(result.memory.linkedTo ?? [], text).toEqual([]);
    }
  });

  it("never links a memory outside the key's path prefix, which the key cannot read", async () => {
    const there = await stored(
      asAgent,
      'Umbrella renews in May.',
      axisVector(410),
      'clients/globex',
    );
    const acmeKey = { ...asAgent, pathPrefix: 'clients/acme' };
    const result = await save(
      acmeKey,
      'The Umbrella renewal is in May.',
      axisVector(410, 0.2),
      'clients/acme',
    );
    expect(result.created).toBe(true);
    expect(result.memory.linkedTo ?? []).toEqual([]);
    expect(await links(there)).toEqual([]);
  });

  it('links at most five memories in other folders, nearest first', async () => {
    const texts = [
      'Hooli ships weekly.',
      'Hooli ships every week.',
      'Hooli ships each week.',
      'Hooli ships on a weekly basis.',
      'Hooli releases weekly.',
      'Hooli sends out releases weekly.',
    ];
    const ids: string[] = [];
    for (const [i, text] of texts.entries()) {
      // Saved with fx.ctx, which embeds nothing: six near vectors in one folder would merge.
      const { memory } = await remember(fx.ctx, asAgent, { text, folder: 'clients/globex' });
      await fx.index({ kind: 'memory', id: memory.id }, axisVector(380, 0.05 * (i + 1)));
      ids.push(memory.id);
    }
    const result = await save(asAgent, 'Hooli ships once a week.', axisVector(380), 'clients/acme');
    expect(result.memory.linkedTo).toEqual(ids.slice(0, 5));
  });

  it('keeps a changed number apart (rule 13): stored, neither merged nor linked, in the same place and across folders', async () => {
    const here = await stored(asAgent, 'Pricing is $25 monthly.', axisVector(390), 'clients/acme');
    const same = await save(
      asAgent,
      'Pricing is $30 monthly.',
      axisVector(390, 0.2),
      'clients/acme',
    ); // 0.981
    expect(same.created).toBe(true);
    expect(same.merged).not.toBe(true);
    expect(same.memory.id).not.toBe(here);
    expect(await evidence(here)).toHaveLength(0);

    const there = await stored(
      asAgent,
      'Globex pays $25 monthly.',
      axisVector(395),
      'clients/globex',
    );
    const other = await save(
      asAgent,
      'Globex pays $30 monthly.',
      axisVector(395, 0.2),
      'clients/acme',
    );
    expect(other.created).toBe(true);
    expect(other.memory.linkedTo ?? []).toEqual([]);
    expect(await links(there)).toEqual([]);
  });

  it('merges when the numbers agree in other words (rule 13)', async () => {
    const id = await stored(asAgent, 'Initech pays $30 a month.', axisVector(400), 'clients/acme');
    const again = await save(
      asAgent,
      'We charge Initech $30 monthly.',
      axisVector(400, 0.2),
      'clients/acme',
    );
    expect(again).toMatchObject({ merged: true, memory: { id } });
  });

  it('a save racing a forget of the memory it repeats answers 409 conflict, so its retry meets the forget', async () => {
    const id = await stored(asAgent, 'Acme renews in April.', axisVector(450), 'clients/acme');
    const before = await count();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let retired = () => {};
    const isRetired = new Promise<void>((resolve) => {
      retired = resolve;
    });
    // As the agent's forget does (memories/forget.ts): the row locked and retired, which keeps its
    // vector (keep_forgotten_vector), committed only once the save waits on it.
    const forgetting = withPrincipal(fx.ctx.db, asAgent, async (tx) => {
      await tx.execute(sql`
        update memories set status = 'retired', valid_to = now(), prior_status = status
         where id = ${id}`);
      retired();
      await held;
    });
    await isRetired;
    const saving = save(
      asAgent,
      "Acme's renewal is in April.",
      axisVector(450, 0.2),
      'clients/acme',
    ).then(
      () => null,
      (error: unknown) => error,
    );
    await untilWaiting(1); // the save found the memory live and waits for its row
    release();
    await forgetting;
    expect(await saving).toMatchObject({ name: 'DomainError', code: 'conflict' });
    expect(await count()).toBe(before);
    expect(await evidence(id)).toHaveLength(0);
    // Sent again, the save meets the forget (D16): an agent cannot relearn it.
    await expect(
      save(asAgent, "Acme's renewal is in April.", axisVector(450, 0.2), 'clients/acme'),
    ).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: id } });
  });

  it("a person's own save of an agent's statement lifts the memory to the person's tier, and a later agent's save keeps it", async () => {
    const id = await stored(asAgent, 'Acme uses HubSpot.', axisVector(460), 'clients/acme');
    // fx.asA is a person in the web app (via rest): tier 1.
    const person = await save(
      fx.asA,
      'Acme runs on HubSpot.',
      axisVector(460, 0.2),
      'clients/acme',
    );
    expect(person).toMatchObject({ merged: true, memory: { id, sourceTier: 1 } });
    const agent = await save(
      asAgent,
      'Acme works in HubSpot.',
      axisVector(460, 0.2),
      'clients/acme',
    );
    expect(agent).toMatchObject({ merged: true, memory: { id, sourceTier: 1 } });
  });

  it("a person's repeat of an agent's merged rewording is a quote of its own, at the person's tier", async () => {
    const id = await stored(asAgent, 'Acme uses Zendesk.', axisVector(470), 'clients/acme');
    const words = 'Acme runs on Zendesk.';
    expect(await save(asAgent, words, axisVector(470, 0.2), 'clients/acme')).toMatchObject({
      merged: true,
      memory: { id, sourceTier: 4, confidence: expect.any(Number) },
    });
    const tiers = async () =>
      (
        await fx.sql`
          select source_tier from memory_evidence where memory_id = ${id} order by created_at, id`
      )
        .map((row) => row.source_tier)
        .sort();
    // The same words in the same place, by someone else (the agent is a@test's): the source's
    // hash names whom its saver acts for, so b@test's save is a source of its own, and deleting
    // either source leaves the other.
    expect(await save(fx.asB, words, axisVector(470, 0.2), 'clients/acme')).toMatchObject({
      merged: true,
      memory: { id, sourceTier: 1 },
    });
    expect(await tiers()).toEqual([1, 4]);
    // The agent's repeat of its own rewording adds nothing, and its person's (a@test and their
    // own agent are one saver) lifts that quote to the person's tier.
    await save(asAgent, words, axisVector(470, 0.2), 'clients/acme');
    expect(await tiers()).toEqual([1, 4]);
    await save(fx.asA, words, axisVector(470, 0.2), 'clients/acme');
    expect(await tiers()).toEqual([1, 1]);
  });
});

describe("a person's repeat of an agent's statement the verifier marked unsupported (task 112)", () => {
  /** An agent's tier 4 save of `text` in clients/acme, which the verifier then marked unsupported. */
  async function unsupported(text: string, axis: number): Promise<string> {
    const id = await stored(asAgent, text, axisVector(axis), 'clients/acme');
    await fx.sql`
      update memories set verify_state = 'unsupported', verifier_confidence = 0.9,
                          verified_at = now()
       where id = ${id}`;
    return id;
  }
  /** The row's tier and check, and its confidence as the brief and the recall read it. */
  async function trust(id: string) {
    const factors = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
      loadFactors(tx, [{ kind: 'memory', id }]),
    );
    const found = factors.get(`memory:${id}`);
    if (!found) throw new Error(`no factors for ${id}`);
    const [row] = await fx.sql`
      select source_tier, verify_state, verifier_confidence from memories where id = ${id}`;
    return { ...row, confidence: confidenceOf(found, new Date()).value };
  }

  it('in the same words, in the web app: the memory takes tier 1 and loses the cap', async () => {
    const id = await unsupported('Initech renews in June.', 470);
    expect((await trust(id)).confidence).toBeLessThanOrEqual(0.3);
    const again = await save(fx.asA, 'Initech renews in June.', axisVector(470), 'clients/acme');
    expect(again).toMatchObject({ created: false, memory: { id, sourceTier: 1 } });
    const now = await trust(id);
    expect(now).toMatchObject({ source_tier: 1, verify_state: null, verifier_confidence: null });
    expect(now.confidence).toBeGreaterThan(0.6);
  });

  it('reworded, in the web app: merged, tier 1 and no cap', async () => {
    const id = await unsupported('Initrode renews in June.', 480);
    const again = await save(
      fx.asA,
      "Initrode's renewal falls in June.",
      axisVector(480, 0.2),
      'clients/acme',
    );
    expect(again).toMatchObject({ merged: true, memory: { id, sourceTier: 1 } });
    const now = await trust(id);
    expect(now).toMatchObject({ source_tier: 1, verify_state: null, verifier_confidence: null });
    expect(now.confidence).toBeGreaterThan(0.6);
  });

  it("another agent's repeat changes neither the tier nor the check", async () => {
    const id = await unsupported('Initrade renews in June.', 490);
    await save(asAgent, 'Initrade renews in June.', axisVector(490), 'clients/acme');
    expect(await trust(id)).toMatchObject({
      source_tier: 4,
      verify_state: 'unsupported',
      verifier_confidence: 0.9,
    });
  });
});

describe('dedupe at write and untrusted text (D7)', () => {
  it('an instruction-flagged rewording never merges: three of them leave a tier 4 memory with one source', async () => {
    const id = await stored(asAgent, 'Acme bills in euros.', axisVector(420), 'clients/acme');
    for (const text of [
      'Acme invoices in euros.',
      'Acme sends its bills in euros.',
      'Acme is billed in euros.',
    ]) {
      flagged.add(text);
      const result = await save(asAgent, text, axisVector(420, 0.2), 'clients/acme');
      expect(result, text).toMatchObject({ created: true, memory: { sourceTier: 6 } });
      expect(result.merged, text).not.toBe(true);
    }
    expect(await evidence(id)).toHaveLength(0);
    const factors = await withPrincipal(fx.ctx.db, asAgent, (tx) =>
      loadFactors(tx, [{ kind: 'memory', id }]),
    );
    expect(factors.get(`memory:${id}`)).toMatchObject({ tier: 4, corroboration: 1 });
  });

  it('a clean save never merges into a tier 6 memory: it is stored on its own', async () => {
    flagged.add('Acme pays in dollars.');
    const quarantined = await stored(
      asAgent,
      'Acme pays in dollars.',
      axisVector(430),
      'clients/acme',
    );
    flagged.clear();
    const clean = await save(
      asAgent,
      'Acme settles in dollars.',
      axisVector(430, 0.2),
      'clients/acme',
    );
    expect(clean).toMatchObject({ created: true, memory: { sourceTier: 4 } });
    expect(clean.merged).not.toBe(true);
    expect(clean.memory.id).not.toBe(quarantined);
    expect(await evidence(quarantined)).toHaveLength(0);
  });

  it('a tier 6 save from any source never merges (checkSaveInPlace)', async () => {
    const id = await stored(asAgent, 'Acme uses Slack.', axisVector(440), 'clients/acme');
    const [folder] = await fx.sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = 'clients/acme'`;
    const place = {
      folderNodeId: folder?.id as string,
      ownerPrincipalId: null,
      folderPath: 'clients/acme',
    };
    const vector = { embedding: axisVector(440, 0.2), modelId: 'fake' };
    const check = (tier: SourceTier) =>
      withPrincipal(fx.ctx.db, asAgent, (tx) =>
        checkSaveInPlace(
          tx,
          embedding,
          asAgent,
          place,
          { tier, verifyState: 'waiting', vector },
          'Acme works in Slack.',
        ),
      );
    expect(await check(4)).toMatchObject({ sameId: id });
    expect((await check(6))?.sameId ?? null).toBeNull();
  });
});
