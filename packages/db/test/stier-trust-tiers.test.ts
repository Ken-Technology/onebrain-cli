// sql/223-stier-trust-tiers.sql on rows the verifier wrote: a memory of tier 1 to 3 keeps no check
// it should never have had (S-tier D7), whatever tier the backfill gave it, and the file runs again.
// And on saves' sources written before source_items.source_tier (task 145).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller, Db } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let a: Caller;

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  a = await seed(admin, 'a');
});
afterAll(() => database?.drop());

type Check = { tier: number | null; state: string | null; source?: string };
type Row = {
  source_tier: number | null;
  verify_state: string | null;
  verifier_confidence: number | null;
};

/** A private memory of a's, with the tier, the check the verifier wrote and its source's kind. */
const memory = async ({ tier, state, source }: Check) => {
  let sourceId: string | null = null;
  if (source) {
    const [item] = await admin.$client`
      insert into source_items (workspace_id, kind, owner_principal_id, content_enc, content_hash)
      values (${a.workspaceId}, ${source}, ${a.principalId}, '\\x00', ${randomUUID()})
      returning id`;
    sourceId = item?.id;
  }
  const [row] = await admin.$client`
    insert into memories (workspace_id, owner_principal_id, text_enc, author_principal_id,
                          dedupe_key, source_item_id, source_tier, verify_state, verified_at,
                          verifier_confidence)
    values (${a.workspaceId}, ${a.principalId}, '\\x00', ${a.principalId}, ${randomUUID()},
            ${sourceId}, ${tier}, ${state}, now(), ${state === 'unsupported' ? 0.9 : null})
    returning id`;
  return row?.id as string;
};
const read = async (id: string) => {
  const [row] = await admin.$client<Row[]>`
    select source_tier, verify_state, verifier_confidence from memories where id = ${id}`;
  return row;
};

describe('223-stier-trust-tiers.sql', () => {
  it('clears an unsupported, capped or waiting check on tier 1 to 3, and leaves tier 4 and higher', async () => {
    const rows = {
      personUnsupported: await memory({ tier: 1, state: 'unsupported' }),
      toolCapped: await memory({ tier: 2, state: 'capped' }),
      sessionWaiting: await memory({ tier: 3, state: 'waiting' }),
      personSupported: await memory({ tier: 1, state: 'supported' }),
      agentUnsupported: await memory({ tier: 4, state: 'unsupported' }),
      importCapped: await memory({ tier: 5, state: 'capped' }),
      // Checked as tier 4 before the backfill gave it its tier: an upload's is 1.
      uploadUnsupported: await memory({ tier: null, state: 'unsupported', source: 'upload' }),
      unknownUnsupported: await memory({ tier: null, state: 'unsupported' }),
    };
    const file = readFileSync(new URL('../sql/223-stier-trust-tiers.sql', import.meta.url), 'utf8');
    for (let run = 0; run < 2; run += 1) {
      await admin.$client.begin(async (tx) => {
        await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
        await tx.unsafe(file);
      });
    }
    const after = Object.fromEntries(
      await Promise.all(Object.entries(rows).map(async ([name, id]) => [name, await read(id)])),
    );
    const cleared = (tier: number) => ({
      source_tier: tier,
      verify_state: null,
      verifier_confidence: null,
    });
    expect(after).toEqual({
      personUnsupported: cleared(1),
      toolCapped: cleared(2),
      sessionWaiting: cleared(3),
      personSupported: { source_tier: 1, verify_state: 'supported', verifier_confidence: null },
      agentUnsupported: { source_tier: 4, verify_state: 'unsupported', verifier_confidence: 0.9 },
      importCapped: { source_tier: 5, verify_state: 'capped', verifier_confidence: null },
      uploadUnsupported: cleared(1),
      unknownUnsupported: { source_tier: 4, verify_state: 'unsupported', verifier_confidence: 0.9 },
    });
  });

  it("gives each save's source the tier of the save that wrote it, the strongest of two, and runs again (task 145)", async () => {
    const [bot] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', 'a-claude', ${a.workspaceId}, 'user', ${a.principalId}) returning id`;
    const source = async (kind: string, tier: number | null = null) => {
      const [item] = await admin.$client`
        insert into source_items (workspace_id, kind, owner_principal_id, content_enc, content_hash,
                                  source_tier)
        values (${a.workspaceId}, ${kind}, ${a.principalId}, '\\x00', ${randomUUID()}, ${tier})
        returning id`;
      return item?.id as string;
    };
    /** The event of a save that wrote `sourceId`, as remember, forget and the merge record it. */
    const saved = (sourceId: string, by: string, via: string | null, action = 'memory.create') => {
      const detail = action === 'memory.merge' ? { sourceId } : { sourceItemId: sourceId };
      return admin.$client`
        insert into audit_events (workspace_id, actor_principal_id, action, resource_kind,
                                  resource_id, request_id, detail, via)
        values (${a.workspaceId}, ${by}, ${action}, 'memory', ${randomUUID()}, 'test',
                ${JSON.stringify(detail)}::jsonb, ${via})`;
    };
    const rows = {
      web: await source('agent_save'),
      webMerge: await source('agent_save'),
      webForget: await source('agent_save'),
      cli: await source('agent_save'),
      agent: await source('agent_save'),
      beforeVia: await source('agent_save'),
      shared: await source('agent_save'),
      noEvent: await source('agent_save'),
      imported: await source('import'),
      session: await source('session'),
      stamped: await source('agent_save', 4),
    };
    await saved(rows.web, a.principalId, 'rest');
    await saved(rows.webMerge, a.principalId, 'rest', 'memory.merge');
    await saved(rows.webForget, a.principalId, 'rest', 'memory.forget');
    await saved(rows.cli, a.principalId, 'cli');
    await saved(rows.agent, bot?.id, 'mcp');
    await saved(rows.beforeVia, a.principalId, null);
    await saved(rows.shared, bot?.id, 'mcp');
    await saved(rows.shared, a.principalId, 'rest');
    await saved(rows.stamped, a.principalId, 'rest');
    const file = readFileSync(new URL('../sql/223-stier-trust-tiers.sql', import.meta.url), 'utf8');
    for (let run = 0; run < 2; run += 1) {
      await admin.$client.begin(async (tx) => {
        await tx.unsafe('set local role onebrain_owner'); // as migrate.ts runs every file
        await tx.unsafe(file);
      });
    }
    const tiers = Object.fromEntries(
      await Promise.all(
        Object.entries(rows).map(async ([name, id]) => [
          name,
          (await admin.$client`select source_tier from source_items where id = ${id}`)[0]
            ?.source_tier,
        ]),
      ),
    );
    expect(tiers).toEqual({
      web: 1,
      webMerge: 1,
      webForget: 1,
      cli: 4,
      agent: 4,
      beforeVia: 4,
      shared: 1,
      noEvent: 4,
      imported: 5,
      session: null,
      stamped: 4,
    });
  });
});
