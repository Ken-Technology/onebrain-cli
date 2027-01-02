import { type DraftJob, log } from '@onebrain/core';
import { memoryTargets, nodes, type Tx, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { stringify } from 'yaml';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { decryptField } from '../../crypto/index.ts';
import { DomainError, pgErrorCode, SQLSTATE_FOLDER_CHANGED } from '../../errors.ts';
import { requestSchema } from '../../models/parse.ts';
import { checkSkill, readFrontmatter } from '../../skills/frontmatter.ts';
import type { LoopDeps, PreparedCall } from '../../types.ts';
import { storable } from '../extract.ts';
import { mayFeed } from '../feeds.ts';
import { gateImprovement } from '../gate.ts';
import { loopCaller } from '../guard.ts';
import {
  NewSkillAnswer,
  newSkillPrompt,
  SKILL_BODY_MAX,
  SKILL_DESCRIPTION_MAX,
  type SkillDraft,
  type SkillNote,
} from '../prompts/new-skill.ts';
import { type Thresholds, thresholds } from '../thresholds.ts';
import { createLoopImprovement, type DraftMeta } from './create.ts';

/** Why no skill came of a group. In the audit event, never with any text. */
export type SkillRefusal = 'declined' | 'shape' | 'name' | 'description' | 'body' | 'frontmatter';

const OWN_FRONTMATTER = /^\s*---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const FIRST_STEP = /^[ \t]*1[.)][ \t]+\S/m;
const FENCE = /^[ \t]*(?:`{3,}|~{3,})/m;
const WEB_ADDRESS = /\b(?:https?:\/\/|www\.)\S/i;

/** A skill name from whatever the model called it, by core's rule, at most 60 so a number fits. */
export function skillName(raw: string): string | null {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-$/, '');
  return name === '' ? null : name;
}

/** The name, or the name with -2 to -9 when it is taken. Null when all are. */
export function uniqueSkillName(base: string, taken: ReadonlySet<string>): string | null {
  if (!taken.has(base)) return base;
  for (let n = 2; n <= 9; n += 1) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
  return null;
}

/**
 * The SKILL.md the worker would propose for a model's answer, or why it proposes none. The
 * frontmatter is written here and checked by core's own checkSkill, as a person's skill is.
 * Description and body go through storable: '' means the text must not be stored (it hides a
 * value from the redactor). A skill is instructions other agents follow, so a body with a code
 * block or a web address is refused whole, not repaired.
 */
export function buildSkillFile(
  draft: SkillDraft,
  taken: ReadonlySet<string>,
): { name: string; description: string; file: string } | { refused: SkillRefusal } {
  if (!draft.create) return { refused: 'declined' };
  const base = skillName(draft.name);
  const name = base ? uniqueSkillName(base, taken) : null;
  if (!name) return { refused: 'name' };
  const description = storable(draft.description).replace(/\s+/g, ' ').trim();
  if (description === '' || description.length > SKILL_DESCRIPTION_MAX) {
    return { refused: 'description' };
  }
  const written = draft.body.replace(OWN_FRONTMATTER, '');
  // A web address is refused here, before storable would take it out and leave half a command.
  const body = WEB_ADDRESS.test(written) ? '' : storable(written);
  if (body === '' || body.length > SKILL_BODY_MAX || !FIRST_STEP.test(body) || FENCE.test(body)) {
    return { refused: 'body' };
  }
  // yaml quotes what needs quoting; lineWidth 0 keeps the description on one line.
  const file = `---\n${stringify({ name, description }, { lineWidth: 0 })}---\n\n${body}\n`;
  try {
    if (checkSkill(name, readFrontmatter(file)).description !== description) {
      return { refused: 'frontmatter' };
    }
  } catch (error) {
    if (error instanceof DomainError) return { refused: 'frontmatter' };
    throw error;
  }
  return { name, description, file };
}

// Where a new skill may go, on the nodes alias `f`: a live shared folder that is not a skill and
// not inside one, and that no admin locked for the loop (task 32: the folder or one above it).
// Core refuses a skill inside a skill; a SKILL.md under me/ is a plain file.
export const SKILL_HOME = sql`f.kind = 'folder' and f.visibility = 'workspace' and f.deleted_at is null
  and not loop_locked(f.id)
  and not exists (select 1 from nodes s where s.workspace_id = f.workspace_id and s.id = any(f.ancestors)
                  and s.kind = 'skill' and s.deleted_at is null)`;

type Folder = { id: string; path: string; ancestors: string[] };
type Row = { id: string; kind: SkillNote['kind']; text_enc: Uint8Array; sessions: string[] };
type Place = {
  folder: Folder;
  skills: Folder | null; // <folder>/skills when it is already there
  rows: Row[];
  sessions: number;
  taken: Set<string>;
};

/**
 * What a draft needs to know of its place, read again each time: the folder, the job's memories
 * that still count, the names taken. Null when there is nothing to draft any more. Only memories
 * of the job's own shared folder are read, whatever ids the payload names.
 */
async function readPlace(tx: Tx, job: DraftJob, t: Thresholds): Promise<Place | null> {
  if (job.memoryIds.length === 0) return null;
  const [folder] = await tx.execute<Folder>(
    sql`select f.id, f.path, f.ancestors from nodes f where f.id = ${job.nodeId} and ${SKILL_HOME}`,
  );
  if (!folder) return null;
  const ids = sql.join(
    job.memoryIds.map((id) => sql`${id}`),
    sql`, `,
  );
  // Live by core's rule, and untargeted (a memory another draft used has a memory_targets row).
  // Sessions only: an upload is not a session, and a memory seen in no session does not count.
  const found = await tx.execute<Row>(sql`
    select m.id, m.kind, m.text_enc,
           array(select e.source_item_id from memory_evidence e
                 join source_items s on s.workspace_id = e.workspace_id and s.id = e.source_item_id
                 where e.workspace_id = m.workspace_id and e.memory_id = m.id
                   and s.kind = 'session') as sessions
    from memories m
    where m.id in (${ids})
      and m.folder_node_id = ${folder.id} and m.owner_principal_id is null
      and m.kind in ('procedure', 'correction')
      and m.status in ('unreviewed', 'accepted') and (m.valid_to is null or m.valid_to > now())
      and not exists (select 1 from memory_targets x
                      where x.workspace_id = m.workspace_id and x.memory_id = m.id)
    order by m.created_at, m.id`);
  const rows = found.filter((row) => row.sessions.length > 0);
  const sessions = new Set(rows.flatMap((row) => row.sessions)).size;
  if (rows.length < t.newSkillMin || sessions < t.newSkillSessions) return null;
  // The new nodes read as the folder does, unless a skills folder with its own grants is already
  // there: then every reader of it must already read the memories' folder. An admin may have
  // locked that skills folder itself for the loop, which SKILL_HOME does not see: it checks the
  // memories' folder and the folders above it.
  const [skills] = await tx.execute<Folder & { kind: string; locked: boolean }>(sql`
    select id, kind, path, ancestors, loop_locked(id) as locked from nodes
    where path = ${`${folder.path}/skills`} and visibility = 'workspace' and deleted_at is null`);
  if (skills) {
    if (skills.kind !== 'folder' || skills.locked) return null;
    if (!(await mayFeed(tx, { folderNodeId: folder.id, ownerPrincipalId: null }, skills.id))) {
      return null;
    }
  }
  // Names only. Core keeps skill names unique in the whole workspace, and a folder that holds a
  // SKILL.md is a skill or a proposal for one.
  const names = await tx.execute<{ name: string }>(sql`
    select f.name from nodes f
    where f.visibility = 'workspace' and f.deleted_at is null
      and (f.kind = 'skill' or f.parent_id = ${skills?.id ?? null}::uuid
           or exists (select 1 from nodes c where c.workspace_id = f.workspace_id and c.parent_id = f.id
                      and c.name = 'SKILL.md' and c.deleted_at is null))`);
  const taken = new Set(names.map((row) => row.name));
  const home = skills ? { id: skills.id, path: skills.path, ancestors: skills.ancestors } : null;
  return { folder, skills: home, rows, sessions, taken };
}

/**
 * A shared node under `parent`, owned by the loop's agent as insertNode would own it, or null when
 * a live node already holds the path. Not insertNode: on a conflict that reads the node through
 * node_at, which only the API's role may run (DEV-13721). A conflict here means a person took the
 * path since readPlace. When a person moved or deleted `parent` since then, nodes_parent_guard
 * refuses the insert with OB409 instead, which applyNewSkill catches. Either way the caller writes
 * nothing and the next tick drafts again, through readPlace's checks.
 */
async function addNode(
  tx: Tx,
  workspaceId: string,
  agentId: string,
  parent: Folder,
  node: { name: string; kind: 'folder' | 'file' },
): Promise<Folder | null> {
  const ancestors = [...parent.ancestors, parent.id];
  const path = `${parent.path}/${node.name}`;
  const values =
    node.kind === 'folder'
      ? { kind: 'folder' as const, access: 'open' as const, writePolicy: 'inherit' as const }
      : { kind: 'file' as const, currentVersion: 0 };
  const [row] = await tx
    .insert(nodes)
    .values({
      workspaceId,
      parentId: parent.id,
      name: node.name,
      path,
      ancestors,
      ownerPrincipalId: agentId,
      visibility: 'workspace',
      ...values,
    })
    .onConflictDoNothing()
    .returning({ id: nodes.id });
  return row ? { id: row.id, path, ancestors } : null;
}

/** The call that drafts a skill from the job's memories, or null when there is nothing to draft any more. */
export async function prepareNewSkill(deps: LoopDeps, job: DraftJob): Promise<PreparedCall | null> {
  if (job.kind !== 'new-skill' || job.privateTo) return null;
  const t = thresholds(deps.env);
  const read = await withLoop(deps.db, job.workspaceId, async (tx) => {
    const place = await readPlace(tx, job, t);
    if (!place) return null;
    const notes: SkillNote[] = [];
    for (const row of place.rows) {
      notes.push({
        kind: row.kind,
        sources: row.sessions.length,
        text: await decryptField(
          tx,
          deps,
          job.workspaceId,
          'memories.text_enc',
          row.id,
          row.text_enc,
        ),
      });
    }
    return { notes, sessions: place.sessions };
  });
  if (!read) return null;
  const { system, user } = newSkillPrompt(read.notes, read.sessions);
  return {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 3_000,
      ...requestSchema('new_skill_answer', NewSkillAnswer),
    },
    schema: NewSkillAnswer,
    charsRead: read.notes.reduce((n, note) => n + note.text.length, 0),
    jobKind: 'draft',
  };
}

/**
 * Writes one draft's result in one short transaction that reads the place again. `answer` is
 * whatever the model returned, or null when the call failed for good: it is checked against
 * NewSkillAnswer here too, and what buildSkillFile refuses sets the group aside. A skill becomes
 * a proposal that creates <folder>/skills/<name>/SKILL.md at baseVersion 0: pending in a folder
 * set to review (task 71 changes that), deferred otherwise, and then gated: applied with its
 * first release, or dropped (S-tier D2). Safe to run twice: the second run finds the memories
 * with target rows.
 */
export async function applyNewSkill(
  deps: LoopDeps,
  job: DraftJob,
  answer: unknown,
  meta: DraftMeta,
): Promise<void> {
  if (job.kind !== 'new-skill' || job.privateTo) return;
  const parsed = NewSkillAnswer.safeParse(answer);
  const t = thresholds(deps.env);
  type Made = { improvementId: string; status: 'pending' | 'deferred' } | undefined;
  const made = await withLoop(deps.db, job.workspaceId, async (tx, agentId): Promise<Made> => {
    // One apply a folder at a time, as for a new file: a second job for the same memories waits
    // here, then finds them with target rows.
    await tx.execute(sql`select id from nodes where id = ${job.nodeId} for no key update`);
    const place = await readPlace(tx, job, t);
    if (!place) return;
    const caller = loopCaller(job.workspaceId, agentId);
    const { workspaceId, nodeId } = job;
    const memoryIds = place.rows.map((row) => row.id);
    // No skill: one considered row a memory on the folder takes the group out of
    // untargetedMemories, so it is not drafted again on every tick.
    const setAside = async (reason: SkillRefusal) => {
      const row = { workspaceId, nodeId, state: 'considered' as const, consideredVersion: 0 };
      const rows = memoryIds.map((memoryId) => ({ ...row, score: 0, memoryId }));
      await tx.insert(memoryTargets).values(rows).onConflictDoNothing();
      const event = { action: 'loop.propose.none', resourceKind: 'node', resourceId: nodeId };
      const detail = { memories: memoryIds.length, kind: 'new-skill', reason };
      await recordAudit(tx, caller, { ...event, detail });
    };
    const built = parsed.success
      ? buildSkillFile(parsed.data, place.taken)
      : { refused: 'shape' as const };
    if ('refused' in built) {
      await setAside(built.refused);
      return;
    }
    const path = `${place.folder.path}/skills/${built.name}/SKILL.md`;
    if (path.length > 1024) {
      await setAside('name');
      return;
    }

    // <folder>/skills as readPlace found it (a folder every reader of which may read the memories),
    // else a new one. The skill's own folder is new: its name is free of every child of skills.
    const add = (parent: Folder, name: string, kind: 'folder' | 'file') =>
      addNode(tx, workspaceId, agentId, parent, { name, kind });
    const skills = place.skills ?? (await add(place.folder, 'skills', 'folder'));
    const home = skills && (await add(skills, built.name, 'folder'));
    if (!home) return;
    // The node at version 0, then the improvement, as for a new file. Deferred unless a folder
    // above is set to review; the gate settles it after the commit (below).
    const file = await add(home, 'SKILL.md', 'file');
    if (!file) throw new Error('applyNewSkill: a node holds SKILL.md in a folder just made');
    return createLoopImprovement(tx, deps, agentId, {
      nodeId: file.id,
      baseVersion: 0,
      title: `Create the skill ${built.name}`,
      why: `${memoryIds.length} memories from ${place.sessions} sessions describe the same repeated work.`,
      newBody: built.file,
      memoryIds,
      privateTo: null,
      readAt: meta.readAt, // no skill past an erasure that ended after the model read (task 204)
      detail: { kind: 'new-skill' },
    });
  }).catch((error: unknown) => {
    // A person moved or deleted the skills folder readPlace found while this ran:
    // nodes_parent_guard refused the skill's folder under it (addNode), and the transaction wrote
    // nothing. Not a failed job, whose retry would call the model again: as for a path a person
    // took, the next tick drafts again.
    if (pgErrorCode(error) !== SQLSTATE_FOLDER_CHANGED) throw error;
    return undefined;
  });
  // Deferred (no folder above it is set to review): the gate decides after the commit. gateSkill
  // drops a script and runs the skill check, then the gate's verifier; applyGated writes version 1
  // and cuts the skill's first release. Its chunks are queued after that, as for a new file.
  if (made?.status !== 'deferred') return;
  // A batch result: the settle step gates it (task 06). One batch job applies up to
  // MAX_BATCH_ITEMS results, and a verifier call each would outrun it.
  if (meta.batch) return;
  if ((await gateImprovement(deps, job.workspaceId, made.improvementId)) === 'applied') {
    await queueChunk(deps, job.workspaceId, made.improvementId);
  }
}

/**
 * The gate applied the skill: its version is chunked after the commit, as core's putFile does,
 * so the worker never looks for a version that is not there yet. A failed send is logged by
 * error name and left to the sweep, which chunks what was never chunked.
 */
async function queueChunk(deps: LoopDeps, ws: string, improvementId: string): Promise<void> {
  try {
    const [version] = await withLoop(deps.db, ws, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions where workspace_id = ${ws} and improvement_id = ${improvementId}
        order by version desc limit 1`),
    );
    if (version) {
      await enqueueChunk(deps, { workspaceId: ws, ownerKind: 'file_version', ownerId: version.id });
    }
  } catch (error) {
    log.warn('Could not queue chunking', { workspaceId: ws, name: (error as Error).name });
  }
}
