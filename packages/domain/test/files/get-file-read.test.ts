// getFile reads one file through packages/db/sql/251-file-read.sql, not through the policies that
// compute the caller's whole readable set (DEV-15110). Here the read as it was, kept below as
// getFileThroughPolicies, and getFile run side by side for every kind of caller and file: the same
// file, the same 404 or 403, the same use and audit rows. Then the same reads with the readable
// set made to fail: getFile never asks for it.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, fileVersions, type Tx, withPrincipal } from '@onebrain/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pathNotFound } from '../../src/access/hints.ts';
import { requirePath, requireScope } from '../../src/agents/scopes.ts';
import { recordAudit } from '../../src/audit/record.ts';
import { decryptField } from '../../src/crypto/index.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import { loadOriginal, loadRefs, toFile } from '../../src/files/shape.ts';
import { remember } from '../../src/memories/remember.ts';
import { isUuid, visibleTo } from '../../src/memories/shape.ts';
import { confidenceOf } from '../../src/salience/confidence.ts';
import { loadFactors } from '../../src/salience/factors.ts';
import { findNode, normalizePath } from '../../src/tree/nodes.ts';
import type { ConfidenceFactors, Ctx, Feedback, File, Why } from '../../src/types.ts';
import { applyFeedback } from '../../src/usage/feedback.ts';
import { recordUse } from '../../src/usage/record.ts';
import { WHY_LIMIT, whyCore, whyOnPath } from '../../src/why/memory.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

type Input = { path: string; version?: number; feedback?: Feedback['verdict']; use?: false };

/**
 * fileWhy before 251-file-read.sql, word for word (the key's prefix
 * filters before the limit, task 85): three statements and whyCore.
 */
async function fileWhyThroughPolicies(
  tx: Tx,
  caller: Caller,
  nodeId: string,
): Promise<Why | undefined> {
  if (!isUuid(nodeId)) return undefined;
  const [node] = await tx.execute<{ in_skill: boolean }>(sql`
    select exists (select 1 from nodes s
                    where s.workspace_id = n.workspace_id and s.id = any(n.ancestors)
                      and s.kind = 'skill') as in_skill
      from nodes n
     where n.id = ${nodeId} and n.workspace_id = (select app_workspace_id())
       and n.kind = 'file' and n.deleted_at is null`);
  if (!node) return undefined;
  const core = await whyCore(tx, { kind: node.in_skill ? 'skill' : 'file', id: nodeId });
  if (!core) return undefined;
  const cited = await tx.execute<{ id: string; at: string | Date }>(sql`
    select m.id, m.created_at as at
      from memories m
      left join nodes n on n.workspace_id = m.workspace_id and n.id = m.folder_node_id
     where m.workspace_id = (select app_workspace_id())
       and m.id in (select t.memory_id
                      from memory_targets t
                      join improvements i
                        on i.workspace_id = t.workspace_id and i.id = t.improvement_id
                     where t.workspace_id = (select app_workspace_id()) and t.node_id = ${nodeId}
                       and t.state = 'cited' and i.status = 'accepted' and i.reverted_at is null)
       and ${visibleTo(caller)} and ${whyOnPath(caller, sql`n.path`)}
     order by m.created_at, m.id
     limit ${WHY_LIMIT}::int`);
  return {
    ...core,
    sources: cited.map((row) => ({
      sourceId: row.id,
      kind: 'memory',
      at: new Date(row.at).toISOString(),
      quote: null,
    })),
    links: [],
  };
}

/** getFile before 251-file-read.sql, word for word: every read through the policies. */
async function getFileThroughPolicies(ctx: Ctx, caller: Caller, input: Input): Promise<File> {
  requireScope(caller, 'read');
  const path = normalizePath(input.path);
  requirePath(caller, path);
  return withPrincipal(ctx.db, caller, async (tx) => {
    const missing = () => pathNotFound(tx, caller, path, 'No such file');
    const node = await findNode(tx, caller, path);
    if (node?.kind !== 'file' || !node.currentVersion) {
      throw await missing();
    }
    const wanted = input.version ?? node.currentVersion;
    const rows = await tx
      .select()
      .from(fileVersions)
      .where(and(eq(fileVersions.nodeId, node.id), eq(fileVersions.version, wanted)));
    const version = rows[0];
    if (!version) {
      throw await missing();
    }
    const body = await decryptField(
      tx,
      ctx,
      caller.workspaceId,
      'file_versions.body_enc',
      version.id,
      version.bodyEnc,
    );
    const refs = await loadRefs(tx, [
      version.authorPrincipalId,
      ...(version.onBehalfOf ? [version.onBehalfOf] : []),
    ]);
    const original = await loadOriginal(tx, node.id, version.version);
    const [place] = await tx.execute<{ in_skill: boolean }>(sql`
      select exists (select 1 from nodes s
                      where s.workspace_id = n.workspace_id and s.id = any(n.ancestors)
                        and s.kind = 'skill') as in_skill
        from nodes n
       where n.id = ${node.id}`);
    const kind = place?.in_skill ? 'skill' : 'file';
    if (input.feedback) {
      await applyFeedback(tx, caller, { kind, id: node.id, verdict: input.feedback });
    }
    if (input.use !== false && caller.via !== 'script') {
      await recordUse(tx, caller, [{ kind, id: node.id, event: 'read' }], randomUUID());
    }
    const why = await fileWhyThroughPolicies(tx, caller, node.id);
    await recordAudit(tx, caller, {
      action: 'file.read',
      resourceKind: 'file',
      resourceId: node.id,
      detail: { version: version.version },
    });
    const file = toFile(node, version, body, refs, original);
    return why ? { ...file, why } : file;
  });
}

let fx: Fixture;
let asAdmin: Caller;
let asV: Caller; // a viewer with a grant on one file in a restricted folder
let narrow: Caller; // a-claude's key limited to notes

type Outcome = { file: File } | { refused: Record<string, unknown> };
const outcome = async (read: () => Promise<File>): Promise<Outcome> => {
  try {
    return { file: await read() };
  } catch (error) {
    const { name, code, message, extra } = error as Record<string, unknown>;
    return { refused: { name, code, message, extra } };
  }
};

/** The rows a read wrote, without what differs on every row: ids, times, request ids, hashes. */
async function written(): Promise<{ uses: Set<string>; audit: Set<string> }> {
  const uses = await fx.admin.execute<Record<string, unknown>>(sql`
    select id, workspace_id, item_kind, item_id, principal_id, event from usage_events`);
  const audit = await fx.admin.execute<Record<string, unknown>>(sql`
    select id, workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
           outcome, detail, via from audit_events`);
  const keyed = (rows: Record<string, unknown>[]) =>
    new Set(rows.map(({ id, ...rest }) => `${id} ${JSON.stringify(rest)}`));
  return { uses: keyed(uses), audit: keyed(audit) };
}
const added = (before: Set<string>, after: Set<string>) =>
  [...after]
    .filter((row) => !before.has(row))
    .map((row) => row.slice(row.indexOf(' ') + 1))
    .sort();

/**
 * Runs the read as it was and getFile, one after the other, and holds them to the same answer and
 * the same rows written. Returns getFile's answer.
 */
async function same(caller: Caller, input: Input): Promise<Outcome> {
  const before = await written();
  const old = await outcome(() => getFileThroughPolicies(fx.ctx, caller, input));
  const between = await written();
  const now = await outcome(() => getFile(fx.ctx, caller, input));
  const after = await written();
  expect(now, input.path).toEqual(old);
  expect(added(between.uses, after.uses), `${input.path} uses`).toEqual(
    added(before.uses, between.uses),
  );
  expect(added(between.audit, after.audit), `${input.path} audit`).toEqual(
    added(before.audit, between.audit),
  );
  return now;
}
const sources = (result: Outcome) =>
  'file' in result ? (result.file.why?.sources.map((s) => s.sourceId) ?? []) : null;
const refusal = (result: Outcome) => ('refused' in result ? result.refused.code : 'read');

const ids = { notesMemory: '', acmeMemory: '', privateMemory: '' };

beforeAll(async () => {
  fx = await setup();
  // confidenceOf weighs age against now: the two reads must see the same now.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  const q = (query: ReturnType<typeof sql>) => fx.admin.execute(query);
  const member = async (name: string, role: 'admin' | 'viewer') => {
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into principals (kind, display_name, email, current_workspace_id)
      values ('user', ${name}, ${name}, ${fx.kenso}) returning id`);
    await q(sql`insert into workspace_members (workspace_id, principal_id, role)
                values (${fx.kenso}, ${row?.id}, ${role})`);
    return {
      ...fx.asA,
      principalId: row?.id as string,
      actsAs: row?.id as string,
      role,
      displayName: name,
      email: name,
    };
  };
  asAdmin = await member('admin@test', 'admin');
  asV = await member('v@test', 'viewer');
  narrow = { ...fx.asAgent, pathPrefix: 'notes' };

  const write = async (path: string, ...bodies: string[]) => {
    for (const [i, body] of bodies.entries()) {
      const done = await putFile(fx.ctx, fx.asA, { path, body, baseVersion: i });
      expect('improvement' in done).toBe(false);
    }
  };
  await write('notes/team.md', 'Team one', 'Team two');
  await write('notes/gone.md', 'Gone');
  await write('clients/acme/plan.md', 'Acme plan');
  await write('clients/acme/deals/one.md', 'Deal one');
  await write('me/notes.md', 'Mine');
  await write('playbook/guide.md', 'How we play');
  const nodeId = async (path: string) =>
    (
      await fx.admin.execute<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
      )
    )[0]?.id as string;
  // clients/acme is restricted: a reads it by a grant, v reads one file in it by a grant, b nothing.
  await q(sql`update nodes set access = 'restricted' where workspace_id = ${fx.kenso}
                and path in ('clients/acme', 'clients/acme/deals')`);
  const grant = async (path: string, to: string, role: string) =>
    q(sql`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
          values (${fx.kenso}, ${await nodeId(path)}, 'principal', ${to}, ${role})`);
  await grant('clients/acme', fx.a, 'edit');
  await grant('clients/acme/deals/one.md', asV.principalId, 'view');
  await q(
    sql`update nodes set deleted_at = now() where workspace_id = ${fx.kenso} and path = 'notes/gone.md'`,
  );
  await q(
    sql`update nodes set kind = 'skill' where workspace_id = ${fx.kenso} and path = 'playbook'`,
  );

  const team = await nodeId('notes/team.md');
  const guide = await nodeId('playbook/guide.md');
  await q(sql`
    insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
    values (${fx.kenso}, ${team}, 1, 'application/pdf', 1234, 'h', ${`${fx.kenso}/team`}, ${fx.a})`);
  await q(sql`insert into node_meta (node_id, workspace_id, review_by, updated_by)
              values (${team}, ${fx.kenso}, '2020-01-01', ${fx.a})`);
  await q(sql`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, acted_ok, useful, reach, last_used_at)
    values (${fx.kenso}, 'file', ${team}, 9, 4, 1, 2, 1, 3, now() - interval '2 days'),
           (${fx.kenso}, 'skill', ${guide}, 5, 2, 0, 0, 0, 1, now() - interval '9 days'),
           (${fx.kenso}, 'file', ${guide}, 50, 20, 0, 0, 0, 10, now())`);

  const save = async (caller: Caller, text: string, folder?: string) =>
    (await remember(fx.ctx, caller, folder ? { text, folder } : { text })).memory.id;
  ids.notesMemory = await save(fx.asA, 'The team meets on Mondays', 'notes');
  ids.acmeMemory = await save(fx.asA, 'Acme pays by card', 'clients/acme');
  ids.privateMemory = await save(fx.asA, 'My own note on the team');
  const [improvement] = await fx.admin.execute<{ id: string }>(sql`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status, proposed_by)
    values (${fx.kenso}, ${team}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, 'accepted', ${fx.a})
    returning id`);
  for (const memoryId of Object.values(ids)) {
    await q(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
      values (${fx.kenso}, ${memoryId}, ${team}, 'cited', ${improvement?.id}, 0.7)`);
  }
}, 120_000);
afterAll(async () => {
  vi.useRealTimers();
  await fx?.close();
});

describe('getFile and the read as it was', () => {
  it('give the owner of a private file the same file and rows', async () => {
    expect(refusal(await same(fx.asA, { path: 'me/notes.md' }))).toBe('read');
    expect(refusal(await same(fx.asAgent, { path: 'me/notes.md' }))).toBe('read');
  });

  it('give an admin the same files in a restricted folder, with every source', async () => {
    expect(refusal(await same(asAdmin, { path: 'clients/acme/plan.md' }))).toBe('read');
    const team = await same(asAdmin, { path: 'notes/team.md' });
    expect(sources(team)?.sort()).toEqual([ids.notesMemory, ids.acmeMemory].sort());
    expect('file' in team && team.file.original).toMatchObject({ version: 1, sizeBytes: 1234 });
  });

  it('give a member the same file a grant opens inside a restricted folder', async () => {
    expect(refusal(await same(asV, { path: 'clients/acme/deals/one.md' }))).toBe('read');
    expect(refusal(await same(fx.asA, { path: 'clients/acme/plan.md' }))).toBe('read');
  });

  it('give a member without access the same 404 as for a missing file', async () => {
    const hidden = await same(fx.asB, { path: 'clients/acme/plan.md' });
    const missing = await same(fx.asB, { path: 'clients/acme/none.md' });
    expect(refusal(hidden)).toBe('not_found');
    expect(refusal(missing)).toBe('not_found');
    expect(refusal(await same(asV, { path: 'clients/acme/plan.md' }))).toBe('not_found');
  });

  it("give another person the 404 of a missing file for someone's private file", async () => {
    expect(refusal(await same(fx.asB, { path: 'me/notes.md' }))).toBe('not_found');
    expect(refusal(await same(asAdmin, { path: 'me/notes.md' }))).toBe('not_found');
  });

  it('give the same 404 for a deleted file, another workspace and a missing version', async () => {
    expect(refusal(await same(fx.asA, { path: 'notes/gone.md' }))).toBe('not_found');
    expect(refusal(await same(fx.asAInOther, { path: 'notes/team.md' }))).toBe('not_found');
    expect(refusal(await same(fx.asA, { path: 'notes/team.md', version: 3 }))).toBe('not_found');
    expect(refusal(await same(fx.asA, { path: 'notes/team.md', version: 1 }))).toBe('read');
  });

  it('give a key limited to a path prefix the same file inside it and the same 403 outside', async () => {
    const inside = await same(narrow, { path: 'notes/team.md' });
    expect(sources(inside)).toEqual([ids.notesMemory]); // a's private memory is checked as ''
    expect(refusal(await same(narrow, { path: 'clients/acme/plan.md' }))).toBe(
      'insufficient_scope',
    );
    expect(refusal(await same(narrow, { path: 'me/notes.md' }))).toBe('insufficient_scope');
  });

  it('give the sources each reader may see, a file in a skill weighed as a skill', async () => {
    expect(sources(await same(fx.asA, { path: 'notes/team.md' }))?.sort()).toEqual(
      Object.values(ids).sort(),
    );
    expect(sources(await same(fx.asB, { path: 'notes/team.md' }))).toEqual([ids.notesMemory]);
    const guide = await same(fx.asA, { path: 'playbook/guide.md' });
    expect('file' in guide && guide.file.why?.use).toMatchObject({ shown: 5, reads: 2, reach: 1 });
  });

  it('record the same rows for feedback, a read that is no use and a script', async () => {
    expect(refusal(await same(fx.asA, { path: 'notes/team.md', feedback: 'useful' }))).toBe('read');
    expect(refusal(await same(fx.asA, { path: 'notes/team.md', use: false }))).toBe('read');
    const script = { ...fx.asA, via: 'script' as const };
    expect(refusal(await same(script, { path: 'notes/team.md' }))).toBe('read');
    // A file in a skill is used and rated as the skill (DEV-15055).
    expect(refusal(await same(fx.asA, { path: 'playbook/guide.md', feedback: 'wrong' }))).toBe(
      'read',
    );
  });
});

describe('a file one reader marked wrong three times', () => {
  it('has the confidence loadFactors gives it: the reader counts once', async () => {
    const path = 'notes/disputed.md';
    await putFile(fx.ctx, fx.asA, { path, body: 'Disputed', baseVersion: 0 });
    const [node] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    );
    const id = node?.id as string;
    // Three feedback_wrong events from b, rolled up: wrong 3, one wrong principal (task 81).
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, wrong, wrong_principals, last_used_at)
      values (${fx.kenso}, 'file', ${id}, 4, 3, ${`{${fx.b}}`}::uuid[], now())`);
    const factors = await withPrincipal(fx.ctx.db, fx.asA, async (tx) =>
      (await loadFactors(tx, [{ kind: 'file', id }])).get(`file:${id}`),
    );
    expect(factors?.wrong).toBe(1);
    const read = await same(fx.asA, { path, use: false });
    expect('file' in read && read.file.why?.confidence).toBe(
      confidenceOf(factors as ConfidenceFactors, new Date()).value,
    );
  });
});

describe('a file a person and their agent both marked wrong', () => {
  it('has the confidence loadFactors gives it: the person and their agent are one reader (task 221)', async () => {
    const path = 'notes/disputed-twice.md';
    await putFile(fx.ctx, fx.asA, { path, body: 'Disputed', baseVersion: 0 });
    const [node] = await fx.admin.execute<{ id: string }>(
      sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
    );
    const id = node?.id as string;
    // a@test in the app and a@test's agent over MCP, then b: two readers, as the revert counts them.
    await fx.admin.execute(sql`
      insert into item_usage (workspace_id, item_kind, item_id, reads, wrong, wrong_principals, last_used_at)
      values (${fx.kenso}, 'file', ${id}, 4, 3, ${`{${fx.a},${fx.agentId},${fx.b}}`}::uuid[], now())`);
    for (const caller of [fx.asA, fx.asB]) {
      const factors = await withPrincipal(fx.ctx.db, caller, async (tx) =>
        (await loadFactors(tx, [{ kind: 'file', id }])).get(`file:${id}`),
      );
      expect(factors?.wrong).toBe(2);
      const read = await same(caller, { path, use: false });
      expect('file' in read && read.file.why?.confidence).toBe(
        confidenceOf(factors as ConfidenceFactors, new Date()).value,
      );
    }
  });
});

describe('a key limited to a path prefix, on a file with more cited memories than WHY_LIMIT', () => {
  // notes/cited.md cites 25 memories outside notes, then 3 inside it a-claude may see and one in
  // notes/locked it may not. Cutting the list at 20 before the prefix left the 20 outside and the
  // key no source; getFile, and the read before 251-file-read.sql, filter by the prefix first.
  const PATH = 'notes/cited.md';
  let file = '';
  let change = '';
  let minute = 0; // each memory a minute after the one before: the sources sort by created_at
  const inside: string[] = [];
  const outside: string[] = [];

  const idOf = async (path: string) =>
    (
      await fx.admin.execute<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
      )
    )[0]?.id as string;
  /** A memory in `folder` (a's private one with none) that the accepted change cited here. */
  const cite = async (folder: string | null) => {
    minute += 1;
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                            author_principal_id, dedupe_key, created_at)
      values (${fx.kenso}, ${folder ? await idOf(folder) : null}, ${folder ? null : fx.a},
              '\\x00'::bytea, ${fx.a}, ${randomUUID()},
              now() - interval '1 day' + make_interval(mins => ${minute}))
      returning id`);
    const id = row?.id as string;
    await fx.admin.execute(sql`
      insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
      values (${fx.kenso}, ${id}, ${file}, 'cited', ${change}, 0.5)`);
    return id;
  };
  const read = async (
    caller: Caller,
    through: (ctx: Ctx, caller: Caller, input: Input) => Promise<File> = getFile,
  ) => (await through(fx.ctx, caller, { path: PATH })).why?.sources.map((s) => s.sourceId);

  beforeAll(async () => {
    await putFile(fx.ctx, fx.asA, { path: PATH, body: 'Cited', baseVersion: 0 });
    await putFile(fx.ctx, fx.asA, { path: 'notes/deep/one.md', body: 'Deep', baseVersion: 0 });
    await putFile(fx.ctx, fx.asA, { path: 'notesx/one.md', body: 'Beside', baseVersion: 0 });
    await putFile(fx.ctx, asAdmin, { path: 'notes/locked/one.md', body: 'Shut', baseVersion: 0 });
    await fx.admin.execute(sql`update nodes set access = 'restricted'
                                where workspace_id = ${fx.kenso} and path = 'notes/locked'`);
    file = await idOf(PATH);
    const [row] = await fx.admin.execute<{ id: string }>(sql`
      insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc, status, proposed_by)
      values (${fx.kenso}, ${file}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea, 'accepted', ${fx.a})
      returning id`);
    change = row?.id as string;
    // notesx only starts with the prefix's letters; a's private memories have no folder.
    const places = ['clients/acme', 'playbook', 'notesx', null];
    for (let i = 0; i < 25; i += 1) outside.push(await cite(places[i % places.length] ?? null));
    inside.push(await cite('notes'));
    await cite('notes/locked');
    inside.push(await cite('notes/deep'));
    inside.push(await cite('notes'));
  });

  it('gives the key every source inside its prefix, as the read through the policies does', async () => {
    expect(await read(narrow)).toEqual(inside);
    expect(await read(narrow, getFileThroughPolicies)).toEqual(inside);
    // Without a prefix the limit still holds: the 20 oldest, all outside notes.
    expect(await read(fx.asA)).toEqual(outside.slice(0, WHY_LIMIT));
  });

  it('gives the key at most WHY_LIMIT sources, the oldest inside its prefix', async () => {
    for (let i = 0; i < WHY_LIMIT; i += 1) inside.push(await cite(i % 2 ? 'notes' : 'notes/deep'));
    expect(inside.length).toBeGreaterThan(WHY_LIMIT);
    expect(await read(narrow)).toEqual(inside.slice(0, WHY_LIMIT));
  });
});

describe('getFile', () => {
  it('never computes the readable set', async () => {
    // readable_node_ids_now() is the one pass over the workspace (102-readable-once.sql). For the
    // length of this test it fails: the read as it was fails with it, getFile does not.
    const file = readFileSync(
      new URL('../../../db/sql/102-readable-once.sql', import.meta.url),
      'utf8',
    );
    const original = /create or replace function readable_node_ids_now\(\)[\s\S]*?\n\$\$;/.exec(
      file,
    )?.[0];
    if (!original?.includes('v_gone uuid[]')) {
      throw new Error('102-readable-once.sql has changed shape');
    }
    await fx.admin.execute(
      sql.raw(`
        create or replace function readable_node_ids_now() returns uuid[]
        language plpgsql stable security definer set search_path = public, pg_temp as $$
        begin
          raise exception 'the readable set was computed';
        end $$`),
    );
    try {
      const reads: [Caller, string][] = [
        [fx.asA, 'notes/team.md'],
        [fx.asA, 'me/notes.md'],
        [asAdmin, 'clients/acme/plan.md'],
        [asV, 'clients/acme/deals/one.md'],
        [narrow, 'notes/team.md'],
        [fx.asA, 'playbook/guide.md'],
      ];
      for (const [caller, path] of reads) {
        await expect(getFileThroughPolicies(fx.ctx, caller, { path })).rejects.toThrow();
        const read = await getFile(fx.ctx, caller, { path });
        expect(read.path, path).toBe(path);
        expect(read.why, path).toBeDefined();
      }
      for (const [caller, path] of [
        [fx.asB, 'clients/acme/plan.md'],
        [fx.asA, 'notes/gone.md'],
      ] as const) {
        await expect(getFile(fx.ctx, caller, { path })).rejects.toMatchObject({
          code: 'not_found',
        });
      }
    } finally {
      await fx.admin.execute(sql.raw(original));
    }
  });
});
