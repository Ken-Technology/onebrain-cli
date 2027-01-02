// DEV-35179: memories hidden from a caller (by an access rule, by a restricted folder, private to another
// person) that lie nearer to the prompt than the ones the caller may read, more of them than recall ranks
// first (12) or reads first (50). What the caller is shown, and the statements the recall sends, must be
// the same with and without them: nothing tells that something is hidden. From the security review of
// #1129.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { eachTransaction } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { search } from '../../src/search/search.ts';
import { basis, type Fixture, setup } from './fixture.ts';

const MODEL = 'qwen3-embedding-0.6b-int8';
let fx: Fixture;
let b: Caller;
let rule: string;
let axis = 10;
const readable: string[] = [];

type Place = { path?: string; mine?: boolean; keys?: string[] };

async function memory(text: string, similarity: number, place: Place = {}): Promise<string> {
  const vector = basis(axis++).map((v) => v * Math.sqrt(1 - similarity ** 2));
  vector[0] = similarity;
  const [id, chunk] = [randomUUID(), randomUUID()];
  const path = place.path ?? 'clients/acme';
  await fx.admin.transaction(async (tx) => {
    const sealed = async (column: string, row: string) =>
      Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, row, text));
    await tx.execute(sql`
      insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status,
                            author_principal_id, dedupe_key, source_tier)
      values (${id}, ${fx.kenso},
              ${place.mine ? null : sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`},
              ${place.mine ? fx.a : null}, ${await sealed('memories.text_enc', id)}, 'accepted', ${fx.a}, ${id}, 1)`);
    await tx.execute(sql`
      insert into chunks (id, workspace_id, owner_kind, owner_id, node_id, owner_principal_id, ordinal,
                          text_enc, search)
      select ${chunk}, workspace_id, 'memory', id, folder_node_id, owner_principal_id, 0,
             ${await sealed('chunks.text_enc', chunk)}, to_tsvector('english', ${text})
        from memories where id = ${id}`);
    await tx.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, owner_principal_id, model_id, embedding)
      select workspace_id, id, node_id, owner_principal_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
        from chunks where id = ${chunk}`);
  });
  if (place.keys) {
    await fx.admin.execute(
      sql`update memories set access_keys = ${`{${place.keys.join(',')}}`}::uuid[] where id = ${id}`,
    );
  }
  return id;
}

const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** What `caller` is shown for the prompt, and each statement the recall sent, ids masked. */
async function recall(caller: Caller, query: string, beside: boolean) {
  const sent: string[] = [];
  const db = eachTransaction(fx.ctx.db, {
    start: () => {},
    seen: ({ sql: text }) => sent.push(text.replace(UUIDS, '<id>').replace(/\s+/g, ' ').trim()),
  });
  const env = { ...fx.ctx.env, SEARCH_SIDE_BY_SIDE: beside };
  const ctx = { ...fx.ctx, db, env, embed: async () => ({ embedding: basis(0), modelId: MODEL }) };
  const { data } = await search(ctx, caller, { query, mode: 'recall' });
  const inOrder = (texts: string[]) => (beside ? texts.sort() : texts);
  return {
    shown: data.map((hit) => ({ id: hit.id, score: hit.score, tentative: hit.tentative === true })),
    // The audit event names what was shown and the request: the same for the same answer.
    // Beside its words the walk is on a second connection (DEV-35179), and which of the two sends first is
    // chance: what is sent is compared, not in what order. One after the other, the order too.
    sent: inOrder(sent.map((text) => (text.includes('audit_events') ? 'audit' : text))),
  };
}

const PROMPTS = ['zumba wibble quokka', 'the heron ledger'];
const all = async (caller: Caller, beside = false) => {
  const out: Record<string, Awaited<ReturnType<typeof recall>>> = {};
  for (const prompt of PROMPTS) out[prompt] = await recall(caller, prompt, beside);
  return out;
};

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  await fx.file('clients/secret/x.md', 'start');
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const id = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${id}, 'editor')`);
  b = { ...fx.asA, principalId: id, actsAs: id, displayName: 'b@test', email: 'b@test' };
  // The folder only a@test reads.
  await fx.admin.execute(sql`
    update nodes set access = 'restricted' where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role, created_by)
    select ${fx.kenso}, id, 'principal', ${fx.a}, 'edit', ${fx.a}
      from nodes where workspace_id = ${fx.kenso} and path = 'clients/secret'`);
  const [made] = await fx.admin.execute<{ id: string }>(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[])
    returning id`);
  rule = made?.id as string;
  // 70 that b may read, more than one read of 50 chunks, each with a word of the second prompt.
  for (let i = 0; i < 70; i++) {
    readable.push(await memory(`The heron counts ${i} on the ledger`, 0.6 + i * 0.001));
  }
}, 300_000);
afterAll(() => fx?.close());

it('shows b the same, with the same statements, whatever hidden memories lie nearer', async () => {
  const before = await all(b);
  expect(before[PROMPTS[0] as string]?.shown.length).toBeGreaterThan(0);
  const beforeA = await all(fx.asA);
  // All connections open, so that the second transaction has one before the words are there.
  const warm = await Promise.all(
    Array.from({ length: fx.ctx.db.$client.options.max }, () => fx.ctx.db.$client.reserve()),
  );
  for (const one of warm) one.release();
  const beforeBeside = await all(b, true);

  const hidden: string[] = [];
  // 60 behind the rule, 60 in the restricted folder, 60 private to a@test: all nearer than b's.
  for (let i = 0; i < 60; i++) {
    hidden.push(await memory(`The heron ledger rule ${i}`, 0.8 + i * 0.001, { keys: [rule] }));
    hidden.push(
      await memory(`The heron ledger shut ${i}`, 0.8 + i * 0.001, { path: 'clients/secret' }),
    );
    hidden.push(await memory(`The heron ledger mine ${i}`, 0.8 + i * 0.001, { mine: true }));
  }
  const after = await all(b);
  for (const prompt of PROMPTS) {
    expect(after[prompt]?.shown, prompt).toEqual(before[prompt]?.shown);
    expect(after[prompt]?.sent, `${prompt}: statements`).toEqual(before[prompt]?.sent);
    for (const hit of after[prompt]?.shown ?? []) expect(hidden).not.toContain(hit.id);
  }
  const afterBeside = await all(b, true);
  for (const prompt of PROMPTS) {
    expect(afterBeside[prompt]?.shown, prompt).toEqual(before[prompt]?.shown);
    expect(afterBeside[prompt]?.sent, `${prompt}: statements`).toEqual(beforeBeside[prompt]?.sent);
    const second = beforeBeside[prompt]?.sent.filter((text) => text.includes('lock_timeout'));
    expect(second, `${prompt}: a second transaction`).toHaveLength(1);
  }
  // And they are not hidden from a@test, who is shown them: the test would say nothing otherwise.
  const afterA = await all(fx.asA);
  for (const prompt of PROMPTS) {
    expect(afterA[prompt]?.shown.length, prompt).toBeGreaterThan(0);
    for (const hit of afterA[prompt]?.shown ?? []) expect(hidden).toContain(hit.id);
    expect(afterA[prompt]?.shown).not.toEqual(beforeA[prompt]?.shown);
  }
  // Not vacuous: each recall sent its statements, and they were compared.
  for (const prompt of PROMPTS) expect(before[prompt]?.sent.length).toBeGreaterThan(5);
}, 300_000);
