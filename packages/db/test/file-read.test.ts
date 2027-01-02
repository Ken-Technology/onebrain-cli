// packages/db/sql/251-file-read.sql: the definer functions getFile reads one file through. Each
// must show a caller exactly what the statement it replaced showed through the policies, for every
// caller, in both workspaces, on every node, and the read must not compute the readable set.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Sql } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

// The tests that compare a function with its statement for every caller on every node send a few
// thousand statements one after another: a few seconds on an idle machine, several times that on
// a loaded CI runner.
vi.setConfig({ testTimeout: 120_000 });

type Name = 'admin' | 'a' | 'b' | 'v' | 'out' | 'aClaude' | 'ciBot';
const NAMES: Name[] = ['admin', 'a', 'b', 'v', 'out', 'aClaude', 'ciBot'];
let database: TestDatabase;
let seed: Sql; // admin: policies do not apply
let app: Sql; // onebrain_app
let ws: string;
let other: string; // a second workspace of the same organization
let loopAgent: string;
const who = {} as Record<Name, string>;
const node: Record<string, string> = {};
const memory: Record<string, string> = {};
const nodeId = (path: string): string => node[path] ?? 'missing node';
const owners: Partial<Record<Name, Name>> = { aClaude: 'a' };
const actsAs = (name: Name) => who[owners[name] ?? name];

const settings = (sql: postgres.TransactionSql, name: Name, workspace: string) =>
  sql`select set_config('app.workspace_id', ${workspace}, true),
             set_config('app.principal_id', ${who[name]}, true),
             set_config('app.acts_as', ${actsAs(name)}, true)`;

/** Runs fn as onebrain_app with the settings withPrincipal sets, for every caller in both workspaces. */
async function everyCaller(
  fn: (sql: postgres.TransactionSql, name: Name, workspace: string) => Promise<void>,
) {
  for (const name of NAMES) {
    for (const workspace of [ws, other]) {
      await app.begin(async (sql) => {
        await settings(sql, name, workspace);
        await fn(sql, name, workspace);
      });
    }
  }
}
const plain = (rows: readonly object[]) => rows.map((row) => ({ ...row }));
// Every node of both workspaces, and an id nobody holds.
const everyNode = () => [...Object.values(node), randomUUID()];
const label = (name: Name, workspace: string, id: string) =>
  `${name} in ${workspace === ws ? 'kenso' : 'kenso-two'} on ${
    Object.entries(node).find(([, value]) => value === id)?.[0] ?? 'nothing'
  }`;

async function addNode(
  path: string,
  opts: {
    access?: 'restricted';
    owner?: Name;
    private?: boolean;
    deleted?: boolean;
    workspace?: string;
    key?: string;
    kind?: 'skill';
  } = {},
) {
  const parts = path.split('/');
  const key = (p: string) => (opts.key ? `${opts.key}:${p}` : p);
  const ancestors = parts.slice(0, -1).map((_, i) => node[key(parts.slice(0, i + 1).join('/'))]);
  const kind = opts.kind ?? (path.endsWith('.md') ? 'file' : 'folder');
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${opts.workspace ?? ws}, ${ancestors.at(-1) ?? null}, ${kind}, ${parts.at(-1) ?? path}, ${path}, ${`{${ancestors.join(',')}}`}::uuid[],
            ${who[opts.owner ?? 'admin']}, ${opts.private ? 'private' : 'workspace'}, ${kind === 'file' ? null : (opts.access ?? 'open')},
            ${kind === 'file' ? null : 'inherit'}, case when ${opts.deleted === true} then now() end)
    returning id`;
  node[key(path)] = row?.id;
}

async function addMemory(
  name: string,
  place: { folder?: string; owner?: Name; workspace?: string },
) {
  const [row] = await seed`
    insert into memories (workspace_id, folder_node_id, owner_principal_id, text_enc, author_principal_id, dedupe_key)
    values (${place.workspace ?? ws}, ${place.folder ? nodeId(place.folder) : null},
            ${place.owner ? who[place.owner] : null}, '\\x00'::bytea, ${who.admin}, ${name})
    returning id`;
  memory[name] = row?.id;
}

const cites = (...refs: string[]) =>
  JSON.stringify(refs.map((ref) => ({ kind: 'memory', ref: memory[ref] ?? ref })));

/**
 * An improvement on `on` and the memory_targets rows that say it cited `targets` in `at` (its own
 * node unless given): what an accept leaves (77-settle-improvement.sql).
 */
async function addImprovement(opts: {
  on: string;
  targets: string[];
  at?: string;
  status?: 'accepted' | 'pending';
  loop?: boolean;
  citations?: string;
  sharedBy?: Name;
  privateTo?: Name;
  reverted?: boolean;
  state?: 'cited' | 'considered';
  workspace?: string;
}) {
  const workspace = opts.workspace ?? ws;
  const [row] = await seed`
    insert into improvements (workspace_id, node_id, base_version, title_enc, why_enc, new_body_enc,
                              status, proposed_by, citations, shared_by, private_to, reverted_at)
    values (${workspace}, ${nodeId(opts.on)}, 1, '\\x00'::bytea, '\\x00'::bytea, '\\x00'::bytea,
            ${opts.status ?? 'accepted'}, ${opts.loop ? loopAgent : who.admin},
            ${opts.citations ?? '[]'}::jsonb, ${opts.sharedBy ? who[opts.sharedBy] : null},
            ${opts.privateTo ? who[opts.privateTo] : null},
            case when ${opts.reverted === true} then now() end)
    returning id`;
  for (const target of opts.targets) {
    await seed`
      insert into memory_targets (workspace_id, memory_id, node_id, state, improvement_id, score)
      values (${workspace}, ${memory[target] ?? 'missing memory'}, ${nodeId(opts.at ?? opts.on)}, ${opts.state ?? 'cited'},
              ${row?.id}, 0.5)`;
  }
}

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app').$client;
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const workspace = async (slug: string) =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id as string;
  ws = await workspace('kenso');
  other = await workspace('kenso-two');
  const people = [
    ['admin', 'admin'],
    ['a', 'editor'],
    ['b', 'editor'],
    ['v', 'viewer'],
    ['out', null],
  ] as const;
  for (const [name, role] of people) {
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    who[name] = person?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who[name]}, ${role})`;
    }
  }
  await seed`insert into workspace_members (workspace_id, principal_id, role)
             values (${other}, ${who.admin}, 'admin'), (${other}, ${who.v}, 'viewer')`;
  for (const [name, owner] of [
    ['aClaude', 'a'],
    ['ciBot', null],
  ] as const) {
    const [agent] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner ? who[owner] : null}) returning id`;
    who[name] = agent?.id;
  }
  const [loop] = await seed`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'one-brain', ${ws}, 'workspace') returning id`;
  loopAgent = loop?.id;
  await seed`insert into loop_settings (workspace_id, agent_id) values (${ws}, ${loopAgent})`;
  const [team] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'acme-team') returning id`;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team?.id}, ${who.a})`;

  await addNode('clients');
  await addNode('clients/acme', { access: 'restricted' });
  await addNode('clients/acme/overview.md');
  await addNode('clients/acme/deals', { access: 'restricted' });
  await addNode('clients/acme/deals/one.md');
  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('notes/gone.md', { deleted: true });
  await addNode('me', { owner: 'a', private: true });
  await addNode('me/notes.md', { owner: 'a', private: true });
  await addNode('me', { owner: 'b', private: true, key: 'b' });
  await addNode('me/notes.md', { owner: 'b', private: true, key: 'b' });
  await addNode('ops', { access: 'restricted' });
  await addNode('ops/runbook.md');
  await addNode('old', { deleted: true });
  await addNode('old/x.md');
  await addNode('playbook', { kind: 'skill' });
  await addNode('playbook/SKILL.md');
  await addNode('vault', { kind: 'skill', access: 'restricted' });
  await addNode('vault/run.md');
  await addNode('notes', { workspace: other, key: 'two' });
  await addNode('notes/two.md', { workspace: other, key: 'two' });
  await addNode('locked', { workspace: other, key: 'two', access: 'restricted' });
  await addNode('locked/key.md', { workspace: other, key: 'two' });
  const grant = (path: string, kind: string, grantee: string, role: string) =>
    seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${nodeId(path)}, ${kind}, ${grantee}, ${role})`;
  await grant('clients/acme', 'group', team?.id, 'edit');
  await grant('ops', 'principal', who.ciBot, 'view');
  await grant('ops/runbook.md', 'principal', who.b, 'edit');
  await grant('clients/acme/deals/one.md', 'principal', who.v, 'view');
  await grant('vault/run.md', 'principal', who.v, 'view'); // the file, not the skill above it

  // Version 1 of every file, a version 2 of three, and current_version at the latest.
  await seed`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
    select n.workspace_id, n.id, 1, '\\x01'::bytea, 'h1', 'create', ${who.admin}, 'rest', length(n.path)
      from nodes n where n.kind = 'file'`;
  await seed`
    insert into file_versions (workspace_id, node_id, version, body_enc, body_hash, change_kind, author_principal_id, via, size_bytes)
    select n.workspace_id, n.id, 2, '\\x02'::bytea, 'h2', 'edit', ${who.a}, 'mcp', 2 * length(n.path)
      from nodes n where n.id in ${seed([nodeId('notes/team.md'), nodeId('clients/acme/overview.md'), nodeId('vault/run.md')])}`;
  await seed`
    update nodes n set current_version = (select max(version) from file_versions v where v.node_id = n.id)
     where n.kind = 'file'`;
  const blob = (path: string, version: number) => seed`
    insert into file_blobs (workspace_id, node_id, version, media_type, size_bytes, bytes_hash, store_key, created_by)
    select workspace_id, id, ${version}, 'application/pdf', ${100 + version}, ${`b-${path}-${version}`}, ${`${path}/${version}`}, ${who.admin}
      from nodes where id = ${nodeId(path)}`;
  await blob('notes/team.md', 1);
  await blob('ops/runbook.md', 1);
  await blob('vault/run.md', 2);
  await blob('clients/acme/deals/one.md', 1);
  await blob('two:notes/two.md', 1);
  const meta = (path: string, reviewBy: string) => seed`
    insert into node_meta (node_id, workspace_id, review_by, updated_by)
    select id, workspace_id, ${reviewBy}::date, ${who.admin} from nodes where id = ${nodeId(path)}`;
  await meta('notes/team.md', '2020-01-01'); // overdue
  await meta('clients/acme/overview.md', '2999-01-01');
  await meta('vault/run.md', '2020-01-01');
  const usage = (kind: string, path: string, n: number) => seed`
    insert into item_usage (workspace_id, item_kind, item_id, shown, reads, cited, acted_ok, acted_failed, useful, wrong, wrong_principals, reach, last_used_at)
    select workspace_id, ${kind}, id, ${n}, ${n + 1}, ${n + 2}, ${n + 3}, ${n + 4}, ${n + 5}, ${n + 6}, ${`{${who.b},${who.a},${who.aClaude}}`}::uuid[], ${n + 7}, now() - make_interval(days => ${n})
      from nodes where id = ${nodeId(path)}`; // wrong_principals: b, and a with a's agent: two readers (task 221)
  await usage('file', 'notes/team.md', 1);
  await usage('skill', 'playbook/SKILL.md', 2);
  await usage('file', 'playbook/SKILL.md', 3); // not the kind a file in a skill is counted under
  await usage('skill', 'vault/run.md', 4); // a caller who reads the skill counts this one
  await usage('file', 'vault/run.md', 5); // and one who reads only the file, this one
  await usage('file', 'ops/runbook.md', 6);
  await usage('file', 'me/notes.md', 7);
  await usage('file', 'two:notes/two.md', 8);

  for (let i = 1; i <= 14; i += 1) await addMemory(`notes${i}`, { folder: 'notes' });
  await addMemory('acme', { folder: 'clients/acme' });
  await addMemory('ops', { folder: 'ops' });
  await addMemory('aPrivate', { owner: 'a' });
  await addMemory('aPrivate2', { owner: 'a' });
  await addMemory('bPrivate', { owner: 'b' });
  await addMemory('aMe', { folder: 'me', owner: 'a' }); // in a's private folder
  await addMemory('old', { folder: 'old' }); // in a deleted folder
  await addMemory('two', { folder: 'two:notes', workspace: other });
  await addMemory('twoLocked', { folder: 'two:locked', workspace: other });
  // In this order the rows are created a little apart: the sources sort by created_at, then id.
  await addImprovement({ on: 'notes/team.md', targets: ['notes1', 'aPrivate', 'aMe', 'bPrivate'] });
  await addImprovement({ on: 'notes/team.md', targets: ['acme', 'ops', 'old'] });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes2'],
    loop: true,
    citations: cites('notes2'),
  });
  // The loop's proposal that also cites a memory in clients/acme: hidden from whoever cannot read it.
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes3'],
    loop: true,
    citations: cites('notes3', 'acme'),
  });
  // Citing a memory that is gone, or a ref that is not an id: hidden from everyone.
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes4'],
    loop: true,
    citations: cites('notes4', randomUUID()),
  });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes5'],
    loop: true,
    citations: cites('notes5', 'not-an-id'),
  });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes6'],
    loop: true,
    citations: JSON.stringify([
      { kind: 'memory', ref: memory.notes6 },
      { kind: 'source', ref: 'x' },
    ]),
  });
  // Shared by its owner: shown while every memory it cites exists, readable or not.
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes7'],
    loop: true,
    sharedBy: 'a',
    citations: cites('notes7', 'aPrivate2'),
  });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes8'],
    loop: true,
    sharedBy: 'a',
    citations: cites('notes8', randomUUID()),
  });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes9'],
    loop: true,
    privateTo: 'a',
    citations: cites('notes9'),
  });
  await addImprovement({ on: 'notes/team.md', targets: ['notes10'], status: 'pending' });
  await addImprovement({ on: 'notes/team.md', targets: ['notes11'], reverted: true });
  await addImprovement({
    on: 'notes/team.md',
    targets: ['notes12'],
    loop: true,
    citations: '{"kind":"memory"}',
  });
  await addImprovement({ on: 'notes/team.md', targets: ['notes13'], state: 'considered' });
  // An improvement on another node than the target's: shown with that node.
  await addImprovement({ on: 'ops/runbook.md', at: 'notes/team.md', targets: ['notes14'] });
  await addImprovement({ on: 'clients/acme/overview.md', targets: ['acme', 'notes1', 'bPrivate'] });
  await addImprovement({ on: 'ops/runbook.md', targets: ['ops', 'notes1', 'aPrivate'] });
  await addImprovement({ on: 'vault/run.md', targets: ['notes1', 'ops'] });
  await addImprovement({ on: 'notes/gone.md', targets: ['notes1'] });
  await addImprovement({ on: 'old/x.md', targets: ['notes1'] });
  await addImprovement({ on: 'me/notes.md', targets: ['aPrivate', 'notes1'] });
  await addImprovement({ on: 'two:notes/two.md', targets: ['two', 'twoLocked'], workspace: other });
});
afterAll(async () => {
  await database?.drop(); // closes both pools, then drops the database
});

describe('file_version_at', () => {
  it('gives every caller the row file_versions showed through its policy', async () => {
    let seen = 0;
    await everyCaller(async (sql, name, workspace) => {
      for (const id of everyNode()) {
        for (const version of [0, 1, 2, 3]) {
          const through = await sql`
            select * from file_versions where node_id = ${id} and version = ${version}`;
          const direct = await sql`select * from file_version_at(${id}, ${version})`;
          expect(plain(direct), `${label(name, workspace, id)} v${version}`).toEqual(
            plain(through),
          );
          seen += through.length;
        }
      }
    });
    expect(seen).toBeGreaterThan(30); // not a comparison of empty answers
  });
});

describe('file_original_at', () => {
  it("gives every caller the original loadOriginal's statement found through the policy", async () => {
    let seen = 0;
    await everyCaller(async (sql, name, workspace) => {
      for (const id of everyNode()) {
        for (const version of [0, 1, 2, 3]) {
          const through = await sql`
            select version, media_type, size_bytes from file_blobs
             where node_id = ${id} and version <= ${version}
             order by version desc limit 1`;
          const direct = await sql`select * from file_original_at(${id}, ${version})`;
          expect(plain(direct), `${label(name, workspace, id)} v${version}`).toEqual(
            plain(through),
          );
          seen += through.length;
        }
      }
    });
    expect(seen).toBeGreaterThan(20);
  });
});

describe('file_why', () => {
  // A reverifyDays a server may set; getFile passes its own. The default counts no age (thresholds.ts).
  const REVERIFY_DAYS = 90;
  // fileWhy's three statements as they were (why/file.ts, salience/factors.ts, why/memory.ts),
  // overdue as overdueFile (salience/factors.ts) states it since task 194, and wrong as it counts
  // an agent as the person it acts for since task 221.
  async function throughPolicies(sql: postgres.TransactionSql, id: string) {
    const [file] = await sql`
      select exists (select 1 from nodes s
                      where s.workspace_id = n.workspace_id and s.id = any(n.ancestors)
                        and s.kind = 'skill') as in_skill
        from nodes n
       where n.id = ${id} and n.workspace_id = (select app_workspace_id())
         and n.kind = 'file' and n.deleted_at is null`;
    if (!file) return [];
    const kind = file.in_skill ? 'skill' : 'file';
    const [facts] = await sql`
      select n.created_at,
             (n.kind = 'file'
              and (coalesce(nm.review_by < (now() at time zone 'utc')::date, false)
                   or coalesce(nm.reviewed_at, n.created_at)
                      <= now() - make_interval(days => ${REVERIFY_DAYS}::int))) as overdue,
             coalesce(u.reads + u.cited + u.useful, 0)::int as uses, u.last_used_at,
             coalesce(u.reach, 0)::int as reach, 0 as acted_ok,
             (select count(distinct coalesce(p.owner_principal_id, w))
                from unnest(u.wrong_principals) w left join principals p on p.id = w)::int as wrong
        from (select distinct * from unnest(${`{${kind}}`}::text[], ${`{${id}}`}::uuid[]) as x(kind, id)) r
        join nodes n on n.id = r.id
        left join node_meta nm on nm.workspace_id = n.workspace_id and nm.node_id = n.id
        left join item_usage u
          on u.workspace_id = n.workspace_id and u.item_kind = r.kind and u.item_id = n.id
       where n.workspace_id = (select app_workspace_id()) and n.deleted_at is null`;
    if (!facts) return [];
    const [counts] = await sql`
      select shown, reads, cited from item_usage
       where workspace_id = (select app_workspace_id())
         and item_kind = ${kind} and item_id = ${id}`;
    return [
      {
        in_skill: file.in_skill,
        ...facts,
        shown: counts?.shown ?? 0,
        reads: counts?.reads ?? 0,
        cited: counts?.cited ?? 0,
      },
    ];
  }

  it('gives every caller what the three statements gave through the policies', async () => {
    let seen = 0;
    await everyCaller(async (sql, name, workspace) => {
      for (const id of everyNode()) {
        const direct = await sql`select * from file_why(${id}, ${REVERIFY_DAYS})`;
        expect(plain(direct), label(name, workspace, id)).toEqual(await throughPolicies(sql, id));
        seen += direct.length;
      }
    });
    expect(seen).toBeGreaterThan(20);
  });

  it('weighs a file in a skill as a skill only for a caller who reads the skill', async () => {
    const facts = (name: Name) =>
      app.begin(async (sql) => {
        await settings(sql, name, ws);
        return plain(
          await sql`select in_skill, reads, overdue
                      from file_why(${nodeId('vault/run.md')}, ${REVERIFY_DAYS})`,
        );
      });
    expect(await facts('admin')).toEqual([{ in_skill: true, reads: 5, overdue: true }]);
    expect(await facts('v')).toEqual([{ in_skill: false, reads: 6, overdue: true }]);
    expect(await facts('b')).toEqual([]);
  });

  // Task 194 (F9): the rule the loop picks files to check by (dueFile), which renewReview leaves
  // with no review date when no cadence is set.
  it('says overdue for a file last reviewed, else created, reverifyDays or more ago', async () => {
    const id = nodeId('ops/runbook.md');
    const overdue = (days: number) =>
      app.begin(async (sql) => {
        await settings(sql, 'admin', ws);
        const [row] = await sql`select overdue from file_why(${id}, ${days})`;
        return row?.overdue;
      });
    expect(await overdue(REVERIFY_DAYS)).toBe(false);
    await seed`
      insert into node_meta (node_id, workspace_id, reviewed_at, updated_by)
      values (${id}, ${ws}, now() - interval '100 days', ${who.admin})`;
    try {
      expect(await overdue(REVERIFY_DAYS)).toBe(true);
      expect(await overdue(120)).toBe(false);
      await seed`update node_meta set reviewed_at = null where node_id = ${id}`;
      await seed`update nodes set created_at = now() - interval '100 days' where id = ${id}`;
      expect(await overdue(REVERIFY_DAYS)).toBe(true);
    } finally {
      await seed`delete from node_meta where node_id = ${id}`;
      await seed`update nodes set created_at = now() where id = ${id}`;
    }
  });
});

describe('file_cited_memories', () => {
  // fileWhy's statement as it was, with visibleTo (packages/domain/src/memories/shape.ts).
  const throughPolicies = (
    sql: postgres.TransactionSql,
    id: string,
    actsAsId: string,
    limit = 20,
  ) => sql`
    select m.id, m.created_at as at, n.path as folder
      from memories m
      left join nodes n on n.id = m.folder_node_id
     where m.id in (select t.memory_id
                      from memory_targets t
                      join improvements i
                        on i.workspace_id = t.workspace_id and i.id = t.improvement_id
                     where t.workspace_id = (select app_workspace_id()) and t.node_id = ${id}
                       and t.state = 'cited' and i.status = 'accepted' and i.reverted_at is null)
       and ((m.folder_node_id is null and m.owner_principal_id = ${actsAsId})
            or (m.folder_node_id is not null
                and (n.visibility = 'workspace' or n.owner_principal_id = ${actsAsId})))
     order by m.created_at, m.id
     limit ${limit}::int`;
  // requirePath (packages/domain/src/agents/scopes.ts) for a memory's folder: a private memory has
  // none, so it is outside every prefix.
  const onPath = (prefix: string | null, folder: string | null) =>
    !prefix || (folder !== null && (folder === prefix || folder.startsWith(`${prefix}/`)));

  it('gives every caller the memories the statement gave through the policies, in its order', async () => {
    let seen = 0;
    await everyCaller(async (sql, name, workspace) => {
      for (const id of everyNode()) {
        const through = await throughPolicies(sql, id, actsAs(name));
        const direct = await sql`select * from file_cited_memories(${id}, null, 20)`;
        expect(plain(direct), label(name, workspace, id)).toEqual(plain(through));
        seen += direct.length;
      }
    });
    expect(seen).toBeGreaterThan(40);
  });

  it("keeps to a key's path prefix before the limit, for every caller", async () => {
    // With a limit of 3 the first rows of notes/team.md are all in notes: a prefix taken after
    // the limit would leave clients/acme, me and ops nothing.
    const LIMIT = 3;
    const prefixes = ['', 'notes', 'note', 'clients', 'clients/acme', 'me', 'ops'];
    // Only the nodes something cites: every other node answers nothing with or without a prefix,
    // and the test above already holds the function to none for those.
    const rows = await seed`select distinct node_id from memory_targets where state = 'cited'`;
    const cited = rows.map((row) => row.node_id as string);
    expect(cited.length).toBeGreaterThan(1);
    let seen = 0;
    await everyCaller(async (sql, name, workspace) => {
      for (const id of cited) {
        const every = await throughPolicies(sql, id, actsAs(name), 1000);
        // A prefix only narrows: with no row at all, the test above holds the function to none.
        if (every.length === 0) continue;
        for (const prefix of prefixes) {
          const want = plain(every.filter((row) => onPath(prefix, row.folder)).slice(0, LIMIT));
          const direct = await sql`select * from file_cited_memories(${id}, ${prefix}, ${LIMIT})`;
          expect(plain(direct), `${label(name, workspace, id)} under '${prefix}'`).toEqual(want);
          seen += direct.length;
        }
      }
    });
    expect(seen).toBeGreaterThan(40);
    const under = (name: Name, prefix: string) =>
      app.begin(async (sql) => {
        await settings(sql, name, ws);
        const rows = await sql`
          select id from file_cited_memories(${nodeId('notes/team.md')}, ${prefix}, ${LIMIT})`;
        const names = Object.fromEntries(Object.entries(memory).map(([key, id]) => [id, key]));
        return rows.map((row) => names[row.id]);
      });
    expect(await under('a', 'clients/acme')).toEqual(['acme']);
    expect(await under('a', 'clients')).toEqual(['acme']);
    expect(await under('a', 'me')).toEqual(['aMe']);
    expect(await under('a', 'note')).toEqual([]);
    expect(await under('b', 'ops')).toEqual([]); // b reads ops/runbook.md, not the folder
  });

  it('keeps the limit', async () => {
    const rows = await app.begin(async (sql) => {
      await settings(sql, 'admin', ws);
      return sql`select id from file_cited_memories(${nodeId('notes/team.md')}, null, 2)`;
    });
    expect(rows).toHaveLength(2);
  });

  it("hides a loop proposal's citations as the improvements policy hides the proposal", async () => {
    const cited = (name: Name) =>
      app.begin(async (sql) => {
        await settings(sql, name, ws);
        const rows =
          await sql`select id from file_cited_memories(${nodeId('notes/team.md')}, null, 50)`;
        const names = Object.fromEntries(Object.entries(memory).map(([key, id]) => [id, key]));
        return rows.map((row) => names[row.id]).sort();
      });
    // a reads clients/acme and its own private memories; v reads neither, nor ops.
    expect(await cited('a')).toEqual(
      [
        'acme',
        'aMe',
        'aPrivate',
        'notes1',
        'notes12',
        'notes2',
        'notes3',
        'notes6',
        'notes7',
        'notes9',
      ].sort(),
    );
    expect(await cited('aClaude')).toEqual(await cited('a'));
    expect(await cited('v')).toEqual(['notes1', 'notes12', 'notes2', 'notes6', 'notes7'].sort());
    // b reads ops/runbook.md, the node of the proposal that cited notes14 here.
    expect(await cited('b')).toEqual(
      ['bPrivate', 'notes1', 'notes12', 'notes14', 'notes2', 'notes6', 'notes7'].sort(),
    );
    expect(await cited('out')).toEqual([]);
  });
});

describe('record_file_read', () => {
  type Outcome = { code: string } | { row: Record<string, unknown> };
  // Commits what it wrote, and reads it back as the admin: the app role cannot read usage_events.
  async function outcome(
    name: Name,
    workspace: string,
    insert: (sql: postgres.TransactionSql, request: string) => Promise<unknown>,
  ): Promise<Outcome> {
    const request = randomUUID();
    try {
      await app.begin(async (sql) => {
        await settings(sql, name, workspace);
        await insert(sql, request);
      });
    } catch (error) {
      return { code: (error as { code?: string }).code ?? 'unknown' };
    }
    const rows = await seed`
      select workspace_id, item_kind, item_id, principal_id, event from usage_events
       where request_id = ${request}`;
    await seed`delete from usage_events where request_id = ${request}`;
    expect(rows).toHaveLength(1);
    return { row: { ...rows[0] } };
  }

  it("writes the row the caller's insert wrote through the policy, and refuses what it refused", async () => {
    let written = 0;
    let skills = 0;
    for (const name of NAMES) {
      for (const workspace of [ws, other]) {
        for (const id of everyNode()) {
          // The kind as getFile read it through the policies (DEV-15055): a skill the caller reads
          // above the file makes it a skill.
          const through = await outcome(
            name,
            workspace,
            (sql, request) => sql`
            insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, request_id)
            select ${workspace}::uuid,
                   case when exists (select 1 from nodes n join nodes s
                                       on s.workspace_id = n.workspace_id and s.id = any(n.ancestors)
                                      and s.kind = 'skill'
                                    where n.id = ${id}::uuid)
                        then 'skill' else 'file' end,
                   ${id}::uuid, ${who[name]}::uuid, 'read', ${request}::uuid`,
          );
          const direct = await outcome(
            name,
            workspace,
            (sql, request) => sql`select record_file_read(${id}, ${request})`,
          );
          expect(direct, label(name, workspace, id)).toEqual(through);
          if ('row' in direct) written += 1;
          if ('row' in direct && direct.row.item_kind === 'skill') skills += 1;
        }
      }
    }
    expect(written).toBeGreaterThan(20);
    expect(skills).toBeGreaterThan(0);
  });
});

describe('file_item_kind', () => {
  it('answers the kind getFile read through the policies, for every caller and node', async () => {
    const kinds = new Set<string>();
    for (const name of NAMES) {
      for (const workspace of [ws, other]) {
        for (const id of everyNode()) {
          await app.begin(async (sql) => {
            await settings(sql, name, workspace);
            const [through] = await sql`
              select case when exists (select 1 from nodes n join nodes s
                                         on s.workspace_id = n.workspace_id
                                        and s.id = any(n.ancestors) and s.kind = 'skill'
                                      where n.id = ${id}::uuid)
                          then 'skill' else 'file' end as kind`;
            const [direct] = await sql`select file_item_kind(${id}::uuid) as kind`;
            expect(direct?.kind, label(name, workspace, id)).toBe(through?.kind);
            kinds.add(String(direct?.kind));
          });
        }
      }
    }
    expect([...kinds].sort()).toEqual(['file', 'skill']);
  });
});

describe('the six functions', () => {
  const FUNCTIONS = [
    'file_version_at(uuid, integer)',
    'file_original_at(uuid, integer)',
    'file_item_kind(uuid)',
    'record_file_read(uuid, uuid)',
    'file_why(uuid, integer)',
    'file_cited_memories(uuid, text, integer)',
  ];

  it('are for the API role alone', async () => {
    for (const fn of FUNCTIONS) {
      const [row] = await seed`
        select has_function_privilege('onebrain_app', ${fn}, 'execute') as app,
               has_function_privilege('onebrain_worker', ${fn}, 'execute') as worker,
               has_function_privilege('onebrain_loop', ${fn}, 'execute') as loop,
               has_function_privilege('public', ${fn}, 'execute') as public`;
      expect({ ...row }, fn).toEqual({ app: true, worker: false, loop: false, public: false });
    }
  });

  it('read without computing the readable set', async () => {
    // readable_node_ids_now() is the one pass over the workspace (102-readable-once.sql). For the
    // length of this test it refuses: the policies' statement fails, the functions do not.
    const file = readFileSync(new URL('../sql/102-readable-once.sql', import.meta.url), 'utf8');
    const original = /create or replace function readable_node_ids_now\(\)[\s\S]*?\n\$\$;/.exec(
      file,
    )?.[0];
    if (!original?.includes('v_gone uuid[]')) {
      throw new Error('102-readable-once.sql has changed shape');
    }
    await seed.unsafe(`
      create or replace function readable_node_ids_now() returns uuid[]
      language plpgsql stable security definer set search_path = public, pg_temp as $$
      begin
        raise exception 'the readable set was computed';
      end $$`);
    try {
      // The admin by role, v by a grant on the file inside a restricted skill.
      for (const [name, cited] of [
        ['admin', 2],
        ['v', 1],
      ] as const) {
        await app.begin(async (sql) => {
          await settings(sql, name, ws);
          const id = nodeId('vault/run.md');
          await expect(
            sql.savepoint((inner) => inner`select * from file_versions where node_id = ${id}`),
          ).rejects.toThrow('the readable set was computed');
          expect(await sql`select * from file_version_at(${id}, 1)`, name).toHaveLength(1);
          expect(await sql`select * from file_original_at(${id}, 2)`, name).toHaveLength(1);
          expect(await sql`select * from file_why(${id}, 90)`, name).toHaveLength(1);
          expect(await sql`select * from file_cited_memories(${id}, null, 20)`, name).toHaveLength(
            cited,
          );
          expect(await sql`select file_item_kind(${id}) as kind`, name).toEqual([
            { kind: name === 'admin' ? 'skill' : 'file' },
          ]);
          await sql`select record_file_read(${id}, ${randomUUID()})`;
        });
      }
    } finally {
      await seed.unsafe(original);
    }
  });
});
