import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import type { BoardApproval, Ctx } from '../types.ts';
import { mapPgError } from './pg-errors.ts';
import { requireAdmin } from './roles.ts';

// Who may act on the board of a workspace: the members an admin approved, each with the address of
// the GitHub account they sign in there with (workspace_members.board_github, sql/444-board-people.sql).
// The board knows them by the GitHub account they sign in to One Brain with too, by its number
// (ways-in.ts). The board acts with its own access, which is more than any role gives, so the approval is no role:
// only a person who is an admin sets it or takes it back, and it ends with the membership.

/**
 * The rule of the email a member is added with (AddMemberBody, apps/api/src/schemas/admin.ts). It
 * takes ASCII alone, so no letter that only looks like another passes: the board compares the
 * address letter for letter.
 */
const Address = z.email({ pattern: z.regexes.html5Email }).max(320);

/**
 * GET board-people: the approved members of the caller's workspace, by email. For the board, which
 * asks with the key of an agent that belongs to the workspace, and for a person who is an admin.
 * Never a person's agent: its key acts as one member. Records no audit event: the board asks
 * every 30 seconds.
 */
export async function listBoardPeople(
  ctx: Ctx,
  caller: Caller,
): Promise<{ data: BoardApproval[] }> {
  // The board's own keys have `write` alone (orchestration-setup.ts), so no scope is asked of one:
  // who it is decides.
  const theBoard = caller.kind === 'agent' && caller.ownerPrincipalId === null;
  if (!theBoard) {
    requireAdmin(caller);
    requireScope(caller, 'read');
  }
  return withPrincipal(ctx.db, caller, async (tx) => {
    const rows = await tx.execute<BoardApproval>(sql`
      select m.principal_id as "principalId", p.email, p.display_name as name, m.board_github as github,
             g.github_id as "githubId"
        from workspace_members m join principals p on p.id = m.principal_id
        left join board_github_accounts() g on g.principal_id = m.principal_id
       where m.workspace_id = ${caller.workspaceId} and m.board_github is not null
         and p.deleted_at is null
       order by p.email`);
    return { data: [...rows] };
  });
}

/**
 * Approves a member for the board with the address of their GitHub account, changes that address,
 * or with null takes the approval back. Only a person who is a workspace admin: never a key, a
 * board's token (an editor at most) or the member themselves. The address is kept trimmed and in
 * small letters, and one stands for one member of the workspace (409). The audit event says
 * whether, never the address.
 */
export async function setBoardGithub(
  ctx: Ctx,
  caller: Caller,
  input: { principalId: string; github: string | null },
): Promise<void> {
  requireAdmin(caller); // refuses an agent key and a member who is not an admin, before any query
  requireScope(caller, 'write');
  const github = input.github === null ? null : addressOf(input.github);
  const id = input.principalId;
  return withPrincipal(ctx.db, caller, async (tx) => {
    const updated = await tx
      .execute(sql`
        update workspace_members set board_github = ${github}
         where workspace_id = ${caller.workspaceId} and principal_id = ${id}
        returning principal_id`)
      .catch((error) =>
        mapPgError(error, { '23505': 'Another member is approved with that address already' }),
      );
    if (updated.length === 0) {
      throw new DomainError('not_found', 'No such member');
    }
    await recordAudit(tx, caller, {
      action: 'member.board',
      resourceKind: 'member',
      resourceId: id,
      detail: { approved: github !== null },
    });
  });
}

function addressOf(typed: string): string {
  const { data } = Address.safeParse(typed.trim());
  if (!data) throw new DomainError('invalid_request', 'Give the whole email address');
  return data.toLowerCase();
}
