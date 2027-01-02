import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { putFile } from '../../src/files/put.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import type { LoopFixture } from './helpers.ts';

let serial = 0;

/** A file written by a person (a@test unless `as` says otherwise). Answers its node id. */
export async function addFile(
  fx: LoopFixture,
  path: string,
  body: string,
  as = fx.asA,
): Promise<string> {
  await putFile(fx.ctx, as, { path, body, baseVersion: 0 });
  return (
    await fx.one<{ id: string }>(
      sql`select id from nodes where path = ${path} and deleted_at is null`,
    )
  ).id;
}

/**
 * A memory the loop saved from a new session, with one quote: in `folderId` (default clients/acme),
 * or private to `owner` when `folderId` is null. `daysAgo` backdates the session, not the memory.
 */
export async function addMemory(
  fx: LoopFixture,
  text: string,
  opts: { folderId?: string | null; owner?: string; daysAgo?: number } = {},
): Promise<string> {
  const folderId = opts.folderId === undefined ? fx.folderId : opts.folderId;
  const quote = `quote ${++serial}: ${text}`;
  const sourceItemId = await fx.addSource(`user: ${quote}`, {
    folderId,
    owner: opts.owner,
    ageMinutes: (opts.daysAgo ?? 0) * 1440,
  });
  const saved = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text,
      kind: 'fact',
      folderNodeId: folderId,
      ownerPrincipalId: folderId ? null : (opts.owner ?? fx.a),
      sourceItemId,
      quote,
    }),
  );
  return saved.memoryId;
}

/** A memory_targets row: the memory waits on the node, or is in another state there. `daysAgo` backdates the row. */
export async function addTarget(
  fx: LoopFixture,
  memoryId: string,
  nodeId: string,
  opts: {
    state?: 'waiting' | 'considered' | 'cited';
    score?: number;
    daysAgo?: number;
    consideredVersion?: number;
  } = {},
): Promise<void> {
  await fx.admin.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, score, considered_version, created_at, updated_at)
    values (${fx.kenso}, ${memoryId}, ${nodeId}, ${opts.state ?? 'waiting'}, ${opts.score ?? 0.8},
            ${opts.consideredVersion ?? null}, now() - make_interval(days => ${opts.daysAgo ?? 0}),
            now() - make_interval(days => ${opts.daysAgo ?? 0}))`);
}

/** A restricted top-level review folder nobody was granted: only workspace admins read it. Answers its node id. */
export async function addRestrictedFolder(fx: LoopFixture, name: string): Promise<string> {
  return (
    await fx.one<{ id: string }>(sql`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${fx.kenso}, null, 'folder', ${name}, ${name}, '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'review')
      returning id`)
  ).id;
}
