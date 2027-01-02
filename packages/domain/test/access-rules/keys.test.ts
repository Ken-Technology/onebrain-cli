// DEV-32609: the domain side of a decision about who sees a memory (access-rules/keys.ts). What the
// database then enforces is in packages/db/test/access-keys.test.ts.
import { randomUUID } from 'node:crypto';
import { type Db, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AccessKeys,
  activeRules,
  decideMemoryAccess,
  keysOf,
  memoryPerson,
  NOBODY,
  type RuleVerdict,
} from '../../src/index.ts';
import { type Fixture, lifecycleFixture } from '../loop/lifecycle-fixture.ts';
import { addRule } from './helpers.ts';

let fx: Fixture;
let admin: Db;
let pay: string;
let acme: string;

beforeAll(async () => {
  fx = await lifecycleFixture();
  admin = fx.database.connect('admin');
  const ctx = { db: admin, keys: fx.ctx.keys };
  const rule = (sentence: string, state?: 'draft' | 'removed') =>
    addRule(ctx, { workspaceId: fx.ws, sentence, principalIds: [fx.asA.principalId], state });
  pay = await rule('What people are paid');
  await rule('Not decided yet', 'draft');
  await rule('No longer hidden', 'removed');
  acme = await rule('Anything about Acme');
});
afterAll(() => fx?.close());

describe('activeRules', () => {
  it('gives the active rules in the clear, oldest first, and no draft or removed one', async () => {
    const read = (workspaceId: string) =>
      withLoop(fx.loop, fx.ws, (tx) => activeRules(tx, fx.ctx, workspaceId));
    expect(await read(fx.ws)).toEqual([
      { id: pay, version: 1, sentence: 'What people are paid' },
      { id: acme, version: 1, sentence: 'Anything about Acme' },
    ]);
    expect(await read(fx.otherWs)).toEqual([]);
  });
});

describe('keysOf', () => {
  it('gives the rules once each, the one person when unsure, or none', () => {
    const person = randomUUID();
    expect(keysOf({ ruleIds: [pay, acme, pay], unsure: false }, person)).toEqual([pay, acme]);
    expect(keysOf({ ruleIds: [], unsure: false }, person)).toEqual([]);
    expect(keysOf({ ruleIds: [pay], unsure: true }, person)).toEqual([person]);
  });

  it('gives an unsure text from nobody known to nobody, never to everyone', () => {
    expect(keysOf({ ruleIds: [], unsure: true }, null)).toEqual([NOBODY]);
  });
});

describe('decideMemoryAccess', () => {
  const personOf = (memoryId: string) =>
    withLoop(fx.loop, fx.ws, (tx) => memoryPerson(tx, memoryId));
  const decide = (memoryId: string, verdict: RuleVerdict, personId: string | null, key: string) =>
    withLoop(fx.loop, fx.ws, (tx) =>
      decideMemoryAccess(tx, { memoryId, verdict, personId, dedupeKey: key }),
    );
  const read = async (id: string) => {
    const [row] = await fx.seed`
      select m.access_keys as keys, m.dedupe_key as key, a.state, a.person_id as person
        from memories m left join memory_access a on a.memory_id = m.id where m.id = ${id}`;
    return { ...row } as { keys: AccessKeys; key: string; state: string | null; person: string };
  };

  it('writes the keys, the dedupe key and the row, for each verdict', async () => {
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    const person = fx.asB.principalId;
    const [from] = await fx.seed`
      insert into source_items (workspace_id, kind, folder_node_id, captured_by, content_enc,
                                content_hash)
      values (${fx.ws}, 'session', ${await fx.nodeId('notes')}, ${person}, '\\x00', ${randomUUID()})
      returning id`;
    await fx.seed`update memories set source_item_id = ${from?.id} where id = ${id}`;

    const wrote = decide(id, { ruleIds: [acme, pay, acme], unsure: false }, person, 'k1');
    expect(await wrote).toBe(true);
    expect(await read(id)).toEqual({ keys: [acme, pay], key: 'k1', state: 'ruled', person });
    expect(await decide(id, { ruleIds: [acme], unsure: true }, person, 'k2')).toBe(true);
    expect(await read(id)).toEqual({ keys: [person], key: 'k2', state: 'unsure', person });
    await decide(id, { ruleIds: [], unsure: false }, person, 'k3');
    expect(await read(id)).toEqual({ keys: [], key: 'k3', state: null, person: null });
  });

  it('refuses a person the memory did not come from, and changes nothing', async () => {
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    const before = await read(id);
    const unsure = { ruleIds: [], unsure: true };
    await expect(decide(id, unsure, fx.asB.principalId, 'k4')).rejects.toThrow(/someone else/);
    expect(await read(id)).toEqual(before);
    await decide(id, unsure, null, 'k5');
    expect(await read(id)).toEqual({ keys: [NOBODY], key: 'k5', state: 'unsure', person: null });
    await fx.seed`delete from memories where id = ${id}`;
    const [left] = await admin.execute<{ n: number }>(
      sql`select count(*)::int as n from memory_access where memory_id = ${id}`,
    );
    expect(left?.n).toBe(0);
  });

  it('takes the person the database recorded, also once the source is gone', async () => {
    // As the slice found it: the same person_id threw "someone else" on every retry.
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    const person = fx.asB.principalId;
    const [from] = await fx.seed`
      insert into source_items (workspace_id, kind, folder_node_id, captured_by, content_enc,
                                content_hash)
      values (${fx.ws}, 'session', ${await fx.nodeId('notes')}, ${person}, '\\x00', ${randomUUID()})
      returning id`;
    await fx.seed`update memories set source_item_id = ${from?.id} where id = ${id}`;
    await decide(id, { ruleIds: [acme], unsure: false }, person, 'k6');
    await fx.seed`update memories set source_item_id = null where id = ${id}`;
    const { person: recorded } = await read(id);
    expect(recorded).toBe(person);
    expect(await personOf(id)).toBe(person);
    expect(await decide(id, { ruleIds: [], unsure: true }, recorded, 'k7')).toBe(true);
    expect(await read(id)).toEqual({ keys: [person], key: 'k7', state: 'unsure', person });
  });

  it('asks whom a memory from before the rules came from, with no source: who wrote it', async () => {
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    const person = fx.asB.principalId;
    expect(await personOf(id)).toBeNull(); // the loop's own agent wrote it, for nobody known
    await fx.seed`update memories set author_principal_id = ${person} where id = ${id}`;
    expect(await personOf(id)).toBe(person);
    const unsure = { ruleIds: [], unsure: true };
    // A caller that did not ask names the wrong reader in the dedupe key, so nothing is written.
    await expect(decide(id, unsure, null, 'k8')).rejects.toThrow(/someone else/);
    expect(await decide(id, unsure, await personOf(id), 'k9')).toBe(true);
    expect(await read(id)).toEqual({ keys: [person], key: 'k9', state: 'unsure', person });
  });

  it('hands on whether it wrote: an overrule holds for its own rules only', async () => {
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    await decide(id, { ruleIds: [acme], unsure: false }, null, 'k10');
    await fx.seed`
      update memory_access set state = 'overruled', rule_ids = '{}',
             overruled_rules = array[${acme}]::uuid[] where memory_id = ${id}`;
    await fx.seed`update memories set access_keys = '{}' where id = ${id}`;
    const overruled = { keys: [], key: 'k10', state: 'overruled', person: null };
    expect(await decide(id, { ruleIds: [acme], unsure: false }, null, 'k11')).toBe(false);
    expect(await read(id)).toEqual(overruled);
    // Unsure about a later rule: the person it came from, here nobody known.
    const unsure = { ruleIds: [], unsure: true };
    await expect(decide(id, unsure, fx.asB.principalId, 'k12')).rejects.toThrow(/someone else/);
    expect(await read(id)).toEqual(overruled);
    expect(await decide(id, unsure, null, 'k12')).toBe(true);
    expect(await read(id)).toEqual({ ...overruled, keys: [NOBODY], key: 'k12' });
    expect(await decide(id, { ruleIds: [acme, pay], unsure: false }, null, 'k13')).toBe(true);
    expect(await read(id)).toEqual({ ...overruled, keys: [pay], key: 'k13' });
  });

  it('finds the person beside the rule a person put the memory under, and refuses any other', async () => {
    const [id] = (await fx.memories(1, { folder: 'notes' })) as [string];
    const person = fx.asB.principalId;
    await fx.seed`update memories set author_principal_id = ${person} where id = ${id}`;
    await decide(id, { ruleIds: [acme], unsure: false }, person, 'k14');
    await fx.seed`
      update memory_access set state = 'overruled', overruled_rules = array[${acme}]::uuid[]
       where memory_id = ${id}`;
    const put = { keys: [acme], key: 'k14', state: 'overruled', person };
    const unsure = { ruleIds: [], unsure: true };
    await expect(decide(id, unsure, null, 'k15')).rejects.toThrow(/someone else/);
    expect(await read(id)).toEqual(put);
    expect(await decide(id, unsure, person, 'k15')).toBe(true);
    expect(await read(id)).toEqual({ ...put, keys: [acme, person], key: 'k15' });
    expect(await personOf(id)).toBe(person);
    expect(await decide(id, { ruleIds: [], unsure: false }, person, 'k16')).toBe(true);
    expect(await read(id)).toEqual({ ...put, key: 'k16' });
  });
});
