import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { encryptField } from '../../src/crypto/index.ts';
import { putFile } from '../../src/files/put.ts';
import { testCaller } from '../helpers.ts';
import { loopFixture } from './helpers.ts';

export const OVERVIEW = 'clients/acme/overview.md';
export const OTHER = 'clients/acme/contacts.md';
export type PrivateFixture = Awaited<ReturnType<typeof privateFixture>>;

/**
 * loopFixture (kenso with admin@test, the editors a@test and b@test, the open folder clients/acme,
 * the loop on in direct mode) plus two files with a version, v@test who only views, and a-claude,
 * a@test's own agent.
 */
export async function privateFixture() {
  const fx = await loopFixture();
  const agent = await fx.agentId(); // one-brain
  await putFile(fx.ctx, fx.asA, {
    path: OVERVIEW,
    body: '# Acme\nRenewal is in March.',
    baseVersion: 0,
  });
  await putFile(fx.ctx, fx.asA, { path: OTHER, body: '# Contacts\nNobody yet.', baseVersion: 0 });
  const nodeId = async (path: string) =>
    (
      await fx.one<{ id: string }>(
        sql`select id from nodes where path = ${path} and visibility = 'workspace' and deleted_at is null`,
      )
    ).id;
  const overview = await nodeId(OVERVIEW);
  const other = await nodeId(OTHER);

  const { id: v } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email, current_workspace_id)
    values ('user', 'v@test', 'v@test', ${fx.kenso}) returning id`);
  await fx.admin.execute(
    sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${v}, 'viewer')`,
  );
  const asV: Caller = testCaller({
    ...fx.asA,
    principalId: v,
    actsAs: v,
    displayName: 'v@test',
    email: 'v@test',
    role: 'viewer',
  });
  const { id: aClaude } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${fx.kenso}, 'user', ${fx.a}) returning id`);
  const asAgentOfA: Caller = testCaller({
    ...fx.asA,
    principalId: aClaude,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    role: null,
    ownerPrincipalId: fx.a,
    actsAs: fx.a,
  });

  /** A live memory: private to `owner` (no folder), or in clients/acme when `owner` is null. */
  const memory = (text: string, owner: string | null) =>
    fx.admin.transaction(async (tx) => {
      const id = randomUUID();
      const enc = Buffer.from(
        await encryptField(tx, fx.ctx, fx.kenso, 'memories.text_enc', id, text),
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into memories (id, workspace_id, folder_node_id, owner_principal_id, text_enc, status, author_principal_id, on_behalf_of, dedupe_key)
        values (${id}, ${fx.kenso}, ${owner ? null : fx.folderId}, ${owner}, ${enc}, 'unreviewed', ${agent}, ${owner}, ${randomUUID()})
        returning id`);
      return (row as { id: string }).id;
    });

  /** A memory_targets row for a memory on a node. `ageDays` backdates it. */
  const wait = (
    memoryId: string,
    node = overview,
    opts: { ageDays?: number; score?: number; state?: string } = {},
  ) =>
    fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, score, created_at, updated_at)
      values (${fx.kenso}, ${memoryId}, ${node}, ${opts.state ?? 'waiting'}, ${opts.score ?? 0.9},
              now() - make_interval(days => ${opts.ageDays ?? 0}), now() - make_interval(days => ${opts.ageDays ?? 0}))
      on conflict (memory_id, node_id) do update
        set state = excluded.state, created_at = excluded.created_at, updated_at = excluded.updated_at,
            improvement_id = null, considered_version = null`);

  /** A pending loop proposal on a node, as task 12 writes one: its citations, and the rows `cited`. */
  const propose = (
    node: string,
    memoryIds: string[],
    opts: { privateTo?: string; sharedBy?: string } = {},
  ) =>
    fx.admin.transaction(async (tx) => {
      const newId = randomUUID();
      const enc = async (column: string, text: string) =>
        Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, column, newId, text));
      const [at] = await tx.execute<{ v: number | null }>(
        sql`select current_version as v from nodes where id = ${node}`,
      );
      const [row] = await tx.execute<{ id: string }>(sql`
        insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, citations, proposed_by, private_to, shared_by)
        values (${newId}, ${fx.kenso}, ${node}, ${Number(at?.v ?? 0)},
                ${await enc('improvements.title_enc', 'Change the renewal month to April')},
                ${await enc('improvements.why_enc', '3 private notes say April')},
                ${await enc('improvements.new_body_enc', '# Acme\nRenewal is in April.')},
                ${JSON.stringify(memoryIds.map((ref) => ({ kind: 'memory', ref })))}::jsonb,
                ${agent}, ${opts.privateTo ?? null}, ${opts.sharedBy ?? null})
        returning id`);
      const id = (row as { id: string }).id;
      for (const memoryId of memoryIds) {
        await tx.execute(sql`
          insert into memory_targets (workspace_id, memory_id, node_id, state, score, improvement_id)
          values (${fx.kenso}, ${memoryId}, ${node}, 'cited', 0.9, ${id})
          on conflict (memory_id, node_id) do update set state = 'cited', improvement_id = ${id}`);
      }
      return id;
    });

  /** The row as the database holds it, read as the owner of the database. */
  const row = (id: string) =>
    fx.one<{
      status: string;
      private_to: string | null;
      shared_by: string | null;
      decided_by: string | null;
    }>(sql`select status, private_to, shared_by, decided_by from improvements where id = ${id}`);
  /** Clears what a test left on a node, so the next one starts from nothing waiting and nothing pending. */
  const reset = async () => {
    await fx.admin.execute(sql`delete from memory_targets where workspace_id = ${fx.kenso}`);
    await fx.admin.execute(
      sql`update improvements set status = 'superseded' where workspace_id = ${fx.kenso} and status = 'pending'`,
    );
    await fx.admin.execute(
      sql`update nodes set write_policy = 'inherit', access = 'open' where path = 'clients/acme'`,
    );
    fx.sent.length = 0;
  };
  return {
    ...fx,
    agent,
    overview,
    other,
    v,
    asV,
    aClaude,
    asAgentOfA,
    memory,
    wait,
    propose,
    row,
    reset,
  };
}
