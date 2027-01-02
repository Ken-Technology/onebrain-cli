import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, fileVersions, nodes, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { explicitWritePolicy, peopleOnly, reviewsWrites } from '../access/write-policy.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { enqueueChunk } from '../chunks/index.ts';
import { encryptField, hashField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { redactAsync } from '../redaction/async.ts';
import type { Redacted } from '../redaction/index.ts';
import { clockAndSkill, releaseSkill } from '../skills/index.ts';
import {
  assertPrivateAllowed,
  ensureFolder,
  findNode,
  insertNode,
  isPrivatePath,
  normalizePath,
} from '../tree/nodes.ts';
import type { Citation, Ctx, File, NodeRow } from '../types.ts';
import { countGuardEvent, guardDetail, largeDeletionError, largeDeletionOf } from './guard.ts';
import { loadOriginal, loadRefs, toFile } from './shape.ts';
import { assertFileSize, byteSize } from './size.ts';
import { refuseUntrustedWrite } from './untrusted.ts';

export type FileWriteInput = {
  path: string;
  body: string;
  baseVersion: number;
  visibility?: 'workspace' | 'private';
  changeKind?: 'import'; // recorded on the version; otherwise 'create' or 'edit'
  allowLargeDeletion?: boolean; // an import's only: it may remove most of the file
  // What a proposal carried. Still taken, so an older client's write is answered, and not stored.
  title?: string;
  why?: string;
  citations?: Citation[];
  propose?: boolean; // refused: taken only so that a write that asks for review never applies
};
type Written = { file: File; versionId: string };
/**
 * Runs inside the write's transaction, for an applied write only. `found` is what redaction masked: an upload
 * keeps no original then.
 */
export type FileWriteHooks = {
  /** After the file is locked and its baseVersion checked, before the version is inserted. */
  beforeVersion?: (
    tx: Tx,
    node: NodeRow,
    version: number,
    found: Redacted['found'],
  ) => Promise<void>;
  /** After the file.write event: the last statements of the transaction. */
  afterVersion?: (
    tx: Tx,
    node: NodeRow,
    version: number,
    found: Redacted['found'],
  ) => Promise<void>;
};

const SKILL_FILE = 'SKILL.md';
const stale = (currentVersion: number) =>
  new DomainError('conflict', 'The file has changed since baseVersion', { currentVersion });

/**
 * Whether only a person may change a shared file: a policy above decides; without one a plain file is direct,
 * but a skill is a prompt every agent follows, so agents may not write its SKILL.md, a new one, or anything
 * under it.
 */
async function onlyPeopleChange(tx: Tx, node: NodeRow): Promise<boolean> {
  const explicit = await explicitWritePolicy(tx, node.id);
  if (explicit !== null) return explicit === 'review';
  return node.name === SKILL_FILE || (await clockAndSkill(tx, node.id)).inSkill;
}

/**
 * PUT files: a new version or a refusal; nothing is held for a person. Agents and MCP are refused (403) in
 * review folders and skills without a policy, and any write with propose is. Their removal of most of a shared
 * file is refused (409 large_deletion) unless an import sends allowLargeDeletion. Text instructing an AI is
 * refused (422 untrusted_content) except from a person in the web app.
 *
 * The path decides visibility: me/ private, else shared; a contradicting `visibility` is invalid_request. A
 * workspace agent has no me/. Under me/ no write access is checked.
 */
export async function putFile(ctx: Ctx, caller: Caller, input: FileWriteInput): Promise<File> {
  return (await writeFileVersion(ctx, caller, input)).file;
}

/**
 * The one write path of a file version, used by putFile and putOriginal (with hooks), so uploads pass the
 * same checks, lock and record the same file.write. A throwing hook rolls back. Chunking is queued after
 * commit.
 */
export async function writeFileVersion(
  ctx: Ctx,
  caller: Caller,
  input: FileWriteInput,
  hooks: FileWriteHooks = {},
): Promise<Written> {
  requireScope(caller, 'write');
  const path = normalizePath(input.path);
  if (path === '') {
    throw new DomainError('invalid_request', 'A file needs a path');
  }
  const isPrivate = isPrivatePath(path);
  if (input.visibility === 'private' && !isPrivate) {
    throw new DomainError('invalid_request', 'Private files live under me/');
  }
  if (input.visibility === 'workspace' && isPrivate) {
    throw new DomainError('invalid_request', 'Everything under me/ is private');
  }
  if (input.propose === true && isPrivate) {
    throw new DomainError(
      'invalid_request',
      'Nothing under me/ is reviewed: write it without propose',
    );
  }
  assertPrivateAllowed(caller, path);
  requirePath(caller, path);
  assertFileSize(ctx, input.body); // as sent: before redaction changes its length
  // On a worker thread for a long body, with the same result: a 1 MB body held the event loop
  // for about half a second (hardening 36).
  const { text: body, found } = await redactAsync(input.body, {
    workers: ctx.env.REDACTION_WORKERS,
  });
  // Before the transaction: a refusal takes no lock and creates no node or folder. Only what the
  // write adds to the body of baseVersion counts.
  await refuseUntrustedWrite(ctx, caller, path, body, input.baseVersion);

  let written: Written;
  try {
    written = await withPrincipal(ctx.db, caller, async (tx): Promise<Written> => {
      const slash = path.lastIndexOf('/');
      // A file the caller sees needs no folder walk: a grant on it, or on a folder under a
      // restricted one they cannot see, still lets them write it.
      let node = await findNode(tx, caller, path);
      const existed = node !== null;
      // Whether this transaction inserted the file's row. Nobody else sees it before the commit, so
      // there is nothing to lock, and it holds its first version already.
      let made = false;
      if (!node) {
        // Outside me/, ensureFolder checks write access on the nearest folder that exists before
        // it creates any. Under me/ nothing is checked: findNode only returns the caller's own nodes.
        const parent = slash === -1 ? null : await ensureFolder(tx, caller, path.slice(0, slash));
        if (!isPrivate) {
          await assertCanWrite(tx, caller, parent?.id ?? null);
        }
        const id = randomUUID();
        node = await insertNode(tx, caller, {
          id,
          parentId: parent?.id ?? null,
          kind: 'file',
          name: path.slice(slash + 1),
          path,
          ancestors: parent ? [...parent.ancestors, parent.id] : [],
          currentVersion: 1,
          updatedAt: new Date(),
        });
        made = node.id === id;
      } else if (!isPrivate) {
        await assertCanWrite(tx, caller, node.id);
      }
      if (node.kind !== 'file') {
        throw new DomainError('invalid_request', `${path} is a folder`);
      }

      // An agent key writing an existing file may count toward its pause, so take the key row lock before the
      // file's, as deleteNode and forget do, or they can deadlock. A new file has nothing to shrink.
      if (existed && caller.kind === 'agent' && caller.keyId !== undefined) {
        await tx.execute(sql`
          select 1 from agent_keys
           where key_id = ${caller.keyId} and workspace_id = ${caller.workspaceId}
             for update`);
      }

      // Holds the file until this transaction ends, so a second writer on the same baseVersion
      // waits here and then sees the version this one wrote. A file deleted while this waited is
      // gone: Postgres checks the where clause again on the row it waited for.
      let current = 0;
      if (!made) {
        const locked: NodeRow[] = await tx
          .select()
          .from(nodes)
          .where(and(eq(nodes.id, node.id), isNull(nodes.deletedAt)))
          .for('update');
        if (!locked[0]) {
          throw await pathNotFound(tx, caller, path, 'No such file');
        }
        node = locked[0];
        current = locked[0].currentVersion ?? 0;
      }
      if (input.baseVersion !== current) {
        throw stale(current);
      }

      // Each of these waited for a person's yes before, so none of them may apply now. Asking for
      // review is refused to everyone: writing it live would do what the caller asked not to.
      const waited =
        input.propose === true ||
        (reviewsWrites(caller) && !isPrivate && (await onlyPeopleChange(tx, node)));
      // An import hears it before the guard below, which would tell it to send the file again with
      // allowLargeDeletion: here that is refused as well.
      const imported = input.changeKind === 'import';
      if (waited && imported) throw peopleOnly();
      // The large-deletion guard: an agent or MCP write removing most of a file. Refused outside me/ unless
      // an import means it (rollback, nothing counted); under me/ applied and counted below.
      const shrink = reviewsWrites(caller)
        ? await largeDeletionOf(tx, ctx, caller, node.id, current, body)
        : null;
      if (shrink && !isPrivate && !(imported && input.allowLargeDeletion === true)) {
        throw largeDeletionError(path, shrink, imported);
      }
      if (waited) throw peopleOnly();

      const version = current + 1;
      await hooks.beforeVersion?.(tx, node, version, found);
      const changeKind = input.changeKind ?? (current === 0 ? 'create' : 'edit');
      const versionId = randomUUID();
      const row = {
        id: versionId,
        workspaceId: caller.workspaceId,
        nodeId: node.id,
        version,
        bodyEnc: await encryptField(
          tx,
          ctx,
          caller.workspaceId,
          'file_versions.body_enc',
          versionId,
          body,
        ),
        bodyHash: await hashField(tx, ctx, caller.workspaceId, body),
        changeKind,
        authorPrincipalId: caller.principalId,
        onBehalfOf: caller.ownerPrincipalId,
        via: caller.via,
        sizeBytes: byteSize(body), // the stored body, after redaction
      } satisfies typeof fileVersions.$inferInsert;
      // Nothing back, as insertNode: the read policy would build the caller's readable set.
      await tx.insert(fileVersions).values(row);
      if (!made) {
        const updated: NodeRow[] = await tx
          .update(nodes)
          .set({ currentVersion: version, updatedAt: new Date() })
          .where(eq(nodes.id, node.id))
          .returning();
        node = updated[0] as NodeRow;
      }
      // After the insert, whose guard on the folder waits for a folder becoming a skill.
      const { at, inSkill } = await clockAndSkill(tx, node.id);
      // A SKILL.md under me/ is a plain private file.
      if (!isPrivate && (node.name === SKILL_FILE || inSkill)) {
        await releaseSkill(tx, ctx, caller, node);
      }

      const refs = await loadRefs(tx, [
        row.authorPrincipalId,
        ...(row.onBehalfOf ? [row.onBehalfOf] : []),
      ]);
      const original = made ? null : await loadOriginal(tx, node.id, version);
      const redacted = Object.keys(found).length > 0 ? { redacted: found } : {};
      // Reached with a large deletion only under me/, or by an import that said it means to:
      // applied, counted, and named on the event.
      if (shrink) {
        await countGuardEvent(tx, caller);
      }
      await recordAudit(tx, caller, {
        action: 'file.write',
        resourceKind: 'file',
        resourceId: node.id,
        detail: {
          version,
          changeKind,
          ...redacted,
          ...(shrink ? guardDetail(caller, shrink) : {}),
        },
      });
      await hooks.afterVersion?.(tx, node, version, found);
      return {
        file: toFile(node, { ...row, createdAt: at, improvementId: null }, body, refs, original),
        versionId,
      };
    });
  } catch (error) {
    // A version written by a path that does not lock the file (restore, accept): the only unique
    // violation that means "the file changed". Any other is a bug, and stays a 500.
    const constraint = (error as { cause?: { constraint_name?: string } }).cause?.constraint_name;
    if (pgErrorCode(error) === '23505' && constraint === 'file_versions_unique') {
      const now = await withPrincipal(ctx.db, caller, (tx) => findNode(tx, caller, path));
      throw stale(now?.currentVersion ?? 0);
    }
    throw error;
  }

  try {
    // After the commit, so the worker never looks for a version that is not there yet.
    await enqueueChunk(
      ctx,
      { workspaceId: caller.workspaceId, ownerKind: 'file_version', ownerId: written.versionId },
      { bulk: input.changeKind === 'import' },
    );
  } catch (error) {
    // The write is committed but not searchable until something chunks it. Task 12 adds the
    // sweep that finds versions with no chunks and queues them.
    log.warn('Could not queue chunking', { name: (error as Error).name });
  }
  return written;
}
