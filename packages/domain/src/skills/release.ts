import { randomUUID } from 'node:crypto';
import { type Caller, skillVersions, type Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import type { Ctx, NodeRow } from '../types.ts';
import { checkSkill, readFrontmatter } from './frontmatter.ts';

const SKILL_FILE = 'SKILL.md';
type Lite = { id: string; name: string; path: string; kind: string; parent_id: string | null };

const constraintOf = (error: unknown) =>
  (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;

const duplicate = () =>
  new DomainError('invalid_request', 'A skill with this name already exists in the workspace');

/**
 * Whether a live skill the caller may read holds this node, which they may read too: skillIdAbove's
 * answer as a yes or no. file_item_kind (packages/db/sql/251-file-read.sql) asks the access rule for
 * the node and the skills above it, and never works out the list of everything the caller may read,
 * which skillIdAbove does up to four times (DEV-37209). For the API's role alone: the loop's may not
 * call it.
 */
export async function inSkill(tx: Tx, nodeId: string): Promise<boolean> {
  const [row] = await tx.execute<{ kind: string }>(
    sql`select file_item_kind(${nodeId}::uuid) as kind`,
  );
  return row?.kind === 'skill';
}

/** Called inside the write's transaction after a shared file is written. Records no audit event: the writer does. */
export async function releaseSkill(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  fileNode: NodeRow,
): Promise<void> {
  if (fileNode.visibility === 'private') return; // a SKILL.md under me/ is a plain private file
  // Nearly every file is in no skill, and then this is all it takes. The loop comes with its own role
  // (via worker), which may not ask this: the statements below answer it through that role's policies.
  if (
    fileNode.name !== SKILL_FILE &&
    caller.via !== 'worker' &&
    !(await inSkill(tx, fileNode.id))
  ) {
    return;
  }
  const [file] = await tx.execute<Lite>(
    sql`select id, name, path, kind, parent_id from nodes where id = ${fileNode.id}`,
  );
  if (!file) return;
  const skill =
    file.name === SKILL_FILE
      ? await becomeSkill(tx, ctx, caller, file)
      : await skillAbove(tx, caller.workspaceId, file.id);
  if (skill) await recordRelease(tx, ctx, caller, skill);
}

/** The newest version's body of a file: versions only grow, so this does not depend on current_version. */
async function newestBody(tx: Tx, ctx: Ctx, workspaceId: string, nodeId: string): Promise<string> {
  const [row] = await tx.execute<{ id: string; body_enc: Buffer }>(
    sql`select id, body_enc from file_versions where node_id = ${nodeId} order by version desc limit 1`,
  );
  return row
    ? decryptField(tx, ctx, workspaceId, 'file_versions.body_enc', row.id, row.body_enc)
    : '';
}

/** The nearest live skill folder above a node. nodes.ancestors has no foreign key, so match the workspace too. */
async function skillAbove(tx: Tx, workspaceId: string, nodeId: string): Promise<Lite | undefined> {
  const [row] = await tx.execute<Lite>(sql`
    select s.id, s.name, s.path, s.kind, s.parent_id
    from nodes f join nodes s on s.workspace_id = f.workspace_id and s.id = any(f.ancestors)
    where f.id = ${nodeId} and f.workspace_id = ${workspaceId}
      and s.kind = 'skill' and s.deleted_at is null
    order by length(s.path) desc limit 1`);
  return row;
}

/**
 * The transaction's time, which is created_at of what it writes, and whether a live skill the caller
 * may see holds this node, which they may read: what skillIdAbove answers, as a yes or no. It asks by
 * id through file_item_kind (packages/db/sql/251-file-read.sql), which holds the rows at hand against
 * the access rule. Through the read policy, as skillAbove asks, the answer costs a write the caller's
 * whole readable set (DEV-35560). For the API's role: the loop's may not call it.
 */
export async function clockAndSkill(
  tx: Tx,
  nodeId: string,
): Promise<{ at: Date; inSkill: boolean }> {
  const [row] = await tx.execute<{ at: string; in_skill: boolean }>(
    sql`select now() as at, file_item_kind(${nodeId}::uuid) = 'skill' as in_skill`,
  );
  if (!row) throw new Error('The clock of the transaction did not answer');
  return { at: new Date(row.at), inSkill: row.in_skill };
}

async function becomeSkill(tx: Tx, ctx: Ctx, caller: Caller, file: Lite): Promise<Lite> {
  if (!file.parent_id) {
    throw new DomainError('invalid_request', 'SKILL.md must sit inside a folder, not at the root');
  }
  const [parent] = await tx.execute<Lite>(sql`
    select id, name, path, kind, parent_id from nodes where id = ${file.parent_id} for update`);
  if (!parent) throw new DomainError('not_found', 'No such folder');
  if (await skillAbove(tx, caller.workspaceId, parent.id)) {
    throw new DomainError('invalid_request', 'A skill cannot sit inside another skill');
  }
  const body = await newestBody(tx, ctx, caller.workspaceId, file.id);
  checkSkill(parent.name, readFrontmatter(body));
  const taken = await tx.execute(sql`
    select 1 from nodes
    where workspace_id = ${caller.workspaceId} and kind = 'skill' and name = ${parent.name}
      and id <> ${parent.id} and deleted_at is null limit 1`);
  if (taken.length > 0) throw duplicate();
  if (parent.kind === 'folder') {
    try {
      await tx.execute(
        sql`update nodes set kind = 'skill', updated_at = now() where id = ${parent.id}`,
      );
    } catch (error) {
      if (pgErrorCode(error) === '23505' && constraintOf(error) === 'nodes_skill_name_unique') {
        throw duplicate();
      }
      throw error;
    }
  }
  return { ...parent, kind: 'skill' };
}

/**
 * The id of the live skill a node sits inside, or null. Call it before the node is deleted:
 * row-level security hides a deleted node.
 */
export async function skillIdAbove(
  tx: Tx,
  workspaceId: string,
  nodeId: string,
): Promise<string | null> {
  return (await skillAbove(tx, workspaceId, nodeId))?.id ?? null;
}

/**
 * Called inside a delete's transaction after files in the skill were deleted: records the next
 * release, which pins only the files still live, so a reader of the release no longer gets the
 * deleted ones. When the SKILL.md itself was deleted, the folder goes back to a plain folder
 * instead. Records no audit event: the delete does.
 */
export async function releaseSkillAfterDelete(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  skillId: string,
): Promise<void> {
  const [skill] = await tx.execute<Lite>(sql`
    select id, name, path, kind, parent_id from nodes
    where id = ${skillId} and workspace_id = ${caller.workspaceId} and kind = 'skill'
      and deleted_at is null`);
  if (!skill) return;
  const [skillFile] = await tx.execute(sql`
    select 1 from nodes
    where parent_id = ${skill.id} and name = ${SKILL_FILE} and kind = 'file' and deleted_at is null`);
  if (skillFile) {
    await recordRelease(tx, ctx, caller, skill);
    return;
  }
  // No SKILL.md left: the folder stops being a skill, which frees its name. The old releases stay as
  // history, and a new SKILL.md makes it a skill again with the next release number.
  await tx.execute(
    sql`update nodes set kind = 'folder', updated_at = now() where id = ${skill.id}`,
  );
}

/** Pins every live file of the skill at its newest version as the next release. No SKILL.md, no release. */
async function recordRelease(tx: Tx, ctx: Ctx, caller: Caller, skill: Lite): Promise<void> {
  await tx.execute(sql`select 1 from nodes where id = ${skill.id} for update`);
  const rows = await tx.execute<{ path: string; version_id: string | null }>(sql`
    select f.path,
           (select fv.id from file_versions fv where fv.node_id = f.id order by fv.version desc limit 1) as version_id
    from nodes f
    where f.workspace_id = ${caller.workspaceId} and f.kind = 'file' and f.deleted_at is null
      and ${skill.id} = any(f.ancestors)`);
  const files: Record<string, string> = {};
  for (const row of rows) {
    if (row.version_id) files[row.path.slice(skill.path.length + 1)] = row.version_id;
  }
  const skillFile = files[SKILL_FILE];
  if (!skillFile) return;
  const [versionRow] = await tx.execute<{ body_enc: Buffer }>(
    sql`select body_enc from file_versions where id = ${skillFile}`,
  );
  const body = versionRow
    ? await decryptField(
        tx,
        ctx,
        caller.workspaceId,
        'file_versions.body_enc',
        skillFile,
        versionRow.body_enc,
      )
    : '';
  const raw = readFrontmatter(body)?.raw ?? '';
  const [last] = await tx.execute<{ v: number }>(
    sql`select coalesce(max(version), 0) as v from skill_versions where node_id = ${skill.id}`,
  );
  const releaseId = randomUUID();
  try {
    await tx.insert(skillVersions).values({
      id: releaseId,
      workspaceId: caller.workspaceId,
      nodeId: skill.id,
      version: Number(last?.v ?? 0) + 1,
      files,
      // Who cut it and how, as a file version records them. A release that only drops files has
      // no new file version to read this from.
      authorPrincipalId: caller.principalId,
      via: caller.via,
      frontmatterEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'skill_versions.frontmatter_enc',
        releaseId,
        raw,
      ),
    });
  } catch (error) {
    if (pgErrorCode(error) === '23505' && constraintOf(error) === 'skill_versions_unique') {
      throw new DomainError('conflict', 'The skill has changed; try again');
    }
    throw error;
  }
}
