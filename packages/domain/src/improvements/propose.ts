import { randomUUID } from 'node:crypto';
import { type Caller, improvements, type Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { recordAudit } from '../audit/record.ts';
import { decryptField, encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { type RedactionKind, redact } from '../redaction/index.ts';
import type { Citation, Ctx, Improvement } from '../types.ts';
import { withReviewers } from './policy.ts';
import { type BareImprovement, type Loaded, loadImprovements } from './shape.ts';

type Found = Partial<Record<RedactionKind, number>>;

// An id our own code made is kept as it is, so the ref still finds what it cites. No rule masks a
// UUID today (a card number must stand alone); this keeps the ref whole if a rule changes.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ProposeInput = {
  nodeId: string;
  baseVersion: number;
  newBody: string;
  title?: string;
  why?: string;
  citations?: Citation[];
  redacted?: Found; // what putFile masked in newBody, for the audit event
  // The person who asked for this review (putFile with propose). Left out on every other path:
  // an agent's write, an MCP client's write and the loop's proposals are not asks.
  askedBy?: string;
  // Created deferred with this reason instead of pending: an agent's or an AI client's write to a
  // skill where no folder sets a policy (putFile). The skill gate decides it; nobody is asked.
  deferred?: 'skill';
};

/**
 * Turns an agent's write under a review policy, or a write whose writer asks for review, into a
 * pending improvement, and a write to a skill into a deferred one. Runs inside putFile's
 * transaction, after putFile locked the file node. Records improvement.create as its last
 * statement.
 */
export async function proposeImprovement(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  input: ProposeInput,
): Promise<Improvement> {
  return propose(
    tx,
    ctx,
    caller,
    input,
    async (loaded) => (await withReviewers(tx, [loaded]))[0] as Improvement,
  );
}

/** For publishSkill's ask, which reads who decides for all its improvements at once. */
export async function proposeBareImprovement(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  input: ProposeInput,
): Promise<BareImprovement> {
  return propose(tx, ctx, caller, input, async (loaded) => loaded.improvement);
}

/** The body of both: `shape` turns the improvement into the reply, before recordAudit. */
async function propose<T>(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  input: ProposeInput,
  shape: (loaded: Loaded) => Promise<T>,
): Promise<T> {
  const { nodeId, baseVersion } = input;
  const [node] = await tx.execute<{ name: string; kind: string; current_version: number | null }>(
    sql`select name, kind, current_version from nodes where id = ${nodeId} and deleted_at is null`,
  );
  if (node?.kind !== 'file') {
    throw new DomainError('not_found', 'No such file');
  }
  const current = Number(node.current_version ?? 0);
  if (current !== baseVersion) {
    throw new DomainError('conflict', 'The file has changed since baseVersion', {
      currentVersion: current,
    });
  }

  // The same agent proposing the same body again gets its open improvement back, when it would be
  // created with the same status.
  const status = input.deferred ? 'deferred' : 'pending';
  const mine = await loadImprovements(
    tx,
    ctx,
    caller.workspaceId,
    sql`i.node_id = ${nodeId} and i.proposed_by = ${caller.principalId} and i.status = ${status} and i.base_version = ${baseVersion}`,
    50,
  );
  for (const earlier of mine) {
    const body = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'improvements.new_body_enc',
      earlier.improvement.id,
      earlier.newBodyEnc,
    );
    if (body === input.newBody) {
      // Asking for review of a change already pending as the caller's (their MCP client's write)
      // marks it asked: they then cannot accept it themselves.
      if (input.askedBy !== undefined) {
        await tx.execute(sql`
          update improvements set asked_by = ${input.askedBy}
           where id = ${earlier.improvement.id} and asked_by is null`);
      }
      const shown = await shape(earlier);
      await recordAudit(tx, caller, {
        action: 'improvement.create',
        resourceKind: 'improvement',
        resourceId: earlier.improvement.id,
        detail: { nodeId, baseVersion, duplicate: true },
      });
      return shown;
    }
  }

  // What the body's, the title's, the reason's and the refs' redaction masked, counted together.
  const found: Found = { ...input.redacted };
  const counted = (text: string): string => {
    const redacted = redact(text);
    for (const [kind, count] of Object.entries(redacted.found) as [RedactionKind, number][]) {
      found[kind] = (found[kind] ?? 0) + count;
    }
    return redacted.text;
  };
  const title = counted(input.title ?? `${baseVersion === 0 ? 'Create' : 'Update'} ${node.name}`);
  const why = counted(input.why ?? '');
  // A ref is free text an agent sends: a pasted secret in it would sit in the database and backups.
  const citations = (input.citations ?? []).map((citation) =>
    UUID.test(citation.ref) ? citation : { ...citation, ref: counted(citation.ref) },
  );
  // The caller's own open proposal on the file is replaced, pending or deferred (the loop's are
  // never the caller's).
  await tx.execute(sql`
    update improvements set status = 'superseded'
    where node_id = ${nodeId} and proposed_by = ${caller.principalId}
      and status in ('pending', 'deferred')`);
  const improvementId = randomUUID();
  const [inserted] = await tx
    .insert(improvements)
    .values({
      id: improvementId,
      workspaceId: caller.workspaceId,
      nodeId,
      baseVersion,
      titleEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'improvements.title_enc',
        improvementId,
        title,
      ),
      whyEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'improvements.why_enc',
        improvementId,
        why,
      ),
      newBodyEnc: await encryptField(
        tx,
        ctx,
        caller.workspaceId,
        'improvements.new_body_enc',
        improvementId,
        input.newBody,
      ),
      citations,
      status,
      deferredReason: input.deferred ?? null,
      proposedBy: caller.principalId,
      askedBy: input.askedBy ?? null,
    })
    .returning({ id: improvements.id });
  const id = (inserted as { id: string }).id;
  const [loaded] = await loadImprovements(tx, ctx, caller.workspaceId, sql`i.id = ${id}`, 1);
  const shown = await shape(loaded as Loaded);
  await recordAudit(tx, caller, {
    action: 'improvement.create',
    resourceKind: 'improvement',
    resourceId: id,
    detail: {
      nodeId,
      baseVersion,
      citations: citations.length,
      ...(input.deferred ? { deferredReason: input.deferred } : {}),
      ...(Object.keys(found).length > 0 ? { redacted: found } : {}),
    },
  });
  return shown;
}
