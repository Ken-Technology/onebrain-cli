// Built-in sign-in (DEV-32631): a person needs no account anywhere. A connect link gives a machine
// a key that acts for the person it is for; a page link opens the admin page in a browser, and a
// decide link, which `onebrain page` asks for, the page To decide alone. What a link is, how long it
// lives and what ends it: packages/db/sql/380-invites.sql. The links work only on a server with no
// issuer (builtInSignIn); a person signed in at an issuer gets the same device key through deviceFor.
import { builtInSignIn, type Env, pagesUrl } from '@onebrain/core';
import { type Caller, principals, type Tx, withPrincipal } from '@onebrain/db';
import { eq, sql } from 'drizzle-orm';
import { issueKey } from '../agents/keys.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { Ctx } from '../types.ts';
import { mapPgError } from './pg-errors.ts';
import { requireAdmin, requirePerson } from './roles.ts';
import { callerOfPerson } from './sign-in.ts';
import { hashWebSecret, newWebSecret } from './web-credential.ts';
import type { WebSessionStart } from './web-session.ts';

export type InviteKind = 'connect' | 'page' | 'decide';
/** What a machine keeps: the server, the workspace, and its key, which is shown this once. */
export type Device = {
  url: string;
  workspace: string;
  key: string;
  agentId: string;
  person: { name: string };
};

const publicUrl = (env: Pick<Env, 'PUBLIC_URL'>) => env.PUBLIC_URL.replace(/(?<!\/)\/+$/, '');

/** Before the secret. After a # a browser never sends it; the other two have to reach the server. */
const PATHS = { connect: '/join#', page: '/admin/enter/', decide: '/admin/enter/decide/' };

/**
 * The link that carries a secret. A connect link holds it after the #, so opening the link tells no
 * server and no log. Always on PUBLIC_URL, never PAGES_URL: `onebrain connect` takes the API's address
 * out of a connect link, and the session a page link starts is its host's alone, which must be the
 * host of /oauth/authorize (PUBLIC_URL's) for its person to let an app in there.
 */
export const inviteUrl = (env: Pick<Env, 'PUBLIC_URL'>, kind: InviteKind, secret: string) =>
  `${publicUrl(env)}${PATHS[kind]}${secret}`;

/** The page To decide. With an issuer its address is all that `onebrain page` needs. */
export const decideUrl = (env: Pick<Env, 'PUBLIC_URL' | 'PAGES_URL'>, workspace: string | null) =>
  `${pagesUrl(env)}/admin/decide${workspace ? `?${new URLSearchParams({ workspace })}` : ''}`;

/** One answer for every link of a kind that does not work: which of the reasons it is stays unsaid. */
const notValid = (kind: InviteKind) =>
  new DomainError(
    'invite_not_valid',
    kind === 'decide'
      ? 'This link does not work any more. Run onebrain page again for a new one.'
      : 'This invite link does not work any more. Ask for a new one.',
  );

const SOMEONE_ELSE =
  'Someone else is signed in to One Brain in this browser. Sign out on the admin page first, or open the link in another browser. It still works.';

/** With an issuer the links do not exist: what an unknown route answers. */
export function requireBuiltIn(ctx: Pick<Ctx, 'env'>): void {
  if (!builtInSignIn(ctx.env)) throw new DomainError('not_found', 'No such route');
}

/**
 * Whether the caller is a person signed in on the web page. 'rest' alone is not enough: an agent key
 * on REST has it too. A CLI login and any other token are not the page, whatever route they are sent
 * to: an AI client or a program on the person's machine can use those.
 */
export const isOnPage = (caller: Caller) => caller.kind === 'user' && caller.via === 'rest';

/** Throws unless isOnPage. */
export function requirePage(caller: Caller): void {
  requirePerson(caller);
  if (!isOnPage(caller)) {
    throw new DomainError('forbidden', 'Only a person signed in to the admin page can do this');
  }
}

async function makeLink(ctx: Ctx, caller: Caller, principalId: string, kind: InviteKind) {
  const secret = newWebSecret();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = await tx
      .execute<{ id: string; expires_at: string | Date }>(
        sql`select id, expires_at
              from create_invite(${principalId}::uuid, ${kind}::text, ${hashWebSecret(secret)}::text)`,
      )
      .catch((error) => mapPgError(error, { P0002: 'No such member' }));
    const { id, expires_at } = row as { id: string; expires_at: string | Date };
    await recordAudit(tx, caller, {
      action: 'invite.create',
      resourceKind: 'invite',
      resourceId: id,
      detail: { kind, principalId },
    });
    const expiresAt = new Date(expires_at).toISOString();
    return { id, link: inviteUrl(ctx.env, kind, secret), expiresAt };
  });
}

/** A connect link: an admin makes one for a member, a person for themselves from the web page. */
export async function createInvite(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string },
): Promise<{ id: string; link: string; expiresAt: string }> {
  requireScope(caller, 'write');
  if (input.principalId === caller.principalId) requirePage(caller);
  else requireAdmin(caller);
  requireBuiltIn(ctx);
  return makeLink(ctx, caller, input.principalId, 'connect');
}

/**
 * A page link for the caller, an admin already on the signed-in page. Never for a device key or a
 * CLI login: any program on an admin's laptop could then change who sees what.
 */
export async function createPageLink(
  ctx: Ctx,
  caller: Caller,
): Promise<{ link: string; expiresAt: string }> {
  requireScope(caller, 'write');
  requirePage(caller);
  requireAdmin(caller);
  requireBuiltIn(ctx);
  const { link, expiresAt } = await makeLink(ctx, caller, caller.principalId, 'page');
  return { link, expiresAt };
}

/**
 * The workspace's open connect links, newest first, each with the name of who made it (null: the
 * server's own command). Admins only. Never a link's secret.
 */
export async function listInvites(
  ctx: Ctx,
  caller: Caller,
): Promise<
  {
    id: string;
    principalId: string;
    name: string;
    createdAt: string;
    expiresAt: string;
    madeBy: string | null;
  }[]
> {
  requireScope(caller, 'read');
  requireAdmin(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<
      Record<'id' | 'principal_id' | 'name' | 'made' | 'ends', string> & { made_by: string | null }
    >(sql`
      select id, principal_id, name, created_at as made, expires_at as ends, made_by
        from list_invites_v2()`);
    await recordAudit(tx, caller, {
      action: 'invite.list',
      resourceKind: 'invite',
      detail: { count: rows.length },
    });
    return rows.map((row) => ({
      id: row.id,
      principalId: row.principal_id,
      name: row.name,
      createdAt: new Date(row.made).toISOString(),
      expiresAt: new Date(row.ends).toISOString(),
      madeBy: row.made_by,
    }));
  });
}

/** Ends an open link. Admins only. not_found when the workspace has no open link of this id. */
export async function revokeInvite(ctx: Ctx, caller: Caller, id: string): Promise<void> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  await withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = await tx.execute<{ ok: boolean }>(sql`select revoke_invite(${id}::uuid) as ok`);
    if (!row?.ok) throw new DomainError('not_found', 'No such invite');
    await recordAudit(tx, caller, {
      action: 'invite.revoke',
      resourceKind: 'invite',
      resourceId: id,
    });
  });
}

/**
 * Uses a link up and does what it is for, as its person and in one transaction: a failure gives
 * the link back. The first look only says who that is. It is one query, and every link that does
 * not work ends there, so the answer takes the same time whatever the reason.
 */
async function redeem<T>(
  ctx: Ctx,
  secret: string,
  kind: InviteKind,
  via: string,
  give: (
    tx: Tx,
    caller: Caller,
    subject: string,
  ) => Promise<{ given: T; detail?: Record<string, string> }>,
): Promise<T> {
  requireBuiltIn(ctx);
  const hash = hashWebSecret(secret);
  // The raw handle only calls the definer function in packages/db/sql/380-invites.sql: nothing is
  // known yet that a policy could scope to.
  const [open] = await ctx.db.execute<{ principal_id: string; workspace_slug: string }>(
    sql`select principal_id, workspace_slug from open_invite(${hash}::text, ${kind}::text)`,
  );
  if (!open) throw notValid(kind);
  // Removed since the look: the same answer.
  const caller = (await callerOfPerson(ctx, open.principal_id, open.workspace_slug, via).catch(
    (error) => {
      throw error instanceof DomainError ? notValid(kind) : error;
    },
  )) as Caller;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [used] = await tx.execute<{ id: string; subject: string }>(
      sql`select id, subject from use_invite(${hash}::text, ${kind}::text)`,
    );
    if (!used) throw notValid(kind); // another use of the link won
    const { given, detail } = await give(tx, caller, used.subject);
    await recordAudit(tx, caller, {
      action: 'invite.use',
      resourceKind: 'invite',
      resourceId: used.id,
      detail: { kind, ...detail },
    });
    return given;
  });
}

/** A machine's name as part of an agent's: letters, digits, dots, dashes and underscores. */
const machineName = (machine: string) =>
  machine
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .slice(0, 63)
    .replace(/^-+|-+$/g, '') || 'machine';

/** The id of a new agent the calling person owns: <name>@<machine>, or @ the app it is for. */
export async function addDeviceAgent(tx: Tx, caller: Caller, machine: string): Promise<string> {
  const name = `${caller.displayName}@${machineName(machine)}`;
  const rows = await tx.execute<{ id: string }>(
    sql`select id from create_device_agent(${name}::text)`,
  );
  return (rows[0] as { id: string }).id;
}

/** An agent the calling person owns, <name>@<machine>, with a key of every scope. */
async function addDevice(ctx: Ctx, tx: Tx, caller: Caller, machine: string): Promise<Device> {
  const agentId = await addDeviceAgent(tx, caller, machine);
  const { key } = await issueKey(tx, caller, { agentId });
  return {
    url: publicUrl(ctx.env),
    workspace: caller.workspaceSlug,
    key,
    agentId,
    person: { name: caller.displayName },
  };
}

/** POST /v1/join: trades a connect link for a key of this machine's own. No sign-in. */
export function join(ctx: Ctx, input: { secret: string; machine: string }): Promise<Device> {
  return redeem(ctx, input.secret, 'connect', 'api', async (tx, caller) => {
    const given = await addDevice(ctx, tx, caller, input.machine);
    return { given, detail: { agentId: given.agentId } };
  });
}

/**
 * Trades a page link for a web session, the same one POST /v1/session starts from an issuer's token
 * (web-session.ts). The link's hash stands where the token's does, so it starts one session at most.
 * `replaces` is the cookie the browser still had: that session ends.
 */
export function enter(ctx: Ctx, secret: string, replaces: string | null): Promise<WebSessionStart> {
  return redeem(ctx, secret, 'page', 'rest', async (tx, caller, subject) => {
    const cookie = newWebSecret();
    const old = replaces === null ? null : hashWebSecret(replaces);
    const [row] = await tx.execute<{ ends: string | Date | null }>(sql`
      select web_session_start(${caller.principalId}::uuid, ${subject}::text,
                               ${hashWebSecret(cookie)}::text, ${old}::text,
                               ${hashWebSecret(secret)}::text) as ends`);
    if (!row?.ends) throw notValid('page');
    return { given: { cookie, expiresAt: new Date(row.ends) } };
  });
}

/**
 * Trades a decide link for a web session that opens To decide and nothing else (decideSession,
 * web-session.ts), in the team it answers. `started` is null when the browser had a whole session of
 * the same person: that one stays, as it opens the page too, and an admin would lose the others. A
 * browser with a whole session of somebody else is refused, and the link still works after: it holds
 * one cookie, so that person would be signed out by whoever sent them a link.
 */
export function enterDecide(
  ctx: Ctx,
  secret: string,
  replaces: string | null,
): Promise<{ workspace: string; started: WebSessionStart | null }> {
  return redeem(ctx, secret, 'decide', 'rest', async (tx, caller, subject) => {
    const cookie = newWebSecret();
    const old = replaces === null ? null : hashWebSecret(replaces);
    const [row] = await tx
      .execute<{ machine_id: string; ends: string | Date | null }>(sql`
        select machine_id, ends
          from decide_session_start(${subject}::text, ${hashWebSecret(cookie)}::text, ${old}::text,
                                    ${hashWebSecret(secret)}::text)`)
      .catch((error) => mapPgError(error, { 23505: SOMEONE_ELSE }));
    if (!row) throw notValid('decide');
    const started = row.ends ? { cookie, expiresAt: new Date(row.ends) } : null;
    return {
      given: { workspace: caller.workspaceSlug, started },
      detail: { machineId: row.machine_id },
    };
  });
}

/** POST /v1/device: a key for a machine of the person who asks. Never for an agent. */
export async function deviceFor(ctx: Ctx, caller: Caller, machine: string): Promise<Device> {
  requireScope(caller, 'write');
  requirePerson(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const device = await addDevice(ctx, tx, caller, machine);
    await recordAudit(tx, caller, {
      action: 'device.create',
      resourceKind: 'agent',
      resourceId: device.agentId,
    });
    return device;
  });
}

function requireKey(caller: Caller): string {
  if (caller.keyId === undefined) {
    throw new DomainError('forbidden', 'Only a device key can ask this');
  }
  return caller.keyId;
}

/**
 * POST /v1/device/page, where the server has no issuer: a link that opens To decide for the person
 * this machine acts for. Never for a team agent, an app or a person without a machine. Any program on
 * the machine can ask, so what it opens is that page alone, for an admin too: see createPageLink.
 */
export async function createDecideLink(
  ctx: Ctx,
  caller: Caller,
): Promise<{ url: string; expiresAt: string }> {
  requireScope(caller, 'read');
  requireScope(caller, 'write');
  const keyId = requireKey(caller);
  requireBuiltIn(ctx);
  const secret = newWebSecret();
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [made] = await tx.execute<{ id: string; principal_id: string; ends: string | Date }>(sql`
      select id, principal_id, expires_at as ends
        from create_decide_link(${keyId}::text, ${hashWebSecret(secret)}::text)`);
    if (!made) {
      throw new DomainError(
        'forbidden',
        'Only a machine that a person connected can open their page',
      );
    }
    await recordAudit(tx, caller, {
      action: 'invite.create',
      resourceKind: 'invite',
      resourceId: made.id,
      detail: { kind: 'decide', principalId: made.principal_id },
    });
    return {
      url: inviteUrl(ctx.env, 'decide', secret),
      expiresAt: new Date(made.ends).toISOString(),
    };
  });
}

/** GET /v1/device: what the calling key is. `person` is null for an agent the workspace owns. */
export async function getDevice(
  ctx: Ctx,
  caller: Caller,
): Promise<{
  workspace: string;
  agent: { id: string; name: string };
  person: { name: string } | null;
}> {
  requireScope(caller, 'read');
  requireKey(caller);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [person] = caller.ownerPrincipalId
      ? await tx
          .select({ name: principals.displayName })
          .from(principals)
          .where(eq(principals.id, caller.ownerPrincipalId))
      : [];
    await recordAudit(tx, caller, {
      action: 'device.read',
      resourceKind: 'agent',
      resourceId: caller.principalId,
    });
    return {
      workspace: caller.workspaceSlug,
      agent: { id: caller.principalId, name: caller.displayName },
      person: person ?? null,
    };
  });
}

/** DELETE /v1/device: ends the calling key. The read scope is enough, so a paused key ends too. */
export async function revokeDevice(ctx: Ctx, caller: Caller): Promise<void> {
  requireScope(caller, 'read');
  const keyId = requireKey(caller);
  await withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = await tx.execute<{ id: string | null }>(
      sql`select revoke_own_key(${keyId}::text) as id`,
    );
    if (!row?.id) throw new DomainError('unauthorized', 'The agent key is not valid');
    await recordAudit(tx, caller, {
      action: 'key.revoke',
      resourceKind: 'agent_key',
      resourceId: row.id,
      detail: { agentId: caller.principalId },
    });
  });
}
