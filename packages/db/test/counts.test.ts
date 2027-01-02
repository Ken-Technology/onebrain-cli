// DEV-32571: the numbers of the admin pages (sql/369-counts.sql). Below exact_below() each is exact,
// whatever else the rows it starts from name: a memory that is gone, or one a person took out of the
// rule. From there on it is an estimate, which is near and never below. Here exact_below() is 200.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Caller, type Db, withPrincipal } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const LIMIT = 200;
const FEW = 150;
const MANY = 1_500;
const NOBODY = '00000000-0000-0000-0000-000000000000';

let database: TestDatabase;
let admin: Db;
let app: Db;
let a: Caller;
let folder: string;
let bot: string; // a team agent nobody looks after
let rule: string;
let draft: string; // a new wording of the rule

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  await admin.$client.unsafe(`create or replace function exact_below() returns integer
    language sql immutable parallel safe as $$ select ${LIMIT} $$`);
  a = await seed(admin, 'counts');
});
afterAll(() => database?.drop());

beforeEach(async () => {
  const pg = admin.$client;
  await pg`delete from memories`;
  await pg`delete from source_items`;
  await pg`delete from access_rules`;
  await pg`delete from nodes`;
  await pg`delete from principals where kind = 'agent'`;
  const one = async (query: PromiseLike<Iterable<unknown>>) =>
    ([...(await query)][0] as { id: string }).id;
  folder = await one(pg`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${a.workspaceId}, 'folder', 'team', 'team', ${a.principalId}, 'workspace') returning id`);
  bot = await one(pg`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'support-bot', ${a.workspaceId}, 'workspace') returning id`);
  const make = (state: string, replaces: string | null) =>
    one(pg`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids, replaces_id)
      values (${a.workspaceId}, '\\x00', ${a.principalId}, ${state}, array[${a.principalId}]::uuid[],
              ${replaces}) returning id`);
  rule = await make('active', null);
  draft = await make('draft', rule);
});

/** `n` memories with these keys, of which one in five is gone: retired, or its time is over. */
const memories = async (n: number, keys: string[], more: { state?: string } = {}) => {
  const rows = await admin.$client`
    insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                          access_keys)
    select ${a.workspaceId}, ${folder}, '\\x00', ${bot}, ${randomUUID()} || i, ${keys}::uuid[]
      from generate_series(1, ${n}::int) i returning id`;
  const ids = rows.map((row) => row.id as string);
  await admin.$client`
    update memories set status = 'retired', valid_to = now() where id = any (${ids.slice(0, n / 10)})`;
  await admin.$client`
    update memories set valid_to = now() where id = any (${ids.slice(n / 10, n / 5)})`;
  if (more.state) {
    await admin.$client`update memory_access set state = ${more.state} where memory_id = any (${ids})`;
  }
  return ids;
};
/** Of these memories, every third is one a person took out of the rule: its row still names it. */
const takenOut = async (ids: string[]) => {
  const some = ids.filter((_, i) => i % 3 === 0);
  await admin.$client`
    update memory_access set state = 'overruled', overruled_rules = array[${rule}]::uuid[]
     where memory_id = any (${some})`;
  await admin.$client`update memories set access_keys = '{}' where id = any (${some})`;
};
const verdicts = (ids: string[], said: 'covered' | 'unsure') =>
  admin.$client`
    insert into access_rule_hits (rule_id, memory_id, workspace_id, rule_version, covered, unsure, model)
    select ${draft}, id, ${a.workspaceId}, 1, ${said === 'covered'}, ${said === 'unsure'}, 'model'
      from unnest(${ids}::uuid[]) id`;

type Row = Record<string, number>;
const asAdmin = async (query: ReturnType<typeof sql>) =>
  [...(await withPrincipal(app, a, (tx) => tx.execute<Row>(query)))][0] as Row;
const live = sql`m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())`;
/** What a count of every row says. */
const counted = async (where: ReturnType<typeof sql>) => {
  const [row] = await admin.execute<{ n: number }>(sql`
    select count(*)::int as n from memories m left join memory_access a on a.memory_id = m.id
      left join access_rule_hits h on h.memory_id = m.id where ${live} and ${where}`);
  return row?.n as number;
};
/** Exact when there are few. When there are many, near and not below the limit. */
const expectCount = (found: number | undefined, real: number, n: number) => {
  if (n === FEW) {
    expect(real).toBeLessThan(LIMIT);
    expect(found).toBe(real);
    return;
  }
  expect(real).toBeGreaterThan(LIMIT);
  expect(found).toBeGreaterThanOrEqual(LIMIT);
  // 200 of them stand for all: off by 4% as a rule, and by a quarter about never.
  expect(Math.abs((found as number) - real) / real).toBeLessThan(0.25);
};

describe.each([
  ['few', FEW],
  ['many', MANY],
])('with %s rows', (_, n) => {
  it('counts what a rule covers', async () => {
    await takenOut(await memories(n, [rule]));
    const row = await asAdmin(
      sql`select covered from access_rules_covered() where rule_id = ${rule}`,
    );
    expectCount(row.covered, await counted(sql`${rule}::uuid = any (m.access_keys)`), n);
  });

  it('counts what waits and what the model could not tell about', async () => {
    await memories(n, [bot]);
    await memories(n, [NOBODY], { state: 'unsure' });
    // Decided by a person, so no longer open. One of them holds a person's key again.
    const [again] = await memories(10, [rule], { state: 'overruled' });
    const last = (await memories(10, [rule], { state: 'overruled' })).at(-1) as string;
    await admin.$client`
      update memories set access_keys = access_keys || ${bot}::uuid where id in (${again as string}, ${last})`;
    const row = await asAdmin(sql`select waiting, unsure from access_undecided()`);
    expectCount(row.waiting, await counted(sql`a.state = 'pending'`), n);
    expectCount(row.unsure, (await counted(sql`a.state = 'unsure'`)) + 1, n);
  });

  it('counts what is stuck with an agent', async () => {
    await memories(n, [bot]);
    await memories(20, [a.principalId]);
    const row = await asAdmin(sql`select stuck from agents_stuck() where agent_id = ${bot}`);
    expectCount(row.stuck, await counted(sql`${bot}::uuid = any (m.access_keys)`), n);
  });

  it('counts what a draft would hide, and what removing the rule before it would open', async () => {
    const old = await memories(n, [rule]);
    await takenOut(old);
    const both = await memories(n, [rule]);
    const fresh = await memories(n / 2, []);
    const unsure = await memories(n / 2, [bot], { state: 'unsure' });
    await verdicts([...both, ...fresh], 'covered');
    await verdicts(unsure, 'unsure');
    const row = await asAdmin(sql`select * from access_rule_preview(${draft}::uuid)`);
    // Both kinds together: with few rows, each of the two is below the limit, and so is exact.
    const covered = await counted(sql`h.covered`);
    const open = await counted(sql`h.unsure`);
    const already = await counted(sql`h.covered and ${rule}::uuid = any (m.access_keys)`);
    if (n === FEW) {
      expect(row).toMatchObject({ hides: covered + open, unsure: open, nobody: open, already });
    } else {
      expect(row.hides).toBeGreaterThan(LIMIT);
      expect(Math.abs((row.hides as number) - covered - open) / (covered + open)).toBeLessThan(
        0.25,
      );
      expect(Math.abs((row.unsure as number) - open) / open).toBeLessThan(0.25);
      expect(row.nobody).toBe(row.unsure);
      expect(Math.abs((row.already as number) - already) / already).toBeLessThan(0.35);
    }
    const opens = sql`${rule}::uuid = any (m.access_keys) and h.memory_id is null`;
    expectCount(row.opens, await counted(opens), n);
    const goes = await asAdmin(sql`select opens from access_rule_preview(${rule}::uuid)`);
    const alone = await counted(sql`${rule}::uuid = any (m.access_keys)`);
    if (alone < LIMIT) expect(goes.opens).toBe(alone);
    else expect(Math.abs((goes.opens as number) - alone) / alone).toBeLessThan(0.25);
    expect(row).toMatchObject({ looked: 2 * n, quick: 0 });
  });

  it('counts the sessions that wait, and finds the oldest wait', async () => {
    await admin.$client`
      insert into source_items (workspace_id, kind, folder_node_id, content_enc, content_hash, created_at)
      select ${a.workspaceId}, case when i % 5 = 0 then 'upload' else 'session' end, ${folder}, '\\x00',
             ${randomUUID()} || i, now() - make_interval(mins => i)
        from generate_series(1, ${n}::int) i`;
    await admin.$client`
      insert into extractions (workspace_id, source_item_id, ordinal, state, created_at)
      select s.workspace_id, s.id, o, 'queued', s.created_at from source_items s
       cross join generate_series(0, 2) o`;
    const row = await asAdmin(sql`
      select sessions_waiting, extract(epoch from now() - waiting_since)::int / 60 as minutes
        from status_facts()`);
    expectCount(row.sessions_waiting, (n * 4) / 5, n);
    expect(row.minutes).toBe(n - 1); // the oldest is an upload
  });
});
