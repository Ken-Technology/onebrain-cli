import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Env, ObjectClient } from '@onebrain/core';
import { auditEvents, type Caller, type Db, withPrincipal } from '@onebrain/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { startLongJob } from '../long-jobs.ts';
import type { Ctx } from '../types.ts';
import {
  type AuditAnchor,
  anchorObjectName,
  readAnchorObjects,
  readAuditAnchors,
} from './anchors.ts';
import { recordAudit } from './record.ts';

export { AnchorFileError } from './anchors.ts';

// Not exported: `export *` from two files with the same name breaks the package entry.
/** What the anchors covered: events after lastSeq are covered by the chain check alone. */
type AnchorCover = { checked: number; lastSeq: number | null; lastAt: string | null };
type Verification =
  | { status: 'ok'; anchors: AnchorCover | null }
  | { status: 'broken'; seq: number; reason: 'chain' | 'anchor'; anchors: AnchorCover | null };

/**
 * Workspace admins only. Recomputes the hash chain inside Postgres, then checks that each anchored seq exists
 * with the anchored hash (AUDIT_ANCHOR_FILE, else ctx.anchors), so a log rewritten and chained again up to an
 * anchor is caught. A chain break wins (reason chain), else the lowest mismatched seq (reason anchor).
 * `anchors` is null when nothing was compared. An anchor that cannot be read or parsed throws
 * AnchorFileError.
 *
 * One at a time per workspace, in any API process: an advisory lock is held for the whole walk, and a second
 * verify answers 409 at once. The audit.read event says whether the log holds and where it breaks, so a
 * caller cut off before the end finds the result there.
 */
export async function verifyAudit(ctx: Ctx, caller: Caller): Promise<Verification> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  // A long job, on the API's pool for them (DEV-17150): this one can take minutes. 503 busy at
  // once when 3 already run, before any anchor is read, so at most 3 reads of the anchors run.
  const end = startLongJob();
  // The file wins where both are set (openStores sets anchors only without it). Read outside the
  // transaction: up to 1,000 objects can take longer than the app role's idle-in-transaction limit.
  let anchors: AuditAnchor[] | null;
  try {
    const file = ctx.env.AUDIT_ANCHOR_FILE;
    anchors = file
      ? await readAuditAnchors(file, caller.workspaceId)
      : ctx.anchors
        ? await readAnchorObjects(ctx.anchors, caller.workspaceId)
        : null;
  } catch (error) {
    end();
    throw error;
  }
  return withPrincipal(ctx.longDb ?? ctx.db, caller, async (tx) => {
    // Its own key, apart from the one audit_events_chain takes to append ('audit:', 03-audit.sql),
    // so a verify never holds up a write. Postgres lets it go when the transaction ends.
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`audit-verify:${caller.workspaceId}`}, 0)) as locked`,
    );
    if (!lock?.locked) {
      throw new DomainError(
        'conflict',
        'An audit check of this workspace is already running; try again once it ends',
        { reason: 'already_running' },
      );
    }
    // audit_verify hashes every event of the workspace again in one statement (millions in a large
    // one), which can pass the API role's minute (migrate.ts, DEV-15109).
    await tx.execute(sql`set local statement_timeout = '15min'`);
    const [row] = await tx.execute<{ seq: string | null }>(
      sql`select audit_verify(${caller.workspaceId}::uuid) as seq`,
    );
    const chainBreak = row?.seq ?? null;
    let anchorBreak: number | null = null;
    if (anchors && anchors.length > 0) {
      // These hashes are not secrets: plain equality.
      const seqs = [...new Set(anchors.map((anchor) => anchor.seq))];
      const rows = await tx
        .select({ seq: auditEvents.seq, hash: auditEvents.hash })
        .from(auditEvents)
        .where(
          and(eq(auditEvents.workspaceId, caller.workspaceId), inArray(auditEvents.seq, seqs)),
        );
      const stored = new Map(rows.map((event) => [Number(event.seq), event.hash]));
      const bySeq = [...anchors].sort((a, b) => a.seq - b.seq);
      anchorBreak = bySeq.find((anchor) => stored.get(anchor.seq) !== anchor.hash)?.seq ?? null;
    }
    const cover = anchors ? coverOf(anchors) : null;
    const result: Verification =
      chainBreak !== null
        ? { status: 'broken', seq: Number(chainBreak), reason: 'chain', anchors: cover }
        : anchorBreak !== null
          ? { status: 'broken', seq: anchorBreak, reason: 'anchor', anchors: cover }
          : { status: 'ok', anchors: cover };
    await recordAudit(tx, caller, {
      action: 'audit.read',
      resourceKind: 'audit',
      detail: {
        verify: result.status,
        anchors: cover?.checked ?? null,
        ...(result.status === 'broken' ? { reason: result.reason, seq: result.seq } : {}),
      },
    });
    return result;
  }).finally(end);
}

/** How many anchors were compared, and the highest anchored seq with the newest time it was anchored. */
function coverOf(anchors: AuditAnchor[]): AnchorCover {
  let last: AuditAnchor | null = null;
  for (const anchor of anchors) {
    if (last === null || anchor.seq >= last.seq) last = anchor;
  }
  return { checked: anchors.length, lastSeq: last?.seq ?? null, lastAt: last?.at ?? null };
}

/** Each workspace's audit head as one JSON line, as the anchor file and the anchor objects hold them. */
async function headLines(db: Db, now: Date): Promise<string[]> {
  const heads = await db.execute<{ workspace_id: string; seq: string; hash: string }>(
    sql`select workspace_id, seq, hash from audit_heads()`,
  );
  const at = now.toISOString();
  return heads.map((head) =>
    JSON.stringify({ at, workspaceId: head.workspace_id, seq: Number(head.seq), hash: head.hash }),
  );
}

/**
 * Appends each workspace's audit head to `file`, one JSON object per line; the backup ships it off the
 * server. Records no audit event: an event would move the head just written.
 */
export async function anchorAuditHeads(
  db: Db,
  file: string,
  now: Date = new Date(),
): Promise<number> {
  const lines = await headLines(db, now);
  if (lines.length === 0) {
    return 0;
  }
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  return lines.length;
}

/**
 * Writes each workspace's audit head as one new object, named by `now`, created only if absent (spec 6.4), so
 * in a write-once bucket nobody can change it. Throws when the name exists; the job's retry runs under a new
 * name. Records no audit event.
 */
export async function anchorAuditObject(
  db: Db,
  anchors: ObjectClient,
  now: Date = new Date(),
): Promise<number> {
  const lines = await headLines(db, now);
  if (lines.length === 0) {
    return 0;
  }
  const name = anchorObjectName(now);
  const body = new TextEncoder().encode(`${lines.join('\n')}\n`);
  if (!(await anchors.put(name, body, { ifAbsent: true }))) {
    throw new Error(`The audit anchor ${name} exists already; nothing was written`);
  }
  return lines.length;
}

/**
 * The daily audit-anchor job's write: to AUDIT_ANCHOR_FILE when set, else to the anchors store when the
 * server has one, else nowhere.
 */
export async function anchorAudit(
  deps: { db: Db; env: Pick<Env, 'AUDIT_ANCHOR_FILE'>; anchors?: ObjectClient | undefined },
  now: Date = new Date(),
): Promise<{ where: 'file' | 'objects' | 'none'; workspaces: number }> {
  const file = deps.env.AUDIT_ANCHOR_FILE;
  if (file) {
    return { where: 'file', workspaces: await anchorAuditHeads(deps.db, file, now) };
  }
  if (deps.anchors) {
    return { where: 'objects', workspaces: await anchorAuditObject(deps.db, deps.anchors, now) };
  }
  return { where: 'none', workspaces: 0 };
}
