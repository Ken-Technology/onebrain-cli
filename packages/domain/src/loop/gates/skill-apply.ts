import type { Tx } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { decryptField } from '../../crypto/index.ts';
import { isUuid } from '../../improvements/shape.ts';
import type { LoopDeps } from '../../types.ts';
import type { ApplyHook } from '../propose/direct.ts';

// What runs when an agent follows a skill (S-tier D2). Nodes have no executable bit, so a script
// is known by its folder, its name, or (in isScriptChange) a #! first line.
const SCRIPT_NAME = /\.(sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|exe|bin)$/i;

/**
 * A file under a scripts/ folder of its skill, or with a script's extension. Only the folders
 * below the skill's own folder (`skillPath`) count: a skill kept under eng/scripts/ is not a script.
 */
export function isScriptPath(path: string, skillPath: string): boolean {
  const inside =
    skillPath !== '' && path.startsWith(`${skillPath}/`) ? path.slice(skillPath.length + 1) : path;
  const parts = inside.split('/');
  const name = parts.at(-1) ?? '';
  return parts.slice(0, -1).includes('scripts') || SCRIPT_NAME.test(name);
}

/** isScriptPath, or a body that starts with #!. */
export function isScriptChange(path: string, newBody: string, skillPath: string): boolean {
  return isScriptPath(path, skillPath) || newBody.startsWith('#!');
}

/**
 * A file's skill folder: its nearest skill-kind folder, else the folder that holds it (a SKILL.md
 * whose folder is not a skill yet, as a new skill's). Its name and its path; empty when the node
 * is not there or has no folder.
 */
export async function skillFolderOf(
  tx: Tx,
  workspaceId: string,
  nodeId: string,
): Promise<{ name: string; path: string }> {
  const [row] = await tx.execute<{ name: string | null; path: string | null }>(sql`
    select coalesce(s.name, p.name) as name, coalesce(s.path, p.path) as path
    from nodes n
    left join nodes p on p.workspace_id = n.workspace_id and p.id = n.parent_id
    left join lateral (
      select a.name, a.path from nodes a
      where a.workspace_id = n.workspace_id and a.id = any (n.ancestors) and a.kind = 'skill'
      order by cardinality(a.ancestors) desc limit 1
    ) s on true
    where n.workspace_id = ${workspaceId} and n.id = ${nodeId}`);
  return { name: row?.name ?? '', path: row?.path ?? '' };
}

/**
 * Whether applyGated may apply a change to a skill's file (otherwise refused as skill). Only
 * gateSkill passes a skill row on, after the script rule and the skill check, so this checks again
 * what it can: the row is open and nobody's ask, private only on its owner's own file (D4), and
 * neither the file nor the new body is a script. The body matters for a plain file whose folder
 * became a skill while the gate's verifier call ran: that row never met the script rule. Applying
 * it releases the skill (applyGated). Reads by the id; writes nothing.
 */
export const mayApplySkill: ApplyHook = async (tx: Tx, deps: LoopDeps, improvementId: string) => {
  if (!isUuid(improvementId)) return false;
  const [row] = await tx.execute<{
    workspace_id: string;
    node_id: string;
    path: string;
    new_body_enc: Uint8Array;
  }>(sql`
    select i.workspace_id, i.node_id, n.path, i.new_body_enc from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
    where i.id = ${improvementId} and i.status in ('pending', 'deferred')
      and (i.private_to is null
           or (n.visibility = 'private' and n.owner_principal_id = i.private_to))
      and i.shared_by is null and i.asked_by is null`);
  if (!row) return false;
  const ws = row.workspace_id;
  const folder = await skillFolderOf(tx, ws, row.node_id);
  const body = await decryptField(
    tx,
    deps,
    ws,
    'improvements.new_body_enc',
    improvementId,
    row.new_body_enc,
  );
  return !isScriptChange(row.path, body, folder.path);
};
