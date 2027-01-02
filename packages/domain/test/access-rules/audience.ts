import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decideMemoryAccess, memoryPerson } from '../../src/access-rules/index.ts';
import { TRIES } from '../../src/access-rules/waiting.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { DomainError } from '../../src/errors.ts';
import { getMemory } from '../../src/memories/get.ts';
import { dedupeKey, memoryScope } from '../../src/memories/keys.ts';
import type { LoopFixture } from '../loop/helpers.ts';
import { addRule } from './helpers.ts';

/**
 * Two people of different rules, for the steps that run as the loop: Alice (a@test) is in the rule
 * about pay and Carol (b@test) is in the one about Acme. Both read clients/acme.
 */
export async function twoAudiences(fx: LoopFixture) {
  const ctx = { db: fx.admin, keys: fx.keys };
  const rule = (sentence: string, principalId: string) =>
    addRule(ctx, { workspaceId: fx.kenso, sentence, principalIds: [principalId] });
  const pay = await rule('What people are paid', fx.a);
  const acme = await rule('Anything about Acme', fx.b);

  /**
   * What the check decides about a memory in clients/acme: covered by `rules`, by none, or unsure,
   * which uses up its tries (access-rules/check.ts).
   */
  const decide = (id: string, text: string, rules: string[] | 'unsure') =>
    withLoop(fx.deps.db, fx.kenso, async (tx) => {
      const unsure = rules === 'unsure';
      const personId = await memoryPerson(tx, id);
      const keys = unsure ? [personId as string] : rules;
      await decideMemoryAccess(tx, {
        memoryId: id,
        verdict: { ruleIds: unsure ? [] : rules, unsure },
        personId,
        dedupeKey: await dedupeKey(
          tx,
          fx.deps,
          fx.kenso,
          memoryScope(fx.folderId, null, keys),
          text,
        ),
      });
      if (unsure)
        await tx.execute(sql`update memory_access set attempts = ${TRIES} where memory_id = ${id}`);
    });
  /** Says whom a memory's session came from, so that an unsure check has a person to leave it to. */
  const cameFrom = (id: string, caller: Caller) => fx.sql`
    update source_items set captured_by = ${caller.principalId}
     where id = (select source_item_id from memories where id = ${id})`;
  /** The memory as a caller reads it, or null when they are told there is none. */
  const read = async (caller: Caller, id: string) => {
    try {
      return await getMemory(fx.ctx, caller, { id });
    } catch (error) {
      if (error instanceof DomainError && error.code === 'not_found') return null;
      throw error;
    }
  };
  const stored = async (id: string) => {
    const [row] = await fx.sql`
      select m.status, m.valid_to is null as live, m.access_keys as keys, m.supersedes_id,
             a.state, a.person_id as person, a.rule_ids as rules
        from memories m left join memory_access a on a.memory_id = m.id where m.id = ${id}`;
    return row;
  };
  /** A dream_runs row for clients/acme, `running`, after a finished pass: what is saved next is new. */
  const dreamRun = async (): Promise<DreamRun> => {
    const [row] = await fx.sql`
      insert into dream_runs (workspace_id, folder_node_id, state, started_at)
      values (${fx.kenso}, ${fx.folderId}, 'running', now()) returning id`;
    return {
      id: String(row?.id),
      workspaceId: fx.kenso,
      folderNodeId: fx.folderId,
      ownerPrincipalId: null,
    };
  };
  const passDone = () => fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, state, started_at, finished_at, merge_sweep)
    values (${fx.kenso}, ${fx.folderId}, 'done', now(), now(), 'done')`;
  return {
    pay,
    acme,
    alice: fx.asA,
    carol: fx.asB,
    decide,
    cameFrom,
    read,
    stored,
    dreamRun,
    passDone,
  };
}
