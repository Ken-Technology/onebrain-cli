import { type Caller, withPrincipal } from '@onebrain/db';
import { strToU8, zipSync } from 'fflate';
import { requireScope } from '../agents/scopes.ts';
import { recordAudit } from '../audit/record.ts';
import type { Ctx, ZipFile } from '../types.ts';
import { loadSkill } from './load.ts';

/** GET skills/{name}/export: the skill folder as a zip, entries `<name>/<relative path>`. */
export async function exportSkill(
  ctx: Ctx,
  caller: Caller,
  input: { name: string },
): Promise<ZipFile> {
  requireScope(caller, 'read');
  return withPrincipal(ctx.db, caller, async (tx) => {
    const { nodeId, skill } = await loadSkill(tx, ctx, caller, input.name);
    const entries = Object.fromEntries(
      skill.files.map((file) => [`${skill.name}/${file.path}`, strToU8(file.body)]),
    );
    await recordAudit(tx, caller, {
      action: 'skill.export',
      resourceKind: 'skill',
      resourceId: nodeId,
      detail: { version: skill.version, files: skill.files.length },
    });
    return { filename: `${skill.name}.zip`, bytes: zipSync(entries) };
  });
}
