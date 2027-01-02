// DEV-33726: what one page of GET agent-messages reads of agent_messages at 20,000 messages between
// 200 sessions of one person and 20,000 more of one busy agent, all of which every member may read.
// Each statement is the one listMessages itself sends, explained as onebrain_app with the planner
// left alone. What it answers is in apps/api/test/agent-messages-log.test.ts.
import type { Db, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { listMessages } from '../../src/messages/log.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

const MESSAGES = 20_000; // one every 10 seconds back from now
const QUIET = 'quet'; // the address of the agent that has 40 of them
const BUSY = 'busy'; // and of the one that has as many again to itself

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
};

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  const { admin, kenso, agentId, a } = fx;
  await admin.execute(sql`update workspaces set agent_messages = true where id = ${kenso}`);
  // 200 sessions of a@test's agent, the first of them the quiet one, two of its key that is limited to
  // one folder, and the busy one.
  await admin.execute(sql`
    insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, harness,
                                client_session, limited)
    select id, ${kenso}, case n when 1 then ${QUIET} when 203 then ${BUSY} else 's' || n end,
           ${agentId}, ${a}, id, 'claude-code', 'session-' || n, n in (201, 202)
      from (select n, gen_random_uuid() as id from generate_series(1, 203) n) made`);
  // Every 500th message is the quiet agent's, one sent and one received in turn. The text is as
  // long as a short message's, and nobody opens it: the statements are explained.
  await admin.execute(sql`
    with s as (select id, person_id, replace(address, ${QUIET}, 's1') as name from agent_sessions
                where workspace_id = ${kenso})
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, created_at, audience_id)
    select ${kenso}, 'note', 'delivered', f.id, f.person_id, t.id, t.person_id,
           decode(repeat('00', 300), 'hex'), now() - g * interval '10 seconds', ${kenso}
      from generate_series(1, ${MESSAGES}) g
      join s f on f.name = 's' || case when g % 1000 = 0 then 1 else 2 + g % 199 end
      join s t on t.name = 's' || case when g % 1000 = 500 then 1 else 2 + (g * 7 + 3) % 199 end`);
  // Before all of them those of the busy agent, sent and received in turn: whoever looks for one of
  // these among everybody's, from the newest down, reads 20,000 others first.
  await admin.execute(sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, created_at, audience_id)
    select ${kenso}, 'note', 'delivered', case g % 2 when 0 then b.id else o.id end, ${a},
           case g % 2 when 0 then o.id else b.id end, ${a}, decode(repeat('00', 300), 'hex'),
           now() - (${MESSAGES}::int + g) * interval '10 seconds', ${kenso}
      from generate_series(1, ${MESSAGES}) g
      join agent_sessions b on b.workspace_id = ${kenso} and b.address = ${BUSY}
      join agent_sessions o on o.workspace_id = ${kenso} and o.address = 's' || (2 + g % 199)`);
  // And 10 between the sessions of the limited key, spread over the same time.
  await admin.execute(sql`
    insert into agent_messages (workspace_id, kind, state, from_id, from_person_id, to_id,
                                to_person_id, text_enc, created_at, audience_id)
    select ${kenso}, 'note', 'delivered', f.id, ${a}, t.id, ${a}, decode(repeat('00', 300), 'hex'),
           now() - g * interval '40000 seconds', ${a}
      from generate_series(1, 10) g, agent_sessions f, agent_sessions t
     where f.workspace_id = ${kenso} and f.address = 's201'
       and t.workspace_id = ${kenso} and t.address = 's202'`);
  for (const table of ['agent_messages', 'agent_sessions', 'principals', 'workspace_members']) {
    await admin.execute(sql.raw(`analyze ${table}`));
  }
}, 120_000);
afterAll(() => fx?.close());

const dialect = new PgDialect();
/** The one statement of listMessages that reads messages, with an agent and without. */
const PAGE = /from agent_messages m\b/;
const walk = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(walk)];

/** The rows of agent_messages one page reads, kept or not, how it scans them, and how many it answers. */
async function pageOf(
  input: Partial<Parameters<typeof listMessages>[2]>,
  caller = fx.asAgent,
): Promise<{ read: number; scans: string[]; answered: number }> {
  const plans: PlanNode[] = [];
  const explained = (tx: Tx) =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'execute') return Reflect.get(target, prop, receiver);
        return async (query: SQL) => {
          if (!PAGE.test(dialect.sqlToQuery(query).sql)) return target.execute(query);
          const [row] = await target.execute<{ 'QUERY PLAN': unknown }>(
            sql`explain (analyze, format json) ${query}`,
          );
          const raw = row?.['QUERY PLAN'];
          const plan = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { Plan: PlanNode }[];
          plans.push((plan[0] as { Plan: PlanNode }).Plan);
          return [];
        };
      },
    });
  const db = new Proxy(fx.ctx.db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return (run: (tx: Tx) => Promise<unknown>, config?: Parameters<Db['transaction']>[1]) =>
        target.transaction((tx) => run(explained(tx)), config);
    },
  }) as Db;
  await listMessages({ ...fx.ctx, db }, caller, { limit: 50, ...input });
  expect(plans).toHaveLength(1);
  const [plan] = plans as [PlanNode];
  const scans = walk(plan).filter((node) => node['Relation Name'] === 'agent_messages');
  const read = scans.reduce(
    (sum, node) =>
      sum +
      ((node['Actual Rows'] ?? 0) +
        (node['Rows Removed by Filter'] ?? 0) +
        (node['Rows Removed by Index Recheck'] ?? 0)) *
        (node['Actual Loops'] ?? 1),
    0,
  );
  return {
    read,
    scans: scans.map((node) => node['Node Type']),
    answered: plan['Actual Rows'] ?? 0,
  };
}

it('the newest 50 of 40,000 read at most 60 messages', async () => {
  const { read, scans, answered } = await pageOf({});
  console.log(`newest page: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(50);
  expect(scans).not.toContain('Seq Scan');
  expect(read).toBeLessThan(60);
});

it('a page 10,000 messages down reads as few', async () => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    select id from agent_messages where from_person_id = ${fx.a}
     order by created_at desc, id desc offset 9999 limit 1`);
  const { read, scans, answered } = await pageOf({ before: row?.id });
  console.log(`a page 10,000 down: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(50);
  expect(scans).not.toContain('Seq Scan');
  expect(read).toBeLessThan(60);
});

it('with an agent that has 40 messages among them, it reads no more than 100', async () => {
  const { read, scans, answered } = await pageOf({ with: QUIET });
  console.log(`with a quiet agent: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(40);
  expect(scans).not.toContain('Seq Scan');
  expect(read).toBeLessThan(100);
});

it('with an agent that has 20,000 messages of its own, it reads one page of them', async () => {
  const { read, scans, answered } = await pageOf({ with: BUSY });
  console.log(`with a busy agent: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(50);
  expect(scans).not.toContain('Seq Scan');
  expect(read).toBeLessThan(60);
});

it('and as few 10,000 of its messages down', async () => {
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    select m.id from agent_messages m join agent_sessions b on b.id in (m.from_id, m.to_id)
     where b.address = ${BUSY} order by m.created_at desc, m.id desc offset 9999 limit 1`);
  const { read, scans, answered } = await pageOf({ with: BUSY, before: row?.id });
  console.log(`with a busy agent, 10,000 down: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(50);
  expect(scans).not.toContain('Seq Scan');
  expect(read).toBeLessThan(60);
});

// No limit on this one: it walks down everybody's messages until it has found a page of its own. The
// number is here to be compared with.
it('a key limited to one folder, with 10 messages among everybody else’s, gets them', async () => {
  const { read, scans, answered } = await pageOf({}, { ...fx.asAgent, pathPrefix: 'notes' });
  console.log(`a limited key with 10 messages: ${read} read (${scans.join(', ')})`);
  expect(answered).toBe(10);
});
