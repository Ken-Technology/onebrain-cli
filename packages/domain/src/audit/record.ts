import { log } from '@onebrain/core';
import { type Caller, type Db, literal, type Tx, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { pgErrorCode } from '../errors.ts';

type AuditEvent = {
  action: string;
  resourceKind: string;
  resourceId?: string | null;
  outcome?: 'ok' | 'denied';
  detail?: Record<string, unknown>;
};

/**
 * Records one audit event. Call it as the last statement of the transaction. `detail` holds ids,
 * kinds and counts only, never content. The database trigger sets seq, prev_hash and hash. What a
 * person does in a session that came through their machine says so: machineId.
 */
export async function recordAudit(tx: Tx, caller: Caller, event: AuditEvent): Promise<void> {
  await tx.execute(auditOf(caller, event));
}

/**
 * An event's id: a uuid of version 7, which Postgres 17 cannot make. A random one puts each event on a page
 * of the primary key of its own, read from disk with the workspace's log locked (most of 10 ms on a big
 * server); these lie next to each other. Made by Postgres so the same statement can run again.
 */
const EVENT_ID =
  sql.raw(`(lpad(to_hex((extract(epoch from clock_timestamp()) * 1000)::bigint), 12, '0')
             || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14))::uuid`);

/**
 * recordAudit as a statement, for a transaction that sends its last ones at once. Written out: every request
 * records one, and Drizzle's insert takes about ten times as long to build.
 */
export function auditOf(caller: Caller, event: AuditEvent): SQL {
  const text = (value: string | null | undefined) => (value == null ? null : literal(value));
  const detail = { ...event.detail, ...(caller.machineId ? { machineId: caller.machineId } : {}) };
  return sql`
    insert into "audit_events" (id, workspace_id, actor_principal_id, on_behalf_of, action, resource_kind,
                                resource_id, request_id, outcome, detail, via)
    values (${EVENT_ID}, ${literal(caller.workspaceId)}, ${literal(caller.principalId)},
            ${text(caller.ownerPrincipalId)}, ${literal(event.action)}, ${literal(event.resourceKind)},
            ${text(event.resourceId)}, ${literal(caller.requestId)}, ${literal(event.outcome ?? 'ok')},
            ${literal(JSON.stringify(detail))}, ${literal(caller.via)})`;
}

/**
 * Records a refused call (403) as access.denied, in its own transaction: the refused call's
 * transaction rolled back with every event it recorded. `route` is the route pattern or the MCP
 * tool's name, never the path as typed. A failure to record is logged, never thrown.
 */
export async function recordDenied(
  db: Db,
  caller: Caller,
  detail: { method: string; route: string; code: string },
): Promise<void> {
  try {
    await withPrincipal(db, caller, (tx) =>
      recordAudit(tx, caller, {
        action: 'access.denied',
        resourceKind: 'route',
        outcome: 'denied',
        detail,
      }),
    );
  } catch (error) {
    log.warn('Could not record a refused call', {
      requestId: caller.requestId,
      name: (error as Error).name,
      code: pgErrorCode(error),
    });
  }
}
