import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, fileVersions, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { reviewsWrites } from '../access/write-policy.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/index.ts';
import { encryptField, hashField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { assertFileSize } from '../files/size.ts';
import { refuseUntrustedWrite, untrustedWrite } from '../files/untrusted.ts';
import { redactAsync } from '../redaction/async.ts';
import type { RedactionKind } from '../redaction/index.ts';
import { ensureFolder, findNode, insertNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, NodeRow, SkillDetail, SkillRelease } from '../types.ts';
import { checkSkill, readFrontmatter } from './frontmatter.ts';
import { findSkill, type ReleaseRow, readSkill } from './load.ts';
import { releaseSkill, releaseSkillAfterDelete } from './release.ts';
import { describeSkillRelease, loadSkillRelease } from './releases.ts';

const SKILL_FILE = 'SKILL.md';

type Found = Partial<Record<RedactionKind, number>>;
type PublishInput = {
  name: string;
  files: { path: string; body: string; baseVersion: number }[];
  deleted?: string[];
  mode: 'publish' | 'ask'; // ask is refused: taken only so that it never publishes instead
  why?: string;
};
/** A file to write: its path relative to the skill, its redacted body, and what redaction masked. */
type Change = { path: string; body: string; baseVersion: number; found: Found };
type Target = { path: string; node: NodeRow };
type Write = Target & { change: Change };
type Published = { skill: SkillDetail; release: SkillRelease };
type Committed = { reply: Published; versionIds: string[] };

const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const invalid = (message: string) => new DomainError('invalid_request', message);
const constraintOf = (error: unknown) =>
  (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;
/** A version another writer inserted first: the only unique violation that means "the file changed". */
const versionTaken = (error: unknown) =>
  pgErrorCode(error) === '23505' && constraintOf(error) === 'file_versions_unique';

/**
 * Publishing and restoring a skill are a person's, in the app or the CLI. An agent or an AI client
 * changes a skill only with PUT files, and only in a folder an admin set to direct.
 */
function requirePublisher(caller: Caller): void {
  if (reviewsWrites(caller)) {
    throw new DomainError(
      'forbidden',
      'Only a person can publish or restore a skill, in the app or the CLI, not an agent or an AI client',
    );
  }
}

/** A path relative to the skill folder, normalized as every path is. */
function relative(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '') throw invalid('A file needs a path');
  return normalized;
}

/** Everything the request alone decides, before the transaction: paths, sizes, redaction, SKILL.md. */
async function readChanges(
  ctx: Ctx,
  input: PublishInput,
): Promise<{ changes: Change[]; deleted: string[] }> {
  const files = input.files.map((file) => ({ ...file, path: relative(file.path) }));
  const deleted = (input.deleted ?? []).map(relative).sort();
  if (files.length + deleted.length === 0) {
    throw invalid('Give at least one file to write or delete');
  }
  if (input.mode === 'ask' && deleted.length > 0) {
    throw invalid('Ask to publish carries new file bodies only; publish a deletion instead');
  }
  const paths = [...files.map((file) => file.path), ...deleted];
  const twice = paths.find((path, i) => paths.indexOf(path) !== i);
  if (twice !== undefined) throw invalid(`${twice} is named twice`);
  if (deleted.includes(SKILL_FILE)) {
    throw invalid('SKILL.md cannot be deleted by a publish; delete the skill folder instead');
  }
  if (paths.some((path) => path.endsWith(`/${SKILL_FILE}`))) {
    throw invalid('A skill cannot sit inside another skill');
  }
  const changes: Change[] = [];
  for (const file of files) {
    assertFileSize(ctx, file.body); // as sent: before redaction changes its length
    const { text, found } = await redactAsync(file.body, { workers: ctx.env.REDACTION_WORKERS });
    if (file.path === SKILL_FILE) checkSkill(input.name, readFrontmatter(text));
    changes.push({ path: file.path, body: text, baseVersion: file.baseVersion, found });
  }
  return { changes: changes.sort(byPath), deleted };
}

/** The skill by name, or null when the caller sees none: the publish then creates it under skills/. */
async function existingSkill(tx: Tx, caller: Caller, name: string): Promise<ReleaseRow | null> {
  try {
    return await findSkill(tx, caller, name); // checks the workspace key first
  } catch (error) {
    if (error instanceof DomainError && error.code === 'not_found') return null;
    throw error;
  }
}

/** The file node at a path of the skill, created at version 0 when missing. Throws unless the caller may write it. */
async function fileFor(tx: Tx, caller: Caller, full: string, path: string): Promise<NodeRow> {
  requirePath(caller, full);
  let node = await findNode(tx, caller, full);
  if (node) {
    await assertCanWrite(tx, caller, node.id);
  } else {
    // ensureFolder checks write access on the nearest folder that exists before it creates any.
    const slash = full.lastIndexOf('/');
    const parent = await ensureFolder(tx, caller, full.slice(0, slash));
    await assertCanWrite(tx, caller, parent.id);
    node = await insertNode(tx, caller, {
      parentId: parent.id,
      kind: 'file',
      name: full.slice(slash + 1),
      path: full,
      ancestors: [...parent.ancestors, parent.id],
      currentVersion: 0,
    });
  }
  if (node.kind !== 'file') throw invalid(`${path} is a folder`);
  return node;
}

/**
 * Locks the files in path order, before any version is compared, and answers their current
 * versions. The skill folder is locked after them, by the release. A file deleted while this
 * waited is gone: Postgres checks the where clause again on the row it waited for.
 */
async function lockFiles(
  tx: Tx,
  caller: Caller,
  skillPath: string,
  targets: Target[],
): Promise<Map<string, number>> {
  const locked = await tx
    .select({ id: nodes.id, currentVersion: nodes.currentVersion })
    .from(nodes)
    .where(
      and(
        eq(nodes.workspaceId, caller.workspaceId),
        inArray(
          nodes.id,
          targets.map((target) => target.node.id),
        ),
        isNull(nodes.deletedAt),
      ),
    )
    .orderBy(nodes.path)
    .for('update');
  const current = new Map(locked.map((row) => [row.id, row.currentVersion ?? 0]));
  const gone = targets.find((target) => !current.has(target.node.id));
  if (gone) throw await pathNotFound(tx, caller, `${skillPath}/${gone.path}`, 'No such file');
  return current;
}

/** The next version of a file, written by the caller, and its node moved to it. Answers the version's id. */
async function writeVersion(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  nodeId: string,
  version: number,
  body: string,
  changeKind: 'create' | 'edit' | 'restore',
): Promise<string> {
  const id = randomUUID();
  await tx.insert(fileVersions).values({
    id,
    workspaceId: caller.workspaceId,
    nodeId,
    version,
    bodyEnc: await encryptField(tx, ctx, caller.workspaceId, 'file_versions.body_enc', id, body),
    bodyHash: await hashField(tx, ctx, caller.workspaceId, body),
    sizeBytes: Buffer.byteLength(body, 'utf8'),
    changeKind,
    authorPrincipalId: caller.principalId,
    onBehalfOf: caller.ownerPrincipalId,
    via: caller.via,
  });
  await tx
    .update(nodes)
    .set({ currentVersion: version, updatedAt: new Date() })
    .where(eq(nodes.id, nodeId));
  return id;
}

async function lastRelease(tx: Tx, skillId: string): Promise<number> {
  const [row] = await tx.execute<{ v: number }>(
    sql`select coalesce(max(version), 0) as v from skill_versions where node_id = ${skillId}`,
  );
  return Number(row?.v ?? 0);
}

/**
 * Records the one release of a publish or a restore, after every file is written, and answers it
 * as GET skills/{name} and GET skills/{name}/releases show it. The recorder (release.ts) stores
 * the caller as the release's author and how they came.
 */
async function cutRelease(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  name: string,
  skillId: string,
  written: Target[],
  before: number,
): Promise<Published & { version: number }> {
  // The SKILL.md first: for a new skill it turns the folder into one (becomeSkill).
  const file = written.find((target) => target.path === SKILL_FILE) ?? written[0];
  if (file) {
    await releaseSkill(tx, ctx, caller, file.node);
  } else {
    await releaseSkillAfterDelete(tx, ctx, caller, skillId);
  }
  const version = await lastRelease(tx, skillId);
  if (version <= before) throw new Error('The publish recorded no release');
  const { skill } = await readSkill(tx, ctx, caller, name);
  const release = await describeSkillRelease(
    tx,
    caller,
    { id: skillId, path: skill.path },
    version,
  );
  if (!release) throw new Error('The new release holds no file the caller reads');
  return { skill, release, version };
}

/** After the commit, so the worker never looks for a version that is not there yet. A deleted file's version makes it drop the chunks. */
async function queueChunks(ctx: Ctx, caller: Caller, versionIds: string[]): Promise<void> {
  for (const ownerId of versionIds) {
    try {
      await enqueueChunk(ctx, {
        workspaceId: caller.workspaceId,
        ownerKind: 'file_version',
        ownerId,
      });
    } catch (error) {
      // Committed but not searchable until the sweep finds it.
      log.warn('Could not queue chunking', { name: (error as Error).name });
    }
  }
}

/**
 * PUT skills/{name}/files: every changed file of the skill as one release, new files and deletions
 * included. A name the caller sees no skill for creates the skill under skills/. mode 'ask' is
 * refused where it once made a proposal per file, after every other check (DEV-32642).
 */
export async function publishSkill(
  ctx: Ctx,
  caller: Caller,
  input: PublishInput,
): Promise<Published> {
  requireScope(caller, 'write');
  requirePublisher(caller);
  const { changes, deleted } = await readChanges(ctx, input);
  // A person's publish from the CLI or another token, in either mode, as putFile refuses it (D43):
  // only the text a file's new body adds to its body at baseVersion counts, so a skill that quotes
  // an attack as an example may still be published again.
  if (changes.some((change) => untrustedWrite(caller, change.body))) {
    const skill = await withPrincipal(ctx.db, caller, (tx) =>
      existingSkill(tx, caller, input.name),
    );
    const skillPath = skill?.path ?? `skills/${input.name}`;
    for (const change of changes) {
      await refuseUntrustedWrite(
        ctx,
        caller,
        `${skillPath}/${change.path}`,
        change.body,
        change.baseVersion,
      );
    }
  }
  let outcome: Committed;
  try {
    outcome = await withPrincipal(ctx.db, caller, async (tx): Promise<Committed> => {
      const existing = await existingSkill(tx, caller, input.name);
      if (!existing && !changes.some((change) => change.path === SKILL_FILE)) {
        throw invalid('A new skill needs a SKILL.md');
      }
      const skillPath = existing?.path ?? `skills/${input.name}`;
      const written: Write[] = [];
      for (const change of changes) {
        const node = await fileFor(tx, caller, `${skillPath}/${change.path}`, change.path);
        written.push({ path: change.path, node, change });
      }
      const removed: Target[] = [];
      for (const path of deleted) {
        const full = `${skillPath}/${path}`;
        requirePath(caller, full);
        const node = await findNode(tx, caller, full);
        if (node?.kind !== 'file' || !node.currentVersion) {
          throw await pathNotFound(tx, caller, full, 'No such file');
        }
        await assertCanWrite(tx, caller, node.id);
        removed.push({ path, node });
      }
      // A new skill's folder is its SKILL.md's parent, made by ensureFolder above.
      const skillId =
        existing?.id ??
        (written.find((target) => target.path === SKILL_FILE)?.node.parentId as string);

      const current = await lockFiles(tx, caller, skillPath, [...written, ...removed]);
      // `written` is in path order, so this names the first stale file.
      for (const { path, node, change } of written) {
        const now = current.get(node.id) ?? 0;
        if (now !== change.baseVersion) {
          throw new DomainError('conflict', `${path} has changed since baseVersion`, {
            currentVersion: now,
          });
        }
      }
      if (input.mode === 'ask') {
        throw new DomainError(
          'forbidden',
          'A skill change is not held for review any more. Publish it instead.',
        );
      }

      const before = await lastRelease(tx, skillId);
      const versionIds: string[] = [];
      for (const { node, change } of written) {
        const now = current.get(node.id) ?? 0;
        const kind = now === 0 ? 'create' : 'edit';
        versionIds.push(await writeVersion(tx, ctx, caller, node.id, now + 1, change.body, kind));
      }
      if (removed.length > 0) {
        const ids = removed.map((target) => target.node.id);
        // Read before the delete: row-level security hides a deleted node and its versions.
        const last = await tx
          .select({ id: fileVersions.id })
          .from(fileVersions)
          .innerJoin(
            nodes,
            and(eq(nodes.id, fileVersions.nodeId), eq(nodes.currentVersion, fileVersions.version)),
          )
          .where(inArray(nodes.id, ids));
        versionIds.push(...last.map((row) => row.id));
        await tx
          .update(nodes)
          .set({ deletedAt: new Date() })
          .where(and(eq(nodes.workspaceId, caller.workspaceId), inArray(nodes.id, ids)));
      }
      const cut = await cutRelease(tx, ctx, caller, input.name, skillId, written, before);
      const found: Record<string, number> = {};
      for (const { change } of written) {
        for (const [kind, count] of Object.entries(change.found)) {
          found[kind] = (found[kind] ?? 0) + (count ?? 0);
        }
      }
      await recordAudit(tx, caller, {
        action: 'skill.publish',
        resourceKind: 'skill',
        resourceId: skillId,
        detail: {
          version: cut.version,
          written: written.length,
          deleted: removed.length,
          ...(Object.keys(found).length > 0 ? { redacted: found } : {}),
        },
      });
      return { reply: { skill: cut.skill, release: cut.release }, versionIds };
    });
  } catch (error) {
    if (versionTaken(error)) {
      throw new DomainError(
        'conflict',
        'A file of the skill changed while it was being published; reload and try again',
      );
    }
    throw error;
  }
  await queueChunks(ctx, caller, outcome.versionIds);
  return outcome.reply;
}

/**
 * POST skills/{name}/releases/{version}/restore: writes every file of an earlier release back as a
 * new version, unless its current body already equals it, and records one release. Files added
 * after that release stay: a restore never deletes.
 */
export async function restoreSkillRelease(
  ctx: Ctx,
  caller: Caller,
  input: { name: string; version: number },
): Promise<Published> {
  requireScope(caller, 'write');
  requirePublisher(caller);
  const n = input.version;
  let outcome: Committed;
  try {
    outcome = await withPrincipal(ctx.db, caller, async (tx): Promise<Committed> => {
      // 404 for a hidden or missing skill, and for a release with nothing the caller reads.
      // Checks the workspace key first (findSkill).
      const loaded = await loadSkillRelease(tx, ctx, caller, input.name, n);
      const { skill, release, pins } = loaded;
      if (loaded.unreadable > 0) {
        // One message for both causes: a hidden file is not told apart from a deleted one.
        throw invalid(
          `Release ${n} holds a file that was deleted since or that you cannot read, so it cannot be restored as a whole`,
        );
      }
      const bodies = new Map(release.files.map((file) => [file.path, file.body]));
      const targets: (Target & { body: string })[] = [];
      for (const pin of pins) {
        const node = await findNode(tx, caller, `${skill.path}/${pin.path}`);
        if (!node || node.id !== pin.nodeId) {
          throw invalid(`${pin.path} has moved or been replaced since release ${n}`);
        }
        await assertCanWrite(tx, caller, node.id);
        targets.push({ path: pin.path, node, body: bodies.get(pin.path) ?? '' });
      }
      const current = await lockFiles(tx, caller, skill.path, targets);
      // The body hash of each file's current version: hashField is keyed and deterministic.
      const ids = targets.map((target) => target.node.id);
      const rows = await tx
        .select({ nodeId: fileVersions.nodeId, bodyHash: fileVersions.bodyHash })
        .from(fileVersions)
        .innerJoin(
          nodes,
          and(eq(nodes.id, fileVersions.nodeId), eq(nodes.currentVersion, fileVersions.version)),
        )
        .where(inArray(nodes.id, ids));
      const hashes = new Map(rows.map((row) => [row.nodeId, row.bodyHash]));
      const differ: (Target & { body: string })[] = [];
      for (const target of targets) {
        const hash = await hashField(tx, ctx, caller.workspaceId, target.body);
        if (hash !== hashes.get(target.node.id)) differ.push(target);
      }
      if (differ.length === 0) throw invalid(`Every file of release ${n} is already current`);

      const before = await lastRelease(tx, skill.id);
      const versionIds: string[] = [];
      for (const { node, body } of differ) {
        const next = (current.get(node.id) ?? 0) + 1;
        versionIds.push(await writeVersion(tx, ctx, caller, node.id, next, body, 'restore'));
      }
      const cut = await cutRelease(tx, ctx, caller, skill.name, skill.id, differ, before);
      await recordAudit(tx, caller, {
        action: 'skill.restore',
        resourceKind: 'skill',
        resourceId: skill.id,
        detail: { version: cut.version, restoredFrom: n, written: differ.length },
      });
      return { reply: { skill: cut.skill, release: cut.release }, versionIds };
    });
  } catch (error) {
    if (versionTaken(error)) {
      throw new DomainError(
        'conflict',
        'A file of the skill changed while it was being restored; try again',
      );
    }
    throw error;
  }
  await queueChunks(ctx, caller, outcome.versionIds);
  return outcome.reply;
}
