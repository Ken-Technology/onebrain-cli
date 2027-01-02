import { type Caller, withPrincipal } from '@onebrain/db';
import { pathNotFound } from '../access/hints.ts';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import type { Ctx, Feedback, SkillDetail } from '../types.ts';
import { applyReadFeedback } from '../usage/feedback.ts';
import { readSkill } from './load.ts';

/**
 * GET skills/{name}: the skill and the files of its newest release, which `skills sync` in older
 * versions of the onebrain command still writes to disk. With `path`, only the skill in that folder:
 * another one of that name is not found, so the MCP read of a folder never answers, or rates, a
 * skill elsewhere. `feedback` is the caller's verdict on the skill it reads (D21), recorded on the
 * skill folder as the brief shows it.
 */
export async function getSkill(
  ctx: Ctx,
  caller: Caller,
  input: { name: string; path?: string; feedback?: Feedback['verdict'] },
): Promise<SkillDetail> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const { nodeId, skill } = await readSkill(tx, ctx, caller, input.name);
    if (input.path !== undefined && skill.path !== input.path) {
      throw await pathNotFound(tx, caller, input.path, 'No such skill');
    }
    if (input.feedback) {
      await applyReadFeedback(tx, caller, { kind: 'skill', id: nodeId, verdict: input.feedback });
    }
    await recordAudit(tx, caller, {
      action: 'skill.read',
      resourceKind: 'skill',
      resourceId: nodeId,
      detail: { version: skill.version, files: skill.files.length },
    });
    return skill;
  });
}
