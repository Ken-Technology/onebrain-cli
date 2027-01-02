import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { enqueueChunk } from '../../src/chunks/enqueue.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { createLoopImprovement } from '../../src/loop/propose/create.ts';
import { applyGated } from '../../src/loop/propose/direct.ts';
import type { LoopDeps } from '../../src/types.ts';

export type StoredChange = {
  path: string;
  /** The passage the change replaces, and what it puts there. */
  find: string;
  with: string;
  /** The memories it cites, all live and allowed to feed the file. */
  memoryIds: string[];
  title?: string;
  why?: string;
  /** The person a change to a file under their me/ is private to. */
  privateTo?: string;
  /** Already in the file, as its gate left it. Without it the change still waits as deferred. */
  applied?: boolean;
};

/**
 * A change in the database as the loop made one until DEV-32643, and its id: for a test of what
 * becomes of a change that is already there. No step of the loop makes one any more. The loop must
 * have been switched on once, so its one-brain agent exists.
 */
export async function storeLoopChange(
  deps: LoopDeps,
  workspaceId: string,
  change: StoredChange,
): Promise<string> {
  const privateTo = change.privateTo ?? null;
  const made = await withLoop(deps.db, workspaceId, async (tx, agentId) => {
    const [file] = await tx.execute<{
      id: string;
      version: number;
      v_id: string;
      body: Buffer;
    }>(sql`
      select n.id, v.version, v.id as v_id, v.body_enc as body from nodes n
        join file_versions v on v.node_id = n.id and v.version = n.current_version
       where n.path = ${change.path} and n.deleted_at is null
         and (n.visibility = 'workspace' or n.owner_principal_id = ${privateTo})`);
    if (!file) throw new Error(`no file at ${change.path}`);
    const body = await decryptField(
      tx,
      deps,
      workspaceId,
      'file_versions.body_enc',
      file.v_id,
      file.body,
    );
    if (!body.includes(change.find)) throw new Error(`the passage is not in ${change.path}`);
    const { improvementId } = await createLoopImprovement(tx, deps, agentId, {
      nodeId: file.id,
      baseVersion: Number(file.version),
      title: change.title ?? 'Bring the file up to date',
      why: change.why ?? `${change.memoryIds.length} memories say so`,
      newBody: body.replace(change.find, () => change.with),
      memoryIds: change.memoryIds,
      privateTo,
      edits: [{ op: 'replace', find: change.find, with: change.with, memories: change.memoryIds }],
      detail: { kind: 'edit', editsApplied: 1 },
    });
    if (!change.applied) return { improvementId, versionId: null };
    const result = await applyGated(tx, deps, agentId, improvementId);
    if (!result.applied) throw new Error(`the change was not applied: ${result.reason}`);
    const [version] = await tx.execute<{ id: string }>(
      sql`select id from file_versions where node_id = ${file.id} and version = ${result.version}`,
    );
    return { improvementId, versionId: version?.id ?? null };
  });
  if (made.versionId) {
    await enqueueChunk(deps, { workspaceId, ownerKind: 'file_version', ownerId: made.versionId });
  }
  return made.improvementId;
}
