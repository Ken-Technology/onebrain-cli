import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DomainError, pgErrorCode } from '../../src/errors.ts';
import { isForgotten } from '../../src/loop/forgotten.ts';
import { vectorNeeded } from '../../src/memories/embed-save.ts';
import { forget } from '../../src/memories/forget.ts';
import {
  FORGOTTEN_CHECK_ON,
  FORGOTTEN_VECTOR_ONLY,
  restates,
} from '../../src/memories/forgotten-check.ts';
import { remember } from '../../src/memories/remember.ts';
import type { Ctx } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from '../loop/helpers.ts';

let fx: LoopFixture;
let asAgent: Caller; // an agent of a@test
const vectors = new Map<string, number[]>(); // the vector each saved text embeds to
let embedding: Ctx; // fx.ctx whose embedder answers from `vectors`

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
  // A second open folder.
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
beforeEach(() => vectors.clear());

/** `text` saved in clients/acme by `who` and chunked with `vector`, archived if asked, then forgotten by `who`. */
async function forgottenBy(
  who: Caller,
  text: string,
  vector: number[],
  options: { archived?: boolean } = {},
): Promise<string> {
  vectors.set(text, vector);
  const { memory } = await remember(embedding, who, { text, folder: 'clients/acme' });
  await fx.index({ kind: 'memory', id: memory.id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id: memory.id }, vector);
  if (options.archived) {
    await fx.sql`update memories set status = 'archived', archived_at = now() where id = ${memory.id}`;
  }
  await forget(fx.ctx, who, { id: memory.id, reason: 'Not true any more' });
  await fx.index({ kind: 'memory', id: memory.id }); // the forget's chunk job
  return memory.id;
}

/** What remember answers `who` for `text` embedded as `vector`: the error's code, or 'saved'. */
async function save(
  who: Caller,
  text: string,
  vector: number[],
  folder: string | null = 'clients/acme',
): Promise<{ outcome: string; forgottenId?: unknown; id?: string }> {
  vectors.set(text, vector);
  try {
    const { memory } = await remember(embedding, who, folder ? { text, folder } : { text });
    return { outcome: 'saved', id: memory.id };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { outcome: error.code, forgottenId: error.extra.forgottenId };
  }
}

const memoryCount = async () =>
  (await fx.sql`select count(*)::int as n from memories where workspace_id = ${fx.kenso}`)[0]?.n;
const kept = async (memoryId: string) =>
  (await fx.sql`select 1 from forgotten_memories where memory_id = ${memoryId}`).length;

describe('remember checks forgotten vectors in the same place (D16)', () => {
  it('the check is on, so remember embeds each save', () => {
    expect(FORGOTTEN_CHECK_ON).toBe(true);
    expect(vectorNeeded()).toBe(true);
  });

  it("refuses an agent's save of what an agent forgot, in other words, with 409 forgotten and the forgotten id; nothing is saved", async () => {
    const id = await forgottenBy(asAgent, 'Initech pays by card.', axisVector(100));
    const before = await memoryCount();
    expect(await save(asAgent, 'Initech settles its bills by card.', axisVector(100, 0.3))).toEqual(
      { outcome: 'forgotten', forgottenId: id },
    );
    expect(await memoryCount()).toBe(before);
  });

  it("refuses an agent's save of what a person forgot, and a person's through MCP, the CLI, the Mac app or another token (tier 4)", async () => {
    const id = await forgottenBy(fx.asA, 'Initech has two offices.', axisVector(110));
    expect(
      (await save(asAgent, 'Initech runs two offices.', axisVector(110, 0.3))).forgottenId,
    ).toBe(id);
    const viaMcp: Caller = { ...fx.asA, via: 'mcp' };
    expect((await save(viaMcp, 'Initech keeps two offices.', axisVector(110, 0.2))).outcome).toBe(
      'forgotten',
    );
    const viaCli: Caller = { ...fx.asA, via: 'cli' };
    expect((await save(viaCli, 'Initech holds two offices.', axisVector(110, 0.25))).outcome).toBe(
      'forgotten',
    );
    // The Mac app signs in with the CLI's client; 'api' is a person's token that is not the web app's.
    const viaDesktop: Caller = { ...fx.asA, via: 'desktop' };
    expect(
      (await save(viaDesktop, 'Initech uses two offices.', axisVector(110, 0.15))).outcome,
    ).toBe('forgotten');
    const viaApi: Caller = { ...fx.asA, via: 'api' };
    expect((await save(viaApi, 'Initech keeps two sites.', axisVector(110, 0.1))).outcome).toBe(
      'forgotten',
    );
  });

  it('refuses the relearn of what was forgotten while archived (I16)', async () => {
    const id = await forgottenBy(asAgent, 'Initech hosts its mail on Google.', axisVector(115), {
      archived: true,
    });
    expect(await kept(id)).toBe(1);
    expect(await save(asAgent, 'Initech runs its mail on Google.', axisVector(115, 0.3))).toEqual({
      outcome: 'forgotten',
      forgottenId: id,
    });
  });

  it('saves a statement under FORGET_SIMILARITY, in another folder, privately, or other words with no vector', async () => {
    await forgottenBy(asAgent, 'Initech ships on Fridays.', axisVector(120));
    expect(
      (await save(asAgent, 'Initech ships late in the week.', axisVector(120, 1))).outcome,
    ).toBe('saved'); // 0.707
    expect(
      (await save(asAgent, 'Initech ships every Friday.', axisVector(120, 0.3), 'clients/globex'))
        .outcome,
    ).toBe('saved');
    expect(
      (await save(asAgent, 'Initech ships each Friday.', axisVector(120, 0.2), null)).outcome,
    ).toBe('saved');
    const blind = await remember(fx.ctx, asAgent, {
      text: 'Initech always ships on a Friday.',
      folder: 'clients/acme',
    }); // fx.ctx embeds nothing
    expect(blind.created).toBe(true);
  });

  it("a person's own save lifts the block: the vector is gone, and an agent may save the statement after", async () => {
    const id = await forgottenBy(asAgent, 'Initech renews in April.', axisVector(130));
    expect((await save(fx.asA, 'Initech renews each April.', axisVector(130, 0.3))).outcome).toBe(
      'saved',
    );
    expect(await kept(id)).toBe(0);
    expect(
      (await save(asAgent, 'Initech renews every April.', axisVector(130, 0.2))).outcome,
    ).not.toBe('forgotten');
  });

  it('a block counts only while the forgotten text is not live again in its place', async () => {
    const text = 'Initech uses Jira.';
    const id = await forgottenBy(fx.asA, text, axisVector(140));
    await fx.sql`
      update memories set status = 'unreviewed', valid_to = null where id = ${id}`; // as a restore does
    expect(
      (await save(asAgent, 'Initech tracks work in Jira.', axisVector(140, 0.3))).outcome,
    ).not.toBe('forgotten');
  });

  it('the loop drops a candidate close to what an agent forgot', async () => {
    await forgottenBy(asAgent, 'Initech prefers calls on Mondays.', axisVector(150));
    const dropped = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(
        tx,
        fx.deps,
        fx.kenso,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        { vector: axisVector(150, 0.3), modelId: 'fake' },
        'Initech would rather take calls on Mondays.',
      ),
    );
    expect(dropped).toBe(true);
  });
});

/** A vector at cosine similarity `cos` to axisVector(axis): the local model's numbers. */
const at = (axis: number, cos: number) => axisVector(axis, Math.sqrt(1 / cos ** 2 - 1));

describe('a forget matches by fact, not by vector alone (task 82, C1)', () => {
  it('refuses a rewording under 0.92 (0.788 on the local model) and names the forgotten memory', async () => {
    const id = await forgottenBy(asAgent, 'Acme pays net 90.', axisVector(170));
    expect(await save(asAgent, "Acme's payment terms are 90 days.", at(170, 0.788))).toEqual({
      outcome: 'forgotten',
      forgottenId: id,
    });
    expect(
      (await save(asAgent, 'Acme settles its invoices on net 90 terms.', at(170, 0.8))).outcome,
    ).toBe('forgotten');
  });

  it('saves a correction however close: a number, a name, a frequency, a month, a "not"', async () => {
    const corrections: [string, string, number][] = [
      ['Hooli pays net 90.', 'Hooli pays net 30.', 0.839],
      ['Bob Smith owns the Hooli account.', 'Dana Lee owns the Hooli account.', 0.818],
      ['Hooli rotates its API keys monthly.', 'Hooli rotates its API keys weekly.', 0.923],
      ['Hooli renews in April.', 'Hooli renews in May.', 0.851],
      ['Hooli pays by card.', 'Hooli does not pay by card.', 0.906],
    ];
    for (const [i, [forgotten, correction, cos]] of corrections.entries()) {
      await forgottenBy(asAgent, forgotten, axisVector(180 + i));
      expect((await save(asAgent, correction, at(180 + i, cos))).outcome, correction).toBe('saved');
    }
  });

  it('reads the five nearest forgotten statements: a correction nearer than the one it restates does not hide it', async () => {
    const restated = await forgottenBy(asAgent, 'Wayne pays net 60.', axisVector(190));
    await forgottenBy(asAgent, 'Wayne pays net 45.', at(190, 0.97));
    expect(await save(asAgent, 'Wayne has net 60 payment terms.', at(190, 0.9))).toEqual({
      outcome: 'forgotten',
      forgottenId: restated,
    });
  });

  it("a person's save lifts only the forgets it restates, not a correction it is near", async () => {
    const restated = await forgottenBy(asAgent, 'Stark renews in June.', axisVector(195));
    const other = await forgottenBy(asAgent, 'Stark renews in July.', at(195, 0.95));
    expect((await save(fx.asA, "Stark's renewal is in June.", at(195, 0.8))).outcome).toBe('saved');
    expect(await kept(restated)).toBe(0);
    expect(await kept(other)).toBe(1);
  });

  it('the loop drops a rewording of the forgotten fact and keeps a correction of it', async () => {
    await forgottenBy(asAgent, 'Tyrell pays net 90.', axisVector(200));
    const ask = (text: string, cos: number) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        isForgotten(
          tx,
          fx.deps,
          fx.kenso,
          { folderNodeId: fx.folderId, ownerPrincipalId: null },
          { vector: at(200, cos), modelId: 'fake' },
          text,
        ),
      );
    expect(await ask("Tyrell's payment terms are 90 days.", 0.788)).toBe(true);
    expect(await ask('Tyrell pays net 30.', 0.839)).toBe(false);
    expect(await ask('Tyrell pays net 30.', 0.95)).toBe(false);
    expect(await ask('Tyrell pays its invoices net 90.', 0.7)).toBe(false); // under the floor
  });
});

describe('a forget never blocks a correction of one word (task 151)', () => {
  it("saves an agent's correction of a forgotten statement by its opposite word, however close", async () => {
    await forgottenBy(asAgent, 'The Initech deal is won.', axisVector(270));
    const lost = await save(asAgent, 'The Initech deal is lost.', at(270, 0.825));
    expect(lost.outcome).toBe('saved');
    await forgottenBy(asAgent, 'Acme wants the invoice before delivery.', axisVector(272));
    // 0.937: the closest a correction of one word comes on the local model.
    const after = await save(asAgent, 'Acme wants the invoice after delivery.', at(272, 0.937));
    expect(after.outcome).toBe('saved');
  });

  it('still refuses a rewording that holds a word of the list (same-44 and same-37 of the set)', async () => {
    const upgrades = await forgottenBy(asAgent, 'Upgrades need admin approval.', axisVector(274));
    expect(await save(asAgent, 'Upgrading needs admin approval.', at(274, 0.906))).toEqual({
      outcome: 'forgotten',
      forgottenId: upgrades,
    });
    const never = await forgottenBy(asAgent, 'Never deploy on Fridays.', axisVector(276));
    expect(await save(asAgent, 'Deploys on Fridays are not allowed.', at(276, 0.799))).toEqual({
      outcome: 'forgotten',
      forgottenId: never,
    });
  });

  it('with a text unknown, the vector alone blocks only from 0.95, above every correction', () => {
    expect(FORGOTTEN_VECTOR_ONLY).toBe(0.95);
    const gone = { memoryId: 'm', sameKey: false, text: null };
    expect(restates('Acme wants the invoice after delivery.', { ...gone, similarity: 0.937 })).toBe(
      false,
    );
    expect(restates('Acme wants the invoice before delivery.', { ...gone, similarity: 0.95 })).toBe(
      true,
    );
    expect(restates(null, { ...gone, similarity: 0.937, text: 'The deal is won.' })).toBe(false);
  });
});

describe('a forget matches another form of its subject (task 115)', () => {
  it('blocks a rewording whose first word is another form of the forgotten one', () => {
    const forgotten = { memoryId: 'm', similarity: 0.9, sameKey: false };
    expect(
      restates('Deployments happen on Fridays.', {
        ...forgotten,
        text: 'Deploys happen on Fridays.',
      }),
    ).toBe(true);
    expect(
      restates('Lee owns the Acme account.', { ...forgotten, text: 'Dana owns the Acme account.' }),
    ).toBe(false);
  });
});

describe('a forget holds with no vector (task 82, I5)', () => {
  it('with no vector for the save, the same words are refused by their dedupe key; other words go through', async () => {
    const id = await forgottenBy(asAgent, 'Globex pays by wire transfer.', axisVector(210));
    for (const text of ['Globex pays by wire transfer.', 'globex  PAYS by wire transfer.']) {
      // fx.ctx embeds nothing: the embedder answered 409, 503 or timed out.
      await expect(
        remember(fx.ctx, asAgent, { text, folder: 'clients/acme' }),
        text,
      ).rejects.toMatchObject({ code: 'forgotten', extra: { forgottenId: id } });
    }
    const other = await remember(fx.ctx, asAgent, {
      text: 'Globex pays its bills by wire.',
      folder: 'clients/acme',
    });
    expect(other.created).toBe(true);
  });

  it('a forget made before the chunk job ran keeps the dedupe key alone, and it still blocks, with or without a vector', async () => {
    const text = 'Globex hosts its mail on Google.';
    vectors.set(text, axisVector(220));
    const { memory } = await remember(embedding, asAgent, { text, folder: 'clients/acme' });
    await forget(fx.ctx, asAgent, { id: memory.id, reason: 'Not true any more' });
    const rows = await fx.sql`
      select model_id, embedding is null as keyless, dedupe_key is not null as keyed
        from forgotten_memories where memory_id = ${memory.id}`;
    expect(rows.map((row) => ({ ...row }))).toEqual([{ model_id: '', keyless: true, keyed: true }]);
    expect(await save(asAgent, text, axisVector(220))).toEqual({
      outcome: 'forgotten',
      forgottenId: memory.id,
    });
    await expect(remember(fx.ctx, asAgent, { text, folder: 'clients/acme' })).rejects.toMatchObject(
      { code: 'forgotten' },
    );
    const loopSees = await withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(
        tx,
        fx.deps,
        fx.kenso,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        { vector: axisVector(221), modelId: 'fake' },
        text,
      ),
    );
    expect(loopSees).toBe(true);
    // A person's own save of the same words lifts it.
    expect((await save(fx.asA, text, axisVector(220))).outcome).toBe('saved');
    expect(await kept(memory.id)).toBe(0);
  });
});

describe('a forget whose text is gone holds by its vector alone (task 111)', () => {
  it('blocks a statement at 0.958 and not one at 0.937, in remember and in the loop, whatever dedupe reads', async () => {
    // Its memory's row is gone (a deleted source deletes it): no text to compare facts with.
    const forgottenId = randomUUID();
    await fx.sql`
      insert into forgotten_memories (workspace_id, memory_id, model_id, embedding, folder_node_id, dedupe_key)
      values (${fx.kenso}, ${forgottenId}, 'fake', ${`[${axisVector(240).join(',')}]`}::halfvec(1024),
              ${fx.folderId}, ${randomUUID()})`;
    const near = axisVector(240, 0.3); // cosine 0.958
    const far = at(240, 0.937); // the closest a correction comes, on the local model (task 151)
    const loopSees = (vector: number[], text: string) =>
      withLoop(fx.deps.db, fx.kenso, (tx) =>
        isForgotten(
          tx,
          fx.deps,
          fx.kenso,
          { folderNodeId: fx.folderId, ownerPrincipalId: null },
          { vector, modelId: 'fake' },
          text,
        ),
      );

    expect(await loopSees(near, 'Globex runs its payroll from Lisbon.')).toBe(true);
    expect(await loopSees(far, 'Globex runs its payroll from Porto.')).toBe(false);
    expect(await save(asAgent, 'Globex runs its payroll from Lisbon.', near)).toEqual({
      outcome: 'forgotten',
      forgottenId,
    });
    expect((await save(asAgent, 'Globex runs its payroll from Porto.', far)).outcome).toBe('saved');
  });
});

describe("a forget whose memory's row is gone compares the text it kept (task 181)", () => {
  const loopSees = (text: string, vector: number[]) =>
    withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(
        tx,
        fx.deps,
        fx.kenso,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        { vector, modelId: 'fake' },
        text,
      ),
    );

  it('refuses a rewording under FORGOTTEN_VECTOR_ONLY and saves a correction over it, as the loop does; a person lifts it', async () => {
    const id = await forgottenBy(asAgent, 'Acme pays $30 monthly.', axisVector(280));
    await fx.sql`delete from memories where id = ${id}`; // as a deleted source takes it
    expect(await kept(id)).toBe(1);
    const rewording = 'Acme is billed 30 dollars every month.';
    const correction = 'Acme pays $25 monthly.';
    expect(await loopSees(rewording, at(280, 0.85))).toBe(true);
    expect(await loopSees(correction, at(280, 0.96))).toBe(false);
    expect(await save(asAgent, rewording, at(280, 0.85))).toEqual({
      outcome: 'forgotten',
      forgottenId: id,
    });
    expect((await save(asAgent, correction, at(280, 0.96))).outcome).toBe('saved');
    // A person's own save of the rewording lifts the forget, by the same kept text.
    expect((await save(fx.asA, rewording, at(280, 0.85))).outcome).toBe('saved');
    expect(await kept(id)).toBe(0);
  });

  it("a forget whose memory's row is still there compares that row's text, as before", async () => {
    const id = await forgottenBy(asAgent, 'Wonka pays $30 monthly.', axisVector(282));
    expect(await save(asAgent, 'Wonka is billed 30 dollars every month.', at(282, 0.85))).toEqual({
      outcome: 'forgotten',
      forgottenId: id,
    });
    expect((await save(asAgent, 'Wonka pays $25 monthly.', at(282, 0.96))).outcome).toBe('saved');
  });
});

describe('an archived copy never cancels a later forget (task 140)', () => {
  const loopSees = (text: string, vector: number[]) =>
    withLoop(fx.deps.db, fx.kenso, (tx) =>
      isForgotten(
        tx,
        fx.deps,
        fx.kenso,
        { folderNodeId: fx.folderId, ownerPrincipalId: null },
        { vector, modelId: 'fake' },
        text,
      ),
    );

  it("refuses an agent's save of a text it forgot after an archived copy took the key, in remember and in the loop", async () => {
    const text = 'Umbrella invoices on the first of the month.';
    const first = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
    await fx.sql`
      update memories set status = 'archived', archived_at = now() where id = ${first.memory.id}`;
    const again = await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' });
    expect(again.created).toBe(true); // the archived row gave its key up
    await forget(fx.ctx, asAgent, { id: again.memory.id, reason: 'Not true any more' });
    await expect(remember(fx.ctx, asAgent, { text, folder: 'clients/acme' })).rejects.toMatchObject(
      { code: 'forgotten', extra: { forgottenId: again.memory.id } },
    );
    expect(await loopSees(text, axisVector(250))).toBe(true);
  });

  it('a forget a person took back with a restore stays lifted once the dream archives the restored memory', async () => {
    const text = 'Umbrella pays by direct debit.';
    const { memory } = await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' });
    await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'Not sure' });
    await fx.sql`
      update memories set status = 'unreviewed', valid_to = null where id = ${memory.id}`; // as a restore does
    await fx.sql`
      update memories set status = 'archived', archived_at = now() where id = ${memory.id}`;
    expect(await loopSees(text, axisVector(260))).toBe(false);
    expect((await remember(fx.ctx, asAgent, { text, folder: 'clients/acme' })).created).toBe(true);
  });
});

describe('a check reads live memories only for the forgets that match (DEV-22262)', () => {
  // The scans of memories this transaction has started, of any kind, and the rows they read, down
  // an index or none: each lookup of a check is one scan of a row or none. The form before
  // 363-forgotten-match-live-check.sql joined every forget of the place to the workspace's live
  // memories on every call, which made a move into a big folder slow for each memory.
  const reads = async (tx: Tx) => {
    const [row] = await tx.execute<{ scans: number; rows: number }>(sql`
      select (coalesce(t.seq_scan, 0) + coalesce(t.idx_scan, 0))::int as scans,
             (coalesce(t.seq_tup_read, 0) + coalesce((
                select sum(pg_stat_get_xact_tuples_returned(i.indexrelid)) from pg_index i
                 where i.indrelid = t.relid
              ), 0))::int as rows
        from pg_stat_xact_user_tables t where t.relid = 'memories'::regclass`);
    return { scans: row?.scans ?? 0, rows: row?.rows ?? 0 };
  };

  it('reads none in a folder of 300 forgets that all miss, and two lookups at most for each one that matches', async () => {
    const [clients] = await fx.sql`
      select id from nodes where workspace_id = ${fx.kenso} and path = 'clients'`;
    const [folder] = await fx.sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         visibility, access, write_policy)
      values (${fx.kenso}, ${clients?.id}, 'folder', 'hooli', 'clients/hooli',
              ${`{${clients?.id}}`}::uuid[], ${fx.adminId}, 'workspace', 'open', 'inherit')
      returning id`;
    const hooli = folder?.id as string;
    const far = `[${axisVector(500).join(',')}]`;
    await fx.sql`
      insert into forgotten_memories
        (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key)
      select ${fx.kenso}, gen_random_uuid(), 'fake', ${far}::halfvec(1024), ${hooli}, null, 'far-' || g
        from generate_series(1, 300) g`;
    const check = (key: string) =>
      withPrincipal(fx.ctx.db, fx.asA, async (tx) => {
        const before = await reads(tx);
        const rows = await tx.execute(sql`
          select * from forgotten_match(${hooli}::uuid, null::uuid, ${key}, 'fake',
            ${`[${axisVector(160).join(',')}]`}, 0.75::float8, 5)`);
        const after = await reads(tx);
        return {
          rows: rows.map((row) => ({ ...row })),
          scans: after.scans - before.scans,
          read: after.rows - before.rows,
        };
      });
    expect(await check('no-such-key')).toEqual({ rows: [], scans: 0, read: 0 });

    // One forget near the vector whose text is live again, and one that holds the key checked.
    const [near, keyed] = [randomUUID(), randomUUID()];
    await fx.sql`
      insert into forgotten_memories
        (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key)
      values (${fx.kenso}, ${near}, 'fake', ${`[${axisVector(160, 0.1).join(',')}]`}::halfvec(1024),
              ${hooli}, null, 'said-again'),
             (${fx.kenso}, ${keyed}, 'fake', ${far}::halfvec(1024), ${hooli}, null, 'the-key')`;
    await fx.sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      values (${fx.kenso}, ${hooli}, decode('00', 'hex'), 'unreviewed', ${fx.a}, 'said-again')`;
    // Enough other live memories that a check reading them all, not looking two up, would show.
    await fx.sql`
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id, dedupe_key)
      select ${fx.kenso}, ${hooli}, decode('00', 'hex'), 'unreviewed', ${fx.a}, 'live-' || g
        from generate_series(1, 500) g`;
    await fx.sql`analyze memories`;
    const { rows, scans, read } = await check('the-key');
    expect(rows).toEqual([{ memory_id: keyed, similarity: null, same_key: true }]);
    expect(scans).toBeGreaterThan(0);
    expect(scans).toBeLessThanOrEqual(4);
    expect(read).toBeLessThanOrEqual(4);
  });
});

describe('who may call the three functions', () => {
  const match = (folder: string | null, owner: string | null) =>
    sql`select * from forgotten_match(${folder}::uuid, ${owner}::uuid, 'key', 'fake',
      ${`[${axisVector(160).join(',')}]`}, 0.75::float8, 5)`;
  const lift = (folder: string | null, owner: string | null) =>
    sql`select lift_forgotten(${folder}::uuid, ${owner}::uuid, array[]::uuid[])`;
  const keptTexts = (folder: string | null, owner: string | null) =>
    sql`select * from forgotten_kept_texts(${folder}::uuid, ${owner}::uuid, array[]::uuid[])`;
  const codeOf = async (who: Caller, statement: ReturnType<typeof sql>) => {
    try {
      await withPrincipal(fx.ctx.db, who, (tx) => tx.execute(statement));
      return 'ok';
    } catch (error) {
      return pgErrorCode(error) ?? String(error);
    }
  };

  it("a person may check and lift in a place they write; nobody may check or lift someone else's private place", async () => {
    expect(await codeOf(fx.asA, match(fx.folderId, null))).toBe('ok');
    expect(await codeOf(fx.asA, lift(fx.folderId, null))).toBe('ok');
    expect(await codeOf(fx.asA, match(null, fx.b))).toBe('OB403');
    expect(await codeOf(fx.asA, lift(null, fx.b))).toBe('OB403');
  });

  it('an agent may check but never lift', async () => {
    expect(await codeOf(asAgent, match(fx.folderId, null))).toBe('ok');
    expect(await codeOf(asAgent, lift(fx.folderId, null))).toBe('OB403');
  });

  it("the kept texts are read where the caller may check, never in someone else's private place", async () => {
    expect(await codeOf(asAgent, keptTexts(fx.folderId, null))).toBe('ok');
    expect(await codeOf(fx.asA, keptTexts(null, fx.a))).toBe('ok');
    expect(await codeOf(fx.asA, keptTexts(null, fx.b))).toBe('OB403');
  });

  it("only task 82's signatures exist: the file drops the ones before it from a database that has them, and runs again", async () => {
    // A database the deploys before task 119 left: the 5-argument forms that task 82 kept.
    await fx.sql.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner');
      await tx.unsafe(`
        create or replace function forgotten_match(
          p_folder uuid, p_owner uuid, p_model text, p_vector text, p_min double precision
        ) returns uuid language sql as 'select null::uuid';
        create or replace function lift_forgotten(
          p_folder uuid, p_owner uuid, p_model text, p_vector text, p_min double precision
        ) returns integer language sql as 'select 0'`);
      // The migrate step runs every file on every change to sql/: twice must leave the same.
      const file = readFileSync(
        new URL('../../../db/sql/220-stier-forget-sticks.sql', import.meta.url),
        'utf8',
      );
      await tx.unsafe(file);
      await tx.unsafe(file);
    });
    const rows = await fx.sql`
      select p.oid::regprocedure::text as signature from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('forgotten_match', 'lift_forgotten')
       order by 1`;
    expect(rows.map((row) => row.signature)).toEqual([
      'forgotten_match(uuid,uuid,text,text,text,double precision,integer)',
      'lift_forgotten(uuid,uuid,uuid[])',
    ]);
  });

  it('only the API role may execute them', async () => {
    const rows = await fx.sql`
      select p.proname,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('public', p.oid, 'execute') as anyone
      from pg_proc p
      where p.pronamespace = 'public'::regnamespace
        and p.proname in ('forgotten_kept_texts', 'forgotten_match', 'lift_forgotten')
      order by p.proname, p.oid::regprocedure::text`;
    const only = { app: true, worker: false, loop: false, anyone: false };
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { proname: 'forgotten_kept_texts', ...only },
      { proname: 'forgotten_match', ...only },
      { proname: 'lift_forgotten', ...only },
    ]);
  });
});
