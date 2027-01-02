import { type Tx, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { lockKeyActive } from '../chunks/index-owner.ts';
import { withFieldDecrypter } from '../crypto/fields.ts';
import { encryptField, hashField } from '../crypto/index.ts';
import { DomainError } from '../errors.ts';
import { byteSize } from '../files/size.ts';
import type { WorkerDeps } from '../types.ts';
import { addCounts, FIRST, type Masking, maskRows, type Pass, uuids } from './mask.ts';
import { maskTerm, namePattern, termPattern } from './match.ts';

/** File versions one transaction reads, decrypts and writes: a body may be megabytes. */
export const FILE_PAGE = 10;
/** Proposals, descriptions or skill releases one transaction reads and writes. */
export const PROPOSAL_PAGE = 50;
/** Agent messages one transaction reads: they are short, and a month of them can be a million. */
const MESSAGE_PAGE = 500;

type Masked = { id: string; nodeId: string; version: number; old: Buffer; body: string };
export type FilesErased = {
  fileVersions: number;
  improvements: number;
  descriptions: number;
  skillVersions: number;
  messages: number; // texts of agents, what their sessions say, and the message board's of talks and jobs
  chunks: number; // chunks of the masked versions, deleted for the sweep to index again
};

/** A file proposal: one row of four texts. */
const PROPOSALS: Masking = {
  table: 'improvements',
  key: 'id',
  columns: { title_enc: 'text', why_enc: 'text', new_body_enc: 'text', edits_enc: 'json' },
  writer: 'erase_set_improvement',
  count: 'improvements',
  page: PROPOSAL_PAGE,
};

/** One column of one table, written over only as it was read. */
const single = (
  count: keyof FilesErased,
  table: string,
  column: string,
  writer: string,
  more: Partial<Pick<Masking, 'key' | 'page' | 'lead'>> & { holds?: 'json' | 'name' } = {},
): Masking => {
  const { holds = 'text', ...rest } = more;
  const columns: Masking['columns'] = { [column]: holds };
  return { table, key: 'id', columns, writer, count, page: PROPOSAL_PAGE, ...rest };
};
/** What agents wrote to each other, and what a model wrote about it. */
const said = (table: string, column: string, writer: string, more?: Parameters<typeof single>[4]) =>
  single('messages', table, column, writer, more);

/**
 * The columns masked one by one (all encrypted but a session's repository and branch, and those of its
 * changed files): the row id, the column, its writer and the count it adds to. A map line is also a folder's
 * description, and a rule's sentence says what it covers, so both count as descriptions.
 */
const SINGLE = {
  descriptions: single('descriptions', 'node_meta', 'description_enc', 'erase_set_description', {
    key: 'node_id',
  }),
  mapLines: single('descriptions', 'folder_map_entries', 'description_enc', 'erase_set_map_line'),
  // In every state: a removed rule keeps its row.
  ruleSentences: single('descriptions', 'access_rules', 'sentence_enc', 'erase_set_rule_sentence'),
  skillVersions: single(
    'skillVersions',
    'skill_versions',
    'frontmatter_enc',
    'erase_set_frontmatter',
  ),
  // A message keeps its row for good and its text for 30 days. agent_messages_text_idx holds those with a
  // text by time, 35 pages for 500 of them. By id it is 2,500, and more each month, as it passes the rest.
  messageTexts: said('agent_messages', 'text_enc', 'erase_set_message_text', {
    page: MESSAGE_PAGE,
    lead: 'created_at',
  }),
  agentTasks: said('agent_sessions', 'task_enc', 'erase_set_agent_task'),
  agentRepos: said('agent_sessions', 'repo', 'erase_set_agent_repo', { holds: 'name' }),
  agentBranches: said('agent_sessions', 'branch', 'erase_set_agent_branch', { holds: 'name' }),
  // A row for each file a session changed, and no id of its own: the pages follow agent_files_path_idx.
  // A write masks the branch in all files of the session, so it counts once for them.
  fileBranches: said('agent_files', 'branch', 'erase_set_file_branch', {
    key: 'session_id',
    holds: 'name',
    page: MESSAGE_PAGE,
    lead: 'path_hash',
  }),
  talkTitles: said('agent_talks', 'title_enc', 'erase_set_talk_title'),
  talkDetails: said('agent_talks', 'detail_enc', 'erase_set_talk_detail'),
  talkQuestions: said('agent_talks', 'question_enc', 'erase_set_talk_question'),
  talkOptions: said('agent_talks', 'options_enc', 'erase_set_talk_options', { holds: 'json' }),
  jobLabels: said('agent_jobs', 'label_enc', 'erase_set_job_label'),
  jobTitles: said('agent_jobs', 'title_enc', 'erase_set_job_title'),
  jobNow: said('agent_jobs', 'now_enc', 'erase_set_job_now'),
  jobSummaries: said('agent_jobs', 'summary_enc', 'erase_set_job_summary', { holds: 'json' }),
} satisfies Record<string, Masking>;
/** The columns of SINGLE as <table>.<column>: a test holds that no agent_ table has another. */
export const MASKED_COLUMNS = Object.values(SINGLE).flatMap((spec) =>
  Object.keys(spec.columns).map((column) => `${spec.table}.${column}`),
);

/**
 * Masks one term in every file version, proposal, node description, folder map line, access rule, skill
 * frontmatter and agent message (with what the message board says of them) that holds it, and answers how
 * many rows of each. Each version that holds the term is masked in place (body, keyed hash, size; no new
 * version), its original's row is deleted, and its chunks go, after the key row and the chunk job's lock on
 * each file, so the sweep indexes the masked text. Store bytes no row points at are deleted after the commit.
 * Each page adds its counts to the erasure's row as it commits. A revoked key throws key_revoked; once
 * `signal` aborts, the next page throws.
 */
export async function eraseFromFiles(
  deps: WorkerDeps,
  workspaceId: string,
  erasureId: string,
  term: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<FilesErased> {
  const pass: Pass = {
    deps,
    workspaceId,
    erasureId,
    pattern: termPattern(term),
    inName: namePattern(term),
    signal,
  };
  let fileVersions = 0;
  let chunks = 0;
  let after: string | undefined = FIRST;
  while (after) {
    signal?.throwIfAborted();
    const from: string = after;
    const page = await withWorkspaceWorker(deps.db, workspaceId, (tx) =>
      maskVersions(tx, pass, from),
    );
    fileVersions += page.masked;
    chunks += page.chunks;
    await dropBytes(deps, page.freed);
    after = page.last;
  }
  return {
    fileVersions,
    chunks,
    improvements: await maskRows(pass, PROPOSALS),
    descriptions:
      (await maskRows(pass, SINGLE.descriptions)) +
      (await maskRows(pass, SINGLE.mapLines)) +
      (await maskRows(pass, SINGLE.ruleSentences)),
    skillVersions: await maskRows(pass, SINGLE.skillVersions),
    messages: await maskMessages(pass),
  };
}

async function maskVersions(
  tx: Tx,
  pass: Pass,
  after: string,
): Promise<{ last: string | undefined; masked: number; freed: string[]; chunks: number }> {
  const { deps, workspaceId, erasureId, pattern } = pass;
  const rows = await tx.execute<{
    id: string;
    node_id: string;
    version: number;
    body_enc: Buffer;
  }>(sql`
    select id, node_id, version, body_enc from file_versions
     where workspace_id = ${workspaceId} and id > ${after}::uuid
     order by id limit ${FILE_PAGE}`);
  if (rows.length === 0) return { last: undefined, masked: 0, freed: [], chunks: 0 };
  const changed: Masked[] = await withFieldDecrypter(tx, deps, workspaceId, (decrypt) =>
    rows.flatMap((row) => {
      const body = maskTerm(decrypt('file_versions.body_enc', row.id, row.body_enc), pattern);
      return body.count > 0
        ? [
            {
              id: row.id,
              nodeId: row.node_id,
              version: row.version,
              old: row.body_enc,
              body: body.text,
            },
          ]
        : [];
    }),
  );
  if (changed.length === 0) return { last: rows.at(-1)?.id, masked: 0, freed: [], chunks: 0 };

  if (!(await lockKeyActive(tx))) {
    throw new DomainError('key_revoked', 'The workspace key is revoked');
  }
  for (const node of [...new Set(changed.map((row) => row.nodeId))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${node}, 0))`);
  }
  // Another erasure may have masked a version since the read: only those written lose chunks and bytes.
  const written: Masked[] = [];
  for (const row of changed) {
    const body = Buffer.from(
      await encryptField(tx, deps, workspaceId, 'file_versions.body_enc', row.id, row.body),
    );
    const hash = await hashField(tx, deps, workspaceId, row.body);
    const [done] = await tx.execute<{ written: boolean }>(sql`
      select erase_set_version(${erasureId}::uuid, ${row.id}::uuid, ${row.old}, ${body}, ${hash},
                               ${byteSize(row.body)}::int) as written`);
    if (done?.written) written.push(row);
  }
  const chunks = await tx.execute(sql`
    delete from chunks
     where workspace_id = ${workspaceId} and owner_kind = 'file_version'
       and owner_id = any (${uuids(written.map((row) => row.id))}::uuid[])
    returning id`);
  const blobs = await tx.execute<{ store_key: string }>(sql`
    delete from file_blobs b
     using unnest(${uuids(written.map((row) => row.nodeId))}::uuid[],
                  ${`{${written.map((row) => row.version).join(',')}}`}::int[]) as v (node_id, version)
     where b.workspace_id = ${workspaceId} and b.node_id = v.node_id and b.version = v.version
    returning b.store_key`);
  await addCounts(tx, pass, {
    fileVersions: written.length,
    chunks: chunks.length,
  });
  return {
    last: written.length < changed.length ? after : rows.at(-1)?.id,
    masked: written.length,
    freed: blobs.map((row) => row.store_key),
    chunks: chunks.length,
  };
}

/** Deletes the stored bytes of each key no file_blobs row points at any more. */
async function dropBytes(deps: WorkerDeps, keys: string[]): Promise<void> {
  if (keys.length === 0 || !deps.files) return; // without a store, the daily sweep takes them
  // A row a text restore copied shares its key with the row it restored: that key stays.
  const rows = await deps.db.execute<{ key: string }>(
    sql`select originals_known(${`{${keys.join(',')}}`}::text[]) as key`,
  );
  const known = new Set(rows.map((row) => row.key));
  for (const key of new Set(keys)) {
    if (!known.has(key)) await deps.files.delete(key);
  }
}

/**
 * The texts of talks and jobs come after the messages they are made of, and none is written while an erasure
 * is open. The paragraph on top of the board goes whole.
 */
async function maskMessages(pass: Pass): Promise<number> {
  let count = 0;
  for (const spec of Object.values(SINGLE)) {
    if (spec.count === 'messages') count += await maskRows(pass, spec);
  }
  pass.signal?.throwIfAborted();
  await withWorkspaceWorker(pass.deps.db, pass.workspaceId, (tx) =>
    tx.execute(sql`select erase_agent_briefs(${pass.erasureId}::uuid)`),
  );
  return count;
}
