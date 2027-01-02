import { type Caller, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive } from '../crypto/fields.ts';
import { DomainError } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { isUuid } from '../ids.ts';
import { releaseSkill, skillIdAbove } from '../skills/index.ts';
import type { Ctx, Node, NodeRow } from '../types.ts';
import { toNodes } from './nodes.ts';
import { liveOwners, queueOwners } from './owners.ts';

const SKILL_FILE = 'SKILL.md';

// One answer for everything a caller may not restore: missing, hidden, too old, not a root.
const missing = () => idNotFound('Nothing to restore with this id');
const pathTaken = () =>
  new DomainError(
    'conflict',
    'Something else is at this path now. Move or rename it, then restore.',
    { reason: 'path_taken' },
  );
const nameTaken = () =>
  new DomainError('conflict', 'A skill with this name exists now. Rename it, then restore.', {
    reason: 'name_taken',
  });
// A SKILL.md that was valid in its folder when it was deleted, refused now: the folder changed.
const folderRenamed = () =>
  new DomainError(
    'conflict',
    "The skill's folder was renamed after this file was deleted. Rename the folder back, then restore.",
  );
const insideSkill = () =>
  new DomainError(
    'conflict',
    "The skill's folder is inside another skill now. Move the folder out, then restore.",
  );

/**
 * What a restore owes a skill: a returned file is pinned by its next release, and a restored SKILL.md makes
 * its folder a skill. A restored skill folder has releases. Nothing under me/.
 */
async function releaseAfterRestore(tx: Tx, ctx: Ctx, caller: Caller, root: NodeRow): Promise<void> {
  if (root.visibility === 'private' || root.kind === 'skill') return;
  let file: NodeRow | undefined = root.kind === 'file' ? root : undefined;
  if (root.kind === 'folder' && (await skillIdAbove(tx, caller.workspaceId, root.id))) {
    // Any live file under the folder names the skill above it. Not a SKILL.md if another will
    // do: releaseSkill reads that name as "make my folder a skill".
    [file] = await tx
      .select()
      .from(nodes)
      .where(
        and(
          eq(nodes.workspaceId, caller.workspaceId),
          eq(nodes.kind, 'file'),
          isNull(nodes.deletedAt),
          sql`${nodes.ancestors} @> array[${root.id}::uuid]`,
        ),
      )
      .orderBy(sql`(${nodes.name} = ${SKILL_FILE})`)
      .limit(1);
  }
  if (!file) return;
  const folderId = file.name === SKILL_FILE ? file.parentId : null; // a SKILL.md's folder
  if (folderId) {
    // The folder stopped being a skill when this file was deleted. If another skill took its
    // name meanwhile, or the folder now sits inside a skill, releaseSkill would refuse with a
    // 400: say which conflict it is instead.
    const taken = await tx.execute(sql`
      select 1 from nodes p
        join nodes s on s.workspace_id = p.workspace_id and s.kind = 'skill'
                    and s.deleted_at is null and s.name = p.name and s.id <> p.id
       where p.id = ${folderId} and p.workspace_id = ${caller.workspaceId}
         and p.kind = 'folder' limit 1`);
    if (taken.length > 0) throw nameTaken();
    if (await skillIdAbove(tx, caller.workspaceId, folderId)) throw insideSkill();
  }
  try {
    await releaseSkill(tx, ctx, caller, file);
  } catch (error) {
    // The file passed the skill checks in this folder when it was written, and the checks above
    // cover a taken name and a skill above: what is left is the folder's new name, which the
    // name in the frontmatter no longer equals. 409, as the contract lists for a restore.
    if (folderId && error instanceof DomainError && error.code === 'invalid_request') {
      throw folderRenamed();
    }
    throw error;
  }
}

/**
 * POST deleted/restore: brings back a deleted file, folder or skill with all deleted with it. A person only:
 * edit for a file, manage for folder or skill, owner under me/ (restore_batch, which also guards against the
 * purge); others get the missing 404. 409 when the path or skill name was taken, or the SKILL.md folder was
 * renamed or nested in a skill. Then search chunks are queued again.
 */
export async function restoreNode(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<{ node: Node; restored: number }> {
  requireScope(caller, 'write');
  requirePerson(caller);
  if (!isUuid(input.id)) throw missing();
  const result = await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a release decrypts SKILL.md
    const [batch] = await tx.execute<{
      outcome: 'restored' | 'not_found' | 'path_taken' | 'name_taken';
      restored: number;
      was_deleted_at: Date | string | null;
    }>(sql`select * from restore_batch(${input.id}::uuid)`);
    if (batch?.outcome === 'path_taken') throw pathTaken();
    if (batch?.outcome === 'name_taken') throw nameTaken();
    if (batch?.outcome !== 'restored') throw missing();
    // Live again, so row-level security shows it: the caller holds edit or manage on it.
    const [root] = await tx
      .select()
      .from(nodes)
      .where(and(eq(nodes.id, input.id), isNull(nodes.deletedAt)));
    if (!root) throw missing();
    await releaseAfterRestore(tx, ctx, caller, root);
    // What deleteNode queued for removal, now for indexing. Nothing under a deleted folder was
    // live, so the live rows at and under the root are exactly what came back.
    const owners = await liveOwners(tx, caller.workspaceId, root);
    const [node] = await toNodes(tx, [root]);
    if (!node) throw missing();
    await recordAudit(tx, caller, {
      action: 'node.restore',
      resourceKind: root.kind,
      resourceId: root.id,
      detail: {
        count: Number(batch.restored),
        deletedAt: new Date(batch.was_deleted_at as Date | string).toISOString(),
      },
    });
    return { node, restored: Number(batch.restored), kind: root.kind, owners };
  });

  await queueOwners(ctx, caller.workspaceId, result.kind, result.owners);
  return { node: result.node, restored: result.restored };
}
