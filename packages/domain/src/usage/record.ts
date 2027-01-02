import type { Tx } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import type { UseEvent } from '../types.ts';

/**
 * One usage_events row per item and event (D21), in the caller's transaction, as the caller: the policy
 * admits no other principal or workspace and no item it cannot read. Not recordUsage, which is the model
 * meter. No audit event.
 *
 * A `shown` is written once a day (UTC) per caller and item, every other event each time: the same few
 * memories are shown at every session start and before every prompt. What decides by `shown`
 * (archiveWhileOff, queueChecks, the days in an item's `why`) needs no more.
 *
 * `requestId` groups one search, recall or brief: a randomUUID(), never Caller.requestId, which is free text
 * and would abort the transaction.
 */
export async function recordUse(
  tx: Tx,
  who: { workspaceId: string; principalId: string },
  events: UseEvent[],
  requestId?: string,
): Promise<void> {
  const statement = useOf(who, events, requestId);
  if (statement) await tx.execute(statement);
}

/** recordUse as a statement, for a transaction that sends its last ones at once (Last); null for no event. */
export function useOf(
  who: { workspaceId: string; principalId: string },
  events: UseEvent[],
  requestId?: string,
): SQL | null {
  const seen = new Set<string>();
  const rows: SQL[] = [];
  const shown: UseEvent[] = [];
  for (const { kind, id, event } of events) {
    const key = `${kind}:${id}:${event}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (event === 'shown') shown.push({ kind, id, event });
    rows.push(
      sql`(${who.workspaceId}::uuid, ${kind}, ${id}::uuid, ${who.principalId}::uuid, ${event}, ${requestId ?? null}::uuid)`,
    );
  }
  if (rows.length === 0) return null;
  const list = (values: string[]) => `{${values.join(',')}}`;
  // Only with a `shown` among them: the loop records others, and its role may not ask.
  const isNew =
    shown.length === 0
      ? sql``
      : sql`where v.event <> 'shown' or not exists (
          select 1 from usage_shown_today(${list(shown.map((one) => one.kind))}::text[],
                                          ${list(shown.map((one) => one.id))}::uuid[]) t
           where t.item_kind = v.item_kind and t.item_id = v.item_id)`;
  return sql`
    insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, request_id)
    select * from (values ${sql.join(rows, sql`, `)})
      as v (workspace_id, item_kind, item_id, principal_id, event, request_id) ${isNew}`;
}
