// DEV-35560: agents_unseen() (packages/db/sql/436-agents-unseen-walk.sql), which GET status asks for
// an admin: the team agents nobody looks after of which a memory waits. Whom it names and to whom, and
// that what it reads does not grow with what waits in the workspace.
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getStatus } from '../../src/status.ts';
import { costOf, testCaller } from '../helpers.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addRule } from './helpers.ts';

let fx: LoopFixture;
const ids: Record<string, string> = {};

/** A team agent, which `person` looks after when one is given. */
const teamAgent = async (name: string, person: string | null = null) => {
  const [row] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'workspace', ${person}) returning id`;
  ids[name] = row?.id as string;
  return ids[name];
};
/** A machine of `owner`, which acts for them. */
const machine = async (name: string, owner: Caller): Promise<Caller> => {
  const [row] = await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'user', ${owner.principalId}) returning id`;
  return agentCaller(row?.id as string, owner);
};
const agentCaller = (id: string, owner?: Caller): Caller =>
  testCaller({
    principalId: id,
    kind: 'agent',
    displayName: 'an agent',
    email: null,
    workspaceId: fx.kenso,
    role: owner ? owner.role : null,
    ownerPrincipalId: owner?.principalId ?? null,
    actsAs: owner?.principalId ?? id,
  });

/**
 * `count` memories in the shared folder, each with one key, as the trigger on memories notes them:
 * waiting for whose key it is, or ruled when it is a rule's. With several `keys`, of every 20 one has
 * each of the first ones and the rest the last, side by side in the table. `past`: their valid_to has
 * passed, so they count no more. `age`: how many seconds ago they were saved.
 */
const save = (
  keys: string[],
  count: number,
  { author = keys[0] as string, past = false, age = 0 } = {},
) => fx.sql`
  insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key,
                        status, source_tier, created_at, access_keys, valid_to)
  select ${fx.kenso}, ${fx.folderId}, '\\x00'::bytea, ${author}, gen_random_uuid()::text, 'unreviewed',
         3, now() - make_interval(secs => ${age}::int),
         array[(${keys}::uuid[])[1 + least(i % 20, ${keys.length - 1}::int)]],
         ${past ? fx.sql`now() - interval '1 day'` : fx.sql`null::timestamptz`}
    from generate_series(1, ${count}::int) i`;

const unseen = (caller: Caller) =>
  withPrincipal(fx.ctx.db, caller, async (tx) =>
    (await tx.execute<{ name: string }>(sql`select agents_unseen() as name`)).map(
      (row) => row.name,
    ),
  );
/** The memory_access rows that name the agent, by state. */
const rowsOf = async (name: string) =>
  (
    await fx.sql`select state, count(*)::int as n from memory_access
                  where person_id = ${ids[name] as string} group by state order by state`
  ).map((row) => `${row.n} ${row.state}`);

beforeAll(async () => {
  fx = await loopFixture();
  // Their statistics change only when a test says: the plan with old ones is part of what it holds.
  for (const table of ['memory_access', 'memories', 'principals']) {
    await fx.sql`alter table ${fx.sql(table)} set (autovacuum_enabled = false)`;
  }
  const rule = await addRule(
    { db: fx.admin, keys: fx.keys },
    { workspaceId: fx.kenso, sentence: 'What people are paid', principalIds: [fx.adminId] },
  );
  // Named: something of theirs waits and nobody sees it. The second one's oldest count no more, so
  // it is asked past them.
  await save([await teamAgent('support-bot')], 3);
  await save([await teamAgent('zed-bot')], 2, { past: true, age: 60 });
  await save([ids['zed-bot'] as string], 1);
  // Not named.
  await teamAgent('idle-bot'); // nothing waits
  await save([await teamAgent('past-bot')], 2, { past: true }); // none counts any more
  await save([await teamAgent('kept-bot', fx.a)], 2); // A looks after it, and sees them
  await save([rule], 2, { author: await teamAgent('ruled-bot') }); // a rule's people see them
  // A person decided about them: they have that person's key now, and their rows keep the choice.
  await save([await teamAgent('decided-bot')], 2);
  await fx.sql`update memories set access_keys = array[${fx.adminId}::uuid]
                where access_keys = array[${ids['decided-bot'] as string}::uuid]`;
  await fx.sql`update memory_access set state = 'overruled', decided_by = ${fx.adminId}, decided_at = now()
                where person_id = ${ids['decided-bot'] as string}`;
  await save([fx.a], 2); // a person's own
});
afterAll(() => fx?.close());

it('names the team agents nobody looks after of which a memory waits, by name', async () => {
  // What the fill left, so that each agent is the case its name says.
  expect(await rowsOf('zed-bot')).toEqual(['3 pending']);
  expect(await rowsOf('past-bot')).toEqual(['2 pending']);
  expect(await rowsOf('kept-bot')).toEqual(['2 pending']);
  expect(await rowsOf('ruled-bot')).toEqual(['2 ruled']);
  expect(await rowsOf('decided-bot')).toEqual(['2 overruled']);

  expect(await unseen(fx.asAdmin)).toEqual(['support-bot', 'zed-bot']);
  const { problems } = await getStatus(fx.ctx, fx.asAdmin);
  expect(problems).toContain(
    'Nobody can see some of what support-bot and zed-bot saved: pick who looks after each of them in Agents and keys.',
  );
});

it('names none to anyone but an admin who is a person', async () => {
  const callers = {
    'a member': fx.asA,
    "a member's machine": await machine('as-laptop', fx.asA),
    "the admin's machine": await machine('admins-laptop', fx.asAdmin),
    'the agent itself': agentCaller(ids['support-bot'] as string),
    'an agent somebody looks after': agentCaller(ids['kept-bot'] as string),
  };
  for (const [who, caller] of Object.entries(callers)) {
    expect(await unseen(caller), who).toEqual([]);
    const { problems } = await getStatus(fx.ctx, caller);
    expect(problems.join(' '), who).not.toContain('Nobody can see');
  }
});

it('reads no more when 20,000 more memories wait', async () => {
  const tables = sql`memory_access, memories, principals`;
  const pages = async () =>
    (await withPrincipal(fx.ctx.db, fx.asAdmin, (tx) => costOf(tx, 'select agents_unseen()')))
      .pages;
  // Of every 20 that wait, one for each of three agents and 17 for a person.
  const holders = [ids['support-bot'], ids['zed-bot'], ids['kept-bot'], fx.adminId] as string[];
  // And 40 agents more that hold nothing, as most do: each is asked about, and finds nothing.
  await fx.sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    select 'agent', 'idle-bot-' || i, ${fx.kenso}, 'workspace' from generate_series(1, 40) i`;
  await save(holders, 200);
  await fx.admin.execute(sql`analyze ${tables}`);
  const few = await pages();

  await save(holders, 20_000);
  const stale = await pages(); // with the statistics of a table a hundredth of its size
  await fx.admin.execute(sql`analyze ${tables}`);
  const fresh = await pages();
  expect(await unseen(fx.asAdmin)).toEqual(['support-bot', 'zed-bot']);

  // An index's few pages for each agent nobody looks after, whatever waits: 55 more than before, one
  // for each agent, as the index has a level more. As one join over all that waits it read 80,000
  // pages more here, from the start of memory_access for each agent 14,000, and with every row of an
  // agent sorted first 650.
  const ROOM = 150;
  expect(stale - few, 'with the statistics of before').toBeLessThan(ROOM);
  expect(fresh - few, 'with new statistics').toBeLessThan(ROOM);
});
