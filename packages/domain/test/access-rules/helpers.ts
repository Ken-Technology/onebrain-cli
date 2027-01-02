import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { SENTENCE_COLUMN } from '../../src/access-rules/index.ts';
import { encryptField } from '../../src/crypto/index.ts';
import type { AccessRuleState, Ctx } from '../../src/index.ts';

const uuids = (ids: string[] = []) => sql`${`{${ids.join(',')}}`}::uuid[]`;

/**
 * An access rule as createRule writes it, sentence sealed, active unless said otherwise: createRule
 * makes drafts only, and nothing switches one on yet. `ctx.db` is the test's admin connection: only an admin of the workspace
 * may write a rule, and this names one of them as its author.
 */
export async function addRule(
  ctx: Pick<Ctx, 'db' | 'keys'>,
  input: {
    workspaceId: string;
    sentence: string;
    principalIds?: string[];
    groupIds?: string[];
    state?: AccessRuleState;
  },
): Promise<string> {
  const id = randomUUID();
  const { workspaceId, state = 'active' } = input;
  await ctx.db.transaction(async (tx) => {
    const sentence = await encryptField(tx, ctx, workspaceId, SENTENCE_COLUMN, id, input.sentence);
    await tx.execute(sql`
      insert into access_rules (id, workspace_id, sentence_enc, state, principal_ids, group_ids,
                                created_by, activated_at)
      select ${id}::uuid, ${workspaceId}::uuid, ${sentence}::bytea, ${state}::text,
             ${uuids(input.principalIds)},
             ${uuids(input.groupIds)}, m.principal_id,
             case when ${state}::text <> 'draft' then now() end
        from workspace_members m
       where m.workspace_id = ${workspaceId} and m.role = 'admin'
       limit 1`);
  });
  return id;
}
