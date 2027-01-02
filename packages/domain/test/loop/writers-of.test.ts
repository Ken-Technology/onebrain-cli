// writers_of (packages/db/sql/95-writers-of.sql) against can_write (30-access.sql), as
// readers-of.test.ts holds readers_of to the read policy: every caller the API gives a transaction,
// on every node of a fixture tree.
import { randomUUID } from 'node:crypto';
import { type Caller, type Db, type Sql, type Tx, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testCaller } from '../helpers.ts';

type Person = 'admin' | 'a' | 'b' | 'v' | 'lead' | 'removed' | 'gone' | 'out';
type Name = Person | 'aClaude' | 'ciBot' | 'viewBot';

// Everyone the API gives a transaction on the workspace, with the role their caller carries.
const SIGNED_IN: [Name, Caller['role']][] = [
  ['admin', 'admin'],
  ['a', 'editor'], // in acme-team, which may edit clients/acme
  ['b', 'editor'], // in no group; view on one file, edit on another
  ['v', 'viewer'],
  ['lead', 'viewer'], // a viewer who was granted manage on clients/acme/legal
  ['aClaude', 'editor'], // a's agent: writes as a
  ['ciBot', null], // workspace-owned, edit on ops
  ['viewBot', null], // workspace-owned, view on ops
];

let database: TestDatabase;
let seed: Sql; // superuser: policies do not apply
let app: Db;
let loop: Db;
let worker: Db;
let ws: string;
let otherWs: string;
let otherNode: string;
let stranger: string;
const who = {} as Record<Name, string>;
const node: Record<string, string> = {}; // by path; a private node by '<owner>:<path>'

const id = (key: string): string => {
  const found = node[key];
  if (!found) throw new Error(`No node ${key} in the fixture`);
  return found;
};
const nameOf = (principal: string): string =>
  (Object.keys(who) as Name[]).find((name) => who[name] === principal) ?? principal;

function callerOf(name: Name): Caller {
  const owner = name === 'aClaude' ? who.a : null;
  return testCaller({
    principalId: who[name],
    kind: name === 'aClaude' || name === 'ciBot' || name === 'viewBot' ? 'agent' : 'user',
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role: SIGNED_IN.find(([signedIn]) => signedIn === name)?.[1] ?? null,
    ownerPrincipalId: owner,
    actsAs: owner ?? who[name],
  });
}

const writersOf = async (tx: Tx, nodeId: string | null): Promise<string[]> => {
  const rows = await tx.execute<{ ids: string[] }>(sql`select writers_of(${nodeId}::uuid) as ids`);
  return rows[0]?.ids ?? [];
};
// Asked as v, who writes nothing: the answer does not depend on who asks.
const writers = (key: string) =>
  withPrincipal(app, callerOf('v'), async (tx) =>
    (await writersOf(tx, id(key))).map(nameOf).sort(),
  );
/** A transaction on a role's own connection with only the workspace set, as a job has it. */
const inWorkspace = <T>(db: Db, workspace: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${workspace}, true)`);
    return fn(tx);
  });
const pgCode = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error;
    return (cause as { code?: string }).code ?? 'no code';
  }
};

async function addNode(
  path: string,
  opts: { access?: 'restricted'; privateTo?: Person; deleted?: boolean } = {},
) {
  const key = (p: string) => (opts.privateTo ? `${opts.privateTo}:${p}` : p);
  const parts = path.split('/');
  const ancestors = parts.slice(0, -1).map((_, i) => id(key(parts.slice(0, i + 1).join('/'))));
  const kind = path.endsWith('.md') ? 'file' : 'folder';
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
    values (${ws}, ${ancestors.at(-1) ?? null}, ${kind}, ${parts.at(-1) ?? path}, ${path}, ${`{${ancestors.join(',')}}`}::uuid[],
            ${who[opts.privateTo ?? 'admin']}, ${opts.privateTo ? 'private' : 'workspace'},
            ${kind === 'folder' ? (opts.access ?? 'open') : null}, ${kind === 'folder' ? 'inherit' : null},
            case when ${opts.deleted === true} then now() end)
    returning id`;
  node[key(path)] = row?.id;
}
const grant = (key: string, kind: 'principal' | 'group', grantee: string, role: string) =>
  seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
       values (${ws}, ${id(key)}, ${kind}, ${grantee}, ${role})`;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = database.connect('admin').$client;
  app = database.connect('app');
  loop = database.connect('loop');
  worker = database.connect('worker');
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const workspace = async (slug: string): Promise<string> =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id;
  ws = await workspace('kenso');

  const people: [Person, string | null][] = [
    ['admin', 'admin'],
    ['a', 'editor'],
    ['b', 'editor'],
    ['v', 'viewer'],
    ['lead', 'viewer'],
    ['removed', null], // was a member: a group row and an edit grant left behind
    ['gone', 'editor'], // still a member row, but the principal is deleted
    ['out', null], // never a member, with an edit grant
  ];
  for (const [name, role] of people) {
    const [person] = await seed`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    who[name] = person?.id;
    if (role) {
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who[name]}, ${role})`;
    }
  }
  await seed`update principals set deleted_at = now() where id = ${who.gone}`;
  const agents: [Name, Person | null][] = [
    ['aClaude', 'a'],
    ['ciBot', null],
    ['viewBot', null],
  ];
  for (const [name, owner] of agents) {
    const [agent] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner ? who[owner] : null}) returning id`;
    who[name] = agent?.id;
  }
  const [team] =
    await seed`insert into groups (workspace_id, name) values (${ws}, 'acme-team') returning id`;
  for (const member of ['a', 'removed'] as const) {
    await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team?.id}, ${who[member]})`;
  }

  await addNode('notes'); // open
  await addNode('notes/team.md');
  await addNode('notes/gone.md', { deleted: true });
  await addNode('clients'); // open
  await addNode('clients/acme', { access: 'restricted' });
  await addNode('clients/acme/overview.md');
  await addNode('clients/acme/pricing.md');
  await addNode('clients/acme/legal', { access: 'restricted' });
  await addNode('clients/acme/legal/contract.md');
  await addNode('ops', { access: 'restricted' });
  await addNode('ops/runbook.md');
  await addNode('vault', { access: 'restricted' }); // no grant: admins only
  await addNode('vault/secret.md');
  await addNode('old', { deleted: true });
  await addNode('old/x.md'); // not deleted itself, under a deleted folder
  for (const [owner, file] of [
    ['a', 'notes.md'],
    ['b', 'journal.md'],
    ['gone', 'old-notes.md'], // a deleted principal's own me/: nobody writes it
  ] as const) {
    await addNode('me', { privateTo: owner });
    await addNode(`me/${file}`, { privateTo: owner });
  }

  await grant('clients/acme', 'group', team?.id, 'edit'); // granted edit
  await grant('clients/acme/pricing.md', 'principal', who.b, 'view'); // granted view: reads, never writes
  await grant('clients/acme/legal', 'principal', who.lead, 'manage');
  await grant('ops', 'principal', who.ciBot, 'edit');
  await grant('ops', 'principal', who.viewBot, 'view');
  await grant('ops', 'principal', who.aClaude, 'edit'); // to an owned agent: it gives nothing
  await grant('ops/runbook.md', 'principal', who.b, 'edit'); // one file, one person
  await grant('notes', 'principal', who.out, 'edit'); // to someone who is not a member
  await grant('notes', 'principal', who.removed, 'edit'); // left behind
  await grant('a:me', 'principal', who.b, 'edit'); // under me/ a grant does not count

  otherWs = await workspace('other');
  const [person] = await seed`
    insert into principals (kind, email, display_name) values ('user', 'stranger@test', 'stranger') returning id`;
  stranger = person?.id;
  await seed`insert into workspace_members (workspace_id, principal_id, role) values (${otherWs}, ${stranger}, 'admin')`;
  const [folder] = await seed`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
    values (${otherWs}, 'folder', 'notes', 'notes', ${stranger}, 'open', 'inherit') returning id`;
  otherNode = folder?.id;
});
afterAll(async () => {
  await database?.drop();
});

describe('writers_of', () => {
  it('lists a principal exactly when can_write lets it write the node', async () => {
    const listed: Record<string, string[]> = {};
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      for (const [key, nodeId] of Object.entries(node)) {
        listed[key] = await writersOf(tx, nodeId);
      }
    });
    let writable = 0;
    for (const [name] of SIGNED_IN) {
      const caller = callerOf(name);
      const byCanWrite = await withPrincipal(app, caller, async (tx) => {
        const answers: Record<string, boolean> = {};
        for (const [key, nodeId] of Object.entries(node)) {
          const [row] = await tx.execute<{ ok: boolean }>(
            sql`select can_write(${nodeId}::uuid) as ok`,
          );
          answers[key] = row?.ok === true;
        }
        return answers;
      });
      for (const key of Object.keys(node)) {
        // An owned agent is listed through its person: actsAs.
        expect(listed[key]?.includes(caller.actsAs), `${name} on ${key}`).toBe(byCanWrite[key]);
        if (byCanWrite[key]) writable += 1;
      }
    }
    expect(writable).toBeGreaterThan(20); // the comparison is not of two empty answers
  });

  it('lists nobody who cannot open a transaction on the workspace as themselves', async () => {
    const allowed = new Set(SIGNED_IN.map(([name]) => callerOf(name).actsAs));
    expect(allowed.has(who.aClaude)).toBe(false);
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      for (const [key, nodeId] of Object.entries(node)) {
        for (const writer of await writersOf(tx, nodeId)) {
          expect(allowed.has(writer), `${nameOf(writer)} on ${key}`).toBe(true);
        }
      }
    });
  });

  it('returns these writers for these nodes', async () => {
    const editors = ['a', 'admin', 'b']; // not the viewers, not out or removed with their grants
    expect(await writers('notes')).toEqual(editors); // open
    expect(await writers('notes/team.md')).toEqual(editors);
    expect(await writers('clients')).toEqual(editors);
    expect(await writers('clients/acme')).toEqual(['a', 'admin']); // restricted: the group's edit
    expect(await writers('clients/acme/overview.md')).toEqual(['a', 'admin']);
    expect(await writers('clients/acme/pricing.md')).toEqual(['a', 'admin']); // b's grant is view
    expect(await writers('clients/acme/legal/contract.md')).toEqual(['a', 'admin', 'lead']); // manage writes
    expect(await writers('ops')).toEqual(['admin', 'ciBot']); // a workspace agent's edit, not view
    expect(await writers('ops/runbook.md')).toEqual(['admin', 'b', 'ciBot']);
    expect(await writers('vault/secret.md')).toEqual(['admin']);
    expect(await writers('a:me/notes.md')).toEqual(['a']); // private: not the admin, not b's grant
    expect(await writers('b:me')).toEqual(['b']);
    expect(await writers('gone:me/old-notes.md')).toEqual([]); // its owner cannot sign in
  });

  it('returns the ids sorted, without repeats', async () => {
    const ids = await withPrincipal(app, callerOf('admin'), (tx) =>
      writersOf(tx, id('ops/runbook.md')),
    );
    expect(ids).toHaveLength(3);
    expect(ids).toEqual([...new Set(ids)].sort());
  });

  it('is empty for a deleted node, a node under a deleted folder, another workspace, an unknown id and null', async () => {
    expect(await writers('notes/gone.md')).toEqual([]);
    expect(await writers('old')).toEqual([]);
    expect(await writers('old/x.md')).toEqual([]);
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      expect(await writersOf(tx, otherNode)).toEqual([]);
      expect(await writersOf(tx, randomUUID())).toEqual([]);
      expect(await writersOf(tx, null)).toEqual([]);
    });
    // The same node, asked in its own workspace: the setting decides, nothing else.
    expect(await inWorkspace(loop, otherWs, (tx) => writersOf(tx, otherNode))).toEqual([stranger]);
    expect(await inWorkspace(loop, otherWs, (tx) => writersOf(tx, id('notes')))).toEqual([]);
  });

  it("does not count another workspace's group that a grant names", async () => {
    // Nothing in the database stops such a grant: grants.grantee_id has no foreign key. The two groups
    // have the same members, so only the workspace they are in tells them apart.
    const group = async (workspace: string, name: string): Promise<string> => {
      const [row] =
        await seed`insert into groups (workspace_id, name) values (${workspace}, ${name}) returning id`;
      for (const member of ['b', 'v', 'viewBot'] as const) {
        await seed`insert into group_members (workspace_id, group_id, principal_id) values (${workspace}, ${row?.id}, ${who[member]})`;
      }
      return row?.id;
    };
    const groups = [await group(otherWs, 'away'), await group(ws, 'here')] as const;
    try {
      await grant('vault', 'group', groups[0], 'manage');
      expect(await writers('vault/secret.md')).toEqual(['admin']);
      await grant('vault', 'group', groups[1], 'manage'); // the same people, in a group of this workspace
      expect(await writers('vault/secret.md')).toEqual(['admin', 'b', 'v', 'viewBot']);
    } finally {
      await seed`delete from grants where grantee_id in ${seed(groups)}`;
      await seed`delete from groups where id in ${seed(groups)}`;
    }
  });

  it('is a definer function with a fixed search_path, for the loop and the API role only', async () => {
    const [fn] = await seed`
      select p.prosecdef as definer, p.proconfig as config,
             has_function_privilege('public', p.oid, 'execute') as public,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p where p.oid = 'writers_of(uuid)'::regprocedure`;
    expect({ ...fn }).toEqual({
      definer: true,
      config: ['search_path=public, pg_temp'],
      public: false,
      loop: true,
      app: true,
      worker: false,
    });
    // The loop role may not read the tables behind it, and still gets the answer.
    expect(await pgCode(inWorkspace(loop, ws, (tx) => tx.execute(sql`select 1 from grants`)))).toBe(
      '42501',
    );
    expect(
      (await inWorkspace(loop, ws, (tx) => writersOf(tx, id('clients/acme')))).map(nameOf).sort(),
    ).toEqual(['a', 'admin']);
    expect(
      await pgCode(
        inWorkspace(worker, ws, (tx) => tx.execute(sql`select writers_of(${id('notes')}::uuid)`)),
      ),
    ).toBe('42501');
  });
});
