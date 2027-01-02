import { randomUUID } from 'node:crypto';
import {
  asPrincipal,
  type Caller,
  literal,
  type Tx,
  together,
  withPrincipal,
  withPrincipalReading,
} from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { keyPaused, requireScope } from '../agents/scopes.ts';
import { auditOf } from '../audit/record.ts';
import { encryptField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { newAddress, noAgent } from './address.ts';
import { hasEnded, looksEnded, tellAskers } from './ended.ts';
import { requireMessages } from './settings.ts';
import type { AgentRelation, SessionCard, SessionInput } from './types.ts';
import { intro } from './words.ts';

export { hasEnded, looksEnded };

export const TASK_COLUMN = 'agent_sessions.task_enc';

/** A session or a sub-agent, as the functions of this folder pass it around. */
export type SessionRow = {
  id: string;
  address: string;
  rootId: string;
  parentId: string | null;
  /** The top session of its chain of orchestrators, its own id for that one. It never changes. */
  jobId: string;
  personId: string;
  /**
   * It said so, or its session did, or neither was seen for 11 minutes (a line says so every 5). A client
   * with no hooks has only its calls and gets a day.
   */
  ended: boolean;
  /**
   * It, or the session it runs in, is private or has a key for one folder: it writes to its own person's
   * agents only.
   */
  ownOnly: boolean;
  /**
   * Whose access it reads with: its person, or a workspace agent itself (agent_session_reader). A principal
   * that left does not show: then the key that registered it.
   */
  readerId: string;
};

/**
 * Whether `to` is one of the own agents of `from`'s person, or a session of its key (agent_own in
 * 420-agent-messages.sql, the one place that says it). Also a team agent that the fixed address `from` names
 * (agent_address_hears there).
 */
export async function isOwnAgent(
  tx: Tx,
  from: Pick<SessionRow, 'id'>,
  to: Pick<SessionRow, 'id'>,
): Promise<boolean> {
  const [row] = await tx.execute<{ own: boolean }>(sql`
    select coalesce(agent_own(f.person_id, f.principal_id, t.person_id, agent_session_reader(t.id)), false)
           or agent_address_hears(f.id, t.principal_id) as own
      from agent_sessions f, agent_sessions t
     where f.id = ${literal(from.id)}::uuid and t.id = ${literal(to.id)}::uuid`);
  return row?.own ?? false;
}

/** The one session of the workspace that fits and that the caller may see. */
export async function sessionAt(tx: Tx, fits: SQL): Promise<SessionRow | undefined> {
  return (await sessionsAt(tx, [fits]))[0];
}

/** sessionAt for several at once, in one statement: the answers in the order asked. */
export async function sessionsAt(tx: Tx, fits: SQL[]): Promise<(SessionRow | undefined)[]> {
  const rows = await tx.execute<SessionRow & { asked: number }>(
    sql.join(fits.map(sessionThat), sql` union all `),
  );
  return fits.map((_, i) => rows.find(({ asked }) => asked === i));
}

const sessionThat = (fits: SQL, asked: number): SQL => sql`
    select ${sql.raw(String(asked))} as asked, s.id, s.address, s.root_id as "rootId", s.parent_id as "parentId",
           coalesce(s.job_id, s.root_id) as "jobId", s.person_id as "personId",
           ${hasEnded(sql`s`, sql`r`)} as ended,
           (s.private or s.limited or r.private or r.limited) as "ownOnly",
           coalesce(p.owner_principal_id, p.id, s.principal_id) as "readerId"
      from agent_sessions s join agent_sessions r on r.id = s.root_id
      left join principals p on p.id = s.principal_id
     where s.workspace_id = app_workspace_id() and ${fits}`;

/**
 * That session `s` is or was a fixed address's: the database names it `fixed:<id>` (agent_address_home), no
 * call registers such a name, and it stays when the address goes, so it holds after `fixed` is cleared.
 */
export const wasFixed = (s: SQL): SQL => sql`starts_with(${s}.client_session, 'fixed:')`;

/**
 * That session `s` gave its name back (agent_address_release): the address was removed or its agent counts as
 * another person. It has ended for good: nothing is handed to it, nothing is written from it, and no folder
 * key reads its log. isOwn and folderKeyHas ask here.
 */
export const released = (s: SQL): SQL => sql`(${wasFixed(s)} and not ${s}.fixed)`;

/**
 * THE ONE DOOR for a folder key: which sessions of its agent are its own. Those marked `limited` (the ones it
 * registered or called for last), and the fixed address's session while closed, which is while no key of the
 * agent opens everything (agent_address_keys). It writes as no other session and takes no mail of theirs. So
 * while a fixed address is open a folder key is not that address: isOwn, isOwnRoot, isFixed and the log ask
 * here. At a closed address the key is the address and hears what its owner's agents wrote (heard.ts). A
 * released session is nobody's.
 */
export const folderKeyHas = (s: SQL): SQL => sql`(${s}.limited and not ${released(s)})`;

const ofKey = (caller?: Caller): SQL =>
  caller && caller.pathPrefix !== null ? sql`and ${folderKeyHas(sql`s`)}` : sql``;

/**
 * What a folder key is told when it names, or would be, its agent's open fixed address, the same from every
 * route and tool. It tells nothing new: the address is in every agent list.
 */
export const notTheAddress = (address: string): DomainError =>
  new DomainError(
    'forbidden',
    `This key is limited to one folder, and ${address} is open to its whole agent: only a key that opens everything is ${address}. This key messages as a session of its own`,
  );

/**
 * The open fixed address of a folder key's agent (`address` if given), which the key is not. Nothing for any
 * other caller, with no statement.
 */
export async function openAddressOf(
  tx: Tx,
  caller: Caller,
  address?: string,
): Promise<string | undefined> {
  if (caller.pathPrefix === null) return undefined;
  const [open] = await tx.execute<{ address: string }>(sql`
    select s.address from agent_sessions s
     where s.workspace_id = app_workspace_id() and s.principal_id = ${literal(caller.principalId)}::uuid
       and s.person_id = message_person() and s.fixed and not ${folderKeyHas(sql`s`)}
       and s.state <> 'ended'
       ${address === undefined ? sql`` : sql`and s.address = ${literal(address)}`}`);
  return open?.address;
}

/** Why no session of that name is the caller's: "No such agent", or the refusal of notTheAddress. */
export async function notOwn(tx: Tx, caller: Caller, address: string): Promise<DomainError> {
  const open = await openAddressOf(tx, caller, address);
  return open === undefined ? noAgent() : notTheAddress(open);
}

/** That the caller itself registered session `s`, at this address. */
export const isOwn = (address: string, caller?: Caller): SQL =>
  sql`s.address = ${literal(address)} and s.person_id = message_person()
      and s.principal_id = ${caller ? sql`${literal(caller.principalId)}::uuid` : sql`app_principal_id()`}
      and not ${released(sql`s`)} ${ofKey(caller)}`;

/**
 * isOwn for reading mail: a sub-agent's comes with its session's. Without the caller, the reader checks
 * `s.limited` against the key itself (take.ts).
 */
export const isOwnRoot = (address: string, caller?: Caller): SQL =>
  sql`s.workspace_id = app_workspace_id() and s.id = s.root_id and ${isOwn(address)} ${ofKey(caller)}`;

/** The session the caller itself registered at an address, or "No such agent" (notOwn). */
export async function ownSession(tx: Tx, caller: Caller, address: string): Promise<SessionRow> {
  const own = await sessionAt(tx, isOwn(address, caller));
  if (!own) throw await notOwn(tx, caller, address);
  return own;
}

/** What the name of the session of a fixed address starts with: `fixed:<its id>`. */
const FIXED_SESSION = 'fixed:';

type Relative = Pick<SessionRow, 'id' | 'parentId' | 'personId'>;
/** Who `other` is to `me`, from the rows alone. */
export function relationOf(me: Relative, other: Relative): AgentRelation {
  if (other.id === me.id) return 'self';
  if (other.personId !== me.personId) return 'teammate';
  if (other.id === me.parentId) return 'orchestrator';
  if (other.parentId === me.id) return 'sub_agent';
  return me.parentId !== null && other.parentId === me.parentId ? 'sibling' : 'yours';
}

/**
 * PUT agent-sessions: registers a session or sub-agent or updates it; what is left out stays. A sub-agent is
 * private or limited whenever its session is, and follows it when a call does not say. Every answer has the
 * intro, as one can be lost. Only the first call records an event.
 */
export async function putSession(
  ctx: Ctx,
  caller: Caller,
  input: SessionInput,
): Promise<SessionCard> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  // A fixed address's session is named so and is nobody's to register, end, make private or put a sub-agent
  // under: its owner or an admin takes the name away. The same answer whether one exists, so it reveals none.
  if (input.session.startsWith(FIXED_SESSION)) {
    throw new DomainError('invalid_request', `A session name does not start with ${FIXED_SESSION}`);
  }
  const { workspaceId } = caller;
  const agent = input.agent ?? '';
  // By the caller's own key, so a sub-agent never lands in somebody else's session: the database
  // only checks that its session is of the workspace.
  const registered = async (tx: Tx, clientAgent: string) => {
    const [row] = await tx.execute<{
      id: string;
      address: string;
      private: boolean;
      limited: boolean;
      jobId: string;
      state: SessionInput['state'];
    }>(sql`
      select id, address, private, limited, coalesce(job_id, root_id) as "jobId", state
        from agent_sessions
       where workspace_id = ${workspaceId} and principal_id = ${caller.principalId}
         and person_id = message_person() and harness = ${input.harness}
         and client_session = ${input.session} and client_agent = ${clientAgent}
         for no key update`);
    return row;
  };
  // Postgres runs these in this order, so the row of a sub-agent's session is locked before its own.
  const read = (tx: Tx) =>
    together([
      agent === '' ? undefined : registered(tx, ''),
      // One the caller may not see, or of another person, is left out: the session works without.
      input.parent ? orchestratorAt(tx, input.parent) : undefined,
      registered(tx, agent),
    ]);
  return withPrincipalReading(ctx.db, caller, read, async (tx, [root, named, first], last) => {
    if (agent !== '' && !root) throw noAgent();
    const sealed = async (id: string) =>
      input.task
        ? sql`${literal(Buffer.from(await encryptField(tx, ctx, workspaceId, TASK_COLUMN, id, input.task)))}`
        : null;
    const ended = input.state === 'ended';
    // Read under the lock on its session's row, so a call that turns that one waits, or came first.
    const isPrivate = (was: boolean) =>
      root ? root.private || input.private === true : (input.private ?? was);
    const limited = caller.pathPrefix !== null || root?.limited === true;
    // A private or folder-key session takes its orchestrator only among its person's own agents, as it writes
    // to no other: under a team agent's session its work would show in that job. A team agent's own sub-agent
    // keeps its orchestrator. Any other is left out, as one the caller may not see.
    const above = (shut: boolean) =>
      named && (named.own || !(shut || limited)) ? named : undefined;

    // Another call can register the same session meanwhile, or a new address can be taken: the
    // insert then writes nothing, and the next round finds the row or tries another address.
    for (let clashes = 0; clashes < 10; clashes += 1) {
      const known = clashes === 0 ? first : await registered(tx, agent);
      if (known) {
        const shut = isPrivate(known.private);
        const parent = above(shut);
        const changes = [
          sql`
          update agent_sessions
             set state = ${input.state}, seen_at = now(), limited = ${yesNo(limited)},
                 ended_at = ${ended ? sql`coalesce(ended_at, now())` : sql`null`},
                 repo = coalesce(${input.repo ?? null}, repo),
                 branch = coalesce(${input.branch ?? null}, branch),
                 private = ${yesNo(shut)},
                 parent_id = coalesce(nullif(${parent?.id ?? null}::uuid, id), parent_id)
                 ${input.task === undefined ? sql`` : sql`, task_enc = ${await sealed(known.id)}`}
           where id = ${known.id}`,
        ];
        if (ended && !root) {
          changes.push(sql`
            update agent_sessions set state = 'ended', ended_at = now()
             where root_id = ${known.id} and state <> 'ended'`);
        }
        // Its sub-agents turn with it, those that ended too: they never call again.
        if (!root && ((shut && !known.private) || (limited && !known.limited))) {
          changes.push(sql`
            update agent_sessions set private = private or ${yesNo(shut)},
                                      limited = limited or ${yesNo(limited)}
             where root_id = ${known.id} and id <> ${known.id}`);
        }
        // A resumed session: a question of it that its person settled with no message meanwhile has no answer
        // anywhere, so it opens again (reopen_agent_questions), after its own row says it is back.
        if (known.state === 'ended' && !ended) {
          changes.push(sql`select reopen_agent_questions(${known.id}::uuid)`);
        }
        if (ended) {
          for (const change of changes.splice(0)) await tx.execute(change);
          await tellAskers(tx, ctx, caller, { id: known.id, isSession: !root });
        }
        return cardIn((await last([...changes, cardOf(known.id)])).at(-1));
      }

      const id = randomUUID();
      const address = root
        ? `${root.address}.${await nextNumber(tx, root.id)}`
        : newAddress(clashes < 3 ? 4 : 5);
      const rootId = root?.id ?? id;
      const parent = above(isPrivate(false));
      const parentId = parent?.id ?? root?.id ?? null;
      const jobId = parent?.jobId ?? root?.jobId ?? id;
      const made = await tx.execute(sql`
        insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                    parent_id, job_id, harness, client_session, client_agent, repo,
                                    branch, task_enc, private, limited, state, ended_at)
        values (${id}, ${workspaceId}, ${address}, ${caller.principalId}, message_person(),
                ${rootId}, ${parentId}, ${jobId}, ${input.harness}, ${input.session}, ${agent},
                ${input.repo ?? null}, ${input.branch ?? null}, ${await sealed(id)},
                ${yesNo(isPrivate(false))}, ${yesNo(limited)}, ${input.state},
                ${ended ? sql`now()` : sql`null`})
        on conflict do nothing returning id`);
      if (made.length === 0) continue;
      const [card] = await last([
        cardOf(id),
        auditOf(caller, {
          action: 'agent_session.start',
          resourceKind: 'agent_session',
          resourceId: id,
          detail: { rootId, parentId },
        }),
      ]);
      return cardIn(card);
    }
    // Registered when the agent still counted as somebody else's (message_person()).
    throw new DomainError('conflict', 'This session cannot be registered. Start a new one');
  });
}

/**
 * The session of the caller's person at this address, named as orchestrator. `own`: one of the person's own
 * agents as this key has them (agent_own).
 */
async function orchestratorAt(
  tx: Tx,
  address: string,
): Promise<{ id: string; jobId: string; own: boolean } | undefined> {
  const [row] = await tx.execute<{ id: string; jobId: string; own: boolean }>(sql`
    select s.id, coalesce(s.job_id, s.root_id) as "jobId",
           coalesce(agent_own(message_person(), app_principal_id(), s.person_id,
                              agent_session_reader(s.id)), false) as own
      from agent_sessions s
     where s.workspace_id = app_workspace_id() and s.address = ${address}
       and s.person_id = message_person()`);
  return row;
}

/** The number of a session's next sub-agent. Raised and read in one statement, so no two get one. */
async function nextNumber(tx: Tx, rootId: string): Promise<number> {
  const [row] = await tx.execute<{ number: number }>(sql`
    update agent_sessions set last_sub = last_sub + 1 where id = ${rootId}
    returning last_sub as number`);
  return row?.number as number;
}

/** A boolean as a word of the statement: for a parameter of that type the driver asks Postgres first. */
const yesNo = (is: boolean): SQL => (is ? sql`true` : sql`false`);

/**
 * What a session is told of itself. Its orchestrator only where it may write to it: a private or folder-key
 * session keeps parent_id, which the way up is walked by (readersOf in person.ts), even to a team agent's
 * session that would refuse it.
 */
const cardOf = (id: string): SQL => sql`
  select s.address,
         case when not (s.private or s.limited or r.private or r.limited)
                   or coalesce(agent_own(s.person_id, s.principal_id, p.person_id,
                                         agent_session_reader(p.id)), false)
              then p.address end as orchestrator
    from agent_sessions s join agent_sessions r on r.id = s.root_id
    left join agent_sessions p on p.id = s.parent_id
   where s.id = ${id}`;

function cardIn(rows: Record<string, unknown>[] = []): SessionCard {
  const { address, orchestrator } = rows[0] as { address: string; orchestrator: string | null };
  return { address, orchestrator, intro: intro({ address, orchestrator }) };
}

/**
 * A line of the session opened, so it is there; seenForLine keeps saying so. Answers the NOTIFY name. No
 * event.
 */
export async function seenSession(ctx: Ctx, caller: Caller, address: string): Promise<string> {
  requireScope(caller, 'read');
  await requireMessages(ctx, caller);
  const [own] = await asPrincipal<{ id: string; fixed: boolean }>(
    ctx.db,
    caller,
    sql`update agent_sessions s set seen_at = now() where ${isOwnRoot(address, caller)}
        returning s.id, s.fixed`,
  );
  if (!own) throw await withPrincipal(ctx.db, caller, (tx) => notOwn(tx, caller, address));
  // A paused key gets no line at a fixed address: it takes no mail there (handOut in take.ts).
  if (own.fixed && caller.keyPausedAt !== undefined) throw keyPaused(caller.keyPausedAt);
  return `${caller.workspaceId}:${own.id}`;
}
