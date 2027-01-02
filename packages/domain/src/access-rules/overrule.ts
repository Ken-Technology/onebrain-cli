import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { idNotFound } from '../access/hints.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { assertKeyActive, decryptField } from '../crypto/index.ts';
import { DomainError, pgErrorCode } from '../errors.ts';
import { isOnPage } from '../identity/invites.ts';
import { isUuid } from '../ids.ts';
import { dedupeKeys } from '../memories/keys.ts';
import { visibleTo } from '../memories/shape.ts';
import { findLive, lockKey } from '../memories/store.ts';
import type { Ctx } from '../types.ts';
import { holdRules } from './lock.ts';
import { queueAccessCheck } from './queue.ts';
import type { AccessKeys, MemoryAccess } from './types.ts';

// The same hint for a hidden memory, a missing one, and one the caller may not decide about.
const notFound = () => idNotFound('No such memory');
export const ALREADY_THERE = 'The same memory is already there';
const refuse = (message: string) => new DomainError('invalid_request', message);
// A rule that is there and does not admit the caller gets the words of one that is not.
const notRules = () => refuse('ruleIds: each one is an active rule you may choose');

/** The rules to put it under, each once; none when it opens. */
function chosenRules(input: { open: boolean } | { ruleIds: string[] }): string[] {
  if (!('ruleIds' in input)) {
    if (input.open === true) return [];
    throw refuse('Send open: true, or ruleIds: the rules that cover the memory');
  }
  if (!Array.isArray(input.ruleIds) || !input.ruleIds.every(isUuid)) throw notRules();
  return [...new Set(input.ruleIds.map((id) => id.toLowerCase()))];
}

/**
 * GET memories/{id}'s `access`: null (left out) for whoever may not overrule it. The caller read the memory
 * in this transaction.
 */
export async function shownAccess(
  tx: Tx,
  caller: Caller,
  memoryId: string,
): Promise<MemoryAccess | null> {
  if (!isOnPage(caller)) return null;
  const [row] = await tx.execute<{ state: MemoryAccess['state']; rule_ids: string[] }>(
    sql`select state, rule_ids from memory_access_shown(${memoryId}::uuid)`,
  );
  return row ? { state: row.state, ruleIds: row.rule_ids } : null;
}

/** The refusals overrule_memory_access raises (375-overrule.sql). */
function refused(error: unknown): unknown {
  const code = pgErrorCode(error);
  if (code === 'OB404') return notFound();
  if (code === 'OB400') return notRules();
  return error;
}

/**
 * PUT memories/{id}/access: a person decides instead of the model. `open` shows it to everyone reading the
 * folder; `ruleIds` puts it under exactly those active rules (empty is open).
 *
 * For its person (rules they pass) and admins who see it (any rules, possibly losing sight). A team agent's
 * memory is its picked person's. Others and agents get the unknown-id answer. The database decides
 * (375-overrule.sql); here also that a person's token must be on the page, or an AI client could open hidden
 * text.
 *
 * It holds for rules active now; a later or reworded rule is still judged. Moving to me/ and back ends it. A
 * live copy more people read goes back to its source to be checked against this choice (chosen.ts), unless a
 * person decided it, and the caller is not told.
 */
export async function overruleMemory(
  ctx: Ctx,
  caller: Caller,
  memoryId: string,
  input: { open: boolean } | { ruleIds: string[] },
): Promise<void> {
  requireScope(caller, 'write');
  const rules = chosenRules(input);
  if (!isOnPage(caller) || !isUuid(memoryId)) throw notFound();
  const { workspaceId } = caller;
  const ruleList = `{${rules.join(',')}}`;
  const copies = await withPrincipal(ctx.db, caller, async (tx) => {
    await assertKeyActive(tx, workspaceId);
    // The choice holds for the rules that are on now, and the job of one that is switched on later has
    // to find this memory (apply.ts): so none is, until this commits.
    await holdRules(tx, workspaceId);
    const [seen] = await tx.execute<{
      folder_node_id: string | null;
      dedupe_key: string;
      text_enc: Buffer;
      private: boolean;
      may: boolean;
      choose: boolean;
    }>(sql`
      select m.folder_node_id, m.dedupe_key, m.text_enc,
             coalesce(n.visibility = 'private', true) as private, may_overrule_access(m.id) as may,
             may_choose_rules(${ruleList}::uuid[]) as choose
        from memories m left join nodes n on n.id = m.folder_node_id
       where m.id = ${memoryId} and m.workspace_id = ${workspaceId} and ${visibleTo(caller)}`);
    if (seen?.private) {
      throw refuse('Only you see this memory: rules hold for memories in shared folders');
    }
    if (!seen?.may) throw notFound();
    // Before the look for a memory with the same words below: one can sit under a removed rule.
    if (!seen.choose) throw notRules();

    // The locks in the order every writer takes them: the rules, both dedupe keys and the one of the
    // words with no access keys (chosen.ts), then the rows.
    const text = await decryptField(
      tx,
      ctx,
      workspaceId,
      'memories.text_enc',
      memoryId,
      seen.text_enc,
    );
    const place = { folderNodeId: seen.folder_node_id, ownerPrincipalId: null };
    const under = (sets: AccessKeys[]) => dedupeKeys(tx, ctx, workspaceId, place, sets, text);
    const [key = '', words = ''] = await under([rules, null]);
    for (const held of [...new Set([seen.dedupe_key, key, words])].sort()) await lockKey(tx, held);
    const sets = await tx.execute<{ keys: string[] }>(
      sql`select memory_copy_keys(${memoryId}::uuid, ${ruleList}::uuid[]) as keys`,
    );
    const theirs = `{${await under(sets.map(({ keys }) => keys))}}`;
    const waiting = await tx.execute<{ id: string }>(sql`
      select memory_copies_wait(${memoryId}::uuid, ${ruleList}::uuid[], ${theirs}::text[]) as id`);
    const [now] = await tx.execute<{
      folder_node_id: string | null;
      dedupe_key: string;
      live: boolean;
    }>(sql`
      select m.folder_node_id, m.dedupe_key,
             m.valid_to is null and m.status <> 'archived' as live
        from memories m
       where m.id = ${memoryId} and m.workspace_id = ${workspaceId}
         for update of m`);
    if (!now) throw notFound();
    if (now.folder_node_id !== seen.folder_node_id || now.dedupe_key !== seen.dedupe_key) {
      // It moved, or was decided about, since the read: the key above is for how it was then.
      throw new DomainError(
        'conflict',
        'The memory changed while you were deciding about it. Try again.',
      );
    }
    // Under the policy on memories, so only one the caller sees: the database keeps quiet about any
    // other.
    const twin = now.live ? await findLive(tx, caller, key) : null;
    if (twin && twin !== memoryId) {
      throw new DomainError('conflict', ALREADY_THERE);
    }
    try {
      await tx.execute(sql`
        select overrule_memory_access(${memoryId}::uuid, ${ruleList}::uuid[], ${key})`);
    } catch (error) {
      throw refused(error);
    }
    await recordAudit(tx, caller, {
      action: 'memory.access',
      resourceKind: 'memory',
      resourceId: memoryId.toLowerCase(),
      detail: { state: 'overruled', ruleIds: rules },
    });
    return waiting.map(({ id }) => id);
  });
  for (const id of copies) await queueAccessCheck(ctx, workspaceId, id);
}
