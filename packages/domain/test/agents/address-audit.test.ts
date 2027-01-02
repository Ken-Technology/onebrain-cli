// From a security review (DEV-34828), finding 6, kept as a regression test.
//
// The rule: a domain function that serves a caller starts with requireScope, and records one
// audit event as the last statement of its transaction. setAgentAddress read the agent it answers
// with after its event. This watches the statements of the transaction, in the order they are sent.
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { setAgentAddress } from '../../src/agents/agents.ts';
import { setMemberAddress } from '../../src/identity/members.ts';
import type { Ctx } from '../../src/index.ts';
import { testCaller } from '../helpers.ts';

let database: TestDatabase;
let seed: ReturnType<TestDatabase['connect']>; // superuser
let ctx: Ctx;
let workspaceId: string;
let rootId: string;
let agentId: string;
/** The statements of every transaction since it was last emptied, as text. */
const sent: string[] = [];

async function one(query: SQL): Promise<string> {
  return ((await seed.execute<{ id: string }>(query))[0] as { id: string }).id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin');
  const db = database.connect('app');
  // The same database, with every statement a transaction sends noted before it goes: all of them
  // pass through `unsafe` of the transaction's own client, whichever way Drizzle was asked.
  type Client = { unsafe: (...statement: unknown[]) => unknown };
  const watched = Object.create(db) as typeof db;
  watched.transaction = ((run: (tx: unknown) => Promise<unknown>, config: unknown) =>
    db.transaction((tx) => {
      const session = (tx as unknown as { session: { client: Client } }).session;
      session.client = new Proxy(session.client, {
        get: (target, key) => {
          if (key !== 'unsafe') return Reflect.get(target, key);
          return (...statement: unknown[]) => {
            sent.push(String(statement[0]));
            return target.unsafe(...statement);
          };
        },
      });
      return run(tx);
    }, config as never)) as typeof db.transaction;
  ctx = { db: watched } as unknown as Ctx;
  const org = await one(sql`insert into organizations (name) values ('Kenso') returning id`);
  workspaceId = await one(sql`
    insert into workspaces (organization_id, name, slug, agent_messages)
    values (${org}, 'kenso', 'kenso', true) returning id`);
  rootId = await one(sql`
    insert into principals (kind, email, display_name) values ('user', 'root@test', 'root')
    returning id`);
  await seed.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${workspaceId}, ${rootId}, 'admin')`);
  agentId = await one(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'grok', ${workspaceId}, 'user', ${rootId}) returning id`);
});
afterAll(() => database?.drop());

const root = () =>
  testCaller({
    principalId: rootId,
    email: 'root@test',
    displayName: 'root',
    role: 'admin',
    workspaceId,
    workspaceSlug: 'kenso',
  });
const isEvent = (statement: string | undefined) =>
  /insert into "audit_events"/.test(statement ?? '');

it('setAgentAddress records its event as the last statement, after it read what it answers with', async () => {
  for (const address of ['help-bot', 'help-bot-2', null]) {
    sent.length = 0;
    const agent = await setAgentAddress(ctx, root(), { id: agentId, address });
    expect(agent.address ?? null).toBe(address);
    expect(sent.filter(isEvent)).toHaveLength(1);
    expect([address, isEvent(sent.at(-1))]).toEqual([address, true]);
  }
});

it('setMemberAddress does too', async () => {
  for (const address of ['root-claude', null]) {
    sent.length = 0;
    const member = await setMemberAddress(ctx, root(), { principalId: rootId, address });
    expect(member.address ?? null).toBe(address);
    expect(sent.filter(isEvent)).toHaveLength(1);
    expect([address, isEvent(sent.at(-1))]).toEqual([address, true]);
  }
});
