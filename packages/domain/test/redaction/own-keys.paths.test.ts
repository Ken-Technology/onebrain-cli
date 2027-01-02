import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { acceptImprovement } from '../../src/improvements/accept.ts';
import { getImprovement } from '../../src/improvements/get.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { memoryScope, savedBy, sourceHash } from '../../src/memories/keys.ts';
import { remember } from '../../src/memories/remember.ts';
import { createSource } from '../../src/sources/create.ts';
import type { File } from '../../src/types.ts';
import { type Fixture, setup, storeProposal } from '../improvements/fixture.ts';

// Each write path of the spec's table, written by a-claude with its own key in the text. What is
// stored is read back through the domain functions, never through the encryption helpers.
const MASK = '[redacted:secret]';
let fx: Fixture;
let key = ''; // minted by createKey in beforeAll: never a literal in this file
let agent: Caller; // the caller that key signs in as: a-claude, acting for a@test

/** The detail of the one audit event with this action on this resource. */
async function detailOf(action: string, resourceId: string): Promise<Record<string, unknown>> {
  const rows = await fx.admin.execute<{ detail: Record<string, unknown> }>(
    sql`select detail from audit_events where action = ${action} and resource_id = ${resourceId}`,
  );
  expect(rows).toHaveLength(1);
  return rows[0]?.detail ?? {};
}

beforeAll(async () => {
  fx = await setup();
  key = (await createKey(fx.ctx, fx.asA, { agentId: fx.agentId })).key;
  agent = await authenticateAgentKey(fx.ctx, key, 'kenso', 'rest');
  // clients is a review folder: a person's write lands, an agent's is proposed.
  await putFile(fx.ctx, fx.asA, {
    path: 'clients/acme/overview.md',
    body: '# Acme',
    baseVersion: 0,
  });
  await putFile(fx.ctx, fx.asA, { path: 'clients/acme/plan.md', body: 'plan one', baseVersion: 0 });
  await fx.setPolicy('clients', 'review');
});
afterAll(() => fx?.close());

describe('a One Brain agent key written by its own agent is stored masked', () => {
  it('memory text and source reference (remember)', async () => {
    const { memory } = await remember(fx.ctx, agent, {
      text: `my key is ${key} ok`,
      folder: 'clients/acme',
      source: { kind: 'agent_save', ref: `ref ${key}` },
    });
    const read = await getMemory(fx.ctx, fx.asA, { id: memory.id });
    expect(read.text).toBe(`my key is ${MASK} ok`);
    expect(read.source).toEqual({ kind: 'agent_save', ref: `ref ${MASK}` });
    expect(JSON.stringify(read)).not.toContain(key);
    expect(await detailOf('memory.create', memory.id)).toMatchObject({ redacted: { secret: 2 } });
  });

  it('forget reason and correction (forget)', async () => {
    const { memory } = await remember(fx.ctx, agent, {
      text: 'Acme renews in March',
      folder: 'clients/acme',
    });
    const { replacement } = await forget(fx.ctx, agent, {
      id: memory.id,
      reason: `wrong, see ${key}`,
      correction: `Acme renews in April, ask ${key}`,
    });
    expect(replacement?.text).toBe(`Acme renews in April, ask ${MASK}`);
    const corrected = await getMemory(fx.ctx, fx.asA, { id: replacement?.id as string });
    expect(corrected.text).toBe(`Acme renews in April, ask ${MASK}`);
    // No route reads the reason's source item. forget stores its keyed hash of `forget:<id>` and
    // the stored reason, under the memory's place and whom its forgetter acts for (insertSource):
    // equal to the masked reason's hash only.
    const [row] = await fx.admin.execute<{ content_hash: string }>(
      sql`select content_hash from source_items where external_ref = ${`forget:${memory.id}`}`,
    );
    const scope = savedBy(memoryScope(await fx.nodeId('clients/acme'), null), agent.actsAs);
    const expected = await fx.admin.transaction((tx) =>
      sourceHash(tx, fx.ctx, fx.kenso, scope, `forget:${memory.id}\nwrong, see ${MASK}`),
    );
    expect(row?.content_hash).toBe(expected);
    expect(await detailOf('memory.forget', memory.id)).toMatchObject({ redacted: { secret: 2 } });
  });

  it('file body (putFile)', async () => {
    // Under me/ nothing is reviewed: the agent's write lands in a@test's private space.
    const written = (await putFile(fx.ctx, agent, {
      path: 'me/keys.md',
      body: `deploy with ${key}`,
      baseVersion: 0,
    })) as File;
    expect(written.body).toBe(`deploy with ${MASK}`);
    expect((await getFile(fx.ctx, fx.asA, { path: 'me/keys.md' })).body).toBe(
      `deploy with ${MASK}`,
    );
    expect(await detailOf('file.write', written.id)).toMatchObject({ redacted: { secret: 1 } });
  });

  it('proposal title, reason, body and citations (proposeImprovement)', async () => {
    const proposed = await storeProposal(fx.ctx, agent, {
      path: 'clients/acme/overview.md',
      body: `# Acme\nDeploy with ${key}`,
      baseVersion: 1,
      title: `Add ${key}`,
      why: `because ${key}`,
      citations: [{ kind: 'source', ref: `ref ${key}` }],
    });
    const detail = await getImprovement(fx.ctx, fx.asA, { id: proposed.improvement.id });
    expect(detail).toMatchObject({
      status: 'pending',
      title: `Add ${MASK}`,
      why: `because ${MASK}`,
      newBody: `# Acme\nDeploy with ${MASK}`,
      citations: [{ kind: 'source', ref: `ref ${MASK}` }],
    });
    expect(JSON.stringify(detail)).not.toContain(key);
    // Its caller counts the body, proposeImprovement the title, the reason and the citation
    // (hardening 17 counts the title and the reason, which were masked and not counted before).
    expect(await detailOf('improvement.create', proposed.improvement.id)).toMatchObject({
      redacted: { secret: 4 },
    });
  });

  it('body edited at accept (acceptImprovement)', async () => {
    const proposed = await storeProposal(fx.ctx, agent, {
      path: 'clients/acme/plan.md',
      body: 'plan two',
      baseVersion: 1,
    });
    const { file } = await acceptImprovement(fx.ctx, fx.asA, {
      id: proposed.improvement.id,
      body: `plan two, deploy with ${key}`,
    });
    expect(file?.body).toBe(`plan two, deploy with ${MASK}`);
    expect(await getFile(fx.ctx, fx.asA, { path: 'clients/acme/plan.md' })).toMatchObject({
      version: 2,
      body: `plan two, deploy with ${MASK}`,
    });
    expect(await detailOf('improvement.accept', proposed.improvement.id)).toMatchObject({
      edited: true,
      redacted: { secret: 1 },
    });
  });

  it('session content and its reference (createSource)', async () => {
    const source = await createSource(fx.ctx, agent, {
      kind: 'session',
      folder: 'clients/acme',
      externalRef: `ref ${key}`,
      content: `key ${key}`,
    });
    expect(source.duplicate).toBe(false);
    // Read before the duplicate post below, which records a second source.create on this id.
    expect(await detailOf('source.create', source.id)).toMatchObject({ redacted: { secret: 2 } });
    // The reference is a plain column. No route reads the content, but its keyed hash covers the
    // stored text: the masked text posted again to the same place is the same source.
    const [row] = await fx.admin.execute<{ external_ref: string }>(
      sql`select external_ref from source_items where id = ${source.id}`,
    );
    expect(row?.external_ref).toBe(`ref ${MASK}`);
    const again = await createSource(fx.ctx, agent, {
      kind: 'session',
      folder: 'clients/acme',
      content: `key ${MASK}`,
    });
    expect(again).toMatchObject({ id: source.id, duplicate: true });
  });

  it('leaves the full key in no text, varchar or jsonb column of the database', async () => {
    // Last: every path above has written by now. Content columns are bytea and encrypted; this
    // reads every column a key could sit in as plain text (references, citations, audit details).
    // Tables only: a view stores nothing, and pg_stat_statements' view (migrate.ts) fails on a
    // server that does not load the extension.
    const columns = await fx.admin.execute<{ t: string; c: string }>(sql`
      select c.table_name as t, c.column_name as c
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema and t.table_name = c.table_name
       where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
         and c.data_type in ('text', 'character varying', 'jsonb')`);
    expect(columns.length).toBeGreaterThan(10);
    for (const { t, c } of columns) {
      const [row] = await fx.admin.execute<{ n: number }>(sql`
        select count(*)::int as n from ${sql.identifier(t)}
        where strpos(${sql.identifier(c)}::text, ${key}) > 0`);
      expect(row?.n, `${t}.${c}`).toBe(0);
    }
  });
});
