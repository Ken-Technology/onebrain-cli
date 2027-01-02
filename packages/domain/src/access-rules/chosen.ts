import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { uuids } from '../loop/uuids.ts';
import { dedupeKeys } from '../memories/keys.ts';
import type { Ctx } from '../types.ts';
import type { AccessKeys } from './types.ts';

/** Whether a person put the memory `m`, by its row `a` in memory_access, under a rule that still hides it. */
const stillRuled = sql`exists (select 1 from access_rules r where r.state = 'active'
                            and r.id = any (m.access_keys) and r.id = any (a.overruled_rules))`;

/**
 * A folder's memories a person put under rules (overruleMemory) that not everyone holding `keys` may see,
 * live or hand-archived. Not ones a person opened. `same`: it is memory `id` or linked as its duplicate. Read
 * as the loop.
 */
export async function ruledByPerson(
  tx: Tx,
  workspaceId: string,
  folderNodeId: string | null,
  keys: AccessKeys,
  id: string | null = null,
) {
  if (keys === null) return []; // no active rule, or a private place
  return tx.execute<{ id: string; keys: string[]; dedupe_key: string; same: boolean | null }>(sql`
    select m.id, m.access_keys as keys, m.dedupe_key, m.id = ${id}::uuid or exists (
             select 1 from memory_links l
              where l.type = 'duplicate' and m.id in (l.memory_id, l.other_id)
                and ${id}::uuid in (l.memory_id, l.other_id)) as same
      from memory_access a join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
     where a.workspace_id = ${workspaceId} and a.state = 'overruled'
       and m.folder_node_id = ${folderNodeId}
       and m.status in ('unreviewed', 'accepted', 'archived') and m.valid_to is null
       and ${stillRuled}
       and exists (select 1 from unnest(m.access_keys) as k
                    where k <> all (${`{${keys.join(',')}}`}::uuid[])
                      and k not in (select r.id from access_rules r where r.state = 'removed'))
     order by m.id`);
}

/**
 * The memory by which a person decided this fact for fewer people than hold `keys`, or null: the same text
 * then stays with its own person until they decide, and nobody is told why. Same fact: `id`, linked, or same
 * words in the folder. The caller holds the words' keyless dedupe lock, as overruleMemory does.
 */
export async function personDecided(
  tx: Tx,
  ctx: Pick<Ctx, 'keys'>,
  workspaceId: string,
  fact: { folderNodeId: string | null; text: string; id: string | null },
  keys: AccessKeys,
): Promise<string | null> {
  const { folderNodeId, text, id } = fact;
  const ruled = await ruledByPerson(tx, workspaceId, folderNodeId, keys, id);
  if (ruled.length === 0) return null;
  const sets = ruled.map((memory) => memory.keys);
  const place = { folderNodeId, ownerPrincipalId: null };
  const words = await dedupeKeys(tx, ctx, workspaceId, place, sets, text);
  // A key another memory held already has the id behind it (375-overrule.sql).
  const says = ruled.filter((one, i) => one.same || one.dedupe_key.split(' ')[0] === words[i]);
  return (says.find((one) => one.same) ?? says[0])?.id ?? null;
}

/**
 * Which of `ids` a person decided, and whether under a rule still hiding it (`ruled`). Same text is held to a
 * ruled one while it lives, and the loop cannot copy a choice, so a ruled one never ends for one that is not.
 * Read after the row lock.
 */
export const decidedByPerson = (tx: Tx, workspaceId: string, ids: string[]) =>
  tx.execute<{ id: string; ruled: boolean }>(sql`
    select m.id, ${stillRuled} as ruled
      from memory_access a join memories m on m.workspace_id = a.workspace_id and m.id = a.memory_id
     where a.workspace_id = ${workspaceId} and a.state = 'overruled' and m.id = any (${uuids(ids)})`);

/** The `duplicate` links of `ids` with a memory a person decided about at one end, as (id, other). */
const choiceLinks = (workspaceId: string, ids: string[]): SQL => sql`
  select e.id, e.other
    from memory_links l
    cross join lateral (values (l.memory_id, l.other_id), (l.other_id, l.memory_id)) as e (id, other)
   where l.workspace_id = ${workspaceId} and l.type = 'duplicate' and e.id = any (${uuids(ids)})
     and (l.memory_id = any (${uuids(ids)}) or l.other_id = any (${uuids(ids)}))
     and exists (select 1 from memory_access a
                  where a.memory_id in (e.id, e.other) and a.state = 'overruled')`;

/** The memories at the other end of what carryChoice copies from `ids`: its insert locks them. */
export async function choiceEnds(tx: Tx, workspaceId: string, ids: string[]): Promise<string[]> {
  const rows = await tx.execute<{ other: string }>(
    sql`select distinct c.other from (${choiceLinks(workspaceId, ids)}) c`,
  );
  return rows.map((row) => row.other);
}

/** Locks the rows of `ids`, with their choiceEnds, in id order, as every writer of more than one does. */
export async function lockForCarry(tx: Tx, workspaceId: string, ids: string[]): Promise<void> {
  const all = [...ids, ...(await choiceEnds(tx, workspaceId, ids))];
  await tx.execute(sql`
    select 1 from memories where workspace_id = ${workspaceId} and id = any (${uuids(all)})
     order by id for update`);
}

/**
 * `to` takes `from`'s place: links holding either end to a person's choice hold `to` too, and `from` keeps
 * its own for a restore. Not when everyone reads `to`, or later same text would stay out. No event, which
 * would tell an admin of a hidden memory.
 */
export async function carryChoice(
  tx: Tx,
  workspaceId: string,
  agentId: string,
  from: string,
  to: string,
): Promise<void> {
  await tx.execute(sql`
    insert into memory_links (workspace_id, memory_id, other_id, type, created_by)
    select m.workspace_id, least(m.id, c.other), greatest(m.id, c.other), 'duplicate', ${agentId}
      from (${choiceLinks(workspaceId, [from])}) c
      join memories m on m.workspace_id = ${workspaceId} and m.id = ${to} and m.id <> c.other
     where cardinality(m.access_keys) > 0
    on conflict (memory_id, other_id, type) do nothing`);
}
