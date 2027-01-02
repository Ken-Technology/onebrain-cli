import { randomUUID } from 'node:crypto';
import { QUEUES, sendJob } from '@onebrain/core';
import { type Caller, erasures, withPrincipal } from '@onebrain/db';
import { eq } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx, Erasure } from '../types.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = {
  id: string;
  state: Erasure['state'];
  counts: (typeof erasures.$inferSelect)['counts'];
  createdAt: Date;
  finishedAt: Date | null;
};

/**
 * The term as it is stored and matched: an email trimmed and lowercased, a name with single
 * spaces. A name is two words or more.
 */
function termOf(input: { email?: string; name?: string }): {
  kind: 'email' | 'name';
  text: string;
} {
  const email = input.email?.trim().toLowerCase();
  const name = input.name?.trim().replace(/\s+/gu, ' ');
  const term =
    email && !name
      ? { kind: 'email' as const, text: email }
      : name && !email
        ? { kind: 'name' as const, text: name }
        : null;
  // A term with no letter or digit would match punctuation everywhere.
  if (!term || !/[\p{L}\p{N}]/u.test(term.text)) {
    throw new DomainError('invalid_request', 'Give exactly one of email and name');
  }
  // A one-word name (Will, Mark, May) is a common word too, and every one in every source is erased.
  if (term.kind === 'name' && !term.text.includes(' ')) {
    throw new DomainError('invalid_request', "Give the person's full name, or their email");
  }
  return term;
}

/** What the routes answer. The counts only once it has ended, one of ten from before DEV-33775 with no messages. */
function shape(row: Row): Erasure {
  const ended = row.state === 'done' || row.state === 'failed';
  return {
    id: row.id,
    state: row.state,
    counts: ended && row.counts ? { messages: 0, ...row.counts } : null,
    requestedAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

const columns = {
  id: erasures.id,
  state: erasures.state,
  counts: erasures.counts,
  createdAt: erasures.createdAt,
  finishedAt: erasures.finishedAt,
};

/**
 * A workspace admin who is a person, never an agent, names a person by email or name. The term is stored
 * encrypted until the job ends; the audit event holds the kind of term, never the term. The job is queued
 * after the commit, so it always finds the row; if the send fails, the caller gets an error and asks again.
 */
export async function requestErasure(
  ctx: Ctx,
  caller: Caller,
  input: { email?: string; name?: string },
): Promise<Erasure> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  const term = termOf(input);
  const id = randomUUID();
  const row = await withPrincipal(ctx.db, caller, async (tx) => {
    const termEnc = Buffer.from(
      await encryptField(tx, ctx, caller.workspaceId, 'erasures.term_enc', id, term.text),
    );
    const [inserted] = await tx
      .insert(erasures)
      .values({
        id,
        workspaceId: caller.workspaceId,
        requestedBy: caller.principalId,
        termKind: term.kind,
        termEnc,
      })
      .returning(columns);
    await recordAudit(tx, caller, {
      action: 'erasure.request',
      resourceKind: 'erasure',
      resourceId: id,
      detail: { erasureId: id, termKind: term.kind },
    });
    return inserted as Row;
  });
  await sendJob(ctx.queue, QUEUES.erasure, { workspaceId: caller.workspaceId, erasureId: id });
  return shape(row);
}

/** GET erasure/{id}: its state, and its counts once it has ended. Admins who are people only. */
export async function getErasure(ctx: Ctx, caller: Caller, id: string): Promise<Erasure> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  if (!UUID.test(id)) throw new DomainError('not_found', 'No such erasure');
  return withPrincipal(ctx.db, caller, async (tx) => {
    // erasures_app shows a workspace admin the rows of the transaction's workspace only.
    const [row] = await tx.select(columns).from(erasures).where(eq(erasures.id, id));
    if (!row) throw new DomainError('not_found', 'No such erasure');
    await recordAudit(tx, caller, {
      action: 'erasure.read',
      resourceKind: 'erasure',
      resourceId: id,
      detail: { erasureId: id },
    });
    return shape(row as Row);
  });
}
