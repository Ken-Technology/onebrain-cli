// DEV-32571: in a place with more than 5,000 trusted memories the verifier no longer reads them all:
// it asks for the nearest (EXACT_MAX, verify/memory.ts). That read has to leave out what a rule hides
// from somebody who sees the checked memory, as the read of a small place does (verify-access.test.ts),
// or the verdict would tell them of it. The bar is the product's own: the crowd goes straight into the
// tables in one statement, so the file stays small for CI. Alice is in the rule about pay
// (access-rules/audience.ts).
import type { Db, Tx } from '@onebrain/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyMemory } from '../../src/verify/memory.ts';
import { twoAudiences } from '../access-rules/audience.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

/** As the product's bar (verify/memory.ts). The test fails when the two part, not passes by the small read. */
const EXACT_MAX = 5_000;
/** The walk's own words for the trusted tiers; the count and the read of a small place say them otherwise. */
const WALK = /m\.source_tier between 1 and 3/;
const EXACT = /with place as materialized/;

let fx: LoopFixture;
let who: Awaited<ReturnType<typeof twoAudiences>>;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  who = await twoAudiences(fx);
});
afterAll(() => fx?.close());

/** `db` that notes every statement, so a test can say which of the two reads the verifier took. */
function noting(db: Db): { db: Db; said: string[] } {
  const dialect = new PgDialect();
  const said: string[] = [];
  const wrap = (tx: Tx): Tx =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return (query: SQL) => {
          said.push(dialect.sqlToQuery(query).sql);
          return target.execute(query);
        };
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (fn: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => fn(wrap(tx)), config);
    },
  });
  return { db: wrapped, said };
}

/** `count` trusted memories of clients/acme that everyone sees, with no vector: they only fill the place. */
async function crowd(count: number) {
  await fx.sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                            kind, source_tier, targeted_at)
      select ${fx.kenso}, ${fx.folderId}, decode('00', 'hex'), ${fx.adminId}, 'crowd-' || i, 'fact',
             3, now()
      from generate_series(1, ${count}::int) as i
      returning id
    ), c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select ${fx.kenso}, 'memory', m.id, ${fx.folderId}, 0, decode('00', 'hex'), ''::tsvector from m
      returning id
    )
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select ${fx.kenso}, c.id, ${fx.folderId}, 'fake', null from c`;
  await fx.sql`analyze memories, chunks, chunk_embeddings`;
}
/** A memory of Alice's session in clients/acme at `tier`, decided by the check, at `vector`. */
async function memory(text: string, vector: number[], rules: string[], tier: number) {
  fx.vectors.set(text, vector);
  const id = await addMemory(fx, text);
  await fx.sql`update memories set source_tier = ${tier} where id = ${id}`;
  await who.cameFrom(id, who.alice);
  await who.decide(id, text, rules);
  await fx.index({ kind: 'memory', id }, vector);
  return id;
}
/** One as an agent saves it, waiting for the verifier. Its own quote is taken out: it says nothing. */
async function saved(text: string, vector: number[], rules: string[]) {
  const id = await memory(text, vector, rules, 4);
  await fx.sql`update memories set verify_state = 'waiting' where id = ${id}`;
  await fx.sql`delete from memory_evidence where memory_id = ${id}`;
  return id;
}
/** Checks the memory: its state after, what the model was sent, and which read found the trusted ones. */
async function check(id: string) {
  const { db, said } = noting(fx.deps.db);
  fx.provider.calls.length = 0;
  fx.provider.script([{ answer: { supported: false, confidence: 0.9, reason: 'It says 90k.' } }]);
  await verifyMemory({ ...fx.deps, db }, { workspaceId: fx.kenso, memoryId: id });
  const [row] = await fx.sql`select verify_state as state from memories where id = ${id}`;
  return {
    state: row?.state,
    calls: fx.provider.calls.length,
    asked: String(fx.provider.calls[0]?.messages[0]?.content ?? ''),
    walked: said.some((text) => WALK.test(text)),
    exact: said.some((text) => EXACT.test(text)),
  };
}

describe('verifyMemory in a place with more than 5,000 trusted memories', () => {
  it('checks a memory everyone sees against none that a rule hides, and one of the rule against it', async () => {
    await crowd(EXACT_MAX + 1);
    await memory('Dana is paid 90k.', axisVector(400), [who.pay], 2);

    // Carol reads this one and its verdict, and is not in the rule about pay.
    const open = await saved('Dana is paid 70k.', axisVector(400, 0.2), []);
    const seen = await check(open);
    expect(seen).toMatchObject({ walked: true, exact: false });
    expect(seen.asked).not.toContain('90k');
    expect(seen).toMatchObject({ state: 'no_evidence', calls: 0 });
    expect((await who.read(who.carol, open))?.verification).toBe('no_evidence');

    // The same read does find the hidden one for a memory only the rule's people see: it was near
    // enough, and the rule alone kept it out above.
    const ruled = await saved('Dana is paid 80k.', axisVector(400, 0.25), [who.pay]);
    const among = await check(ruled);
    expect(among).toMatchObject({ walked: true, exact: false, calls: 1, state: 'unsupported' });
    expect(among.asked).toContain('90k');
    expect(await who.read(who.carol, ruled)).toBeNull();
  });
});
