import { type Caller, literal, POOL_SKIPS, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError, fromDatabaseError, pgErrorCode } from '../errors.ts';
import { requirePerson } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';
import { FIXED_ADDRESS_RULE, isFixedAddress } from './address.ts';
import { notTheAddress, openAddressOf } from './sessions.ts';
import { requireMessagesIn } from './settings.ts';

/**
 * A pool: one fixed address, such as `help-bot`, with several behind it. How pools work is in
 * packages/db/sql/438-agent-pools.sql and pool-move.ts has the worker's side. Here: a send's pick
 * (poolMember), listing, adding, pausing and removing members, and an agent saying it is busy.
 */

/** Why a member takes no task of its pool now. */
export type PoolSkip = (typeof POOL_SKIPS)[number];
export { POOL_SKIPS };

export type PoolMember = {
  /** The agent, or the person, whose fixed address it is: what the routes name a member by. */
  principalId: string;
  kind: 'agent' | 'member';
  name: string | null;
  /** Its own fixed address. A message to it goes to it alone. */
  address: string;
  /** Whether the pool gives it a task now. */
  takes: boolean;
  /** Only when it takes none. */
  why?: PoolSkip;
  /** Its owner paused it in this pool. */
  pausedAt?: string;
  /** It said that it is busy until then. */
  busyUntil?: string;
  /** The first failed call of its webhook since the last one that was taken. */
  failingSince?: string;
  /** Questions that have their turn now, and those that wait in line: at its own address too. */
  open: number;
  waiting: number;
  /** Tasks whose turn began in the last 24 hours, and the seconds those that ended ran. */
  tasks24h: number;
  seconds24h: number;
  addedAt: string;
};

export type Pool = {
  /** The address of the pool. */
  address: string;
  /** Whose agents its members are. Null for a pool of agents of the workspace. */
  ownerId: string | null;
  createdAt: string;
  /** Questions that wait because no member can take them now. */
  parked: number;
  members: PoolMember[];
};

const noPool = () => new DomainError('not_found', 'No such pool');
const iso = (at: string | Date): string => new Date(at).toISOString();

/**
 * For a send: the member of pool `address` handed a message from session `fromId`, as agent_pool_pick
 * decides. Nothing for a name that is no pool or whose members this session cannot write to. A `task` is
 * spread by load; a note follows the sender's open question.
 */
export async function poolMember(
  tx: Tx,
  fromId: string,
  address: string,
  task: boolean,
): Promise<{ poolId: string; sessionId: string } | undefined> {
  const [picked] = await tx.execute<{ poolId: string; sessionId: string }>(sql`
    select p.id as "poolId", k.session_id as "sessionId"
      from agent_pools p
      join agent_addresses a on a.id = p.id
      cross join lateral agent_pool_pick(p.id, ${literal(fromId)}::uuid, ${task}, false, '{}') k
     where p.workspace_id = app_workspace_id() and a.address = ${literal(address)}`);
  return picked;
}

type Row = {
  pool: string;
  ownerId: string | null;
  createdAt: string | Date;
  parked: number;
  principalId: string;
  kind: string;
  name: string | null;
  address: string;
  pausedAt: string | Date | null;
  busyUntil: string | Date | null;
  failingSince: string | Date | null;
  skip: PoolSkip | null;
  open: number;
  waiting: number;
  tasks: number;
  seconds: number;
  addedAt: string | Date;
};

/** The pools the caller may change, or the one of this name: agent_pool_rows decides which. */
async function readPools(tx: Tx, address: string | null): Promise<Pool[]> {
  const rows = await tx.execute<Row>(sql`
    select r.pool, r.owner_id as "ownerId", r.created_at as "createdAt", r.parked,
           r.principal_id as "principalId", p.kind, p.display_name as name, r.address,
           r.paused_at as "pausedAt", r.busy_until as "busyUntil",
           r.failing_since as "failingSince", r.skip, r.open, r.waiting, r.tasks, r.seconds,
           r.added_at as "addedAt"
      from agent_pool_rows(${address}::text) r
      left join principals p on p.id = r.principal_id`);
  const pools = new Map<string, Pool>();
  for (const row of rows) {
    const pool = pools.get(row.pool) ?? {
      address: row.pool,
      ownerId: row.ownerId,
      createdAt: iso(row.createdAt),
      parked: row.parked,
      members: [],
    };
    pools.set(row.pool, pool);
    pool.members.push({
      principalId: row.principalId,
      kind: row.kind === 'agent' ? 'agent' : 'member',
      name: row.name,
      address: row.address,
      takes: row.skip === null,
      ...(row.skip ? { why: row.skip } : {}),
      ...(row.pausedAt ? { pausedAt: iso(row.pausedAt) } : {}),
      ...(row.busyUntil ? { busyUntil: iso(row.busyUntil) } : {}),
      ...(row.failingSince ? { failingSince: iso(row.failingSince) } : {}),
      open: row.open,
      waiting: row.waiting,
      tasks24h: row.tasks,
      seconds24h: row.seconds,
      addedAt: iso(row.addedAt),
    });
  }
  return [...pools.values()];
}

/**
 * GET agent-pools: pools the caller may change, with members, open and waiting tasks and 24h use. Only for
 * the person whose agents the members are or a workspace admin, never a key. Not found while messages are
 * off.
 */
export async function listPools(ctx: Ctx, caller: Caller): Promise<{ data: Pool[] }> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    const data = await readPools(tx, null);
    await recordAudit(tx, caller, {
      action: 'agent.pool.read',
      resourceKind: 'agent_pool',
      detail: { pools: data.length },
    });
    return { data };
  });
}

/** GET agent-pools/{pool}: one pool, for who may change it. Not found for anybody else. */
export async function getPool(ctx: Ctx, caller: Caller, input: { pool: string }): Promise<Pool> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    const [pool] = await readPools(tx, input.pool);
    if (!pool) throw noPool();
    await recordAudit(tx, caller, {
      action: 'agent.pool.read',
      resourceKind: 'agent_pool',
      detail: { pool: pool.address },
    });
    return pool;
  });
}

/**
 * PUT agent-pools/{pool}/members/{principal}: adds a fixed address to a pool (creating it with its first
 * member), or pauses or resumes one. set_agent_pool_member decides: the agent's owner or a workspace admin,
 * never a key. Members are all one person's agents or all workspace agents: 409 otherwise, for no fixed
 * address, for a taken name and for a pool the caller may not change. Not found while messages are off.
 */
export async function setPoolMember(
  ctx: Ctx,
  caller: Caller,
  input: { pool: string; principalId: string; paused?: boolean | undefined },
): Promise<Pool> {
  requireScope(caller, 'write');
  requirePerson(caller);
  if (!isFixedAddress(input.pool)) {
    throw new DomainError('invalid_request', `A pool's address is ${FIXED_ADDRESS_RULE}`);
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await tx
      .execute(
        sql`select set_agent_pool_member(${input.pool}::text, ${input.principalId}::uuid,
                                         ${input.paused ?? null}::boolean)`,
      )
      .catch((error: unknown) => {
        const code = pgErrorCode(error);
        if (code === '23503') {
          throw new DomainError(
            'conflict',
            'Give it a fixed address first: a pool holds addresses',
          );
        }
        if (code === '23505') {
          throw new DomainError('conflict', 'Another one in this workspace has this address');
        }
        if (code === '22023') {
          throw new DomainError(
            'conflict',
            "The members of a pool are one person's own agents, or all agents of the workspace",
          );
        }
        if (code === '42939') {
          throw new DomainError(
            'forbidden',
            "This address was another owner's before: a workspace admin gives it to a new owner",
          );
        }
        throw fromDatabaseError(error) ?? error;
      });
    const [pool] = await readPools(tx, input.pool);
    if (!pool) throw noPool();
    const member = pool.members.find(({ principalId }) => principalId === input.principalId);
    await recordAudit(tx, caller, {
      action: 'agent.pool',
      resourceKind: 'agent_pool',
      resourceId: input.principalId,
      detail: {
        pool: pool.address,
        member: member?.address ?? null,
        paused: member?.pausedAt !== undefined,
        members: pool.members.length,
      },
    });
    return pool;
  });
}

/**
 * DELETE agent-pools/{pool}/members/{principal}: what was given and not yet taken goes to the others. The
 * last member takes the pool with it, freeing the name. 403 for anybody else, also for a name that is no
 * pool; not found for a non-member.
 */
export async function removePoolMember(
  ctx: Ctx,
  caller: Caller,
  input: { pool: string; principalId: string },
): Promise<{ removed: 'member' | 'pool' }> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    const [gone] = await tx
      .execute<{ removed: 'member' | 'pool' | null }>(
        sql`select remove_agent_pool_member(${input.pool}::text, ${input.principalId}::uuid)
                   as removed`,
      )
      .catch((error: unknown) => {
        throw fromDatabaseError(error) ?? error;
      });
    if (!gone?.removed) throw new DomainError('not_found', 'It is no member of that pool');
    await recordAudit(tx, caller, {
      action: 'agent.pool',
      resourceKind: 'agent_pool',
      resourceId: input.principalId,
      detail: { pool: input.pool, removed: gone.removed },
    });
    return { removed: gone.removed };
  });
}

/** The time `busy_until` names, for a caller that may say it: 403 for a board. */
function busyTime(caller: Caller, until: string): Date {
  if (caller.board) {
    throw new DomainError('forbidden', 'A board changes no pool: leave busy_until out');
  }
  const at = new Date(until);
  if (Number.isNaN(at.getTime())) {
    throw new DomainError('invalid_request', 'busy_until is a time, as 2027-01-05T14:30:00Z');
  }
  return at;
}

/** A key for one folder is not its agent's fixed address while that is open, and says nothing for it. */
async function busyAddress(tx: Tx, caller: Caller): Promise<void> {
  await requireMessagesIn(tx, caller);
  const open = await openAddressOf(tx, caller);
  if (open !== undefined) throw notTheAddress(open);
}

/**
 * What sayBusy refuses, asked before the answer `busy_until` goes with is sent, or its refusal would read as
 * the answer not going.
 */
export async function mayBeBusy(ctx: Ctx, caller: Caller, until: string): Promise<void> {
  requireScope(caller, 'read');
  busyTime(caller, until);
  await withPrincipal(ctx.db, caller, (tx) => busyAddress(tx, caller));
}

/**
 * A fixed-address agent says it takes no pool task before `until` (the tool `message`'s `busy_until`).
 * agent_pool_busy caps it at 24 hours ahead; a past time ends it. What was given and not taken goes
 * elsewhere. Answers the time now holding, null for none or a caller in no pool. A folder key is not its
 * agent's open fixed address, and a board not its person's: both are refused.
 */
export async function sayBusy(
  ctx: Ctx,
  caller: Caller,
  until: string,
): Promise<{ busyUntil: string | null }> {
  requireScope(caller, 'read');
  const at = busyTime(caller, until);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await busyAddress(tx, caller);
    const [row] = await tx.execute<{ until: string | Date | null }>(
      sql`select agent_pool_busy(${at.toISOString()}::timestamptz) as until`,
    );
    const busyUntil = row?.until ? iso(row.until) : null;
    await recordAudit(tx, caller, {
      action: 'agent.pool.busy',
      resourceKind: 'agent_pool',
      detail: { busyUntil },
    });
    return { busyUntil };
  });
}
