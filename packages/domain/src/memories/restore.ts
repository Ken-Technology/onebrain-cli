import { randomUUID } from 'node:crypto';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { assertCanWrite } from '../access/index.ts';
import { accessRulesActive } from '../access-rules/active.ts';
import { holdRules } from '../access-rules/lock.ts';
import { queueAccessCheck } from '../access-rules/queue.ts';
import { requirePath, requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { attachConfidence } from '../salience/attach.ts';
import { detectInstructions } from '../trust/detect.ts';
import type { Ctx, Memory } from '../types.ts';
import { recordUse } from '../usage/record.ts';
import { queueVerify } from '../verify/queue.ts';
import { forgottenError, restatedForgets, sameFactsAs } from './forgotten-check.ts';
import { readableKeySets } from './keys.ts';
import { withoutRead } from './remember.ts';
import { isUuid, loadMemory, visibleTo } from './shape.ts';
import { findLive, lockKey, queueChunks } from './store.ts';

// The same hint for a hidden memory, a missing one and an id that is not one (access/hints.ts).
const notFound = () => idNotFound('No such memory');

/**
 * POST memories/{id}/restore: a retired or archived memory back to the status it had (D10), for who
 * may write where it is, with the remember scope. 409 conflict when a live memory holds its dedupe
 * key. A person in the web app restores any. Anyone else gets 403 for a memory a person or another
 * agent forgot, or one merged or rewritten into such a memory, and 409 forgotten when it restates
 * another memory forgotten in its place or one of those it led into that the caller forgot: an
 * agent undoes only its own forget. What the loop or dream pass retired an agent may restore.
 * Restored, its live rewrites are retired with it, one carrying instructions aimed at an AI comes
 * back at tier 6, and it keeps its access keys; a rule switched on while it was gone leaves it to
 * the caller alone until its check. Not counted by the large-deletion guard: it removes nothing.
 */
export async function restoreMemory(ctx: Ctx, caller: Caller, id: string): Promise<Memory> {
  requireScope(caller, 'remember');
  const inApp = caller.kind === 'user' && caller.via === 'rest';
  const { memory, retired, ruled } = await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, caller.workspaceId); // a missing memory decrypts nothing
    if (!isUuid(id)) {
      throw notFound();
    }
    await holdRules(tx, caller.workspaceId); // before the locks: whether it has to wait goes by them
    // The dedupe lock first and the row lock second, the order forget and the loop's merge take.
    // The unlocked read gives the key to lock. Only a move changes a memory's place and key
    // (memories/move.ts): one that ran in between is seen under the row lock below.
    const [seen] = await tx.execute<{ dedupe_key: string }>(sql`
      select m.dedupe_key
      from memories m left join nodes n on n.id = m.folder_node_id
      where m.id = ${id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}`);
    if (!seen) {
      throw notFound();
    }
    await lockKey(tx, seen.dedupe_key);
    const [row] = await tx.execute<{
      folder_node_id: string | null;
      owner_principal_id: string | null;
      text_enc: Uint8Array;
      status: Memory['status'];
      prior_status: Memory['status'] | null;
      path: string | null;
      dedupe_key: string;
    }>(sql`
      select m.folder_node_id, m.owner_principal_id, m.text_enc, m.status, m.prior_status, n.path,
             m.dedupe_key
      from memories m left join nodes n on n.id = m.folder_node_id
      where m.id = ${id} and m.workspace_id = ${caller.workspaceId} and ${visibleTo(caller)}
      for update of m`);
    if (!row) {
      throw notFound();
    }
    if (row.dedupe_key !== seen.dedupe_key) {
      // Moved to another folder since the read: the lock held is its old key's.
      throw new DomainError('conflict', 'The memory moved while you were restoring it. Try again.');
    }
    try {
      requirePath(caller, row.path ?? '');
    } catch (error) {
      // A key limited to a path prefix gets the answer of a missing memory.
      if (error instanceof DomainError && error.code === 'insufficient_scope') throw notFound();
      throw error;
    }
    if (row.folder_node_id) {
      await assertCanWrite(tx, caller, row.folder_node_id);
    }
    if (row.status !== 'retired' && row.status !== 'archived') {
      throw new DomainError(
        'invalid_request',
        `Only a retired or archived memory can be restored; this one is ${row.status}`,
      );
    }
    // A forget sticks (D16). Who forgot is the actor of the last memory.forget event; an actor no longer
    // visible counts as a person, failing closed.
    let ledInto: string[] = []; // what its merges and rewrites led into, forgotten by the caller
    if (row.status === 'retired' && !inApp) {
      const [last] = await tx.execute<{ actor: string; by_agent: boolean }>(sql`
        select e.actor_principal_id as actor, exists (
                 select 1 from principals p where p.id = e.actor_principal_id and p.kind = 'agent'
               ) as by_agent
          from audit_events e
         where e.workspace_id = ${caller.workspaceId} and e.action = 'memory.forget'
           and e.resource_id = ${id}
         order by e.seq desc limit 1`);
      if (last && !last.by_agent) {
        throw new DomainError('forbidden', 'Only a person can restore a memory a person forgot');
      }
      if (last && last.actor !== caller.principalId) {
        throw new DomainError(
          'forbidden',
          'Only the agent that forgot this memory, or a person in the web app, can restore it',
        );
      }
      // A merged memory says what its survivor says, and a rewritten one what the rewrite says, followed to
      // the end of the chain: while a forget of one of those stands, this one is held by its rule.
      const forgotten = await tx.execute<{ id: string; actor: string; by_agent: boolean }>(sql`
        with recursive chain (id) as (
          select ${id}::uuid
          union
          select n.into_id from chain c
          cross join lateral (
            select into_id from (
              select (e.detail->>'into')::uuid as into_id, e.seq from audit_events e
               where e.workspace_id = ${caller.workspaceId} and e.action = 'memory.merge'
                 and e.resource_id = c.id and e.detail->>'into' is not null
              union all
              select e.resource_id, e.seq from audit_events e
               where e.workspace_id = ${caller.workspaceId} and e.action = 'memory.rewrite'
                 and e.detail->>'supersedes' = c.id::text
            ) moved
             order by seq desc limit 1) n
        )
        select c.id, last.actor, last.by_agent from chain c
        cross join lateral (
          select e.action, e.actor_principal_id as actor, exists (
                   select 1 from principals p
                    where p.id = e.actor_principal_id and p.kind = 'agent'
                 ) as by_agent
            from audit_events e
           where e.workspace_id = ${caller.workspaceId}
             and e.action in ('memory.forget', 'memory.restore') and e.resource_id = c.id
           order by e.seq desc limit 1) last
        where c.id <> ${id}::uuid and last.action = 'memory.forget'
          -- One a rule hides from the caller is left out: a refusal would tell them it is there.
          and c.id not in (select memories_hidden(array(select id from chain)))`);
      if (forgotten.some((f) => !f.by_agent)) {
        throw new DomainError(
          'forbidden',
          'Only a person can restore a memory merged or rewritten into one a person forgot',
        );
      }
      if (forgotten.some((f) => f.actor !== caller.principalId)) {
        throw new DomainError(
          'forbidden',
          'Only the agent that forgot what this memory was merged or rewritten into, or a person in the web app, can restore it',
        );
      }
      ledInto = forgotten.map((f) => f.id);
    }
    // Retired and archived rows both gave their key up: a memory saved since may hold it.
    if (await findLive(tx, caller, seen.dedupe_key)) {
      throw new DomainError('conflict', 'A live memory in the same place already says this');
    }
    const text = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'memories.text_enc',
      id,
      row.text_enc,
    );
    // Live again, this memory would cancel a forget of the same words, so it gets remember's check of an
    // agent's save, by key and by each vector it still has. Its own kept rows are the forget undone.
    if (!inApp) {
      const stored = await tx.execute<{ model_id: string; embedding: string }>(sql`
        select e.model_id, e.embedding::text as embedding
          from chunks c
          join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
         where c.workspace_id = ${caller.workspaceId} and c.owner_kind = 'memory'
           and c.owner_id = ${id} and e.embedding is not null`);
      const vectors = stored.map((v) => ({
        modelId: v.model_id,
        embedding: JSON.parse(v.embedding) as number[],
      }));
      const place = { folderNodeId: row.folder_node_id, ownerPrincipalId: row.owner_principal_id };
      const sets = await readableKeySets(tx, caller, place);
      for (const vector of vectors.length > 0 ? vectors : [null]) {
        const restated = await restatedForgets(tx, ctx, caller, place, sets, vector, text);
        const other = restated.find((forgotten) => forgotten !== id);
        if (other) throw forgottenError(other);
      }
      // A retired memory's vector is gone, so the check above found what its merges and rewrites
      // led into by the key alone: those the caller forgot are compared fact by fact.
      const chained = await sameFactsAs(tx, ctx, caller, place, ledInto, text);
      if (chained) throw forgottenError(chained);
    }
    const to = row.prior_status === 'accepted' ? 'accepted' : 'unreviewed';
    // A memory saved before the instruction detector may carry instructions and not have been scanned:
    // it then comes back at tier 6, whoever restores it (D7, D43).
    const untrusted = detectInstructions(text);
    // In an update, valid_to and status on the right are the row as it was.
    await tx.execute(sql`
      update memories
         set status = ${to}, prior_status = null, archived_at = null,
             valid_to = case when status = 'retired' then null else valid_to end,
             source_tier = case when ${untrusted} then 6 else source_tier end
       where id = ${id} and workspace_id = ${caller.workspaceId}`);
    // The dream time step's rewrites of this memory say it in the past (D39): with it back they go, and
    // as no forget. One a person accepted stays unless a person restores in the web app. In id order,
    // after this memory's lock.
    await tx.execute(sql`select set_config('app.undo_rewrite', 'on', true)`);
    const retired = await tx.execute<{ id: string }>(sql`
      with recursive chain (id) as (
        select ${id}::uuid
        union
        select m.id from chain c
          join audit_events e on e.workspace_id = ${caller.workspaceId}
                             and e.action = 'memory.rewrite' and e.detail->>'supersedes' = c.id::text
          join memories m on m.workspace_id = e.workspace_id and m.id = e.resource_id
                         and m.supersedes_id = c.id
      ), live as (
        select m.id from memories m join chain c on c.id = m.id
         where m.workspace_id = ${caller.workspaceId} and m.id <> ${id}::uuid
           and m.valid_to is null
           and (m.status = 'unreviewed' or (${inApp} and m.status = 'accepted'))
         order by m.id for update of m
      )
      update memories m
         set prior_status = m.status, status = 'retired', valid_to = now()
        from live
       where m.workspace_id = ${caller.workspaceId} and m.id = live.id
      returning m.id`);
    await tx.execute(sql`select set_config('app.undo_rewrite', '', true)`);
    // The folder map's mark goes back from the retired rewrite that took it (memory_route_carry)
    // to this memory when it is in the same folder: still where the router put it, it stays out of
    // the profiles and the hold-out, as before its rewrite.
    await tx.execute(sql`select memory_route_restore(${id}::uuid)`);
    // A restore is one use (a read), so the dream pass's next archive step keeps the memory.
    await recordUse(tx, caller, [{ kind: 'memory', id, event: 'read' }], randomUUID());
    const restored = await loadMemory(tx, ctx, caller, id);
    if (!restored) {
      throw notFound();
    }
    // As remember and forget answer: after the restore's use, as GET memories/{id} would.
    await attachConfidence(tx, [restored], new Date());
    await recordAudit(tx, caller, {
      action: 'memory.restore',
      resourceKind: 'memory',
      resourceId: id,
      detail: {
        from: row.status,
        ...(retired.length > 0 ? { retired: retired.map((rewrite) => rewrite.id) } : {}),
      },
    });
    return {
      memory: restored,
      retired: retired.map((rewrite) => rewrite.id),
      ruled: await accessRulesActive(tx),
    };
  });
  // After the commit: the chunk job indexes a live memory again and drops a retired rewrite's
  // chunks (chunks/index-owner.ts).
  await queueChunks(ctx, caller.workspaceId, [memory.id, ...retired]);
  if (memory.verification === 'waiting') await queueVerify(ctx, caller.workspaceId, memory.id);
  if (ruled) await queueAccessCheck(ctx, caller.workspaceId, memory.id);
  // A key without the read scope gets the memory without its text (withoutRead): it is restored.
  return withoutRead(caller, memory);
}
