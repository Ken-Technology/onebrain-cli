// The loop's database role, tables and agent: 70-loop-tables.sql, 71-loop-role.sql,
// 72-loop-agent.sql and withLoop. Also the unit form of the loop's acceptance step 24.
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentKeys,
  auditEvents,
  type Caller,
  type Db,
  extractions,
  fileVersions,
  LoopNotReady,
  loopSettings,
  memories,
  memoryEvidence,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let loop: Db;
let a: Caller; // admin of workspace a
let m: Caller; // an editor of workspace a, not an admin
let b: Caller; // admin of workspace b, which has no loop rows at all
let agentA: string;
let folderId: string;
let fileId: string;
let sourceA: string;
let memShared: string; // in a's folder
let memPrivate: string; // private to m
let memB: string; // in workspace b
let extractionA: string;

/** The Postgres error under a Drizzle error, or the error itself. */
const pgError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return ((error as { cause?: unknown }).cause ?? error) as {
      code?: string;
      message: string;
      constraint_name?: string;
    };
  }
  throw new Error('Expected the statement to fail');
};

/** 'ok', or the SQLSTATE (or the error's name) the call failed with. */
const code = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause;
    return cause?.code ?? (error as { code?: string }).code ?? (error as Error).name;
  }
};
const inLoop = (workspaceId: string, run: (tx: Tx, agentId: string) => Promise<unknown>) =>
  code(() => withLoop(loop, workspaceId, run));
const raw = (statement: string) => (tx: Tx) => tx.execute(sql.raw(statement));

const ensure = async (caller: Caller): Promise<string> => {
  const [row] = await withPrincipal(app, caller, (tx) =>
    tx.execute<{ id: string }>(sql`select ensure_loop_agent() as id`),
  );
  return row?.id as string;
};
const memory = async (
  workspaceId: string,
  author: string,
  place: { folder?: string; owner?: string },
) => {
  const [row] = await admin.$client`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key)
    values (${workspaceId}, ${place.folder ?? null}, ${place.owner ?? null}, '\\x00', ${author},
            ${randomUUID()})
    returning id`;
  return row?.id as string;
};
const newMemory = (workspaceId: string, agentId: string) => ({
  workspaceId,
  folderNodeId: workspaceId === a.workspaceId ? folderId : null,
  textEnc: Buffer.from([0]),
  authorPrincipalId: agentId,
  dedupeKey: randomUUID(),
  kind: 'fact' as const,
});

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  loop = database.connect('loop');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const client = admin.$client;
  const [member] = await client`
    insert into principals (kind, display_name, email) values ('user', 'm', 'm@test') returning id`;
  await client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${member?.id}, 'editor')`;
  m = { ...a, principalId: member?.id, actsAs: member?.id, role: 'editor', email: 'm@test' };
  await client`
    insert into workspace_keys (workspace_id, wrapped_key, key_ref)
    values (${a.workspaceId}, '\\x00', 'test'), (${b.workspaceId}, '\\x00', 'test')`;
  const [folder] = await client`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
    values (${a.workspaceId}, 'folder', 'clients', 'clients', ${a.principalId}, 'open')
    returning id`;
  folderId = folder?.id;
  const [file] = await client`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       current_version)
    values (${a.workspaceId}, ${folderId}, 'file', 'overview.md', 'clients/overview.md',
            array[${folderId}]::uuid[], ${a.principalId}, 1)
    returning id`;
  fileId = file?.id;
  const [source] = await client`
    insert into source_items (workspace_id, kind, owner_principal_id, content_enc, content_hash)
    values (${a.workspaceId}, 'session', ${m.principalId}, '\\x00', ${randomUUID()})
    returning id`;
  sourceA = source?.id;
  memShared = await memory(a.workspaceId, a.principalId, { folder: folderId });
  memPrivate = await memory(a.workspaceId, m.principalId, { owner: m.principalId });
  memB = await memory(b.workspaceId, b.principalId, { owner: b.principalId });

  agentA = await ensure(a);
  const [extraction] = await client`
    insert into extractions (workspace_id, source_item_id, candidates_enc)
    values (${a.workspaceId}, ${sourceA}, '\\x00') returning id`;
  extractionA = extraction?.id;
  await client`
    insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
    values (${a.workspaceId}, ${memShared}, ${sourceA}, '\\x00'),
           (${a.workspaceId}, ${memPrivate}, ${sourceA}, '\\x00')`;
  await client`
    insert into memory_targets (workspace_id, memory_id, node_id, score)
    values (${a.workspaceId}, ${memShared}, ${fileId}, 0.9),
           (${a.workspaceId}, ${memPrivate}, ${fileId}, 0.8)`;
  await client`
    insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items)
    values (${a.workspaceId}, 'batch-1', 'fake', 'extract', '[]'::jsonb)`;
  await client`
    insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                             output_tokens, cost_microusd)
    values (${a.workspaceId}, 'extract', 'fake', 'fake-1', 1200, 300, 40, 55)`;
});
afterAll(() => database?.drop());

describe('onebrain_loop', () => {
  it('cannot become the owner', async () => {
    const client = postgres(database.loopUrl, { max: 1, onnotice: () => {} });
    try {
      await expect(client`set role onebrain_owner`).rejects.toThrow(/permission denied/);
      await client`reset role`;
      const [who] = await client`select current_user as name`;
      expect(who?.name).toBe('onebrain_loop');
    } finally {
      await client.end({ timeout: 5 });
    }
  });

  it('raises OB001 on a select without the workspace setting', async () => {
    const error = await pgError(loop.$client`select count(*) from memories`);
    expect({ code: error.code, message: error.message }).toEqual({
      code: 'OB001',
      message: 'app.workspace_id is not set',
    });
  });

  it('sees and writes its own workspace only', async () => {
    const seen = await withLoop(loop, a.workspaceId, (tx) =>
      tx.select({ id: memories.id }).from(memories),
    );
    const ids = seen.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([memShared, memPrivate]));
    expect(ids).not.toContain(memB);
    expect(
      await inLoop(a.workspaceId, (tx, agentId) =>
        tx.insert(memories).values(newMemory(b.workspaceId, agentId)),
      ),
    ).toBe('42501');
    const touched = await withLoop(loop, a.workspaceId, (tx) =>
      tx
        .update(memories)
        .set({ status: 'retired' })
        .where(eq(memories.id, memB))
        .returning({ id: memories.id }),
    );
    expect(touched).toEqual([]);
    // The place guard (71-loop-role.sql) answers before the policy's with check does.
    expect(
      await inLoop(a.workspaceId, (tx) =>
        tx.update(memories).set({ workspaceId: b.workspaceId }).where(eq(memories.id, memShared)),
      ),
    ).toBe('OB403');
  });

  it('adds evidence and never changes a row of it', async () => {
    // memory_id decides who reads a quote, so a quote is never moved to another memory.
    for (const statement of [
      `update memory_evidence set memory_id = '${memPrivate}' where memory_id = '${memShared}'`,
      `update memory_evidence set quote_enc = '\\x01'`,
      `update memory_evidence set source_item_id = source_item_id`,
      `insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
         values ('${a.workspaceId}', '${memShared}', '${sourceA}', '\\x01')
         on conflict (memory_id, source_item_id) do update set quote_enc = excluded.quote_enc`,
    ]) {
      expect(await inLoop(a.workspaceId, raw(statement)), statement).toBe('42501');
    }
    // What addEvidence runs: a second quote from the same source changes nothing.
    expect(
      await inLoop(
        a.workspaceId,
        raw(`insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
               values ('${a.workspaceId}', '${memShared}', '${sourceA}', '\\x01')
               on conflict (memory_id, source_item_id) do nothing`),
      ),
    ).toBe('ok');
    const rows = await admin.$client`
      select memory_id, quote_enc from memory_evidence
       where workspace_id = ${a.workspaceId} order by memory_id`;
    expect(rows.map((row) => Buffer.from(row.quote_enc).toString('hex'))).toEqual(['00', '00']);
    expect(rows.map((row) => row.memory_id).sort()).toEqual([memShared, memPrivate].sort());
  });

  it('is refused a delete on every table but memory_links and access_rule_hits', async () => {
    for (const table of [
      'memories',
      'improvements',
      'nodes',
      'file_versions',
      'skill_versions',
      'source_items',
      'audit_events',
      'loop_settings',
      'extractions',
      'memory_evidence',
      'memory_targets',
      'loop_batches',
      'model_usage',
      'model_usage_days',
      'forgotten_memories',
      'loop_orphans',
      'usage_events',
      'item_usage',
      'dream_runs',
      'quality_samples',
      'node_meta',
      'verifier_calibrations',
      'access_rules',
      'memory_access',
    ]) {
      expect(await inLoop(a.workspaceId, raw(`delete from ${table}`)), table).toBe('42501');
    }
  });

  it('is refused the tables that say who may see what', async () => {
    for (const table of [
      'agent_keys',
      'grants',
      'groups',
      'group_members',
      'workspace_members',
      'organizations',
      'organization_members',
    ]) {
      expect(await inLoop(a.workspaceId, raw(`select 1 from ${table} limit 1`)), table).toBe(
        '42501',
      );
    }
  });

  it('has no way into pg-boss and cannot create a temporary table', async () => {
    expect(await inLoop(a.workspaceId, raw('select 1 from pgboss.job limit 1'))).toBe('42501');
    expect(
      await code(() => loop.execute(sql.raw('create temporary table principals (id uuid)'))),
    ).toBe('42501');
  });

  it('holds exactly these table privileges', async () => {
    const rows = await admin.$client`
      select c.relname as "table",
             (select string_agg(x.p, ',' order by x.ord)
                from unnest(array['select', 'insert', 'update', 'delete', 'truncate'])
                     with ordinality as x(p, ord)
               where has_table_privilege('onebrain_loop', c.oid, x.p)) as privileges
        from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
         and (has_table_privilege('onebrain_loop', c.oid, 'select, insert, update, delete, truncate')
              or has_any_column_privilege('onebrain_loop', c.oid, 'select, insert, update'))
       order by 1`;
    expect(Object.fromEntries(rows.map((row) => [row.table, row.privileges]))).toEqual({
      access_rule_hits: 'select,insert,update,delete', // 370-memory-only-tables.sql, like the next
      access_rules: 'select',
      audit_events: 'insert', // 96-loop-audit-insert.sql: the log says who may see what
      chunk_embeddings: 'select',
      chunks: 'select',
      dream_runs: 'select,insert,update', // 110-stier-tables.sql, like the five below
      embedding_settings: 'select',
      extractions: 'select,insert,update',
      file_versions: 'select,insert',
      forgotten_memories: 'select',
      improvements: 'select,insert,update',
      item_usage: 'select',
      loop_batches: 'select,insert,update',
      loop_orphans: 'select',
      loop_settings: 'select',
      memories: 'select,insert,update',
      memory_access: 'select', // 370-memory-only-tables.sql: and a column update of attempts
      memory_evidence: 'select,insert',
      memory_links: 'select,insert,delete', // the loop deletes from this and access_rule_hits only
      // 361-folder-map.sql: the loop notes where the router took a memory, and reads none.
      memory_routes: 'insert',
      memory_targets: 'select,insert,update',
      model_usage: 'select,insert',
      model_usage_days: 'select', // 301-model-usage-days.sql: its triggers write it
      node_meta: 'select', // and a column insert and update, to renew a review
      nodes: 'select,insert,update',
      principals: 'select',
      quality_samples: 'select,insert',
      skill_versions: 'select,insert',
      source_items: 'select',
      usage_events: 'select,insert',
      verifier_calibrations: 'select,insert', // 308-stier-verifier-calibrations.sql: no tenant data
      workspace_keys: 'select',
      workspaces: 'select',
    });
  });

  it('calls the functions granted to it by name, and no other', async () => {
    for (const call of [
      'lock_workspace_key()',
      `effective_write_policy('${folderId}')`,
      'loop_agent_id()',
      'access_rules_active()', // 371-access-keys.sql, like the next
      `set_memory_access('${memShared}', 'ruled', '{}', '${randomUUID()}')`,
    ]) {
      expect(await inLoop(a.workspaceId, raw(`select ${call}`)), call).toBe('ok');
    }
    for (const call of [
      'is_workspace_admin()',
      'ensure_loop_agent()',
      'readable_node_ids()',
      'readable_access_keys()',
      'workspace_key_refs()',
      `create_agent('x', null)`,
      `delete_workspace('${a.workspaceId}')`,
    ]) {
      expect(await inLoop(a.workspaceId, raw(`select ${call}`)), call).toBe('42501');
    }
  });

  it('writes a memory, its evidence and an audit event as the one-brain agent', async () => {
    const written = await withLoop(loop, a.workspaceId, async (tx, agentId) => {
      const [row] = await tx
        .insert(memories)
        .values(newMemory(a.workspaceId, agentId))
        .returning({ id: memories.id });
      const memoryId = row?.id as string;
      await tx.insert(memoryEvidence).values({
        workspaceId: a.workspaceId,
        memoryId,
        sourceItemId: sourceA,
        quoteEnc: Buffer.from([0]),
      });
      await tx.insert(auditEvents).values({
        workspaceId: a.workspaceId,
        actorPrincipalId: agentId,
        action: 'loop.merge',
        resourceKind: 'memory',
        resourceId: memoryId,
        requestId: 'test',
      });
      return { memoryId, agentId };
    });
    expect(written.agentId).toBe(agentA);
    const [event] = await admin.$client`
      select actor_principal_id, seq, hash from audit_events
       where resource_id = ${written.memoryId}`;
    expect(event?.actor_principal_id).toBe(agentA);
    expect(Number(event?.seq)).toBeGreaterThan(0);
    expect(event?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records no audit event as anyone but its agent', async () => {
    expect(
      await inLoop(a.workspaceId, (tx) =>
        tx.insert(auditEvents).values({
          workspaceId: a.workspaceId,
          actorPrincipalId: a.principalId,
          action: 'loop.merge',
          resourceKind: 'memory',
          requestId: 'test',
        }),
      ),
    ).toBe('42501');
  });

  it('reads no audit event: the log holds the before and after of grants, members and keys', async () => {
    // 92-access-audit.sql writes this row when the grant is made, as the superuser here.
    const [grant] = await admin.$client`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${a.workspaceId}, ${folderId}, 'principal', ${m.principalId}, 'edit') returning id`;
    try {
      const [logged] = await admin.$client`
        select count(*)::int as n from audit_events
         where workspace_id = ${a.workspaceId} and action = 'access.change'
           and resource_id = ${grant?.id}`;
      expect(logged?.n).toBe(1);
      for (const statement of [
        'select 1 from audit_events limit 1',
        'select detail from audit_events',
        'select count(*) from audit_events',
        `update audit_events set action = 'x'`,
      ]) {
        expect(await inLoop(a.workspaceId, raw(statement)), statement).toBe('42501');
      }
      // An insert that asks for the row back reads it, so it is refused too.
      expect(
        await inLoop(a.workspaceId, (tx, agentId) =>
          tx
            .insert(auditEvents)
            .values({
              workspaceId: a.workspaceId,
              actorPrincipalId: agentId,
              action: 'loop.merge',
              resourceKind: 'memory',
              requestId: 'test',
            })
            .returning({ id: auditEvents.id }),
        ),
      ).toBe('42501');
    } finally {
      await admin.$client`delete from grants where id = ${grant?.id}`;
    }
    const [policy] = await admin.$client`
      select polcmd from pg_policy
       where polrelid = 'audit_events'::regclass and polname = 'audit_events_loop'`;
    expect(policy?.polcmd).toBe('a'); // insert only
  });

  it('changes only paused_reason and updated_at on the loop settings', async () => {
    expect(
      await inLoop(a.workspaceId, (tx) =>
        tx.update(loopSettings).set({ pausedReason: 'cap', updatedAt: new Date() }),
      ),
    ).toBe('ok');
    expect(
      await inLoop(a.workspaceId, (tx) => tx.update(loopSettings).set({ enabled: true })),
    ).toBe('42501');
    expect(
      await inLoop(a.workspaceId, (tx) => tx.update(loopSettings).set({ agentId: a.principalId })),
    ).toBe('42501');
    await admin.$client`update loop_settings set paused_reason = null`;
  });

  it('never changes where a memory, a node or a proposal sits or who may see it', async () => {
    const [proposal] = await admin.$client`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, proposed_by, private_to)
      values (${a.workspaceId}, ${fileId}, 1, '\\x00', '\\x00', '\\x00', ${agentA},
              ${m.principalId})
      returning id`;
    const [other] = await admin.$client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${a.workspaceId}, 'folder', 'other', 'other', ${a.principalId}, 'restricted')
      returning id`;
    const memSourced = await memory(a.workspaceId, a.principalId, { folder: folderId });
    await admin.$client`
      update memories set source_item_id = ${sourceA} where id = ${memSourced}`;
    const refused: [string, string][] = [
      // A private memory into a shared folder, a shared one to a person, and across workspaces.
      [`memories set folder_node_id = '${folderId}', owner_principal_id = null`, memPrivate],
      [`memories set folder_node_id = '${other?.id}'`, memShared],
      [`memories set owner_principal_id = '${a.principalId}'`, memPrivate],
      [`memories set workspace_id = '${b.workspaceId}'`, memShared],
      // Another source, or none: who the memory came from follows from it.
      [`memories set source_item_id = '${sourceA}'`, memShared],
      [`memories set source_item_id = null`, memSourced],
      // Opening a restricted folder, moving, hiding, handing over and deleting a node.
      [`nodes set access = 'open'`, other?.id],
      [`nodes set write_policy = 'direct'`, other?.id],
      [`nodes set parent_id = '${other?.id}'`, fileId],
      [`nodes set ancestors = array['${other?.id}']::uuid[]`, fileId],
      [`nodes set path = 'other/overview.md'`, fileId],
      [`nodes set visibility = 'private'`, fileId],
      [`nodes set owner_principal_id = '${m.principalId}'`, fileId],
      [`nodes set deleted_at = now()`, fileId],
      [`nodes set workspace_id = '${b.workspaceId}'`, fileId],
      // Publishing a private proposal, naming a consent nobody gave, moving it to another node.
      [`improvements set private_to = null`, proposal?.id],
      [`improvements set shared_by = '${m.principalId}'`, proposal?.id],
      [`improvements set node_id = '${other?.id}'`, proposal?.id],
      [`improvements set workspace_id = '${b.workspaceId}'`, proposal?.id],
    ];
    for (const [change, id] of refused) {
      expect(await inLoop(a.workspaceId, raw(`update ${change} where id = '${id}'`)), change).toBe(
        'OB403',
      );
    }
    // Everything else a loop task writes still goes through, the guarded columns unchanged or
    // written back as they are.
    const allowed: [string, string][] = [
      [
        `memories set status = 'accepted', targeted_at = now(), folder_node_id = folder_node_id`,
        memShared,
      ],
      [`memories set targeted_at = now(), source_item_id = '${sourceA}'`, memSourced],
      [`memories set valid_to = now(), owner_principal_id = '${m.principalId}'`, memPrivate],
      [`nodes set current_version = 2, updated_at = now(), access = access`, fileId],
      [`improvements set status = 'superseded', private_to = '${m.principalId}'`, proposal?.id],
    ];
    for (const [change, id] of allowed) {
      const rows = await withLoop(loop, a.workspaceId, (tx) =>
        tx.execute(sql.raw(`update ${change} where id = '${id}' returning id`)),
      );
      expect(rows, change).toHaveLength(1);
    }
    // The guard holds the loop role only: the owner (migrations, definer functions) is free.
    await admin.$client`update improvements set private_to = null where id = ${proposal?.id}`;
    await admin.$client`
      update memories set status = 'unreviewed', valid_to = null, targeted_at = null
       where id in (${memShared}, ${memPrivate})`;
    await admin.$client`delete from memories where id = ${memSourced}`;
    await admin.$client`update nodes set current_version = 1 where id = ${fileId}`;
    await admin.$client`delete from improvements where id = ${proposal?.id}`;
    await admin.$client`delete from nodes where id = ${other?.id}`;
  });

  it('leaves versions immutable', async () => {
    expect(await inLoop(a.workspaceId, (tx) => tx.update(fileVersions).set({ via: 'x' }))).toBe(
      '42501',
    );
    expect(await inLoop(a.workspaceId, raw(`update skill_versions set version = 2`))).toBe('42501');
  });
});

describe('onebrain_worker', () => {
  it('still cannot insert into memories', async () => {
    expect(
      await code(() =>
        withWorkspaceWorker(worker, a.workspaceId, (tx) =>
          tx.insert(memories).values(newMemory(a.workspaceId, agentA)),
        ),
      ),
    ).toBe('42501');
  });

  it('lets the worker read the loop tables of its workspace and write none', async () => {
    const inWorker = (workspaceId: string, statement: string) =>
      withWorkspaceWorker(worker, workspaceId, (tx) =>
        tx.execute<{ n: number }>(sql.raw(statement)),
      );
    for (const table of [
      'loop_settings',
      'extractions',
      'memory_evidence',
      'memory_targets',
      'loop_batches',
      'model_usage',
      'model_usage_days',
    ]) {
      const count = `select count(*)::int as n from ${table}`;
      expect((await inWorker(a.workspaceId, count))[0]?.n, table).toBeGreaterThan(0);
      expect((await inWorker(b.workspaceId, count))[0]?.n, table).toBe(0);
      expect(await code(() => inWorker(a.workspaceId, `delete from ${table}`)), table).toBe(
        '42501',
      );
    }
    expect(await code(() => inWorker(a.workspaceId, `update extractions set state = 'done'`))).toBe(
      '42501',
    );
  });
});

describe('withLoop', () => {
  it('sets the workspace and the agent for the transaction only', async () => {
    const seen = await withLoop(loop, a.workspaceId, async (tx, agentId) => {
      const [row] = await tx.execute<{ ws: string; principal: string; acts: string }>(sql`
        select app_workspace_id()::text as ws, app_principal_id()::text as principal,
               app_acts_as()::text as acts`);
      return { ws: row?.ws, principal: row?.principal, acts: row?.acts, agentId };
    });
    expect(seen).toEqual({ ws: a.workspaceId, principal: agentA, acts: agentA, agentId: agentA });
    const [after] = await loop.$client`
      select current_setting('app.principal_id', true) as principal,
             current_setting('app.workspace_id', true) as ws`;
    expect([after?.principal ?? '', after?.ws ?? '']).toEqual(['', '']);
  });

  it('throws LoopNotReady for a workspace without a loop agent, before fn runs', async () => {
    let ran = false;
    await expect(
      withLoop(loop, b.workspaceId, async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(LoopNotReady);
    expect(ran).toBe(false);
  });

  it('takes no key lock and no transaction id when read only, and Postgres refuses its writes (DEV-17157)', async () => {
    const opened = (readOnly: boolean) =>
      withLoop(
        loop,
        a.workspaceId,
        async (tx, agentId) => {
          const [row] = await tx.execute<{ xid: string | null }>(
            sql`select pg_current_xact_id_if_assigned()::text as xid`,
          );
          return { agentId, xid: row?.xid != null };
        },
        { readOnly },
      );
    // The key row locked for share gives the transaction an id, which its commit writes to the
    // WAL and waits to flush. Read only, it reads the key's state and takes none.
    expect(await opened(false)).toEqual({ agentId: agentA, xid: true });
    expect(await opened(true)).toEqual({ agentId: agentA, xid: false });
    const write = raw(
      `update loop_settings set updated_at = now() where workspace_id = '${a.workspaceId}'`,
    );
    expect(await code(() => withLoop(loop, a.workspaceId, write, { readOnly: true }))).toBe(
      '25006',
    );
    expect(await inLoop(a.workspaceId, write)).toBe('ok');
  });

  it('refuses a key that is not active and a workspace with no agent when read only too', async () => {
    const r = await seed(admin, 'r');
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref, state)
      values (${r.workspaceId}, '\\x00', 'test', 'revoked')`;
    let ran = false;
    const run = async () => {
      ran = true;
    };
    await expect(withLoop(loop, r.workspaceId, run, { readOnly: true })).rejects.toMatchObject({
      name: 'LoopNotReady',
      reason: 'key_not_active',
    });
    await expect(withLoop(loop, b.workspaceId, run, { readOnly: true })).rejects.toMatchObject({
      name: 'LoopNotReady',
      reason: 'no_agent',
    });
    expect(ran).toBe(false);
  });
});

describe('ensure_loop_agent', () => {
  it('creates one workspace-owned agent named one-brain, once, with no key', async () => {
    expect(await ensure(a)).toBe(agentA);
    const [agent] = await admin.$client`
      select p.kind, p.display_name, p.workspace_id, p.owner_kind, p.owner_principal_id,
             (select count(*)::int from agent_keys k where k.agent_principal_id = p.id) as keys
        from principals p where p.id = ${agentA}`;
    expect({ ...agent }).toEqual({
      kind: 'agent',
      display_name: 'one-brain',
      workspace_id: a.workspaceId,
      owner_kind: 'workspace',
      owner_principal_id: null,
      keys: 0,
    });
    const [settings] = await admin.$client`
      select enabled, agent_id from loop_settings where workspace_id = ${a.workspaceId}`;
    expect({ ...settings }).toEqual({ enabled: false, agent_id: agentA });
    const [seenByApp] = await withPrincipal(app, m, (tx) =>
      tx.execute<{ id: string }>(sql`select loop_agent_id() as id`),
    );
    expect(seenByApp?.id).toBe(agentA);
  });

  it('refuses anyone but a workspace admin', async () => {
    expect(await code(() => ensure(m))).toBe('OB403');
  });

  it('answers 23505 on principals_agent_name_idx when someone else has the name', async () => {
    const d = await seed(admin, 'd');
    await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'one-brain', ${d.workspaceId}, 'workspace')`;
    const error = await pgError(ensure(d));
    expect({ code: error.code, constraint: error.constraint_name }).toEqual({
      code: '23505',
      constraint: 'principals_agent_name_idx',
    });
    const rows = await admin.$client`
      select 1 from loop_settings where workspace_id = ${d.workspaceId}`;
    expect(rows).toHaveLength(0);
  });

  it('lets nobody give the loop agent a key', async () => {
    const key = () => ({
      workspaceId: a.workspaceId,
      agentPrincipalId: agentA,
      keyId: randomBytes(8).toString('hex'),
      secretHash: randomBytes(32).toString('hex'),
      scopes: ['read' as const],
    });
    expect(
      await code(() => withPrincipal(app, a, (tx) => tx.insert(agentKeys).values(key()))),
    ).toBe('OB403');
    expect(await code(() => admin.insert(agentKeys).values(key()))).toBe('OB403');
  });

  it('lets the API role change the settings but never the agent', async () => {
    expect(
      await code(() =>
        withPrincipal(app, a, (tx) => tx.update(loopSettings).set({ mode: 'direct' })),
      ),
    ).toBe('ok');
    expect(
      await code(() =>
        withPrincipal(app, a, (tx) => tx.update(loopSettings).set({ agentId: a.principalId })),
      ),
    ).toBe('OB403');
    expect(
      await code(() =>
        withPrincipal(app, b, (tx) =>
          tx.insert(loopSettings).values({ workspaceId: b.workspaceId, agentId: b.principalId }),
        ),
      ),
    ).toBe('OB403');
  });

  it('lets nobody delete the loop agent, and makes a new one only when the old one is gone', async () => {
    const e = await seed(admin, 'e');
    // withLoop refuses a workspace whose key is not active (task 17): e gets one, like a and b.
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${e.workspaceId}, '\\x00', 'test')`;
    const first = await ensure(e);
    // 96-keep-loop-agent.sql: an admin's delete_agent is refused, and says what to do instead.
    const refused = await pgError(
      withPrincipal(app, e, (tx) => tx.execute(sql`select delete_agent(${first}::uuid)`)),
    );
    expect({ code: refused.code, message: refused.message }).toEqual({
      code: 'OB403',
      message: 'Switch the loop off instead',
    });
    const [kept] = await admin.$client`select deleted_at from principals where id = ${first}`;
    expect(kept?.deleted_at).toBeNull();
    await expect(withLoop(loop, e.workspaceId, async (_tx, agentId) => agentId)).resolves.toBe(
      first,
    );
    // Another workspace agent of the same admin is still deleted.
    const [bot] = await withPrincipal(app, e, (tx) =>
      tx.execute<{ id: string }>(sql`select create_agent('ci-bot', null) as id`),
    );
    const [deleted] = await withPrincipal(app, e, (tx) =>
      tx.execute<{ ok: boolean }>(sql`select delete_agent(${bot?.id}::uuid) as ok`),
    );
    expect(deleted?.ok).toBe(true);
    // Only someone at the database can remove the loop's agent now. ensure_loop_agent still mends that.
    await admin.$client`update principals set deleted_at = now() where id = ${first}`;
    await expect(withLoop(loop, e.workspaceId, async () => 1)).rejects.toBeInstanceOf(LoopNotReady);
    const second = await ensure(e);
    expect(second).not.toBe(first);
    await expect(withLoop(loop, e.workspaceId, async (_tx, agentId) => agentId)).resolves.toBe(
      second,
    );
  });
});

describe('loop_workspaces', () => {
  it('lists the workspaces where the loop is on and the key is active, to the loop role only', async () => {
    const listed = async () =>
      (await loop.$client`select loop_workspaces() as id`).map((row) => row.id);
    expect(await listed()).not.toContain(a.workspaceId); // off
    await admin.$client`
      update loop_settings set enabled = true, monthly_cap_cents = 500
       where workspace_id = ${a.workspaceId}`;
    expect(await listed()).toEqual([a.workspaceId]); // b has no row; d and e are off
    await admin.$client`
      update workspace_keys set state = 'revoked' where workspace_id = ${a.workspaceId}`;
    expect(await listed()).toEqual([]);
    await admin.$client`
      update workspace_keys set state = 'active' where workspace_id = ${a.workspaceId}`;
    expect(await code(() => app.execute(sql`select loop_workspaces()`))).toBe('42501');
    expect(await code(() => worker.execute(sql`select loop_workspaces()`))).toBe('42501');
  });
});

describe('what the API role sees of the loop tables', () => {
  const count = async (caller: Caller, table: string) => {
    const rows = await withPrincipal(app, caller, (tx) =>
      tx.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`)),
    );
    return rows[0]?.n;
  };
  const memoryIds = async (caller: Caller, table: string) => {
    const rows = await withPrincipal(app, caller, (tx) =>
      tx.execute<{ id: string }>(sql.raw(`select memory_id as id from ${table}`)),
    );
    return rows.map((row) => row.id);
  };

  it('shows the four operational tables to workspace admins only', async () => {
    for (const table of [
      'loop_settings',
      'extractions',
      'loop_batches',
      'model_usage',
      'model_usage_days',
    ]) {
      expect(await count(a, table), `${table} for the admin`).toBe(1);
      expect(await count(m, table), `${table} for a member`).toBe(0);
      expect(await count(b, table), `${table} for another workspace`).toBe(0);
    }
    // A member's update sees no row, so it changes none.
    await admin.$client`
      update loop_settings set mode = 'direct' where workspace_id = ${a.workspaceId}`;
    const changed = await withPrincipal(app, m, (tx) =>
      tx.update(loopSettings).set({ mode: 'batch' }).returning({ id: loopSettings.workspaceId }),
    );
    expect(changed).toEqual([]);
    const [settings] = await admin.$client`
      select mode from loop_settings where workspace_id = ${a.workspaceId}`;
    expect(settings?.mode).toBe('direct');
  });

  it('never gives the API role the extraction candidates', async () => {
    expect(
      await code(() =>
        withPrincipal(app, a, (tx) => tx.execute(sql`select candidates_enc from extractions`)),
      ),
    ).toBe('42501');
    expect(await code(() => withPrincipal(app, a, (tx) => tx.select().from(extractions)))).toBe(
      '42501',
    );
    const rows = await withPrincipal(app, a, (tx) =>
      tx.select({ id: extractions.id, state: extractions.state }).from(extractions),
    );
    expect(rows).toEqual([{ id: extractionA, state: 'queued' }]);
  });

  it('shows evidence and targets only with their memory', async () => {
    for (const table of ['memory_evidence', 'memory_targets']) {
      const owner = await memoryIds(m, table);
      expect(owner, `${table} for the owner`).toEqual(
        expect.arrayContaining([memShared, memPrivate]),
      );
      const workspaceAdmin = await memoryIds(a, table);
      expect(workspaceAdmin, `${table} for the admin`).toContain(memShared);
      expect(workspaceAdmin, `${table} for the admin`).not.toContain(memPrivate);
      expect(await memoryIds(b, table), `${table} for another workspace`).toEqual([]);
    }
  });

  it('shows a target only to a caller who reads its node too', async () => {
    // A restricted folder nobody was granted: the admin reads it, the editor m does not.
    const client = admin.$client;
    const [vault] = await client`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${a.workspaceId}, 'folder', 'vault', 'vault', ${a.principalId}, 'restricted')
      returning id`;
    const [secret] = await client`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                         current_version)
      values (${a.workspaceId}, ${vault?.id}, 'file', 'plan.md', 'vault/plan.md',
              array[${vault?.id}]::uuid[], ${a.principalId}, 1)
      returning id`;
    await client`
      insert into memory_targets (workspace_id, memory_id, node_id, score)
      values (${a.workspaceId}, ${memShared}, ${secret?.id}, 0.7)`;
    try {
      const targets = async (caller: Caller) => {
        const rows = await withPrincipal(app, caller, (tx) =>
          tx.execute<{ node_id: string }>(
            sql`select node_id from memory_targets where memory_id = ${memShared} order by node_id`,
          ),
        );
        return rows.map((row) => row.node_id);
      };
      // m reads the memory (it sits in the open folder) and the open file, not the vault's.
      expect(await targets(m)).toEqual([fileId]);
      expect(await targets(a)).toEqual([fileId, secret?.id].sort());
      expect(await targets(b)).toEqual([]);
      // Evidence has no node: it is still seen with its memory alone.
      expect(await memoryIds(m, 'memory_evidence')).toEqual(
        expect.arrayContaining([memShared, memPrivate]),
      );
    } finally {
      await client`delete from memory_targets where node_id = ${secret?.id}`;
      await client`delete from nodes where id in (${secret?.id}, ${vault?.id})`;
    }
  });

  it('lets the API role delete from none of the five, add evidence only as 110 allows, and nobody delete usage', async () => {
    for (const table of [
      'extractions',
      'memory_evidence',
      'memory_targets',
      'loop_batches',
      'model_usage',
      'model_usage_days',
    ]) {
      expect(
        await code(() => withPrincipal(app, a, raw(`delete from ${table}`))),
        `delete ${table}`,
      ).toBe('42501');
    }
    // The one insert the API role has here (110-stier-tables.sql) needs a source the caller reads:
    // sourceA is m's private session, so the admin is refused. stier-tables.test.ts has the rest.
    expect(
      await code(() =>
        withPrincipal(app, a, (tx) =>
          tx.insert(memoryEvidence).values({
            workspaceId: a.workspaceId,
            memoryId: memShared,
            sourceItemId: sourceA,
            quoteEnc: Buffer.from([0]),
          }),
        ),
      ),
    ).toBe('42501');
    expect(await code(() => withPrincipal(app, a, raw(`update model_usage set model = 'x'`)))).toBe(
      '42501',
    );
    // The month's sums the cap reads: written by model_usage's triggers alone (DEV-16060).
    for (const statement of [
      'update model_usage_days set cost_microusd = 0',
      `insert into model_usage_days (workspace_id, day, job_kind, calls, chars_read, input_tokens,
         cached_tokens, output_tokens, cost_microusd)
       values ('${a.workspaceId}', current_date, 'judge', 1, 0, 0, 0, 0, 0)`,
    ]) {
      expect(await code(() => withPrincipal(app, a, raw(statement))), statement).toBe('42501');
      expect(await inLoop(a.workspaceId, raw(statement)), statement).toBe('42501');
    }
    expect(await code(() => withPrincipal(app, a, raw('delete from loop_settings')))).toBe('42501');
  });
});

describe('the loop tables', () => {
  it('check their enum columns, the cap rule, one extraction per window, and the workspace of a link', async () => {
    const sqlAdmin = admin.$client;
    const codes = [
      await pgError(
        sqlAdmin`insert into loop_settings (workspace_id, enabled) values (${b.workspaceId}, true)`,
      ),
      await pgError(
        sqlAdmin`insert into loop_settings (workspace_id, mode) values (${b.workspaceId}, 'bogus')`,
      ),
      await pgError(sqlAdmin`update memories set kind = 'bogus' where id = ${memShared}`),
      await pgError(
        sqlAdmin`insert into extractions (workspace_id, source_item_id) values (${a.workspaceId}, ${sourceA})`,
      ),
      await pgError(sqlAdmin`
        insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
        values (${a.workspaceId}, ${memB}, ${sourceA}, '\\x00')`),
    ].map((error) => error.code);
    expect(codes).toEqual(['23514', '23514', '23514', '23505', '23503']);
  });

  // With no endpoint the default chain runs on the server's key, so a key saved with no endpoint
  // would never be used. Only the settings route kept that state away before; now the table does.
  it('refuse a saved key with no endpoint, on insert and on update', async () => {
    const sqlAdmin = admin.$client;
    const key = randomBytes(12);
    const refused = async (statement: Promise<unknown>) => {
      const error = await pgError(statement);
      return [error.code, error.constraint_name];
    };
    const keyCheck = ['23514', 'loop_settings_key_check'];
    expect(
      await refused(
        sqlAdmin`insert into loop_settings (workspace_id, key_enc) values (${b.workspaceId}, ${key})`,
      ),
    ).toEqual(keyCheck);
    const row = sqlAdmin`workspace_id = ${a.workspaceId}`;
    expect(await refused(sqlAdmin`update loop_settings set key_enc = ${key} where ${row}`)).toEqual(
      keyCheck,
    );
    // A key with its endpoint is fine. Then the endpoint cannot go and leave the key behind.
    await sqlAdmin`update loop_settings set endpoint = 'own', key_enc = ${key} where ${row}`;
    expect(await refused(sqlAdmin`update loop_settings set endpoint = null where ${row}`)).toEqual(
      keyCheck,
    );
    // The API role is held to it too: it is the role that writes these two columns.
    expect(
      await code(() =>
        withPrincipal(app, a, (tx) => tx.update(loopSettings).set({ endpoint: null })),
      ),
    ).toBe('23514');
    // An endpoint with no key (the server pays) and neither of the two are both allowed.
    await sqlAdmin`update loop_settings set key_enc = null where ${row}`;
    await sqlAdmin`update loop_settings set endpoint = null where ${row}`;
    const [after] = await sqlAdmin`select endpoint, key_enc from loop_settings where ${row}`;
    expect(after).toEqual({ endpoint: null, key_enc: null });
  });

  it('null only the link when a batch or an improvement goes', async () => {
    const sqlAdmin = admin.$client;
    const [batch] = await sqlAdmin`
      insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items)
      values (${a.workspaceId}, 'batch-2', 'fake', 'extract', '[]'::jsonb) returning id`;
    await sqlAdmin`update extractions set batch_id = ${batch?.id} where id = ${extractionA}`;
    const [improvement] = await sqlAdmin`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, proposed_by)
      values (${a.workspaceId}, ${fileId}, 1, '\\x00', '\\x00', '\\x00', ${agentA}) returning id`;
    await sqlAdmin`
      update memory_targets set improvement_id = ${improvement?.id}, state = 'cited'
       where memory_id = ${memShared}`;
    await sqlAdmin`delete from loop_batches where id = ${batch?.id}`;
    await sqlAdmin`delete from improvements where id = ${improvement?.id}`;
    const [extraction] = await sqlAdmin`
      select workspace_id, batch_id from extractions where id = ${extractionA}`;
    const [target] = await sqlAdmin`
      select workspace_id, improvement_id from memory_targets where memory_id = ${memShared}`;
    expect([{ ...extraction }, { ...target }]).toEqual([
      { workspace_id: a.workspaceId, batch_id: null },
      { workspace_id: a.workspaceId, improvement_id: null },
    ]);
  });
});

describe('deleting a workspace', () => {
  it('takes every loop row with it, with delete_workspace unchanged', async () => {
    const z = await seed(admin, 'z');
    const sqlAdmin = admin.$client;
    await sqlAdmin`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${z.workspaceId}, '\\x00', 'test')`;
    const agentZ = await ensure(z);
    const [folder] = await sqlAdmin`
      insert into nodes (workspace_id, kind, name, path, owner_principal_id, access)
      values (${z.workspaceId}, 'folder', 'notes', 'notes', ${z.principalId}, 'open') returning id`;
    const [source] = await sqlAdmin`
      insert into source_items (workspace_id, kind, owner_principal_id, content_enc, content_hash)
      values (${z.workspaceId}, 'session', ${z.principalId}, '\\x00', ${randomUUID()}) returning id`;
    const mem = await memory(z.workspaceId, agentZ, { owner: z.principalId });
    const [batch] = await sqlAdmin`
      insert into loop_batches (workspace_id, provider_batch_id, endpoint, kind, items)
      values (${z.workspaceId}, 'batch-z', 'fake', 'draft', '[]'::jsonb) returning id`;
    const [improvement] = await sqlAdmin`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc,
                                new_body_enc, proposed_by, private_to)
      values (${z.workspaceId}, ${folder?.id}, 0, '\\x00', '\\x00', '\\x00', ${agentZ},
              ${z.principalId})
      returning id`;
    await sqlAdmin`
      insert into extractions (workspace_id, source_item_id, batch_id)
      values (${z.workspaceId}, ${source?.id}, ${batch?.id})`;
    await sqlAdmin`
      insert into memory_evidence (workspace_id, memory_id, source_item_id, quote_enc)
      values (${z.workspaceId}, ${mem}, ${source?.id}, '\\x00')`;
    await sqlAdmin`
      insert into memory_targets (workspace_id, memory_id, node_id, score, improvement_id)
      values (${z.workspaceId}, ${mem}, ${folder?.id}, 0.9, ${improvement?.id})`;
    await sqlAdmin`
      insert into model_usage (workspace_id, job_kind, endpoint, model, chars_read, input_tokens,
                               output_tokens, cost_microusd)
      values (${z.workspaceId}, 'draft', 'fake', 'fake-1', 10, 3, 1, 1)`;

    await withPrincipal(app, z, (tx) =>
      tx.execute(sql`select delete_workspace(${z.workspaceId}::uuid)`),
    );

    for (const table of [
      'loop_settings',
      'extractions',
      'memory_evidence',
      'memory_targets',
      'loop_batches',
      'model_usage',
      'model_usage_days',
      'improvements',
      'principals',
    ]) {
      const [left] = await sqlAdmin.unsafe(
        `select count(*)::int as n from ${table} where workspace_id = $1`,
        [z.workspaceId],
      );
      expect(left?.n, table).toBe(0);
    }
  });
});
