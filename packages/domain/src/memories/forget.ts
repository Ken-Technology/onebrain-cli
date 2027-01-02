import { randomUUID } from 'node:crypto';
import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { pendingKeys, queueAccessCheck } from '../access-rules/queue.ts';
import { keyPaused, requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { countGuardEvent } from '../files/guard.ts';
import { redact } from '../redaction/index.ts';
import { attachConfidence } from '../salience/attach.ts';
import type { Ctx, Memory, SavePlace } from '../types.ts';
import { recordUse } from '../usage/record.ts';
import { queueVerify } from '../verify/queue.ts';
import { linkDuplicate, mergeDuplicate } from './dedupe.ts';
import { dedupeKey, dedupeKeys, memoryScope, readableKeySets } from './keys.ts';
import { checkSaveInPlace, readySave, withoutRead } from './remember.ts';
import { isUuid, loadMemory, visibleTo } from './shape.ts';
import { findReadable, insertMemory, insertSource, lockKey, queueChunks } from './store.ts';

// The same hint for a hidden memory, a missing one and an id that is not one (access/hints.ts).
const notFound = () => idNotFound('No such memory');

/**
 * POST memories/{id}/forget: retires the memory. The reason is redacted and stored as a source item.
 * A correction is a save: it passes remember's checks, and a refused one refuses the forget. It
 * becomes a new unreviewed memory in the same place that supersedes the old one, or evidence on the
 * live memory that already says the same. An agent key's forget counts for the large-deletion guard
 * like a delete (files/guard.ts): at the limit it pauses the key and retires nothing.
 */
export async function forget(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; reason: string; correction?: string },
): Promise<{ memory: Memory; replacement: Memory | null }> {
  requireScope(caller, 'remember');
  if (input.reason.trim() === '') {
    throw new DomainError('invalid_request', 'A reason is required');
  }
  if (input.correction !== undefined && input.correction.trim() === '') {
    throw new DomainError('invalid_request', 'A correction needs text');
  }
  const reason = redact(input.reason.trim());
  const correction = input.correction === undefined ? null : redact(input.correction.trim());
  const found: Record<string, number> = {};
  for (const hits of [reason.found, correction?.found ?? {}]) {
    for (const [kind, count] of Object.entries(hits)) {
      found[kind] = (found[kind] ?? 0) + (count ?? 0);
    }
  }
  // Before the transaction, as remember does: the phrasing rules refuse with nothing open.
  const ready = correction ? await readySave(ctx, caller, correction.text, 'agent_save') : null;

  const result = await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing memory decrypts nothing
    if (!isUuid(input.id)) {
      throw notFound();
    }
    // An agent key's forget locks its key row before any memory: deleteSource counts on that row and
    // then locks memories, so the other order deadlocks. The count below takes the same lock again.
    const counted = caller.kind === 'agent' && caller.keyId !== undefined;
    if (counted) {
      await tx.execute(sql`
        select 1 from agent_keys
         where key_id = ${caller.keyId} and workspace_id = ${caller.workspaceId}
           for update`);
    }
    // The loop's merge locks dedupe keys, then memory rows, so a correction takes its dedupe lock first.
    // The unlocked read gives the key's place; a move in between is seen under the row lock.
    let correctionKey: string | null = null;
    let readPlace: string | null = null;
    let waits: string[] | null = null; // the keys a new correction gets
    if (correction) {
      const [place] = await tx.execute<{
        folder_node_id: string | null;
        owner_principal_id: string | null;
      }>(sql`
        select m.folder_node_id, m.owner_principal_id
        from memories m left join nodes n on n.id = m.folder_node_id
        where m.id = ${input.id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}`);
      if (!place) {
        throw notFound();
      }
      waits = await pendingKeys(tx, caller, place.folder_node_id);
      correctionKey = await dedupeKey(
        tx,
        ctx,
        caller.workspaceId,
        memoryScope(place.folder_node_id, place.owner_principal_id, waits),
        correction.text,
      );
      await lockKey(tx, correctionKey);
      readPlace = memoryScope(place.folder_node_id, place.owner_principal_id);
    }
    const [row] = await tx.execute<{
      folder_node_id: string | null;
      owner_principal_id: string | null;
      status: Memory['status'];
      path: string | null;
    }>(sql`
      select m.folder_node_id, m.owner_principal_id, m.status, n.path
      from memories m left join nodes n on n.id = m.folder_node_id
      where m.id = ${input.id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}
      for update of m`);
    if (!row) {
      throw notFound();
    }
    if (
      readPlace !== null &&
      readPlace !== memoryScope(row.folder_node_id, row.owner_principal_id)
    ) {
      // Moved to another folder since the read: the correction's key was made for the old place.
      throw new DomainError(
        'conflict',
        'The memory moved while you were correcting it. Try again.',
      );
    }
    try {
      requirePath(caller, row.path ?? '');
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing memory, not a sign that one
      // exists. Thrown before the update below, so nothing is retired.
      if (error instanceof DomainError && error.code === 'insufficient_scope') throw notFound();
      throw error;
    }
    if (row.folder_node_id) {
      await assertCanWrite(tx, caller, row.folder_node_id);
    }
    if (row.status === 'retired' || row.status === 'rejected') {
      throw new DomainError('invalid_request', `The memory is already ${row.status}`);
    }
    // The large-deletion guard: a forget cannot be undone. The one that trips it is not applied: this
    // transaction commits the pause and its event and nothing else. A person's is not counted.
    if (counted) {
      const pausedAt = await countGuardEvent(tx, caller);
      if (pausedAt) {
        return { pausedAt };
      }
    }

    // The correction's checks run before the retire: a forget keeps this memory's vector, which a close
    // correction must neither meet nor lift. A live memory with the exact key skips them, unless it is
    // this one.
    let exact: string | null = null;
    let duplicate: Awaited<ReturnType<typeof checkSaveInPlace>> = null;
    if (correction && ready && correctionKey !== null) {
      const place: SavePlace = {
        folderNodeId: row.folder_node_id,
        ownerPrincipalId: row.owner_principal_id,
        folderPath: row.path,
        accessKeys: waits,
      };
      const sets = await readableKeySets(tx, caller, place);
      const keys = await dedupeKeys(tx, ctx, caller.workspaceId, place, sets, correction.text);
      exact = await findReadable(tx, caller, keys, { except: input.id, hold: true });
      if (!exact) {
        duplicate = await checkSaveInPlace(tx, ctx, caller, place, ready, correction.text);
      }
    }

    // Frees its dedupe key: only one live memory may hold a key. prior_status is the status a
    // restore gives back; the right-hand status is the row's value before this update.
    await tx.execute(
      sql`update memories set status = 'retired', valid_to = now(), prior_status = status
           where id = ${input.id}`,
    );

    // Hashed by the place, whom the forgetter acts for (insertSource) and the memory.
    const sourceItemId = await insertSource(tx, ctx, caller, {
      kind: 'agent_save',
      folderNodeId: row.folder_node_id,
      ownerPrincipalId: row.owner_principal_id,
      externalRef: `forget:${input.id}`,
      content: reason.text,
      hashed: `forget:${input.id}\n${reason.text}`,
      // It holds the reason, and is the correction's own source or its quote: the correction's tier.
      ...(ready ? { tier: ready.tier } : {}),
    });

    let replacementId: string | null = null;
    // A new replacement that waits for the verifier, and for the access rules: queued after the commit.
    let waiting = false;
    let unchecked = false;
    // Found before the retire, so it may be this memory: never evidence of its own correction.
    const sameId = duplicate?.sameId && duplicate.sameId !== input.id ? duplicate.sameId : null;
    if (correction && ready && correctionKey !== null) {
      if (exact) {
        replacementId = exact;
      } else if (sameId) {
        // A live memory says the same: the correction becomes its evidence, as a save does (D12).
        await mergeDuplicate(tx, ctx, caller, sameId, sourceItemId, correction.text);
        replacementId = sameId;
      } else {
        replacementId = await insertMemory(tx, ctx, caller, {
          text: correction.text,
          folderNodeId: row.folder_node_id,
          ownerPrincipalId: row.owner_principal_id,
          sourceItemId,
          dedupeKey: correctionKey,
          supersedesId: input.id,
          validFrom: new Date(),
          kind: null,
          sourceTier: ready.tier,
          verifyState: ready.verifyState,
        });
        waiting = ready.verifyState === 'waiting';
        unchecked = waits !== null;
        const otherIds = duplicate?.otherIds ?? [];
        if (otherIds.length > 0) await linkDuplicate(tx, caller, replacementId, otherIds);
      }
    }

    const memory = await loadMemory(tx, ctx, caller, input.id);
    const replacement = replacementId ? await loadMemory(tx, ctx, caller, replacementId) : null;
    if (!memory || (replacementId && !replacement)) {
      throw notFound();
    }
    // The rows the retire kept (memories_keep_forgotten) get its text, so the forget keeps it when
    // a deleted source takes the memory's row.
    await keepForgottenText(tx, ctx, caller.workspaceId, input.id, memory.text);
    if (correction && caller.via !== 'script') {
      // Corrected: the forgotten memory was wrong (D21). Bookkeeping of ids, not an audit event.
      await recordUse(
        tx,
        caller,
        [{ kind: 'memory', id: input.id, event: 'feedback_wrong' }],
        randomUUID(),
      );
    }
    // After the wrong vote, so the forgotten memory answers with the confidence it now has.
    await attachConfidence(tx, replacement ? [memory, replacement] : [memory], new Date());
    const redacted = Object.keys(found).length > 0 ? { redacted: found } : {};
    await recordAudit(tx, caller, {
      action: 'memory.forget',
      resourceKind: 'memory',
      resourceId: input.id,
      detail: {
        sourceItemId,
        replacementId,
        ...redacted,
        ...(counted ? { guard: 'delete', keyId: caller.keyId } : {}),
      },
    });
    return { memory, replacement, waiting, unchecked };
  });
  if (result.pausedAt !== undefined) {
    throw keyPaused(result.pausedAt);
  }

  // After the commit. The retired memory's job drops its chunks.
  await queueChunks(ctx, caller.workspaceId, [
    result.memory.id,
    ...(result.replacement ? [result.replacement.id] : []),
  ]);
  if (result.unchecked && result.replacement) {
    await queueAccessCheck(ctx, caller.workspaceId, result.replacement.id);
  }
  if (result.waiting && result.replacement) {
    await queueVerify(ctx, caller.workspaceId, result.replacement.id);
  }
  // A key without the read scope gets neither memory's stored text (withoutRead): of the
  // replacement it gets the correction it sent. The forget is written all the same.
  return {
    memory: withoutRead(caller, result.memory),
    replacement: result.replacement && withoutRead(caller, result.replacement, correction?.text),
  };
}

/**
 * Gives each row the forget kept its memory's text, encrypted for that row, in the same
 * transaction: the forget outlives the memory's row, and the loop still compares its facts and an
 * erasure still finds a term in it. The trigger cannot encrypt, so definer functions do the rows.
 */
async function keepForgottenText(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  memoryId: string,
  text: string,
): Promise<void> {
  const rows = await tx.execute<{ id: string }>(
    sql`select f.id from forgotten_without_text(${memoryId}::uuid) as f (id)`,
  );
  for (const row of rows) {
    const textEnc = Buffer.from(
      await encryptField(tx, ctx, workspaceId, 'forgotten_memories.text_enc', row.id, text),
    );
    await tx.execute(sql`select set_forgotten_text(${row.id}::uuid, ${textEnc})`);
  }
}
