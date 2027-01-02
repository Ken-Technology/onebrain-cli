import type { Caller, Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/** The key's prefix as paths are stored: no slash at the end. */
const normalized = (prefix: string) => prefix.replace(/(?<!\/)\/+$/, '');

/**
 * For a key limited to a path prefix, a condition on an improvements row (alias `i`): it holds
 * unless the row is a loop proposal drawn from outside the prefix. The loop wrote such a
 * proposal's title, why and body from memories, so a key limited to clients/ that reads a proposal
 * drafted from notes/ reads notes/. The rule is the one getMemory applies to the key: a cited
 * memory counts as inside only when it sits in a folder at or under the prefix. A memory with no
 * folder (private), one the caller cannot read and a ref that is not an id are outside.
 *
 * Covered: what 82-evidence-visibility.sql covers, a proposal by the workspace's one-brain agent
 * that no person shared. A proposal its owner shared (shared_by) stays visible by its own path:
 * accepting it was their consent to show the change to the file's readers. A person's or another
 * agent's proposal is that author's own text.
 *
 * Runs inside the caller's withPrincipal transaction: memories and nodes are read through the
 * caller's policies. Never use it inside withLoop.
 */
export function drawnInsidePrefix(pathPrefix: string): SQL {
  const prefix = normalized(pathPrefix);
  return sql`(
    i.proposed_by is distinct from (select loop_agent_id()) or i.shared_by is not null
    or not exists (
      select 1
        from jsonb_array_elements(case when jsonb_typeof(i.citations) = 'array'
                                       then i.citations else '[]'::jsonb end) as c
       -- The ref as an id, null when it is not one. offset 0 keeps the cast in here, out of the
       -- probe below: row-level security keeps a condition with a cast out of an index (Postgres
       -- 17.12), so each citation read every memory the caller can see (DEV-16059).
       cross join lateral (
         select case when c ->> 'ref' ~* ${UUID} then (c ->> 'ref')::uuid end as memory_id
         offset 0) as drawn
       where c ->> 'kind' = 'memory'
         and not exists (
           -- offset 0 keeps one probe of memories by id per citation, never an anti join that
           -- reads every memory the caller can see.
           select 1
             from memories m
             join nodes f on f.workspace_id = m.workspace_id and f.id = m.folder_node_id
            where m.workspace_id = i.workspace_id
              and m.id = drawn.memory_id
              and (f.path = ${prefix} or starts_with(f.path, ${`${prefix}/`}))
           offset 0)))`;
}

/**
 * Whether the caller's key is limited to a prefix this proposal was drawn from outside of. Core's
 * getImprovement answers such a proposal as a missing one. False for a caller with no prefix.
 */
export async function drawnOutsidePrefix(
  tx: Tx,
  caller: Caller,
  improvementId: string,
): Promise<boolean> {
  if (!caller.pathPrefix) return false;
  const rows = await tx.execute(sql`
    select 1 from improvements i
     where i.workspace_id = ${caller.workspaceId} and i.id = ${improvementId}
       and ${drawnInsidePrefix(caller.pathPrefix)}`);
  return rows.length === 0;
}
