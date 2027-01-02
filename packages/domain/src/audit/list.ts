import { auditEvents, type Caller, principals, type Tx, withPrincipal } from '@onebrain/db';
import { and, desc, eq, gte, lt, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { requireScope } from '../agents/scopes.ts';
import { DomainError } from '../errors.ts';
import { requireAdmin } from '../identity/roles.ts';
import { isUuid } from '../ids.ts';
import type { AuditEvent, Ctx } from '../types.ts';
import { recordAudit } from './record.ts';

/**
 * The most events a filtered page reads behind the cursor: audit_events has no index for these filters,
 * so one that matches little stops here and says where with nextCursor.
 */
export const AUDIT_SCAN_ROWS = 100_000;

/**
 * A person's reads of the log record one audit.read per 10 minutes, or the log fills with its own reads: the
 * page reads every loaded page again on each refocus. The look back reads READ_SCAN_ROWS events at most. A
 * GET audit/verify does not count: it showed no events.
 */
const READ_FOLD_SECONDS = 10 * 60;
const READ_SCAN_ROWS = 10_000;

/** The filters of GET audit. All combine with and; an absent or empty value is no filter. */
export type AuditFilters = {
  action?: string;
  actor?: string; // actor_principal_id: who acted, a person or an agent
  resourceKind?: string;
  resourceId?: string;
  outcome?: string; // ok or denied
  since?: string; // ISO 8601, inclusive
  until?: string; // ISO 8601, exclusive
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/**
 * Workspace admins only; newest first. With a filter a page reads at most `scanRows` events, and nextCursor
 * points below what it read even when the page is short.
 */
export async function listAudit(
  ctx: Ctx,
  caller: Caller,
  input: AuditFilters & { limit?: number; cursor?: string },
  scanRows: number = AUDIT_SCAN_ROWS,
): Promise<{ data: AuditEvent[]; nextCursor: string | null }> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  const limit = Math.min(input.limit ?? 50, 200);
  const before = parseCursor(input.cursor);
  const filters = parseFilters(input);
  const actor = alias(principals, 'actor');
  const behalf = alias(principals, 'behalf');
  const machine = alias(principals, 'machine');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const where: SQL[] = [eq(auditEvents.workspaceId, caller.workspaceId), ...filters];
    // seq is gapless per workspace (03-audit.sql), so [floor, top) is scanRows events or fewer.
    let floor: number | null = null;
    if (filters.length > 0) {
      const top = before ?? (await newestSeq(tx, caller.workspaceId)) + 1;
      floor = Math.max(1, top - scanRows);
      where.push(gte(auditEvents.seq, floor));
    }
    if (before !== null) {
      where.push(lt(auditEvents.seq, before));
    }
    const rows = await tx
      .select({
        event: auditEvents,
        actorName: actor.displayName,
        behalfName: behalf.displayName,
        machine: { id: machine.id, displayName: machine.displayName },
      })
      .from(auditEvents)
      .leftJoin(actor, eq(actor.id, auditEvents.actorPrincipalId))
      .leftJoin(behalf, eq(behalf.id, auditEvents.onBehalfOf))
      .leftJoin(machine, sql`${machine.id} = (${auditEvents.detail}->>'machineId')::uuid`)
      .where(and(...where))
      .orderBy(desc(auditEvents.seq))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    let nextCursor: string | null = null;
    if (rows.length > limit && last) {
      nextCursor = String(last.event.seq);
    } else if (floor !== null && floor > 1) {
      nextCursor = String(floor); // older events were not read: ask again from there
    }
    if (!(await readLately(tx, caller))) {
      await recordAudit(tx, caller, {
        action: 'audit.read',
        resourceKind: 'audit',
        detail: { count: page.length },
      });
    }
    return {
      data: page.map(({ event, actorName, behalfName, machine }) => ({
        seq: Number(event.seq),
        occurredAt: event.occurredAt.toISOString(),
        actor: { id: event.actorPrincipalId, displayName: actorName ?? 'unknown' },
        onBehalfOf: event.onBehalfOf
          ? { id: event.onBehalfOf, displayName: behalfName ?? 'unknown' }
          : null,
        ...(machine ? { machine } : {}),
        action: event.action,
        resourceKind: event.resourceKind,
        resourceId: event.resourceId ?? null,
        requestId: event.requestId,
        outcome: event.outcome as 'ok' | 'denied',
        detail: (event.detail ?? {}) as Record<string, unknown>,
      })),
      nextCursor,
    };
  });
}

/**
 * Whether the caller has an audit.read of this function (detail.count) among the newest READ_SCAN_ROWS
 * events, recorded in the last READ_FOLD_SECONDS. The floor is a number, not a subquery: under row-level
 * security Postgres keeps a subquery's condition out of the index scan and reads the whole workspace.
 */
async function readLately(tx: Tx, caller: Caller): Promise<boolean> {
  const floor = (await newestSeq(tx, caller.workspaceId)) - READ_SCAN_ROWS;
  const [row] = await tx.execute<{ found: boolean }>(sql`
    select exists (
      select 1 from audit_events
       where workspace_id = ${caller.workspaceId}
         and seq > ${floor}::bigint
         and action = 'audit.read'
         and actor_principal_id = ${caller.principalId}
         and detail->'count' is not null
         and occurred_at > now() - make_interval(secs => ${READ_FOLD_SECONDS})
    ) as found`);
  return row?.found === true;
}

/** The newest seq of the workspace, 0 for an empty log: one step down the (workspace_id, seq) index. */
async function newestSeq(tx: Tx, workspaceId: string): Promise<number> {
  const [row] = await tx
    .select({ seq: sql<string | number | null>`max(${auditEvents.seq})` })
    .from(auditEvents)
    .where(eq(auditEvents.workspaceId, workspaceId));
  return Number(row?.seq ?? 0);
}

/** The filters as conditions, or a 400 for a value that cannot match as asked. */
function parseFilters(input: AuditFilters): SQL[] {
  const where: SQL[] = [];
  if (input.action) where.push(eq(auditEvents.action, input.action));
  if (input.actor) where.push(eq(auditEvents.actorPrincipalId, idOf(input.actor, 'actor')));
  if (input.resourceKind) where.push(eq(auditEvents.resourceKind, input.resourceKind));
  if (input.resourceId) {
    where.push(eq(auditEvents.resourceId, idOf(input.resourceId, 'resourceId')));
  }
  if (input.outcome) {
    if (input.outcome !== 'ok' && input.outcome !== 'denied') {
      throw new DomainError('invalid_request', 'outcome is ok or denied');
    }
    where.push(eq(auditEvents.outcome, input.outcome));
  }
  const since = timeOf(input.since, 'since');
  const until = timeOf(input.until, 'until');
  if (since && until && since.getTime() >= until.getTime()) {
    throw new DomainError('invalid_request', 'since is before until');
  }
  if (since) where.push(gte(auditEvents.occurredAt, since));
  if (until) where.push(lt(auditEvents.occurredAt, until));
  return where;
}

function idOf(value: string, name: string): string {
  if (!isUuid(value)) throw new DomainError('invalid_request', `${name} is not an id`);
  return value.toLowerCase();
}

/** An ISO 8601 date or time from year 1 on (Postgres has no year 0), or a 400. */
function timeOf(value: string | undefined, name: string): Date | null {
  if (value === undefined || value === '') return null;
  const at = ISO_DATE.test(value) ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime()) || at.getUTCFullYear() < 1) {
    throw new DomainError('invalid_request', `${name} is not a time`);
  }
  return at;
}

function parseCursor(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === '') {
    return null;
  }
  if (!/^\d+$/.test(cursor)) {
    throw new DomainError('invalid_request', 'cursor is not valid');
  }
  return Number(cursor);
}
