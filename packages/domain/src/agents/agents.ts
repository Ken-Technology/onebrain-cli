import {
  agentAddresses,
  type Caller,
  principals,
  type Tx,
  withPrincipal,
  workspaceMembers,
} from '@onebrain/db';
import { and, asc, desc, eq, isNull, or, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { recordAudit } from '../audit/record.ts';
import { DomainError, fromDatabaseError, pgErrorCode } from '../errors.ts';
import { requirePage } from '../identity/invites.ts';
import { requireAdmin, requirePerson } from '../identity/roles.ts';
import { nameAddress } from '../messages/name-address.ts';
import { requireMessagesIn } from '../messages/settings.ts';
import {
  dropWebhook,
  putWebhook,
  showWebhook,
  type Webhook,
  type WebhookInput,
} from '../messages/webhook.ts';
import type { Agent, Ctx } from '../types.ts';
import { requireAgentRight } from './keys.ts';
import { requireScope } from './scopes.ts';

const notYours = () =>
  new DomainError('invalid_request', 'You can only create an agent you own, or a workspace agent');

/** Whether this is the agent the loop acts as (packages/db/sql/72-loop-agent.sql). */
async function isLoopAgent(tx: Tx, id: string): Promise<boolean> {
  const [loop] = await tx.execute<{ own: boolean | null }>(
    sql`select loop_agent_id() = ${id}::uuid as own`,
  );
  return loop?.own === true;
}

/** The errors create_agent raises on purpose, in our own words; anything else as the API maps it. */
function agentError(error: unknown): never {
  const code = pgErrorCode(error);
  if (code === '23505') {
    throw new DomainError('conflict', 'An agent with this name exists in this workspace');
  }
  if (code === '22023') {
    throw new DomainError('invalid_request', 'The owner must be a member of this workspace');
  }
  throw fromDatabaseError(error) ?? error;
}

/** A description as stored: trimmed, and null when blank or absent. */
function descriptionOf(text: string | null | undefined): string | null {
  const trimmed = text?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** The team agents an address also hears that count now (agent_address_hearing, sql/420-agent-messages.sql). */
const heardToo = (workspaceId: string) => sql<Agent['hears'] | null>`
  case when (select w.agent_messages from workspaces w where w.id = ${workspaceId})
       then agent_address_hearing(${principals.id}) end`;

/** What an agent shows of its fixed address. Both only where messages are on: off, nothing of them shows. */
const addressOf = (row: { address: string | null; hears: Agent['hears'] | null }) => ({
  ...(row.address ? { address: row.address } : {}),
  ...(row.hears ? { hears: row.hears } : {}),
});

/** The live agents by name, or the one with `id`. `deleted`: also the deleted team agents it holds for. */
async function agentRows(
  tx: Tx,
  workspaceId: string,
  { id, deleted }: { id?: string; deleted?: SQL } = {},
): Promise<Agent[]> {
  const owner = alias(principals, 'owner');
  const person = alias(principals, 'person');
  const rows = await tx
    .select({
      id: principals.id,
      name: principals.displayName,
      description: principals.description,
      ownerKind: principals.ownerKind,
      ownerId: owner.id,
      ownerEmail: owner.email,
      personId: person.id,
      personEmail: person.email,
      deletedAt: principals.deletedAt,
      address: sql<string | null>`case when (select w.agent_messages from workspaces w
                                              where w.id = ${workspaceId}) then ${agentAddresses.address} end`,
      hears: heardToo(workspaceId),
    })
    .from(principals)
    .leftJoin(owner, eq(owner.id, principals.ownerPrincipalId))
    .leftJoin(person, eq(person.id, principals.personPrincipalId))
    .leftJoin(
      agentAddresses,
      and(
        eq(agentAddresses.workspaceId, workspaceId),
        eq(agentAddresses.principalId, principals.id),
      ),
    )
    .where(
      and(
        eq(principals.kind, 'agent'),
        eq(principals.workspaceId, workspaceId),
        or(
          isNull(principals.deletedAt),
          deleted && and(eq(principals.ownerKind, 'workspace'), deleted),
        ),
        id === undefined ? undefined : eq(principals.id, id),
      ),
    )
    .orderBy(asc(principals.displayName), desc(principals.deletedAt)); // a null comes first
  return rows.map(
    (row): Agent => ({
      id: row.id,
      name: row.name,
      description: row.description,
      ownerKind: row.ownerKind === 'user' ? 'user' : 'workspace',
      owner: row.ownerId ? { id: row.ownerId, email: row.ownerEmail ?? '' } : null,
      ...(row.ownerKind === 'user'
        ? {}
        : { person: row.personId ? { id: row.personId, email: row.personEmail ?? '' } : null }),
      ...(row.deletedAt ? { deleted: true } : {}),
      ...addressOf(row),
    }),
  );
}

/**
 * GET agents, people only. An admin also gets, as numbers only, how many memories wait for their check or are
 * unsure with each team agent that has no person (agents_stuck), and the deleted team agents that have a person
 * or such memories: the admin says who sees what they left.
 */
export async function listAgents(ctx: Ctx, caller: Caller): Promise<{ data: Agent[] }> {
  requireScope(caller, 'read');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    // No row for anyone but an admin: the database decides who is one, here and below.
    const rows = await tx.execute<{ agent_id: string; stuck: number }>(
      sql`select agent_id, stuck from agents_stuck()`,
    );
    const stuck = new Map(rows.map((row) => [row.agent_id, row.stuck]));
    const agents = await agentRows(tx, caller.workspaceId, {
      deleted: sql`(select access_rules_admin())
        and (${principals.personPrincipalId} is not null
             or ${principals.id} = any (${`{${[...stuck.keys()].join(',')}}`}::uuid[]))`,
    });
    const data = agents.map((agent) => {
      const count = stuck.get(agent.id);
      return count === undefined ? agent : { ...agent, stuck: count };
    });
    await recordAudit(tx, caller, {
      action: 'agent.list',
      resourceKind: 'agent',
      detail: { count: data.length },
    });
    return { data };
  });
}

/**
 * POST agents. A member may create agents they own; without an owner the agent is the workspace's, which only
 * an admin creates. Nobody creates one for someone else: its keys would act as that person.
 */
export async function createAgent(
  ctx: Ctx,
  caller: Caller,
  input: { name: string; owner?: string; description?: string },
): Promise<Agent> {
  requirePerson(caller);
  requireScope(caller, 'write');
  if (input.owner === undefined) {
    requireAdmin(caller);
  } else if (input.owner.toLowerCase() !== caller.email?.toLowerCase()) {
    throw notYours();
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    let owner: { id: string; email: string } | null = null;
    if (input.owner !== undefined) {
      const email = input.owner.toLowerCase();
      const rows = await tx
        .select({ id: principals.id })
        .from(principals)
        .innerJoin(workspaceMembers, eq(workspaceMembers.principalId, principals.id))
        .where(
          and(
            eq(principals.email, email),
            eq(principals.kind, 'user'),
            isNull(principals.deletedAt),
            eq(workspaceMembers.workspaceId, caller.workspaceId),
          ),
        );
      if (!rows[0]) {
        throw new DomainError('invalid_request', 'The owner must be a member of this workspace');
      }
      if (rows[0].id !== caller.principalId) throw notYours();
      owner = { id: rows[0].id, email };
    }
    const created = await tx
      .execute<{ id: string }>(sql`select create_agent(${input.name}, ${owner?.id ?? null}) as id`)
      .catch(agentError);
    const id = (created[0] as { id: string }).id;
    const description = descriptionOf(input.description);
    if (description !== null) {
      // A definer function (sql/101-agent-description.sql): the app roles may only read principals.
      await tx
        .execute(sql`select set_agent_description(${id}::uuid, ${description}::text)`)
        .catch(agentError);
    }
    const ownerKind = owner ? 'user' : 'workspace';
    await recordAudit(tx, caller, {
      action: 'agent.create',
      resourceKind: 'agent',
      resourceId: id,
      detail: { ownerKind },
    });
    return { id, name: input.name, description, ownerKind, owner };
  });
}

/**
 * DELETE agents/{id}: marks it deleted, revokes its keys and removes its grants and group memberships;
 * ownership and history stay. An owned agent's owner or an admin; a workspace agent's admins. Never the
 * loop's agent: 403.
 */
export async function deleteAgent(ctx: Ctx, caller: Caller, input: { id: string }): Promise<void> {
  requirePerson(caller);
  requireScope(caller, 'write');
  await withPrincipal(ctx.db, caller, async (tx) => {
    await requireAgentRight(tx, caller, input.id, 'revoke');
    // The guards on proposals ask whether one-brain proposed them. delete_agent refuses too; this is the message.
    if (await isLoopAgent(tx, input.id)) {
      throw new DomainError('forbidden', 'Switch the loop off instead');
    }
    const rows = await tx.execute<{ ok: boolean }>(sql`select delete_agent(${input.id}) as ok`);
    if (!rows[0]?.ok) throw new DomainError('not_found', 'No such agent');
    await recordAudit(tx, caller, {
      action: 'agent.delete',
      resourceKind: 'agent',
      resourceId: input.id,
    });
  });
}

/**
 * PATCH agents/{id}: the description, trimmed; null or blank clears it. Whoever may revoke its keys. The audit
 * row says whether one is set, never the text.
 */
export async function updateAgent(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; description: string | null },
): Promise<Agent> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const description = descriptionOf(input.description);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireAgentRight(tx, caller, input.id, 'revoke');
    const [set] = await tx
      .execute<{ ok: boolean }>(
        sql`select set_agent_description(${input.id}::uuid, ${description}::text) as ok`,
      )
      .catch(agentError);
    const [agent] = set?.ok ? await agentRows(tx, caller.workspaceId, { id: input.id }) : [];
    if (!agent) throw new DomainError('not_found', 'No such agent');
    await recordAudit(tx, caller, {
      action: 'agent.update',
      resourceKind: 'agent',
      resourceId: input.id,
      detail: { description: description !== null },
    });
    return agent;
  });
}

/**
 * Gives a workspace agent the person who answers for it, or null. They see what waits for its check or was
 * left unsure and its captured sessions, and decide who sees a memory from it (overruleMemory). They do not
 * own it: its keys never act as them. The loop's agent has none, as it saves from everyone's sessions; a
 * deleted agent may have one. Admins, on the page only. A person outside the workspace answers as a missing
 * one. Who leaves stops being any agent's person (390-agent-person.sql); what they decided stays.
 */
export async function setAgentPerson(
  ctx: Ctx,
  caller: Caller,
  input: { agentId: string; personId: string | null },
): Promise<Agent> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  requirePage(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const deleted = sql`true`;
    const agents = await agentRows(tx, caller.workspaceId, { deleted });
    const before = agents.find((agent) => agent.id === input.agentId);
    if (!before) throw new DomainError('not_found', 'No such agent');
    if (before.ownerKind === 'user') {
      throw new DomainError('invalid_request', 'This agent has an owner, who sees what it saves');
    }
    if (await isLoopAgent(tx, before.id)) {
      throw new DomainError(
        'invalid_request',
        'This agent is One Brain itself, which has no person',
      );
    }
    await tx
      .execute(sql`select set_agent_person(${before.id}::uuid, ${input.personId}::uuid)`)
      .catch((error) => {
        // 22P02: what was sent is no id at all.
        if (['22023', '22P02'].includes(pgErrorCode(error) ?? '')) {
          throw new DomainError('invalid_request', 'Pick a person who is on this team');
        }
        throw fromDatabaseError(error) ?? error;
      });
    const [agent] = await agentRows(tx, caller.workspaceId, { id: before.id, deleted });
    if (!agent) throw new DomainError('not_found', 'No such agent');
    await recordAudit(tx, caller, {
      action: 'agent.person',
      resourceKind: 'agent',
      resourceId: agent.id,
      detail: { personId: input.personId },
    });
    return agent;
  });
}

/**
 * PUT and DELETE agents/{id}/address: sets the agent's fixed address for messages, or null for none
 * (434-agent-addresses.sql). `find` lists it from then on, also between calls, and a message waits until the
 * agent takes it. Whoever may revoke its keys. A name another agent or a member has is 409, whoever asks. Not
 * found while messages are off.
 */
export async function setAgentAddress(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; address: string | null },
): Promise<Agent> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const { address } = input;
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await requireAgentRight(tx, caller, input.id, 'revoke');
    // The agent as it is afterwards is read before the event, which is the last statement.
    return nameAddress(tx, caller, { kind: 'agent', id: input.id }, address, async () => {
      const [agent] = await agentRows(tx, caller.workspaceId, { id: input.id });
      if (!agent) throw new DomainError('not_found', 'No such agent');
      return agent;
    });
  });
}

/**
 * PUT agents/{id}/address/hears: the team agents that this fixed address also hears; the list replaces the one
 * before. With a key for one folder an address is its owner's agents' alone; each agent named here sees it,
 * writes to it and hears its answers. As that widens who reaches the key, only the person the address answers
 * for names one, an admin for a team agent's (set_agent_address_hears decides). 409 without a fixed address;
 * not found while messages are off.
 */
export async function setAgentAddressHears(
  ctx: Ctx,
  caller: Caller,
  input: { id: string; agents: string[] },
): Promise<Agent> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    await requireMessagesIn(tx, caller);
    await requireAgentRight(tx, caller, input.id, 'revoke'); // not_found for no such agent
    const [before] = await agentRows(tx, caller.workspaceId, { id: input.id });
    if (!before?.address) {
      throw new DomainError('conflict', 'This agent has no fixed address: give it one first');
    }
    const ids = sql`array[${sql.join(
      input.agents.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}]::uuid[]`;
    await tx
      .execute(
        sql`select set_agent_address_hears(${input.id}::uuid, ${input.agents.length ? ids : sql`'{}'::uuid[]`})`,
      )
      .catch((error: unknown) => {
        const code = pgErrorCode(error);
        if (code === '42501') {
          throw new DomainError(
            'forbidden',
            'Only the person this address answers for names who else it hears',
          );
        }
        if (code === '22023') {
          throw new DomainError(
            'invalid_request',
            'Only another team agent of this workspace, which counts as you or as nobody, can be named',
          );
        }
        throw fromDatabaseError(error) ?? error;
      });
    const [agent] = await agentRows(tx, caller.workspaceId, { id: input.id });
    if (!agent) throw new DomainError('not_found', 'No such agent');
    await recordAudit(tx, caller, {
      action: 'agent.address',
      resourceKind: 'agent',
      resourceId: input.id,
      detail: { address: before.address, hears: input.agents },
    });
    return agent;
  });
}

/** Whoever may give the address gets to its webhook; what they may do there is agent_webhook_right's word. */
const mayName = (caller: Caller, id: string) => async (tx: Tx) => {
  await requireAgentRight(tx, caller, id, 'revoke'); // not_found for no such agent
};

/**
 * PUT agents/{id}/webhook: the wake webhook of the fixed address, called with the key as bearer when a message
 * needs the agent: a question, an answer to its own, or anything from the agent that started it, never a note
 * (messages/wake.ts). Only the person the agent answers for sets it: its owner, the picked person of a team
 * agent where they may name its address, and the admins of a team agent nobody was picked for. Another admin
 * only switches it off (on false alone). Never a key, the agent's own neither. A new address comes with its
 * key and is public https on port 443. Nothing answers the key. 409 without a fixed address; not found while
 * messages are off.
 */
export async function setAgentWebhook(
  ctx: Ctx,
  caller: Caller,
  input: WebhookInput & { id: string },
): Promise<Webhook> {
  requireScope(caller, 'write');
  requirePerson(caller);
  const { id, ...webhook } = input;
  return putWebhook(ctx, caller, { kind: 'agent', id }, webhook, mayName(caller, id));
}

/**
 * GET agents/{id}/webhook, with its last calls. Only who may set it is shown where it calls, as that can
 * hold a secret; another admin reads the rest. Never the key. Not found for an agent that has none.
 */
export async function getAgentWebhook(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<Webhook> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return showWebhook(ctx, caller, { kind: 'agent', id: input.id }, mayName(caller, input.id));
}

/**
 * DELETE agents/{id}/webhook, with its key. Waiting questions are no longer called for, and their askers are
 * told. Who may set it, or a workspace admin.
 */
export async function removeAgentWebhook(
  ctx: Ctx,
  caller: Caller,
  input: { id: string },
): Promise<void> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return dropWebhook(ctx, caller, { kind: 'agent', id: input.id }, mayName(caller, input.id));
}
