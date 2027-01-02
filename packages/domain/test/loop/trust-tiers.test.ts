// S-tier task 23: a second source lifts a memory's tier, and old rows get a tier (D6, D33).
import { readFileSync } from 'node:fs';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runExtraction } from '../../src/loop/extract.ts';
import { mergeExtraction } from '../../src/loop/merge.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { queueExtractions } from '../../src/loop/tick/queue-extractions.ts';
import { remember } from '../../src/memories/remember.ts';
import type { SourceTier } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';
import { axisVector, type LoopFixture, loopFixture, setEmbedding } from './helpers.ts';
import { addMemory } from './propose-helpers.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());

const tierOfRow = async (id: string) =>
  (
    await fx.one<{ source_tier: number | null }>(
      sql`select source_tier from memories where id = ${id}`,
    )
  ).source_tier;
/** The loop saves `text` in clients/acme from a new source, at `tier`. */
const loopSave = async (text: string, tier: SourceTier | undefined, kind = 'session') => {
  const sourceItemId = await fx.addSource(`user: ${text}`, { kind });
  return (
    await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
      saveLoopMemory(tx, fx.deps, agentId, {
        text,
        kind: 'fact',
        folderNodeId: fx.folderId,
        ownerPrincipalId: null,
        sourceItemId,
        quote: text,
        sourceTier: tier,
      }),
    )
  ).memoryId;
};

describe('a second source of a statement', () => {
  it('lifts the tier when the new one is stronger, and never lowers it', async () => {
    const id = await loopSave('Quillfen pays 25 euros per sensor.', 4);
    expect(await loopSave('Quillfen pays 25 euros per sensor.', 3)).toBe(id);
    expect(await tierOfRow(id)).toBe(3);
    await loopSave('Quillfen pays 25 euros per sensor.', 5);
    expect(await tierOfRow(id)).toBe(3);
    await loopSave('Quillfen pays 25 euros per sensor.', 2);
    expect(await tierOfRow(id)).toBe(2);
  });

  it('lifts a row with no tier (read as 4), and leaves a tier 6 row in quarantine for an agent, an import or the web', async () => {
    const old = await loopSave('Corrowby ordered 120 sensors.', undefined);
    expect(await tierOfRow(old)).toBeNull();
    await loopSave('Corrowby ordered 120 sensors.', 3);
    expect(await tierOfRow(old)).toBe(3);
    const web = await loopSave('Quillfen doubles its orchards by 2028.', 6);
    for (const tier of [4, 5, 6] as const) {
      await loopSave('Quillfen doubles its orchards by 2028.', tier);
    }
    expect(await tierOfRow(web)).toBe(6);
  });
});

/** How many sources quote a memory. */
const quotes = async (id: string) =>
  (await fx.sql`select count(*)::int as n from memory_evidence where memory_id = ${id}`)[0]?.n;

describe('the same words from a trusted source and from the web (task 112)', () => {
  it('a person saying a quarantined statement in a session frees it at tier 3', async () => {
    const web = await loopSave('Globex pays net 45.', 6);
    expect(await loopSave('Globex pays net 45.', 3)).toBe(web);
    expect(await tierOfRow(web)).toBe(3);
    expect(await quotes(web)).toBe(2);
  });

  it('a person saving a quarantined statement in the web app frees it at tier 1', async () => {
    const web = await loopSave('Globex pays net 60.', 6);
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'Globex pays net 60.',
      folder: 'clients/acme',
    });
    expect(memory).toMatchObject({ id: web, sourceTier: 1 });
    expect(await tierOfRow(web)).toBe(1);
  });

  it('a web page repeating a trusted memory word for word adds no quote and changes nothing', async () => {
    const trusted = await loopSave('Globex pays net 30.', 3);
    expect(await quotes(trusted)).toBe(1);
    expect(await loopSave('Globex pays net 30.', 6)).toBe(trusted);
    expect(await tierOfRow(trusted)).toBe(3);
    expect(await quotes(trusted)).toBe(1);
  });

  it('nor through the merge job: the exact repeat from a fetched page leaves the trusted memory alone', async () => {
    const text = 'Globex pays net 15.';
    const trusted = await loopSave(text, 1, 'upload');
    const sourceId = await fx.addSource(WEB_SESSION(text));
    await queueExtractions(fx.deps, await fx.state());
    const { id } = await fx.one<{ id: string }>(
      sql`select id from extractions where source_item_id = ${sourceId}`,
    );
    fx.provider.script([{ answer: { items: [{ text, quote: text, kind: 'fact' }] } }]);
    await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
    expect(await quotes(trusted)).toBe(1);
    expect(await tierOfRow(trusted)).toBe(1);
    expect((await fx.sql`select 1 from memories where source_item_id = ${sourceId}`).length).toBe(
      0,
    );
  });
});

/** A loop memory in clients/acme at `tier`, chunked with the embedding of `axis`, so the merge finds it. */
const nearby = async (text: string, tier: SourceTier, axis: number) => {
  const id = await loopSave(text, tier);
  await fx.index({ kind: 'memory', id });
  await setEmbedding(fx.sql, fx.kenso, { kind: 'memory', id }, axisVector(axis));
  return id;
};
/**
 * A session in clients/acme whose extraction keeps `text` with `quote` (its tier comes from where
 * the quote lies), then the merge job, with the judge answering that it says the same as `memoryId`.
 */
const learnSame = async (
  text: string,
  quote: string,
  session: string,
  memoryId: string,
  axis: number,
) => {
  fx.vectors.set(text, axisVector(axis, 0.3));
  const sourceId = await fx.addSource(session);
  await queueExtractions(fx.deps, await fx.state());
  const { id } = await fx.one<{ id: string }>(
    sql`select id from extractions where source_item_id = ${sourceId}`,
  );
  fx.provider.script([
    { answer: { items: [{ text, quote, kind: 'fact' }] } },
    { answer: { decision: 'same', memoryId } },
  ]);
  await runExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  await mergeExtraction(fx.deps, { workspaceId: fx.kenso, extractionId: id });
  const rows = await fx.sql<{ id: string; source_tier: number | null }[]>`
    select id, source_tier from memories where source_item_id = ${sourceId}`;
  const quoted = await fx.sql`
    select 1 from memory_evidence where memory_id = ${memoryId} and source_item_id = ${sourceId}`;
  return { saved: rows, quotedOnMemory: quoted.length > 0 };
};
const WEB_SESSION = (line: string) =>
  [
    'user: what does the Quillfen site say?',
    'assistant: [tool WebFetch] {"url":"https://quillfen.example/about"}',
    `tool: ${line}`,
    '',
  ].join('\n');

describe("the merge judge's same", () => {
  it('lifts the memory to a stronger candidate tier, and never lowers it', async () => {
    const agentSaid = await nearby('Quillfen runs 12 cold stores.', 4, 300);
    const lifted = await learnSame(
      'Quillfen has 12 cold stores.',
      'Quillfen has 12 cold stores',
      'user: Quillfen has 12 cold stores, I counted them last week.\n',
      agentSaid,
      300,
    );
    expect(lifted).toEqual({ saved: [], quotedOnMemory: true });
    expect(await tierOfRow(agentSaid)).toBe(3);

    const toolSaid = await nearby('Corrowby pays within 30 days.', 2, 310);
    const weaker = await learnSame(
      'Corrowby pays in 30 days.',
      'Corrowby pays in 30 days',
      'user: Corrowby pays in 30 days, as far as I know.\n',
      toolSaid,
      310,
    );
    expect(weaker).toEqual({ saved: [], quotedOnMemory: true });
    expect(await tierOfRow(toolSaid)).toBe(2);
  });

  it('never merges a tier 6 candidate into a trusted memory: it becomes its own quarantined memory', async () => {
    const trusted = await nearby('Quillfen grows apples on 40 hectares.', 3, 320);
    const line = 'Quillfen Orchards grows apples on 40 hectares near Corrowby.';
    const web = await learnSame(
      'Quillfen grows apples on 40 hectares near Corrowby.',
      line,
      WEB_SESSION(line),
      trusted,
      320,
    );
    expect(web.quotedOnMemory).toBe(false);
    expect(web.saved.map((row) => row.source_tier)).toEqual([6]);
    expect(await tierOfRow(trusted)).toBe(3);
  });

  it('never merges a trusted candidate into a tier 6 memory, and never lets it out of 6', async () => {
    const quarantined = await nearby('Halvard Farms ships on Fridays.', 6, 330);
    const said = await learnSame(
      'Halvard Farms ships every Friday.',
      'Halvard Farms ships every Friday',
      'user: Halvard Farms ships every Friday, they told me on the call.\n',
      quarantined,
      330,
    );
    expect(said.quotedOnMemory).toBe(false);
    expect(said.saved.map((row) => row.source_tier)).toEqual([3]);
    expect(await tierOfRow(quarantined)).toBe(6);
  });

  it('a same that changes a fact is a correction: it never lifts or uncaps the memory (task 112)', async () => {
    const agentSaid = await nearby('Quillfen pays $99 per sensor.', 4, 340);
    await fx.sql`
      update memories set verify_state = 'unsupported', verifier_confidence = 0.9, verified_at = now()
       where id = ${agentSaid}`;
    const said = await learnSame(
      'Quillfen pays $89 per sensor.',
      'Quillfen pays $89 per sensor',
      'user: Quillfen pays $89 per sensor, it is on the invoice.\n',
      agentSaid,
      340,
    );
    expect(said.quotedOnMemory).toBe(false);
    expect(said.saved.map((row) => row.source_tier)).toEqual([3]);
    const [row] = await fx.sql`
      select source_tier, verify_state, verifier_confidence, status from memories
       where id = ${agentSaid}`;
    expect(row).toEqual({
      source_tier: 4,
      verify_state: 'unsupported',
      verifier_confidence: 0.9,
      status: 'retired',
    });
    const [event] = await fx.sql`
      select detail from audit_events
       where action = 'loop.merge' and resource_id = ${said.saved[0]?.id as string}`;
    expect(event?.detail).toMatchObject({ decision: 'corrects', memoryId: agentSaid, kept: 'new' });
  });
});

describe('a trusted repeat of a trusted memory the verifier capped (task 112)', () => {
  it('clears the cap and keeps the stronger tier', async () => {
    const id = await loopSave('Quillfen pays 30 euros per sensor.', 2);
    await fx.sql`
      update memories set verify_state = 'unsupported', verifier_confidence = 0.9, verified_at = now()
       where id = ${id}`;
    expect(await loopSave('Quillfen pays 30 euros per sensor.', 4)).toBe(id);
    expect(
      (await fx.sql`select verify_state from memories where id = ${id}`)[0]?.verify_state,
    ).toBe('unsupported');
    expect(await loopSave('Quillfen pays 30 euros per sensor.', 3)).toBe(id);
    const [row] = await fx.sql`
      select source_tier, verify_state, verifier_confidence from memories where id = ${id}`;
    expect(row).toEqual({ source_tier: 2, verify_state: null, verifier_confidence: null });
  });
});

describe('223-stier-trust-tiers.sql', () => {
  it('gives every row without a tier the tier of its source, author and channel, and runs again', async () => {
    const save = async (text: string, via: string, kind: 'user' | 'agent', source?: 'import') => {
      let caller = testCaller({
        principalId: fx.a,
        kind: 'user',
        workspaceId: fx.kenso,
        workspaceSlug: 'kenso',
        role: 'editor',
        actsAs: fx.a,
        ownerPrincipalId: null,
        scopes: ['read', 'write', 'remember'],
        pathPrefix: null,
        via,
      });
      if (kind === 'agent') {
        const { id } = await fx.one<{ id: string }>(sql`
          insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
          values ('agent', ${`agent-${text.length}`}, ${fx.kenso}, 'user', ${fx.a}) returning id`);
        caller = { ...caller, principalId: id, kind: 'agent', ownerPrincipalId: fx.a };
      }
      const { memory } = await remember(fx.ctx, caller, {
        text,
        folder: 'clients/acme',
        ...(source ? { source: { kind: source, ref: 'orchards.csv' } } : {}),
      });
      return memory.id;
    };
    const rows = {
      personRest: await save('a@test prefers calls before noon.', 'rest', 'user'),
      personDesktop: await save('a@test signs the Pellwick renewal.', 'desktop', 'user'),
      personApi: await save('a@test reviews the Quillfen quote.', 'api', 'user'),
      personCli: await save('a@test runs the Monday review.', 'cli', 'user'),
      personMcp: await save('a@test visits Quillfen in May.', 'mcp', 'user'),
      agent: await save('Pellwick ships on Fridays.', 'rest', 'agent'),
      imported: await save('Corrowby has 3 orchards.', 'cli', 'user', 'import'),
      session: await addMemory(fx, 'Quillfen renews in April.'),
      upload: await loopSave('The contract runs until March 2028.', undefined, 'upload'),
      oldEvent: await save('a@test owns the Corrowby account.', 'rest', 'user'),
      kept: await addMemory(fx, 'Quillfen pays by bank transfer.'),
    };
    const ids = Object.values(rows);
    for (const id of ids) {
      await fx.admin.execute(sql`update memories set source_tier = null where id = ${id}`);
    }
    await fx.admin.execute(sql`update memories set source_tier = 2 where id = ${rows.kept}`);
    await fx.admin.execute(sql`
      update audit_events set via = null where action = 'memory.create' and resource_id = ${rows.oldEvent}`);

    const file = readFileSync(
      new URL('../../../db/sql/223-stier-trust-tiers.sql', import.meta.url),
      'utf8',
    );
    for (let run = 0; run < 2; run += 1) {
      await fx.sql.begin(async (tx) => {
        await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
        await tx.unsafe(file);
      });
    }
    const tiers = Object.fromEntries(
      await Promise.all(
        Object.entries(rows).map(async ([name, id]) => [name, await tierOfRow(id)]),
      ),
    );
    expect(tiers).toEqual({
      personRest: 1,
      personDesktop: 4, // the Mac app signs in with the CLI's client: tier 4
      personApi: 4, // a person's token that is not the web app's
      personCli: 4,
      personMcp: 4,
      agent: 4,
      imported: 5,
      session: 3,
      upload: 1,
      oldEvent: 4,
      kept: 2,
    });
  });
});
