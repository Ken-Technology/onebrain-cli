import { randomUUID } from 'node:crypto';
import { log } from '@onebrain/core';
import { type Caller, sourceItems, type Tx, withPrincipal, workspaces } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { accessRulesActive } from '../access-rules/active.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptField, hashField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { normalizeRepo } from '../folder-map/repo.ts';
import { queueSource } from '../loop/queue-source.ts';
import { redactAsync } from '../redaction/async.ts';
import { type RedactionKind, redact } from '../redaction/index.ts';
import { tierFor } from '../salience/tier.ts';
import { assertSameAnswer, checkingSaves } from '../save-parity.ts';
import { transcriptKey } from '../transcripts/shared.ts';
import { assertHasPrivate, findNode, isWorkspaceAgent, normalizePath } from '../tree/nodes.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { Ctx, NodeRow, Source } from '../types.ts';

// '<table>.<column>', the form files/put.ts uses for 'file_versions.body_enc'.
const CONTENT_COLUMN = 'source_items.content_enc';
/**
 * A workspace agent's session with no folder of its own: it goes to the workspace's capture
 * folder, and this key's agent may not write there (or none is set). It has no private place.
 */
export const SESSION_NEEDS_CAPTURE_FOLDER =
  "This key's agent cannot write the workspace's capture folder, and a workspace agent has no private place for a session. Give the agent edit on the capture folder (Settings > General names it), or send the session to a folder it may write.";

// What toSource reads, and whom a reused row was captured for and its repository. Not the
// content: reading back up to 8 MB of it would hold the event loop.
const RETURNED = {
  id: sourceItems.id,
  kind: sourceItems.kind,
  contentHash: sourceItems.contentHash,
  createdAt: sourceItems.createdAt,
  sourceTier: sourceItems.sourceTier,
  capturedBy: sourceItems.capturedBy,
  repo: sourceItems.repo,
};

type Input = {
  kind: 'session' | 'upload';
  folder?: string;
  /** 'private': keep it the caller's own and skip the workspace's capture folder. */
  visibility?: 'private';
  externalRef?: string;
  occurredAt?: string;
  /**
   * The repository the session was worked in, as the capture read it: a name or a remote's URL.
   * Stored as its lowercase name (normalizeRepo); the router files the session's memories by it.
   */
  repo?: string;
  content: string;
};

/**
 * POST sources: stores a captured session or an uploaded text, redacted, encrypted and deduplicated
 * by a keyed hash that covers the destination. A session lands in the named folder, else the
 * workspace's capture folder, else private to the person the caller acts for. visibility 'private' is
 * private whatever the capture folder. An upload with no folder is private. Nothing is chunked or
 * read in core. A source over SOURCE_MAX_BYTES is refused before anything else.
 *
 * A source keeps the repository the capture names (`repo`), which the folder map files its memories
 * by (folder-map/route.ts). A value that is no repository name is dropped, never refused. A repeat
 * keeps the row it found and fills in a missing repository. A shared source keeps the path prefix of
 * the key that posted it (`captured_prefix`, '' for none): the router files its memories only inside
 * it, so a key reaches no folder through the loop that it may not reach itself.
 *
 * An upload keeps the trust tier of its sender, which every item extracted from it takes: 1 only from
 * a person in the web app, 4 from an agent, the CLI, MCP, the Mac app or any other token (tierFor),
 * 6 when its text carries instructions aimed at an AI. A session keeps none, as the loop tiers each
 * quote. One an agent key posts keeps 4 (candidateTier): the key may post any text, a support bot's
 * customer turns too. A repeat keeps the first upload's tier unless its own is stronger, which makes
 * a source of its own. A session's repeat stays a duplicate whoever posts it, so a person's copy of a
 * session an agent key stored first stays at 4, the weaker reading.
 *
 * While the workspace has an active access rule, a source in a shared folder is its poster's alone
 * (source_items_app, packages/db/sql/374-access-sources.sql). A second person posting the same text
 * gets a source of their own and `duplicate: false`, so no answer says somebody else has it.
 *
 * After the commit a new source sends one loop-source job (queueSource), so the loop reads it within
 * seconds; a failed send is logged and the capture still answers.
 */
export async function createSource(
  ctx: Ctx,
  caller: Caller,
  input: Input,
  options: { signal?: AbortSignal } = {},
): Promise<Source> {
  requireScope(caller, 'remember');
  assertSourceSize(ctx, input.content);
  if (input.content.trim() === '') {
    throw new DomainError('invalid_request', 'content is empty');
  }
  if (input.visibility === 'private' && input.folder) {
    throw new DomainError('invalid_request', 'Name a folder or ask for private, not both');
  }
  const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
  if (Number.isNaN(occurredAt.getTime())) {
    throw new DomainError('invalid_request', 'occurredAt is not a date');
  }
  const kind = input.kind;
  const repo = normalizeRepo(input.repo);
  // On a worker thread when long: an 8 MB source would hold the event loop for seconds. A client that
  // gave up (`signal`) takes no thread, or gives it back. `toolOutput`: a source holds commands and
  // their output, so the shapes the gitleaks rules miss there go too (redaction/tool-output.ts). The
  // ref keeps the plain rules: it must not change, or the same session would be stored twice.
  const { text, found } = await redactAsync(input.content, {
    signal: options.signal,
    workers: ctx.env.REDACTION_WORKERS,
    toolOutput: true,
  });
  // The ref is free text too: a pasted secret in it would sit in the database and backups.
  const ref = input.externalRef === undefined ? null : redact(input.externalRef);
  for (const [name, count] of Object.entries(ref?.found ?? {}) as [RedactionKind, number][]) {
    found[name] = (found[name] ?? 0) + count;
  }
  // About 100 ms for an 8 MB text, against seconds for its redaction: read as it will be stored.
  const sourceTier =
    kind === 'upload'
      ? tierFor({
          sourceKind: 'upload',
          callerKind: caller.kind,
          via: caller.via,
          untrusted: detectInstructions(text),
        })
      : caller.kind === 'agent'
        ? 4
        : null;

  // The object a session's body went to, deleted again unless a new row names it, and whether the
  // transaction's work returned. A capture that fails before then deletes the object at once. An
  // error after it can only be the COMMIT's own (a connection lost before its reply), which may
  // have committed the row that names the object: that object is left for the nightly sweep.
  const placed = { key: null as string | null, done: false };
  return withPrincipal(ctx.db, caller, async (tx) => {
    const folder = await destination(tx, caller, input);
    if (folder === null) {
      // Private to the caller's actsAs, as remember with no folder: a workspace agent has none,
      // and a key limited to a path prefix may not write outside it. A workspace agent's session
      // goes to the capture folder or nowhere: say so, not that it has no private files.
      if (isWorkspaceAgent(caller) && kind === 'session' && input.visibility !== 'private') {
        throw new DomainError('invalid_request', SESSION_NEEDS_CAPTURE_FOLDER);
      }
      assertHasPrivate(caller);
      requirePath(caller, '');
    }
    // The hash covers the destination, so with no access rule a duplicate is always a row the caller
    // can see (`store` below is for a workspace with one). Keyed under the workspace key (hashField),
    // like every content hash: never a plain SHA-256.
    const where = folder ? `folder:${folder.id}` : `private:${caller.actsAs}`;
    const id = randomUUID();
    const sealed = await encryptField(tx, ctx, caller.workspaceId, CONTENT_COLUMN, id, text);
    // A session's body goes to the transcripts store when this process has one (spec 7.1).
    const body = await placeBody(ctx, caller.workspaceId, kind, sealed);
    placed.key = body.key;
    // Inserts the source under `key`'s hash, or answers the row already stored under it: undefined when
    // the caller may not read that row. A new row is answered from what was written: a returning clause
    // makes Postgres check the read policy too, about 50 ms at 20,000 nodes on every part of a session,
    // and it can never fail. The write policy has just admitted the row, so it is the caller's own
    // private one or in a folder they may write and so read (access_level, packages/db/sql/30-access.sql),
    // and a folder row is captured for the caller, which is what an active access rule asks
    // (source_items_app). created_at is the column's default, the transaction's time, asked for by a
    // statement that reads no table.
    const insertOrFind = async (key: string) => {
      const contentHash = await hashField(tx, ctx, caller.workspaceId, `${key}\n${text}`);
      const capturedBy = folder ? caller.actsAs : null;
      const inserted = await tx
        .insert(sourceItems)
        .values({
          id,
          workspaceId: caller.workspaceId,
          kind,
          folderNodeId: folder?.id ?? null,
          ownerPrincipalId: folder ? null : caller.actsAs,
          // Whom a shared source was captured for (memories/move.ts reads it).
          capturedBy,
          repo,
          // The path prefix of the key that posts a shared source: the router keeps its memories
          // inside it. '' for none; NULL (a source stored before the router) is unknown, and the
          // router routes nothing from it.
          capturedPrefix: folder ? caller.pathPrefix || '' : null,
          externalRef: ref?.text ?? null,
          contentEnc: body.contentEnc,
          contentBlob: body.contentBlob,
          contentBytes: body.contentBytes,
          contentHash,
          occurredAt,
          sourceTier,
        })
        .onConflictDoNothing();
      if (inserted.count === 1) {
        const [clock] = await tx.execute<{ now: string | Date }>(sql`select now() as now`);
        if (!clock) throw new Error('The clock of the transaction did not answer');
        const createdAt = new Date(clock.now);
        const row = { id, kind, contentHash, createdAt, sourceTier, capturedBy, repo };
        if (checkingSaves()) {
          // In tests alone (save-parity.ts): the row as the returning clause answered it until
          // DEV-35560, read through the read policy, and the built one must be it in every field.
          const [read] = await tx
            .select(RETURNED)
            .from(sourceItems)
            .where(and(eq(sourceItems.workspaceId, caller.workspaceId), eq(sourceItems.id, id)));
          assertSameAnswer('POST sources', row, read);
        }
        return { row, duplicate: false };
      }
      const [row] = await tx
        .select(RETURNED)
        .from(sourceItems)
        .where(and(eq(sourceItems.kind, kind), eq(sourceItems.contentHash, contentHash)))
        .limit(1);
      return { row, duplicate: true };
    };
    // The same, but with an active access rule never another person's row, or one that is nobody's: the
    // caller's own goes under a hash that also names them, where their next repeat finds it. Asked only
    // about such a row, so every other post costs nothing more. An admin gets a row of their own too:
    // sharing the teammate's would clear whom it was captured for, and the teammate could not read it.
    const store = async (key: string) => {
      const found = await insertOrFind(key);
      const own = folder === null || found.row?.capturedBy === caller.actsAs;
      const { row, duplicate } =
        own || (found.row !== undefined && !(await accessRulesActive(tx)))
          ? found
          : await insertOrFind(`${key} by ${caller.actsAs}`);
      if (row === undefined) {
        throw new DomainError('not_found', 'Source not found');
      }
      return { row, duplicate };
    };
    let stored = await store(where);
    // A stronger upload of a text first stored by a weaker one (a person in the web app after an agent or
    // the CLI) is a source of its own, extracted like any new one: its facts take its tier through
    // extraction and dedupe, and deleting either source leaves the memories to the other at the other's
    // tier. The tier is in its hash, so the person's next repeat is a duplicate of it. A stored upload
    // with no tier gives 1 (candidateTier). A repeat as strong or weaker stays a duplicate, and tier 6 is
    // never stronger.
    if (stored.duplicate && sourceTier !== null && sourceTier < (stored.row.sourceTier ?? 1)) {
      stored = await store(`${where} tier ${sourceTier}`);
    }
    const { row, duplicate } = stored;
    // A shared row another person or their agent posted first is now two people's, extracted once for
    // both: captured_by goes to null, so a move into a private folder counts its memories as someone
    // else's (memories/move.ts). A row that has none keeps none. A repeat that names the repository
    // gives it to a row stored without one, for the router. One statement, only on such a repeat. With
    // an active access rule the row is always the caller's own (`store`), so nothing is cleared.
    const shared =
      duplicate && folder !== null && row.capturedBy !== null && row.capturedBy !== caller.actsAs;
    const named = duplicate && repo !== null && row.repo === null;
    if (shared || named) {
      await tx
        .update(sourceItems)
        .set({ ...(shared ? { capturedBy: null } : {}), ...(named ? { repo } : {}) })
        .where(and(eq(sourceItems.workspaceId, caller.workspaceId), eq(sourceItems.id, row.id)));
    }
    // When this machine last captured, for GET status. A repeat counts: the machine sent it.
    if (caller.keyId) await tx.execute(sql`select touch_agent_key_capture(${caller.keyId})`);
    const redacted = Object.keys(found).length > 0 ? { redacted: found } : {};
    await recordAudit(tx, caller, {
      action: 'source.create',
      resourceKind: 'source',
      resourceId: row.id,
      detail: { kind, duplicate, ...redacted },
    });
    const source = toSource(row, folder, duplicate);
    placed.done = true;
    return source;
  }).then(
    async (source) => {
      if (source.duplicate) await dropObject(ctx, placed.key);
      // A new source is read when it arrives, not at the loop's next tick (DEV-32621): the
      // loop-source job makes its extraction. A duplicate was read when it was new.
      else await queueSource(ctx, caller.workspaceId, source.id);
      return source;
    },
    async (error: unknown) => {
      if (!placed.done) await dropObject(ctx, placed.key);
      throw error;
    },
  );
}

type PlacedBody = {
  key: string | null;
  contentEnc: Uint8Array | null;
  contentBlob: string | null;
  contentBytes: number | null;
};

/**
 * Where a new source's sealed body goes: a session's to the transcripts store when this process has
 * one, under a new blob id (an object is never overwritten), with content_enc left empty; anything
 * else, or a session the store refuses, to content_enc. The transcripts-move job moves a refused one
 * later.
 */
async function placeBody(
  ctx: Ctx,
  workspaceId: string,
  kind: Input['kind'],
  sealed: Uint8Array,
): Promise<PlacedBody> {
  const inColumn = { key: null, contentEnc: sealed, contentBlob: null, contentBytes: null };
  if (kind !== 'session' || !ctx.transcripts) return inColumn;
  const blob = randomUUID();
  const key = transcriptKey(workspaceId, blob);
  try {
    await ctx.transcripts.put(key, sealed);
  } catch (error) {
    log.warn('The transcripts store refused a session; its body stays in Postgres', {
      workspaceId,
      name: error instanceof Error ? error.name : 'Error',
    });
    return inColumn;
  }
  return { key, contentEnc: null, contentBlob: blob, contentBytes: sealed.length };
}

/** Best effort and silent, as originals do: an object no row names is the nightly sweep's. */
async function dropObject(ctx: Ctx, key: string | null): Promise<void> {
  if (key && ctx.transcripts) await ctx.transcripts.delete(key).catch(() => {});
}

/**
 * Refuses a source over SOURCE_MAX_BYTES (bytes of UTF-8 as sent, before redaction): 413
 * source_too_large with both sizes, as files/size.ts refuses a file. The loop sends every window of a
 * source to the model, so this caps what one call of a runaway key costs. REST uploads and the
 * session-end hook both come through here.
 */
function assertSourceSize(ctx: Pick<Ctx, 'env'>, content: string): void {
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  const maxBytes = ctx.env.SOURCE_MAX_BYTES;
  if (sizeBytes > maxBytes) {
    throw new DomainError(
      'source_too_large',
      `The source is ${sizeBytes} bytes. The largest source this server stores is ${maxBytes} bytes.`,
      { sizeBytes, maxBytes },
    );
  }
}

/** The folder the source goes in, or null when it is private to the caller. */
async function destination(tx: Tx, caller: Caller, input: Input): Promise<NodeRow | null> {
  if (input.folder) {
    const path = normalizePath(input.folder);
    // The key's prefix first, on the path as typed: a key limited to another path gets the same
    // 403 whether a folder is there or not. writable() checks it again for the capture folder.
    requirePath(caller, path);
    const node = await findNode(tx, caller, path);
    if (node === null || node.kind !== 'folder') {
      throw await pathNotFound(tx, caller, path, `No folder at ${path}`);
    }
    return writable(tx, caller, node);
  }
  if (input.kind !== 'session' || input.visibility === 'private') {
    return null;
  }
  return captureFolderOf(tx, caller);
}

/**
 * The workspace's capture folder as a session with no folder from this caller lands in it, or null:
 * none set, not a valid path, no folder there, or the caller cannot see or write it. GET
 * capture/config answers the same (capture/config.ts).
 */
export async function captureFolderOf(tx: Tx, caller: Caller): Promise<NodeRow | null> {
  const [workspace] = await tx
    .select({ captureFolder: workspaces.captureFolder })
    .from(workspaces)
    .where(eq(workspaces.id, caller.workspaceId));
  if (!workspace?.captureFolder) {
    return null;
  }
  let node: NodeRow | null;
  try {
    node = await findNode(tx, caller, normalizePath(workspace.captureFolder));
  } catch (error) {
    // A setting that is not a valid path leaves the session private; it must not break capture.
    if (error instanceof DomainError && error.code === 'invalid_request') {
      return null;
    }
    throw error;
  }
  // A capture folder that is missing, or that the caller cannot see, leaves the session private.
  if (node === null || node.kind !== 'folder') {
    return null;
  }
  try {
    return await writable(tx, caller, node);
  } catch (error) {
    // So does one the caller can see but not write: the session is kept, not lost to a 403.
    if (error instanceof DomainError && error.code === 'forbidden') {
      return null;
    }
    throw error;
  }
}

async function writable(tx: Tx, caller: Caller, node: NodeRow): Promise<NodeRow> {
  requirePath(caller, node.path);
  await assertCanWrite(tx, caller, node.id);
  return node;
}

// A source takes its folder's visibility: a folder under me/ (the caller's own) makes it private.
function toSource(
  row: Pick<typeof sourceItems.$inferSelect, keyof typeof RETURNED>,
  folder: NodeRow | null,
  duplicate: boolean,
): Source {
  return {
    id: row.id,
    kind: row.kind as Source['kind'],
    folder: folder?.path ?? null,
    visibility: folder?.visibility ?? 'private',
    contentHash: row.contentHash,
    duplicate,
    createdAt: row.createdAt.toISOString(),
  };
}
