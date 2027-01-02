import { type Caller, type Tx, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { Ctx, GithubAccount } from '../types.ts';
import { requirePage } from './invites.ts';
import { mapPgError } from './pg-errors.ts';
import { requireAdmin } from './roles.ts';

// How a member signs in, as an admin sets it: their GitHub account, by the number GitHub gives it, and
// their email. Each on its own, and apart from the board (board-people.ts). Once somebody has signed in, a
// new way waits for their own yes (answerWayIn), or an admin could read what is private to them. What an
// admin may change, and why it opens no other team: packages/db/sql/447-github-accounts.sql.

const TAKEN = 'That GitHub account is how somebody else signs in already';
const OTHER_TEAM =
  'They are also in a team you do not run, or run more than you do, so only an admin of all of it can change how they sign in';

/** The address GitHub itself gives an account. Whoever was added by GitHub alone has it as their email. */
const ownAddress = ({ id, login }: GithubAccount) =>
  `${id}+${login.toLowerCase()}@users.noreply.github.com`;
/** The login in such an address, or null for any other email. It names an account, and nobody reads mail there. */
export const githubInAddress = (email: string): string | null =>
  /^\d+\+([a-z0-9_-]+)@users\.noreply\.github\.com$/.exec(email)?.[1] ?? null;

/**
 * A platform admin is known by their email (createOrganization). So only a platform admin may give
 * somebody such an address, or say which GitHub account signs in as the person who has it.
 */
function mayGive(ctx: Ctx, caller: Caller, ...emails: (string | null | undefined)[]): void {
  const admins = ctx.env.ONEBRAIN_PLATFORM_ADMINS;
  if (caller.email && admins.includes(caller.email.toLowerCase())) return;
  if (emails.some((email) => email && admins.includes(email.toLowerCase()))) {
    throw new DomainError('forbidden', OTHER_TEAM);
  }
}

/**
 * The email to add the holder of a GitHub account with, when an admin gives none: the one of the
 * person it signs in already, where this workspace may know it, else GitHub's own for the account.
 */
export async function emailOfGithub(tx: Tx, github: GithubAccount): Promise<string> {
  const [row] = await tx
    .execute<{ email: string | null }>(
      sql`select person_of_github_account(${github.id}::bigint) as email`,
    )
    .catch((error: unknown) =>
      mapPgError(error, {
        '23505':
          'That GitHub account signs in somebody of another team already: add them by their email instead',
      }),
    );
  return row?.email ?? ownAddress(github);
}

/** Links the account to a member, in the transaction of whoever asks. True: it waits for their yes. */
export async function linkIn(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  member: { principalId: string; email?: string | null },
  github: GithubAccount,
): Promise<boolean> {
  mayGive(ctx, caller, member.email);
  const [row] = await tx
    .execute<{ waits: boolean }>(
      sql`select link_github_account(${member.principalId}::uuid, ${github.id}::bigint, ${github.login}) as waits`,
    )
    .catch((error: unknown) =>
      mapPgError(error, { '23505': TAKEN, OB403: OTHER_TEAM, P0002: 'No such member' }),
    );
  return row?.waits === true;
}

type Change = { github: GithubAccount | null } | { email: string | null };

/** What the audit log says of a change. */
const changeOf = (input: Change) =>
  'github' in input
    ? {
        way: 'github',
        set: input.github !== null,
        ...(input.github && { github: input.github.id }),
      }
    : { way: 'email', set: input.email !== null };

/** Gives a member another email or takes it (null), or takes their GitHub account (undefined). As linkIn. */
async function setOther(
  tx: Tx,
  ctx: Ctx,
  caller: Caller,
  member: { principalId: string; email: string | null },
  email: string | null | undefined,
): Promise<boolean> {
  mayGive(ctx, caller, member.email, email);
  const [row] = await tx
    .execute<{ waits: unknown }>(
      email === undefined
        ? sql`select unlink_github_account(${member.principalId}::uuid) as waits`
        : sql`select set_member_email(${member.principalId}::uuid, ${email}) as waits`,
    )
    .catch((error: unknown) =>
      mapPgError(error, {
        '22023': 'They would have no way to sign in: add the other one first',
        '23505': 'Somebody has that email already',
        OB403: OTHER_TEAM,
        P0002: 'No such member',
      }),
    );
  return row?.waits === true;
}

/**
 * Gives a member a GitHub account or an email to sign in with, in the place of the one they had, or
 * with null takes it. Admins only, never a key. One way always stays (400). Another account or address
 * ends what was open with the one before. `waits`: they have signed in before, so nothing has changed and
 * they are asked. The audit event has the number of a GitHub account, and never an address.
 */
export async function setWayIn(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string } & Change,
): Promise<{ waits: boolean }> {
  requireAdmin(caller); // refuses an agent key and a member who is not an admin, before any query
  requireScope(caller, 'write');
  const id = input.principalId;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const [member] = await tx.execute<{ email: string | null }>(sql`
      select p.email from workspace_members m join principals p on p.id = m.principal_id
       where m.workspace_id = ${caller.workspaceId} and m.principal_id = ${id}`);
    if (!member) throw new DomainError('not_found', 'No such member');
    const target = { principalId: id, email: member.email };
    const waits =
      'github' in input && input.github
        ? await linkIn(tx, ctx, caller, target, input.github)
        : await setOther(tx, ctx, caller, target, 'email' in input ? input.email : undefined);
    await recordAudit(tx, caller, {
      action: 'member.sign_in',
      resourceKind: 'member',
      resourceId: id,
      detail: { ...changeOf(input), ...(waits ? { waits } : {}) },
    });
    return { waits };
  });
}

/** A way into the caller's own account, or with `waits` one that an admin asks them about. */
export type OwnWayIn = {
  way: 'github' | 'email';
  value: string;
  login: string | null;
  waits: boolean;
  askedBy: string | null;
  askedIn: string | null;
};

/**
 * Only the person, in a session they signed in for: not with a key, a board or a machine of theirs, as
 * an agent can use those.
 */
function requireThemselves(caller: Caller): void {
  requirePage(caller);
  if (caller.machineId) {
    throw new DomainError('forbidden', 'Only a person who signed in themselves can do this');
  }
}

/** All that opens the caller's account, and what waits for their yes. */
export async function listMyWaysIn(ctx: Ctx, caller: Caller): Promise<OwnWayIn[]> {
  requireThemselves(caller);
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const ways = await tx.execute<OwnWayIn>(sql`
      select way, value, login, waits, asked_by as "askedBy", asked_in as "askedIn" from my_ways_in()
       order by waits, way desc`);
    return [...ways];
  });
}

/**
 * The caller's answer about a way in: yes or no to what an admin asked, with the value they were shown, or
 * drop for one they have. A yes to an address ends what was open with the old one.
 */
export async function answerWayIn(
  ctx: Ctx,
  caller: Caller,
  input: { way: OwnWayIn['way']; value: string; answer: 'yes' | 'no' | 'drop' },
): Promise<void> {
  requireThemselves(caller);
  requireScope(caller, 'write');
  const { way, value, answer } = input;
  await withPrincipal(ctx.db, caller, async (tx) => {
    await tx
      .execute(
        answer === 'drop'
          ? sql`select drop_my_way_in(${way})`
          : sql`select answer_way_in(${way}, ${value}, ${answer === 'yes'})`,
      )
      .catch((error: unknown) =>
        mapPgError(error, {
          '22023': 'You would have no way to sign in: ask an admin to add another one first',
          '23505': 'Somebody else signs in with that by now',
          P0002: 'That is not asked any more: look at the page again',
        }),
      );
    await recordAudit(tx, caller, {
      action: 'member.sign_in',
      resourceKind: 'member',
      resourceId: caller.principalId,
      detail: { way, answer, ...(way === 'github' ? { github: value } : {}) },
    });
  });
}

/**
 * Keeps the login GitHub said an account has now, which a person may change there, or null when GitHub
 * gave none: it is not asked again for a day. An event when the login is another than before. That
 * GitHub was asked is bookkeeping, and records none.
 */
export async function nameGithubAccount(
  ctx: Ctx,
  caller: Caller,
  github: { id: string; login: string | null },
): Promise<void> {
  requireAdmin(caller);
  requireScope(caller, 'write');
  await withPrincipal(ctx.db, caller, async (tx) => {
    const [row] = await tx.execute<{ member: string | null }>(
      sql`select name_github_account(${github.id}::bigint, ${github.login}) as member`,
    );
    if (!row?.member) return;
    await recordAudit(tx, caller, {
      action: 'member.sign_in',
      resourceKind: 'member',
      resourceId: row.member,
      detail: { way: 'github', renamed: true },
    });
  });
}
