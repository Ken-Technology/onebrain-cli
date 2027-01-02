import { log } from '@onebrain/core';
import { nodes, type Tx, withLoop } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { recordAudit } from '../../audit/record.ts';
import { enqueueChunk } from '../../chunks/enqueue.ts';
import { fieldDecrypter } from '../../crypto/index.ts';
import { requestSchema } from '../../models/parse.ts';
import { redact } from '../../redaction/index.ts';
import { normalizePath } from '../../tree/nodes.ts';
import type { DraftJob, LoopDeps, PreparedCall } from '../../types.ts';
import { storable } from '../extract.ts';
import { gateImprovement } from '../gate.ts';
import { loopCaller } from '../guard.ts';
import { NewFileAnswer, type NewFileNote, newFilePrompt } from '../prompts/new-file.ts';
import { hasLinkOrImage } from '../strip.ts';
import { thresholds } from '../thresholds.ts';
import { createLoopImprovement, type DraftMeta } from './create.ts';

const QUOTES_PER_MEMORY = 2;
const NAMES_SHOWN = 200;
const NAME_TRIES = 20;
const TITLE_MAX = 120;
const WHY_MAX = 600;

/** A folder a new file may go in. */
export type NewFileFolder = {
  id: string;
  path: string;
  ancestors: string[];
};
type Member = { id: string; text_enc: Buffer; day: string };

const idList = (ids: string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/**
 * The folders among `ids` a new file may go in, by id: live, shared (not under me/) plain folders
 * with no live skill above them and no lock for the loop on them or above them.
 */
export async function newFileFolders(tx: Tx, ids: string[]): Promise<Map<string, NewFileFolder>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.execute<NewFileFolder>(sql`
    select f.id, f.path, f.ancestors
    from nodes f
    where f.id in (${idList(ids)}) and f.kind = 'folder' and f.visibility = 'workspace'
      and f.deleted_at is null and not loop_locked(f.id)
      and not exists (select 1 from nodes s where s.workspace_id = f.workspace_id
                        and s.id = any (f.ancestors) and s.kind = 'skill' and s.deleted_at is null)`);
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The job's memories, all of them or none: each still live, in the job's folder with no private
 * owner, and in no memory_targets row (no draft used it, the target search gave it nothing). Null
 * when one fails, so a file is never drafted from part of what the model was shown. Live by the
 * database's now(), as untargetedMemories reads. created_at and the workspace's mode are not
 * checked: the first pass sends groups of memories from before switch-on (task 24's R3).
 */
async function readGroup(tx: Tx, job: DraftJob): Promise<Member[] | null> {
  const ids = [...new Set(job.memoryIds)];
  if (ids.length === 0 || ids.length !== job.memoryIds.length) return null;
  const rows = await tx.execute<Member>(sql`
    select m.id, m.text_enc, to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD') as day
    from memories m
    where m.workspace_id = ${job.workspaceId} and m.id in (${idList(ids)})
      and m.folder_node_id = ${job.nodeId} and m.owner_principal_id is null
      and m.status in ('unreviewed', 'accepted')
      and (m.valid_to is null or m.valid_to > now())
      and not exists (select 1 from memory_targets t
                       where t.workspace_id = m.workspace_id and t.memory_id = m.id)
    order by m.id`);
  return rows.length === ids.length ? [...rows] : null;
}

/** The folder, locked so one apply runs per folder at a time, and the group, or null. */
async function lockGroup(tx: Tx, job: DraftJob, min: number) {
  // A second job for the same memories waits here, then finds them used. `no key update` leaves
  // a person's insert of a file into this folder (its foreign key check) unblocked.
  await tx.execute(sql`
    select id from nodes where workspace_id = ${job.workspaceId} and id = ${job.nodeId}
    for no key update`);
  const folder = (await newFileFolders(tx, [job.nodeId])).get(job.nodeId);
  const members = folder ? await readGroup(tx, job) : null;
  return folder && members && members.length >= min ? { folder, members } : null;
}

/**
 * No file for this group: each memory gets a considered row for the folder, which takes it out of
 * untargetedMemories for good, and the event says why. A row on a folder is never a target.
 */
async function decline(
  tx: Tx,
  agentId: string,
  job: DraftJob,
  ids: string[],
  error: 'wrong_shape' | 'empty_body' | 'no_free_name' | null,
): Promise<null> {
  await tx.execute(sql`
    insert into memory_targets (workspace_id, memory_id, node_id, state, considered_version, score)
    values ${sql.join(
      ids.map((id) => sql`(${job.workspaceId}, ${id}, ${job.nodeId}, 'considered', 0, 0)`),
      sql`, `,
    )}
    on conflict (memory_id, node_id) do nothing`);
  const detail = { kind: 'new-file', memories: ids.length };
  await recordAudit(tx, loopCaller(job.workspaceId, agentId), {
    action: 'loop.propose.none',
    resourceKind: 'node',
    resourceId: job.nodeId,
    detail: error ? { ...detail, error } : detail,
  });
  return null;
}

/**
 * The call for one new-file job: the folder's path, the names already in it, and each memory's
 * text with up to two quotes. Null when there is nothing to do any more: the job is not a shared
 * new-file job, the folder is gone or private, or a memory no longer
 * qualifies (readGroup). Reads and decrypts; writes nothing and records no event.
 */
export async function prepareNewFile(deps: LoopDeps, job: DraftJob): Promise<PreparedCall | null> {
  if (job.kind !== 'new-file' || job.privateTo !== null) return null;
  const t = thresholds(deps.env);
  const ws = job.workspaceId;
  const found = await withLoop(deps.db, ws, async (tx) => {
    const folder = (await newFileFolders(tx, [job.nodeId])).get(job.nodeId);
    if (!folder) return null;
    const members = await readGroup(tx, job);
    if (!members || members.length < t.newFileMin) return null;
    const quotes = await tx.execute<{ id: string; memory_id: string; quote_enc: Buffer }>(sql`
      select id, memory_id, quote_enc from memory_evidence
      where workspace_id = ${ws} and memory_id in (${idList(members.map((m) => m.id))})
      order by created_at, id`);
    const names = await tx.execute<{ name: string }>(sql`
      select name from nodes
      where workspace_id = ${ws} and parent_id = ${folder.id} and deleted_at is null
      order by name limit ${NAMES_SHOWN}`);
    const decrypt = await fieldDecrypter(tx, deps, ws); // the workspace key is read once
    const notes: NewFileNote[] = members.map((member) => ({
      text: decrypt('memories.text_enc', member.id, member.text_enc),
      quotes: quotes
        .filter((q) => q.memory_id === member.id)
        .slice(0, QUOTES_PER_MEMORY)
        .map((q) => decrypt('memory_evidence.quote_enc', q.id, q.quote_enc)),
    }));
    return { folder: folder.path, taken: names.map((row) => row.name), notes };
  });
  if (!found) return null;
  const { system, user } = newFilePrompt(found);
  return {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 4_000,
      ...requestSchema('new_file_answer', NewFileAnswer),
    },
    schema: NewFileAnswer,
    charsRead: user.length,
    jobKind: 'draft',
  };
}

/**
 * Writes what the model answered for one new-file job, in one short transaction that reads the
 * group again. Nothing of the answer is trusted: it is checked against NewFileAnswer here too (a
 * batch result arrives as unknown, and task 12's failDraft hands a wrong answer here as null), the
 * body, title and why go through storable, the name must pass core's path rules and be free.
 * Creates the file node at version 0 and its improvement through createLoopImprovement, which
 * stores the body as one insert edit (the text the verifier reads), or declines the group. It is
 * deferred, in a folder set to review too (S-tier D1), and gated after the commit, except a batch
 * result, which the settle step gates (task 06). Safe to run twice: the second run finds the
 * memories in memory_targets and writes nothing.
 */
export async function applyNewFile(
  deps: LoopDeps,
  job: DraftJob,
  answer: unknown,
  meta: DraftMeta,
): Promise<void> {
  if (job.kind !== 'new-file' || job.privateTo !== null) return;
  const parsed = NewFileAnswer.safeParse(answer);
  const t = thresholds(deps.env);
  const ws = job.workspaceId;
  const made = await withLoop(deps.db, ws, async (tx, agentId) => {
    const group = await lockGroup(tx, job, t.newFileMin);
    if (!group) return null; // a memory changed during the call, or another job used them
    const ids = group.members.map((m) => m.id);
    if (!parsed.success) return decline(tx, agentId, job, ids, 'wrong_shape');
    const body = parsed.data.create ? storable(parsed.data.body) : '';
    if (body === '') {
      return decline(tx, agentId, job, ids, parsed.data.create ? 'empty_body' : null);
    }
    const title = oneLine(parsed.data.title, TITLE_MAX);
    const file = await insertFile(tx, ws, agentId, group.folder, parsed.data.filename, title);
    if (!file) return decline(tx, agentId, job, ids, 'no_free_name');
    // It writes the memories' cited rows for the new node. No `offered`: the file cites its whole
    // group, which is all the model read.
    return createLoopImprovement(tx, deps, agentId, {
      nodeId: file.id,
      baseVersion: 0,
      title: title === '' ? `Create ${file.name}` : title,
      why: whyFor(oneLine(parsed.data.why, WHY_MAX), group.members),
      newBody: `${body}\n`,
      memoryIds: ids,
      privateTo: null,
      // The verifier reads a change by its stored edits (loop/gate.ts, claimsOf). A new file has
      // one: its whole text, resting on the whole group (S-tier task 10).
      edits: [{ op: 'insert', afterHeading: '', text: body, memories: ids }],
      readAt: meta.readAt, // no file past an erasure that ended after the model read (task 204)
      detail: { kind: 'new-file' },
    });
  });
  // Deferred in a direct folder: the gate decides after the commit. One verifier call reads the
  // file's text; applied at version 1, or dropped (its version-0 node stays hidden, and its
  // memories keep their considered rows on it, so they are not grouped again).
  if (made?.status !== 'deferred') return;
  if (meta.batch) return; // a batch result: the settle step gates it (task 06)
  if ((await gateImprovement(deps, ws, made.improvementId)) === 'applied') {
    await queueChunk(deps, ws, made.improvementId);
  }
}

/**
 * The gate applied the file in a direct folder: its version is chunked after the commit, as core's
 * putFile does, so the worker never looks for a version that is not there yet. A failed send is
 * logged by error name and left to the sweep, which chunks what was never chunked.
 */
async function queueChunk(deps: LoopDeps, ws: string, improvementId: string): Promise<void> {
  try {
    const [version] = await withLoop(deps.db, ws, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from file_versions where workspace_id = ${ws} and improvement_id = ${improvementId}`),
    );
    if (version) {
      await enqueueChunk(deps, { workspaceId: ws, ownerKind: 'file_version', ownerId: version.id });
    }
  } catch (error) {
    log.warn('Could not queue chunking', { workspaceId: ws, name: (error as Error).name });
  }
}

/** The file node at version 0 under a free name, or null when none of the 20 names is free. */
async function insertFile(
  tx: Tx,
  ws: string,
  agentId: string,
  folder: NewFileFolder,
  filename: string,
  title: string,
): Promise<{ id: string; name: string } | null> {
  const taken = new Set(
    (
      await tx.execute<{ name: string }>(sql`
        select name from nodes
        where workspace_id = ${ws} and parent_id = ${folder.id} and deleted_at is null`)
    ).map((row) => row.name),
  );
  for (;;) {
    const name = newFileName({ filename, title }, folder.path, taken);
    if (!name) return null;
    const [row] = await tx
      .insert(nodes)
      .values({
        workspaceId: ws,
        parentId: folder.id,
        kind: 'file',
        name,
        path: `${folder.path}/${name}`,
        ancestors: [...folder.ancestors, folder.id],
        ownerPrincipalId: agentId, // what insertNode gives a workspace agent's file: actsAs is itself
        visibility: 'workspace',
        currentVersion: 0,
      })
      .onConflictDoNothing() // a person took the name since the read above: try the next one
      .returning({ id: nodes.id });
    if (row) return { id: row.id, name };
    taken.add(name);
  }
}

/** One line of model text, made storable, white space collapsed, at most `max` characters. */
const oneLine = (text: string, max: number) =>
  storable(text).replace(/\s+/g, ' ').slice(0, max).trim();
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/\.md$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 60)
    .replace(/-+$/, '');

/**
 * One path segment ending in .md by core's own rules, never SKILL.md, the whole path included. A
 * path is stored in plain text: nothing redact finds, and no link mark (`www.acme.test.md`).
 */
function usable(name: string, folderPath: string): boolean {
  if (name.length > 80 || !name.endsWith('.md') || name === 'SKILL.md' || name.includes('/')) {
    return false;
  }
  if (redact(name).text !== name || hasLinkOrImage(name)) return false;
  const path = `${folderPath}/${name}`;
  try {
    return normalizePath(path) === path;
  } catch {
    return false;
  }
}

/**
 * The new file's name: the model's when core's path rules take it (usable), else a slug of it,
 * else a slug of the title, else notes.md. A name in which redact finds anything is not used, not
 * even as a slug. Then the first of name.md, name-2.md ... name-20.md that `taken` does not hold,
 * or null.
 */
export function newFileName(
  answer: { filename: string; title: string },
  folderPath: string,
  taken: ReadonlySet<string>,
): string | null {
  const given = answer.filename.trim();
  const fromGiven = redact(given).text === given ? [given, `${slug(given)}.md`] : [];
  const base =
    [...fromGiven, `${slug(answer.title)}.md`].find((name) => usable(name, folderPath)) ??
    'notes.md';
  const stem = base.slice(0, -'.md'.length);
  for (let i = 1; i <= NAME_TRIES; i++) {
    const name = i === 1 ? base : `${stem}-${i}.md`;
    if (!taken.has(name)) return name;
  }
  return null;
}

/** The model's why, then the count and the dates the worker knows to be true. */
function whyFor(why: string, members: Member[]): string {
  const days = members.map((m) => m.day).sort();
  const first = days[0] as string;
  const last = days[days.length - 1] as string;
  const span = first === last ? `on ${first}` : `from ${first} to ${last}`;
  const count = `From ${members.length} memories saved ${span}.`;
  return why === '' ? count : `${why} ${count}`;
}
