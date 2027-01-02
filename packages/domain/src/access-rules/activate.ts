import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import { DomainError } from '../errors.ts';
import { requirePage } from '../identity/invites.ts';
import { requireAdmin } from '../identity/roles.ts';
import type { Ctx } from '../types.ts';
import { lockRules } from './lock.ts';
import { queueAccessApply } from './queue.ts';
import { lockRule, readRule } from './rules.ts';
import type { AccessRule, RuleAudience } from './types.ts';

/** Whether rule `r`'s preview shows something: the nearest memories are judged, so it can be switched on. */
export const shownOf = sql`(r.preview_distance is not null or r.previewed_at is not null)`;

/**
 * POST access-rules/{id}/activate: switches a draft on. Every new memory is checked against it from commit;
 * old covered ones show until the rule's job hides them (apply.ts). `appliedAt` is null until all done. Again
 * on an on rule, it answers it as is.
 *
 * With `replaces` the old wording stays until then, so nothing either covers is open between, and the job
 * removes it. One replacement at a time.
 *
 * Never refused for the judging model or because nobody passes: the preview says both. `busy` when a memory
 * writer holds the lock for ten seconds (lockRules). `audience` is what the caller saw: changed since, it is
 * a conflict, so nobody switches on a rule for people they did not see.
 */
export async function activateRule(
  ctx: Ctx,
  caller: Caller,
  id: string,
  { audience }: { audience?: RuleAudience } = {},
): Promise<AccessRule> {
  requireScope(caller, 'write');
  requireAdmin(caller);
  requirePage(caller);
  const { workspaceId } = caller;
  const { rule, on } = await withPrincipal(ctx.db, caller, async (tx) => {
    // Nobody is in the middle of a write that went by the rules as they were (holdRules).
    await lockRules(tx, workspaceId);
    if ((await lockRule(tx, workspaceId, id)) === 'active') {
      return { rule: await readRule(tx, ctx, workspaceId, id), on: false };
    }
    const [draft] = await tx.execute<{
      started: boolean;
      shown: boolean;
      replaces: string | null;
      taken: boolean;
      principal_ids: string[];
      group_ids: string[];
    }>(
      sql`
      select r.preview_started_at is not null as started, ${shownOf} as shown, old.id as replaces,
             r.principal_ids,
             r.group_ids,
             exists (select 1 from access_rules other
                      where other.workspace_id = r.workspace_id and other.replaces_id = old.id
                        and other.state = 'active') as taken
        from access_rules r
        left join access_rules old on old.workspace_id = r.workspace_id and old.id = r.replaces_id
                                  and old.state = 'active'
       where r.workspace_id = ${workspaceId} and r.id = ${id}`,
    );
    if (!draft?.shown) {
      throw new DomainError(
        'conflict',
        draft?.started
          ? 'The preview is still looking at the memories nearest to this rule: try again in a few minutes'
          : 'Look at what this rule would hide first: start its preview',
      );
    }
    if (audience && !sameAudience(audience, draft)) {
      throw new DomainError(
        'conflict',
        'Who may see this rule changed since you looked at it: look at it again before you switch it on',
      );
    }
    if (draft.taken) {
      throw new DomainError(
        'conflict',
        'Another new wording of the same rule is being applied. Try again when it is done',
      );
    }
    await tx.execute(sql`
      update access_rules set state = 'active', activated_at = now(), walk_after = null, walked_at = null
       where workspace_id = ${workspaceId} and id = ${id}`);
    await recordAudit(tx, caller, {
      action: 'access_rule.activate',
      resourceKind: 'access_rule',
      resourceId: id.toLowerCase(),
      detail: draft.replaces ? { replaces: draft.replaces } : {},
    });
    // Again, as in removeRule: after every memory written without this rule, which the job looks for and
    // which gets unsure ones asked again (budget).
    await tx.execute(sql`
      update access_rules set activated_at = clock_timestamp()
       where workspace_id = ${workspaceId} and id = ${id}`);
    return { rule: await readRule(tx, ctx, workspaceId, id), on: true };
  });
  if (on) await queueAccessApply(ctx, workspaceId, rule.id, { first: true });
  return rule;
}

/** The same people and groups, in any order. */
function sameAudience(
  seen: RuleAudience,
  now: { principal_ids: string[]; group_ids: string[] },
): boolean {
  const same = (a: string[], b: string[]) => {
    const one = new Set(a.map((id) => id.toLowerCase()));
    const other = new Set(b.map((id) => id.toLowerCase()));
    return one.size === other.size && [...one].every((id) => other.has(id));
  };
  return same(seen.principalIds, now.principal_ids) && same(seen.groupIds, now.group_ids);
}
