// DEV-15041: the reads the Files page waits on answer in time at the size of a big
// workspace. On one of them the page stayed on its loading outline: GET improvements?status=pending
// (the list's review column and the sidebar's counts) ran for over an hour, because the
// improvements policy read every memory for each memory a loop proposal cites (DEV-15109, fixed by
// packages/db/sql/250-improvement-probe.sql). The sizes are those
// of a large workspace: about 5,400 nodes (78% files), four top folders, a
// sessions folder of 1,300 files and a second of 650 children, 4,400 improvements. Memories are
// 20,000 here, not over a million: with 98's rule put back after the seed (the policy
// before 250), every citation read them all, and the pending read below took 58 s, not 0.1 s.
import { withPrincipal } from '@onebrain/db';
import { encryptField } from '@onebrain/domain';
import { sql as drizzle } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCaller } from '../../../packages/domain/test/helpers.ts';
import { type Stack, startStack } from './acceptance/helpers.ts';

/** The API logs a request as slow from here (apps/api/src/app.ts SLOW_MS): a read must answer under it. */
const BOUND_MS = 2_000;
const SIZE = {
  sessions: 1_300,
  researchFolders: 150,
  researchFiles: 500,
  researchEach: 6,
  brainFolders: 450,
  brainEach: 2,
  websiteFolders: 600,
  improvements: 4_400,
  pending: 1_000,
  memories: 20_000,
  /** Loop proposals cite about 6.5 memories each. */
  cites: 6,
};

let stack: Stack;
let api: ReturnType<Stack['api']>;
const kenso = { path: { workspace: 'kenso' } };

beforeAll(async () => {
  stack = await startStack();
  await stack.bootstrap('Kenso', 'admin@test', 'kenso');
  api = stack.api(await stack.token('admin@test'));
  const sql = stack.adminSql;
  const ctx = stack.ctx;
  if (!ctx) throw new Error('this test seeds through the in-process stack');
  const [ws] = await sql`select id from workspaces where slug = 'kenso'`;
  const [owner] = await sql`select id from principals where email = 'admin@test'`;
  const workspaceId = ws?.id as string;
  const ownerId = owner?.id as string;
  const admin = testCaller({
    principalId: ownerId,
    actsAs: ownerId,
    workspaceId,
    workspaceSlug: 'kenso',
    role: 'admin',
  });
  const [agent] = await withPrincipal(ctx.db, admin, (tx) =>
    tx.execute<{ id: string }>(drizzle`select ensure_loop_agent() as id`),
  );
  const loopAgent = agent?.id as string;

  // Nodes, a level at a time, set-based. Files are at version 1, folders open, ken-brain restricted.
  // The folder sessions is there: a new workspace has it.
  await sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, current_version)
    select ${workspaceId}, null, 'folder', t.name, t.name, '{}'::uuid[], ${ownerId}, 'workspace',
           t.access, 'inherit', null
      from (values ('ken-brain', 'restricted'), ('research', 'open'),
                   ('website', 'open')) as t(name, access)`;
  /** `count` children of `kind` in the top folder `parent`, called `<prefix>-NNNN`. */
  const children = (parent: string, kind: 'folder' | 'file', count: number, prefix: string) => sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, current_version)
    select p.workspace_id, p.id, ${kind}, x.name, p.path || '/' || x.name, p.ancestors || p.id,
           p.owner_principal_id, 'workspace',
           case when ${kind} = 'file' then null else 'open' end,
           case when ${kind} = 'file' then null else 'inherit' end,
           case when ${kind} = 'file' then 1 end
      from nodes p
     cross join generate_series(1, ${count}) i
     cross join lateral (select ${prefix} || '-' || lpad(i::text, 4, '0')
                                || case when ${kind} = 'file' then '.md' else '' end as name) x
     where p.workspace_id = ${workspaceId} and p.path = ${parent}`;
  await children('sessions', 'file', SIZE.sessions, 'session');
  await children('research', 'folder', SIZE.researchFolders, 'topic');
  await children('research', 'file', SIZE.researchFiles, 'note');
  await children('ken-brain', 'folder', SIZE.brainFolders, 'area');
  await children('website', 'folder', SIZE.websiteFolders, 'page');
  // One level down: the files in research/topic-*, ken-brain/area-* and website/page-*.
  const inEach = (parent: string, each: number) => sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy, current_version)
    select p.workspace_id, p.id, 'file', 'doc-' || i || '.md', p.path || '/doc-' || i || '.md',
           p.ancestors || p.id, p.owner_principal_id, 'workspace', null, null, 1
      from nodes p cross join generate_series(1, ${each}) i
     where p.workspace_id = ${workspaceId} and p.kind = 'folder' and p.path like ${`${parent}/%`}`;
  await inEach('research', SIZE.researchEach);
  await inEach('ken-brain', SIZE.brainEach);
  await inEach('website', 1);

  // One ciphertext stands in for every body no read here decrypts, as apps/api/scripts/perf-load.ts.
  const encrypt = (column: string, rowId: string, text: string) =>
    withPrincipal(ctx.db, admin, (tx) => encryptField(tx, ctx, workspaceId, column, rowId, text));
  const filler = Buffer.from(
    await encrypt('file_versions.body_enc', crypto.randomUUID(), 'A session.'),
  );
  await sql`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind,
                               author_principal_id, via, size_bytes)
    select n.workspace_id, n.id, 1, ${filler}, md5(n.id::text), 'create', n.owner_principal_id,
           'rest', 500
      from nodes n where n.workspace_id = ${workspaceId} and n.kind = 'file'`;

  // Memories the loop's proposals cite, in a folder the owner reads. Nothing decrypts them.
  const memories = (
    await sql`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc,
                          author_principal_id, dedupe_key)
    select ${workspaceId}, (select id from nodes where workspace_id = ${workspaceId}
                                                  and path = 'research'),
           null, '\\x00'::bytea, ${loopAgent}, gen_random_uuid()::text
      from generate_series(1, ${SIZE.memories})
    returning id`
  ).map((row) => row.id as string);

  // Improvements on random files, newest first pending. Six in ten are the loop's own, unshared,
  // each citing six memories: the rows whose policy looks memories up (250-improvement-probe.sql).
  // The pending ones get real titles, the page of 200 decrypts them.
  const files = (
    await sql`select id from nodes where workspace_id = ${workspaceId} and kind = 'file'`
  ).map((row) => row.id as string);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < SIZE.improvements; i += 1) {
    const id = crypto.randomUUID();
    const byLoop = i % 10 < 6;
    const pending = i < SIZE.pending;
    rows.push({
      id,
      node: files[(i * 7919) % files.length],
      title: pending
        ? Buffer.from(await encrypt('improvements.title_enc', id, `Change ${i}`)).toString('hex')
        : filler.toString('hex'),
      why: pending
        ? Buffer.from(await encrypt('improvements.why_enc', id, 'Why.')).toString('hex')
        : filler.toString('hex'),
      citations: byLoop
        ? Array.from({ length: SIZE.cites }, (_, k) => ({
            kind: 'memory',
            ref: memories[(i * SIZE.cites + k) % memories.length],
          }))
        : [],
      status: pending ? 'pending' : ['accepted', 'dismissed', 'superseded'][i % 3],
      by: byLoop ? loopAgent : ownerId,
      decider: pending || i % 3 === 2 ? null : ownerId,
      age: pending ? i * 60 : 86_400 + i * 600,
    });
  }
  await sql`
    insert into improvements (id, workspace_id, node_id, base_version, title_enc, why_enc,
                              new_body_enc, citations, status, proposed_by, decided_by,
                              decided_at, created_at)
    select x.id, ${workspaceId}, x.node, 1, decode(x.title, 'hex'), decode(x.why, 'hex'),
           ${filler}, x.citations, x.status, x.by, x.decider,
           case when x.decider is not null then now() - make_interval(secs => x.age / 2) end,
           now() - make_interval(secs => x.age)
      from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as x(
        id uuid, node uuid, title text, why text, citations jsonb, status text, by uuid,
        decider uuid, age int)`;
  await sql`analyze`;
}, 300_000);
afterAll(() => stack?.stop());

/** One read, timed from the request to its parsed answer. */
async function timed<T>(read: () => Promise<T>): Promise<{ ms: number; result: T }> {
  const started = performance.now();
  const result = await read();
  return { ms: Math.round(performance.now() - started), result };
}

describe("the Files page's reads at the size of a large workspace (DEV-15041)", () => {
  it('seeded what a large workspace holds', async () => {
    const [row] = await stack.adminSql`
      select count(*) filter (where kind = 'file')::int as files,
             count(*) filter (where kind = 'folder')::int as folders,
             count(*) filter (where parent_id = (select id from nodes where path = 'sessions'))::int
               as sessions,
             (select count(*)::int from improvements) as improvements,
             (select count(*)::int from improvements where status = 'pending') as pending,
             (select count(*)::int from memories) as memories
        from nodes`;
    expect(row).toEqual({
      files: 4_200,
      folders: 1_204,
      sessions: 1_300,
      improvements: 4_400,
      pending: 1_000,
      memories: 20_000,
    });
  });

  it(`lists the top level with its file counts under ${BOUND_MS} ms`, async () => {
    const { ms, result } = await timed(() =>
      api.GET('/v1/workspaces/{workspace}/tree', {
        params: { ...kenso, query: { counts: true, limit: 100 } },
      }),
    );
    expect(result.response.status).toBe(200);
    expect(result.data?.children.map((n) => [n.name, n.fileCount])).toEqual([
      ['ken-brain', 900],
      ['research', 1_400],
      ['sessions', 1_300],
      ['website', 600],
    ]);
    expect(ms, `GET tree counts=true at the root took ${ms} ms`).toBeLessThan(BOUND_MS);
  });

  it(`opens the sessions folder, 100 of its 1,300 files a page, under ${BOUND_MS} ms`, async () => {
    const { ms, result } = await timed(() =>
      api.GET('/v1/workspaces/{workspace}/tree', {
        params: { ...kenso, query: { path: 'sessions', counts: true, limit: 100 } },
      }),
    );
    expect(result.response.status).toBe(200);
    expect(result.data?.children).toHaveLength(100);
    expect(result.data?.nextCursor).toEqual(expect.any(String));
    expect(ms, `GET tree path=sessions took ${ms} ms`).toBeLessThan(BOUND_MS);
  });

  it(`reads the 200 newest changes waiting for review under ${BOUND_MS} ms`, async () => {
    const { ms, result } = await timed(() =>
      api.GET('/v1/workspaces/{workspace}/improvements', {
        params: { ...kenso, query: { status: 'pending', limit: 200 } },
      }),
    );
    expect(result.response.status).toBe(200);
    expect(result.data?.data).toHaveLength(200);
    // Six in ten are the loop's, each found through its six memories by id.
    const loops = result.data?.data.filter((item) => item.proposedByKind === 'loop') ?? [];
    expect(loops.length).toBe(120);
    expect(result.data?.nextCursor).toEqual(expect.any(String));
    expect(ms, `GET improvements status=pending took ${ms} ms`).toBeLessThan(BOUND_MS);
  });
});
