import { randomUUID } from 'node:crypto';
import { type Caller, fileVersions, type Tx } from '@onebrain/db';
import { getTableColumns, type SQL, sql } from 'drizzle-orm';
import { pathNotFound } from '../access/hints.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { thresholds } from '../loop/thresholds.ts';
import { findNode, normalizePath } from '../tree/nodes.ts';
import type { Ctx, Feedback, File, Original } from '../types.ts';
import { applyReadFeedback } from '../usage/feedback.ts';
import { withPrincipalAgain } from '../usage/lost.ts';
import { fileWhy } from '../why/file.ts';
import { PARTS, readParts } from './parts.ts';
import { loadRefs, toFile } from './shape.ts';

type VersionRow = typeof fileVersions.$inferSelect;

// Every column of file_versions, decoded as the table decodes it, for a read whose rows come from
// file_version_at and not from the table (findNode reads node_at the same way, tree/nodes.ts).
const VERSION_COLUMNS = Object.fromEntries(
  Object.entries(getTableColumns(fileVersions)).map(([key, column]) => [
    key,
    sql`${column}`.mapWith(column),
  ]),
) as { [K in keyof VersionRow]: SQL<VersionRow[K]> };

/** loadOriginal (shape.ts) for the node getFile found, through file_original_at. */
async function originalAt(tx: Tx, nodeId: string, version: number): Promise<Original | null> {
  const [row] = await tx.execute<{ version: number; media_type: string; size_bytes: number }>(
    sql`select version, media_type, size_bytes from file_original_at(${nodeId}::uuid, ${version}::int)`,
  );
  return row
    ? { version: row.version, mediaType: row.media_type, sizeBytes: row.size_bytes }
    : null;
}

/**
 * GET files: the current or asked version, 404 if missing or invisible. A read is one use unless `use:
 * false`. `feedback` is the caller's verdict. A file in a skill is used and rated as the skill.
 *
 * `parts` names search-hit parts (`notes/a.md:3+6-7`): the body is then those parts and `parts` says which of
 * how many; the whole file when they are half or more, none exist, or it is in a skill.
 *
 * Every read asks access for the one node (251-file-read.sql), never the whole readable set, except with
 * `feedback`.
 */
export async function getFile(
  ctx: Ctx,
  caller: Caller,
  input: {
    path: string;
    version?: number;
    feedback?: Feedback['verdict'];
    use?: false;
    parts?: string;
  },
): Promise<File> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  if (input.parts !== undefined && !PARTS.test(input.parts)) {
    throw new DomainError(
      'invalid_request',
      'parts are numbers from 1, as a search hit names them: 3+6-7',
    );
  }

  // Again when the caller lost the file before its read was written down: then it is a missing one.
  return withPrincipalAgain('file', ctx.db, caller, async (tx) => {
    const missing = () => pathNotFound(tx, caller, path, 'No such file');
    const node = await findNode(tx, caller, path);
    if (node?.kind !== 'file' || !node.currentVersion) {
      throw await missing();
    }
    const wanted = input.version ?? node.currentVersion;
    const [version] = await tx
      .select(VERSION_COLUMNS)
      .from(sql`file_version_at(${node.id}::uuid, ${wanted}::int) as ${fileVersions}`);
    if (!version) {
      throw await missing();
    }
    const body = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'file_versions.body_enc',
      version.id,
      version.bodyEnc,
    );
    const refs = await loadRefs(tx, [
      version.authorPrincipalId,
      ...(version.onBehalfOf ? [version.onBehalfOf] : []),
    ]);
    const original = await originalAt(tx, node.id, version.version);
    // Asked only by a read that needs it: one with a verdict, or with parts.
    const [place] =
      input.feedback || input.parts !== undefined
        ? await tx.execute<{ kind: 'file' | 'skill' }>(
            sql`select file_item_kind(${node.id}::uuid) as kind`,
          )
        : [];
    const kind = place?.kind ?? 'file';
    if (input.feedback) {
      await applyReadFeedback(tx, caller, { kind, id: node.id, verdict: input.feedback });
    }
    if (input.use !== false && caller.via !== 'script') {
      // Bookkeeping of ids, not an audit event: the row recordUse writes for a read of the file,
      // under file_item_kind's kind.
      await tx.execute(sql`select record_file_read(${node.id}::uuid, ${randomUUID()}::uuid)`);
    }
    const why = await fileWhy(tx, caller, node.id, thresholds(ctx.env).reverifyDays);
    await recordAudit(tx, caller, {
      action: 'file.read',
      resourceKind: 'file',
      resourceId: node.id,
      detail: { version: version.version },
    });
    const file = toFile(node, version, body, refs, original);
    // A skill's file is instructions: whole, whatever the reference names. A hit names no parts
    // of one (search/search.ts), so only a reference written by hand asks for them.
    const part =
      input.parts === undefined || kind === 'skill' ? null : readParts(body, input.parts);
    return {
      ...file,
      ...(part ? { body: part.body, parts: { shown: part.shown, of: part.of } } : {}),
      ...(why ? { why } : {}),
    };
  });
}
