import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, withPrincipal } from '@onebrain/db';
import { createTestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { createWorkspaceKey, LocalKeyStore } from '../../src/crypto/index.ts';
import { pgErrorCode } from '../../src/errors.ts';
import { putFile } from '../../src/files/put.ts';
import { proposeImprovement } from '../../src/improvements/propose.ts';
import type { LoopState } from '../../src/loop/guard.ts';
import { createFakeProvider } from '../../src/models/fake.ts';
import type { Ctx, LoopDeps } from '../../src/types.ts';
import { testCaller } from '../helpers.ts';

export type Fixture = Awaited<ReturnType<typeof lifecycleFixture>>;
type RowState = 'waiting' | 'considered' | 'cited';

/**
 * Workspace kenso: admin, a (editor, in acme-team), b (editor, no group), c (viewer, view on
 * clients/acme). clients/acme is restricted with edit for acme-team; notes is open. clients and
 * notes are review folders. The loop is on in direct mode. Memories are rows with one byte of
 * text: nothing here decrypts a memory. Built like loopFixture() in helpers.ts, which has one open
 * folder and no file.
 */
export async function lifecycleFixture() {
  const database = await createTestDatabase();
  const admin = database.connect('admin');
  const seed = admin.$client; // superuser: policies do not apply
  const app = database.connect('app');
  const loop = database.connect('loop');
  const worker = database.connect('worker');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const env = loadEnv({});
  const sent: { name: string; data: unknown }[] = [];
  const queue = {
    send: async (name: string, data: unknown) => {
      sent.push({ name, data });
      return 'job';
    },
    insert: async (name: string, jobs: { data: unknown }[]) => {
      for (const job of jobs) sent.push({ name, data: job.data });
      return null;
    },
  } as unknown as Ctx['queue'];
  const ctx: Ctx = {
    db: app,
    queue,
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env,
  };

  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const workspace = async (slug: string): Promise<string> =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id;
  const ws = await workspace('kenso');
  const otherWs = await workspace('other');
  await admin.transaction((tx) => createWorkspaceKey(tx, ctx, ws));

  const person = async (name: string, role: 'admin' | 'editor' | 'viewer'): Promise<Caller> => {
    const [row] = await seed`
      insert into principals (kind, display_name, email, current_workspace_id)
      values ('user', ${name}, ${`${name}@test`}, ${ws}) returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    return testCaller({
      principalId: row?.id,
      actsAs: row?.id,
      displayName: name,
      email: `${name}@test`,
      workspaceId: ws,
      workspaceSlug: 'kenso',
      role,
      ownerPrincipalId: null,
    });
  };
  const asAdmin = await person('admin', 'admin');
  const asA = await person('a', 'editor');
  const asB = await person('b', 'editor');
  const asC = await person('c', 'viewer');
  const [bot] = await seed`
    insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
    values ('agent', 'a-claude', ${ws}, 'user', ${asA.principalId}) returning id`;
  const asAgent = testCaller({
    principalId: bot?.id,
    kind: 'agent',
    displayName: 'a-claude',
    email: null,
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role: 'editor',
    ownerPrincipalId: asA.principalId,
    actsAs: asA.principalId,
  });

  const nodeId = async (path: string): Promise<string> =>
    (
      await seed`select id from nodes where workspace_id = ${ws} and path = ${path} and deleted_at is null`
    )[0]?.id;
  const version = async (path: string): Promise<number> =>
    Number(
      (await seed`select current_version as v from nodes where id = ${await nodeId(path)}`)[0]?.v ??
        0,
    );
  /** A file the admin writes at version 1. Returns its node id. */
  const file = async (path: string, body = '# Acme\nRenewal is in March.'): Promise<string> => {
    await putFile(ctx, asAdmin, { path, body, baseVersion: 0 });
    return nodeId(path);
  };
  const grant = (
    path: string,
    kind: 'principal' | 'group',
    grantee: string,
    role: 'view' | 'edit',
  ) => seed`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${ws}, id, ${kind}, ${grantee}, ${role} from nodes
     where workspace_id = ${ws} and path = ${path} and deleted_at is null`;

  await file('clients/acme/overview.md');
  await file('notes/readme.md', 'Notes');
  await seed`update nodes set access = 'restricted' where workspace_id = ${ws} and path = 'clients/acme'`;
  // clients and notes are review folders, said here and not left to the default.
  await seed`update nodes set write_policy = 'review' where workspace_id = ${ws} and path in ('clients', 'notes')`;
  const [team] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'acme-team') returning id`;
  const teamId: string = team?.id;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${teamId}, ${asA.principalId})`;
  await grant('clients/acme', 'group', teamId, 'edit');
  await grant('clients/acme', 'principal', asC.principalId, 'view');

  const agentId = await withPrincipal(app, asAdmin, async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`select ensure_loop_agent() as id`);
    return rows[0]?.id as string;
  });
  await seed`update loop_settings set enabled = true, mode = 'direct', monthly_cap_cents = 500, enabled_at = now()
              where workspace_id = ${ws}`;
  const asLoop = testCaller({
    principalId: agentId,
    kind: 'agent',
    displayName: 'one-brain',
    email: null,
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role: null,
    ownerPrincipalId: null,
    actsAs: agentId,
    via: 'worker',
  });
  const deps: LoopDeps = {
    db: loop,
    keys,
    env,
    queue,
    embedder: async () => {
      throw new Error('this test embeds nothing');
    },
    provider: () => createFakeProvider(),
    now: () => new Date(),
  };
  // Every field of LoopState (guard.ts), so a new field fails typecheck here. No key is read:
  // nothing in these tests makes a call. enabledAt and firstEnabledAt are the epoch so every memory
  // counts as new.
  const state: LoopState = {
    workspaceId: ws,
    mode: 'direct',
    endpoint: null,
    hasWorkspaceKey: false,
    workspaceKey: null,
    capCents: 500,
    enabledAt: new Date(0),
    firstEnabledAt: new Date(0),
    agentId,
  };

  /** A memory in a folder, or private to a person. */
  const memory = async (place: { folder?: string; owner?: string }): Promise<string> => {
    const folder = place.folder ? await nodeId(place.folder) : null;
    const [row] = await seed`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, author_principal_id, dedupe_key)
      values (${ws}, ${folder}, ${place.owner ?? null}, ${Buffer.from([0])}, ${agentId}, ${randomUUID()}) returning id`;
    return row?.id;
  };
  const memories = async (
    count: number,
    place: { folder?: string; owner?: string },
  ): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await memory(place));
    return ids;
  };
  /** The memory's row for a node, in a state. */
  const target = (
    memoryId: string,
    node: string,
    rowState: RowState = 'waiting',
    improvementId: string | null = null,
  ) => seed`
    insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
    values (${ws}, ${memoryId}, ${node}, ${rowState}, ${improvementId}, 0.9)
    on conflict (memory_id, node_id) do update
      set state = excluded.state, improvement_id = excluded.improvement_id, considered_version = null`;
  const row = async (memoryId: string, node: string) =>
    (
      await seed`select state, improvement_id, considered_version from memory_targets
                 where memory_id = ${memoryId} and node_id = ${node}`
    )[0];
  /**
   * A pending improvement on the file citing the memories. By the loop agent unless `by` says
   * otherwise; a loop proposal's rows are set cited, as createLoopImprovement leaves them.
   */
  const propose = async (
    path: string,
    memoryIds: string[],
    opts: { by?: Caller; privateTo?: string; sharedBy?: string } = {},
  ): Promise<string> => {
    const by = opts.by ?? asLoop;
    const node = await nodeId(path);
    const baseVersion = await version(path);
    const id = await admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.workspace_id', ${ws}, true),
        set_config('app.principal_id', ${by.principalId}, true), set_config('app.acts_as', ${by.actsAs}, true)`);
      const improvement = await proposeImprovement(tx, ctx, by, {
        nodeId: node,
        baseVersion,
        newBody: '# Acme\nRenewal is in April.',
        title: 'Change the renewal month to April',
        why: '3 sessions say April',
        citations: memoryIds.map((ref) => ({ kind: 'memory' as const, ref })),
      });
      return improvement.id;
    });
    await seed`update improvements set private_to = ${opts.privateTo ?? null}, shared_by = ${opts.sharedBy ?? null}
                where id = ${id}`;
    if (by === asLoop) {
      // The ids as createLoopImprovement stores them. proposeImprovement keeps a ref that is a
      // UUID as it is (propose.ts), so this writes what is already there.
      const citations = memoryIds.map((ref) => ({ kind: 'memory', ref }));
      await seed`update improvements set citations = ${JSON.stringify(citations)}::jsonb where id = ${id}`;
      for (const memoryId of memoryIds) await target(memoryId, node, 'cited', id);
    }
    return id;
  };
  const statusOf = async (improvementId: string): Promise<string> =>
    (await seed`select status from improvements where id = ${improvementId}`)[0]?.status;
  const memoryStatus = async (memoryId: string): Promise<string> =>
    (await seed`select status from memories where id = ${memoryId}`)[0]?.status;
  const audits = (improvementId: string, action: string) => seed`
    select actor_principal_id, detail from audit_events
     where workspace_id = ${ws} and resource_id = ${improvementId} and action = ${action}`;

  return {
    database,
    seed,
    sent,
    app,
    loop,
    worker,
    ctx,
    deps,
    state,
    ws,
    otherWs,
    teamId,
    agentId,
    asAdmin,
    asA,
    asB,
    asC,
    asAgent,
    asLoop,
    nodeId,
    version,
    file,
    grant,
    memory,
    memories,
    target,
    row,
    propose,
    statusOf,
    memoryStatus,
    audits,
    close: () => database.drop(),
  };
}

/** The SQLSTATE a query failed with, or null when it did not fail. */
export const pgCode = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return pgErrorCode(error) ?? 'no code';
  }
};
