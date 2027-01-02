import { type Caller, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanManage, assertCanWrite } from '../access/index.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import { releaseSkill, releaseSkillAfterDelete, skillIdAbove } from '../skills/index.ts';
import type { Ctx, Node, NodeRow } from '../types.ts';
import { findNode, isPrivatePath, normalizePath, toNodes } from './nodes.ts';
import { assertNotRoot, baseName, isWithin, parentPath } from './paths.ts';

const SKILL_FILE = 'SKILL.md';
// The two unique indexes on a live node's path (packages/db/src/schema.ts).
const PATH_INDEXES = ['nodes_workspace_path_idx', 'nodes_private_path_idx'];
const exists = (path: string) => new DomainError('conflict', `${path} already exists`);
const NO_TARGET = 'The folder to move into was not found';
// The same number is in packages/db/sql/101-move.sql, where the rows are counted.
const MOVE_MAX_NODES = 5_000;
const tooMany = () =>
  new DomainError(
    'conflict',
    `This folder holds more than ${MOVE_MAX_NODES.toLocaleString('en-US')} files and folders, too many to move in one step. Move the folders inside it one at a time, or import a copy at the new path with the CLI: onebrain import <path> --into <folder>`,
  );
// normalizePath's limit (./nodes.ts). A move holds every path under the folder to it too.
const MAX_PATH = 1_024;

type Inside = { skills: number; files: number; rules: number; longest: number };
const NOTHING: Inside = { skills: 0, files: 0, rules: 0, longest: 0 };

/**
 * What a folder carries, itself included: skills, versioned files, folders with their own access or write
 * policy, and the longest path. Live only; row-level security shows the caller all of it.
 */
async function inside(tx: Tx, caller: Caller, nodeId: string): Promise<Inside> {
  const [row] = await tx.execute<Inside>(sql`
    select (count(*) filter (where n.kind = 'skill'))::int as skills,
           (count(*) filter (where n.kind = 'file' and coalesce(n.current_version, 0) > 0))::int as files,
           (count(*) filter (where n.access = 'restricted'
                                   or n.write_policy in ('review', 'direct')))::int as rules,
           coalesce(max(length(n.path)), 0)::int as longest
      from nodes n
     where n.workspace_id = ${caller.workspaceId} and n.deleted_at is null
       and (n.id = ${nodeId} or n.ancestors @> array[${nodeId}]::uuid[])`);
  return row ?? NOTHING;
}

/**
 * POST nodes/move: a file, folder or skill folder to a new path, rename included; `to` is the whole path and
 * its folder must exist. A person only, as place decides who reads it. Outside me/ it needs manage on the
 * node (nodes_guard_flags) and edit on the target, so someone who can only edit under a restricted folder
 * cannot move it out. Never across me/.
 *
 * The id stays, so versions, grants, memories, locks and search rows follow. A skill that files leave or join
 * gets a release. A file is one row; a folder moves with all rows, deleted ones too, through move_subtree
 * (101-move.sql), which checks again, and over 5,000 rows is a 409.
 *
 * A folder that has its own access or write policy, or holds one that has, arrives only where the caller
 * manages; a rename asks nothing of the parent. Never into itself, no path over 1,024 characters. A
 * skill folder keeps its name (SKILL.md must match) and needs no new release; skills never nest. captureFolder
 * and globalPaths follow their folder. `moved` counts live nodes. The route checks the workspace key
 * (keyCheckedCaller).
 */
export async function moveNode(
  ctx: Ctx,
  caller: Caller,
  input: { path: string; to: string },
): Promise<{ node: Node; moved: number }> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const path = normalizePath(input.path);
  const to = normalizePath(input.to);
  assertNotRoot(path);
  assertNotRoot(to);
  requirePath(caller, path);
  requirePath(caller, to);
  if (to === path) {
    throw new DomainError('invalid_request', `${path} is already there`);
  }
  const isPrivate = isPrivatePath(path);
  if (isPrivate !== isPrivatePath(to)) {
    throw new DomainError(
      'invalid_request',
      'A move cannot cross into or out of me/. Private files stay private and shared files stay shared',
    );
  }
  const folder = parentPath(to);
  // A rename stays in its folder: nothing arrives anywhere, so nothing is asked of the folder. A
  // grant on the file alone, under a folder the caller cannot see, is enough.
  const rename = folder === parentPath(path);
  // `to` is not `path` here, so this is a path under it. For a file it names the file as a folder.
  if (isWithin(to, path)) {
    throw new DomainError('invalid_request', 'A folder cannot be moved into itself');
  }

  try {
    return await withPrincipal(ctx.db, caller, async (tx) => {
      const node = await findNode(tx, caller, path);
      // A file with no version yet is a pending proposal for a new file: not there, as in GET tree.
      if (!node || (node.kind === 'file' && !node.currentVersion)) {
        throw await pathNotFound(tx, caller, path, 'Not found');
      }
      const isFile = node.kind === 'file';
      if (!isPrivate) {
        await assertCanManage(tx, caller, node.id);
        // SKILL.md makes its folder a skill (skills/release.ts): moving it would make or unmake one.
        if (isFile && (node.name === SKILL_FILE || baseName(to) === SKILL_FILE)) {
          throw new DomainError(
            'invalid_request',
            'SKILL.md stays in its skill folder under its own name, and no other file can take that name',
          );
        }
        // A live skill's front matter name is its folder's name (checkSkill), so the name stays.
        if (node.kind === 'skill' && baseName(to) !== node.name) {
          throw new DomainError(
            'invalid_request',
            'A skill keeps its folder name: the name in SKILL.md must equal it',
          );
        }
      }
      const carried = isFile ? NOTHING : await inside(tx, caller, node.id);
      // Every live path under the folder stays one that can be typed (normalizePath's limit).
      if (carried.longest - path.length + to.length > MAX_PATH) {
        throw new DomainError(
          'invalid_request',
          'A path under this folder would be longer than 1,024 characters at the new place',
        );
      }
      // The folder it goes to: null for a rename, and for the top of the workspace.
      const parent = rename || folder === '' ? null : await findNode(tx, caller, folder);
      if (!rename) {
        if (folder !== '' && !parent) {
          throw await pathNotFound(tx, caller, to, NO_TARGET);
        }
        if (parent?.kind === 'file') {
          throw new DomainError('invalid_request', `${parent.path} is a file, not a folder`);
        }
        if (!isPrivate) {
          // As createFolder: a folder with its own access or write policy, or that holds one, arrives
          // only where the caller manages. Otherwise edit is enough.
          const check = carried.rules > 0 ? assertCanManage : assertCanWrite;
          await check(tx, caller, parent?.id ?? null);
          if (
            carried.skills > 0 &&
            parent &&
            (parent.kind === 'skill' ||
              (await skillIdAbove(tx, caller.workspaceId, parent.id)) !== null)
          ) {
            throw new DomainError('invalid_request', 'A skill cannot sit inside another skill');
          }
        }
      }
      if (await findNode(tx, caller, to)) {
        throw exists(to);
      }

      // Holds the node and target until commit, lower id first, so two folders moved into each other cannot
      // deadlock. Postgres rechecks the where clause on a waited row, so a deleted one is gone, and the path
      // checks catch a moved one.
      const holdNode = (): Promise<NodeRow[]> =>
        tx
          .select()
          .from(nodes)
          .where(and(eq(nodes.id, node.id), isNull(nodes.deletedAt)))
          .for('update');
      const holdTarget = async (): Promise<NodeRow[]> =>
        parent
          ? tx
              .select()
              .from(nodes)
              .where(and(eq(nodes.id, parent.id), isNull(nodes.deletedAt)))
              .for('share')
          : [];
      const targetFirst = parent !== null && parent.id < node.id;
      const before = targetFirst ? await holdTarget() : [];
      const [held] = await holdNode();
      const [target = null] = targetFirst ? before : await holdTarget();
      if (!held || held.path !== path) {
        throw await pathNotFound(tx, caller, path, 'Not found');
      }
      if (parent && (!target || target.path !== folder)) {
        throw await pathNotFound(tx, caller, to, NO_TARGET);
      }

      const oldSkill = isPrivate ? null : await skillIdAbove(tx, caller.workspaceId, node.id);
      let updated: NodeRow[];
      let count = 1;
      if (isFile) {
        // As the API role, through row-level security: nodes_guard_flags checks manage once more.
        updated = await tx
          .update(nodes)
          .set({
            // A rename leaves parent_id and ancestors unwritten, so the database records no
            // access.change for it (99-access-audit-ancestors.sql watches those two columns).
            ...(rename
              ? {}
              : {
                  parentId: target?.id ?? null,
                  ancestors: target ? [...target.ancestors, target.id] : [],
                }),
            name: baseName(to),
            path: to,
            updatedAt: new Date(),
          })
          .where(eq(nodes.id, node.id))
          .returning();
      } else {
        // Everything under it, deleted rows too, in one definer function (101-move.sql), which
        // checks the caller once more. For a rename the parent is the one it has.
        const parentId = rename ? held.parentId : (target?.id ?? null);
        const [answer] = await tx.execute<{ moved: number | null }>(
          sql`select move_subtree(${node.id}::uuid, ${parentId}::uuid, ${baseName(to)}) as moved`,
        );
        if (answer?.moved === null || answer?.moved === undefined) {
          throw tooMany(); // it changed nothing, and a refusal records no audit event
        }
        count = answer.moved;
        updated = await tx.select().from(nodes).where(eq(nodes.id, node.id));
      }
      const row = updated[0];
      if (!row) {
        throw await pathNotFound(tx, caller, to, 'Not found');
      }
      if (!isPrivate) {
        const newSkill = await skillIdAbove(tx, caller.workspaceId, row.id);
        if (isFile) {
          if (oldSkill && oldSkill !== newSkill) {
            await releaseSkillAfterDelete(tx, ctx, caller, oldSkill);
          }
          if (newSkill) {
            await releaseSkill(tx, ctx, caller, row);
          }
        } else if (carried.files > 0) {
          // A folder of files left a skill, arrived in one, or moved inside one: each skill
          // touched pins its live files again. A skill folder itself is never inside a skill.
          for (const skillId of new Set([oldSkill, newSkill])) {
            if (skillId) await releaseSkillAfterDelete(tx, ctx, caller, skillId);
          }
        }
      }
      // After the update, as updateFolder builds its reply: level and restricted are the new
      // place's. The mover still sees the node: they manage it, or may write where it went.
      const [moved] = await toNodes(tx, [row]);
      if (!moved) {
        throw await pathNotFound(tx, caller, to, 'Not found');
      }
      await recordAudit(tx, caller, {
        action: 'node.move',
        resourceKind: node.kind,
        resourceId: row.id,
        detail: {
          count,
          from: node.parentId,
          to: row.parentId,
          renamed: row.name !== node.name,
        },
      });
      return { node: moved, moved: count };
    });
  } catch (error) {
    // The caller saw nothing at `to` and the database says the path is taken: a node the caller
    // cannot see holds it (404, as createFolder answers), or one made since the check (409).
    const constraint = (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;
    if (pgErrorCode(error) === '23505' && constraint && PATH_INDEXES.includes(constraint)) {
      throw await withPrincipal(ctx.db, caller, async (tx) =>
        (await findNode(tx, caller, to)) ? exists(to) : pathNotFound(tx, caller, to, 'Not found'),
      );
    }
    throw error;
  }
}
