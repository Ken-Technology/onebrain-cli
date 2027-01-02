import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type Caller, type Db, type Sql, type Tx, withLoop, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mayFeed, readersOf } from '../../src/loop/feeds.ts';
import { testCaller } from '../helpers.ts';

type Person = 'admin' | 'a' | 'b' | 'v' | 'removed' | 'gone' | 'out';
type Name = Person | 'aClaude' | 'ciBot' | 'teamBot';
type Place = { folder?: string; owner?: Person };

// Everyone the API gives a transaction on the workspace, with the role their caller carries.
const SIGNED_IN: [Name, Caller['role']][] = [
  ['admin', 'admin'],
  ['a', 'editor'],
  ['b', 'editor'],
  ['v', 'viewer'],
  ['aClaude', 'editor'], // a's agent: reads as a
  ['ciBot', null], // workspace-owned, a grant on ops
  ['teamBot', null], // workspace-owned, in the group bots
];
const FUNCTIONS = ['may_feed', 'owner_can_read', 'readers_of']; // as the catalog query below sorts them

let database: TestDatabase;
let seed: Sql; // superuser: policies do not apply
let app: Db; // onebrain_app
let loop: Db; // onebrain_loop
let worker: Db; // onebrain_worker
let ws: string;
let otherWs: string;
let otherNode: string;
let stranger: string; // the other workspace's admin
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
    kind: name === 'aClaude' || name === 'ciBot' || name === 'teamBot' ? 'agent' : 'user',
    workspaceId: ws,
    workspaceSlug: 'kenso',
    role: SIGNED_IN.find(([signedIn]) => signedIn === name)?.[1] ?? null,
    ownerPrincipalId: owner,
    actsAs: owner ?? who[name],
  });
}

/** A transaction on a role's own connection with only the workspace set, as a job has it. */
const inWorkspace = <T>(db: Db, workspace: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    if (workspace) {
      await tx.execute(sql`select set_config('app.workspace_id', ${workspace}, true)`);
    }
    return fn(tx);
  });
/** The SQLSTATE a query failed with, or null when it did not fail. */
const pgCode = async (promise: Promise<unknown>): Promise<string | null> => {
  try {
    await promise;
    return null;
  } catch (error) {
    const cause = (error as { cause?: unknown }).cause ?? error;
    return (cause as { code?: string }).code ?? 'no code';
  }
};

// Asked as b, who reads little: the answer does not depend on who asks.
const readers = (key: string) =>
  withPrincipal(app, callerOf('b'), async (tx) =>
    (await readersOf(tx, id(key))).map(nameOf).sort(),
  );
const feeds = (place: Place, target: string) =>
  withPrincipal(app, callerOf('admin'), (tx) =>
    mayFeed(
      tx,
      {
        folderNodeId: place.folder ? id(place.folder) : null,
        ownerPrincipalId: place.owner ? who[place.owner] : null,
      },
      id(target),
    ),
  );
const ownerCanRead = (principal: string | null, nodeId: string) =>
  withPrincipal(app, callerOf('admin'), async (tx) => {
    const rows = await tx.execute<{ ok: boolean | null }>(
      sql`select owner_can_read(${principal}::uuid, ${nodeId}::uuid) as ok`,
    );
    return rows[0]?.ok;
  });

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
    ['b', 'editor'], // in no group
    ['v', 'viewer'],
    ['removed', null], // was a member: no membership now, a group row and a grant left behind
    ['gone', 'editor'], // still a member row, but the principal is deleted
    ['out', null], // never a member, with a grant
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
    ['teamBot', null],
  ];
  for (const [name, owner] of agents) {
    const [agent] = await seed`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${name}, ${ws}, ${owner ? 'user' : 'workspace'}, ${owner ? who[owner] : null}) returning id`;
    who[name] = agent?.id;
  }
  const group = async (name: string, members: Name[]): Promise<string> => {
    const [row] =
      await seed`insert into groups (workspace_id, name) values (${ws}, ${name}) returning id`;
    for (const member of members) {
      await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${row?.id}, ${who[member]})`;
    }
    return row?.id;
  };
  // removeMember would have deleted removed's row, and the API puts only people in a group: both
  // rows are written here to prove the function does not lean on that.
  const acmeTeam = await group('acme-team', ['a', 'removed']);
  const bots = await group('bots', ['teamBot']);

  await addNode('notes');
  await addNode('notes/team.md');
  await addNode('notes/drafts');
  await addNode('notes/drafts/plan.md');
  await addNode('notes/gone.md', { deleted: true });
  await addNode('clients');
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
    ['admin', 'todo.md'],
    ['gone', 'old-notes.md'], // a deleted principal's own me/: nobody reads it
  ] as const) {
    await addNode('me', { privateTo: owner });
    await addNode(`me/${file}`, { privateTo: owner });
  }

  await grant('clients/acme', 'group', acmeTeam, 'edit');
  await grant('clients/acme', 'principal', who.removed, 'view'); // left behind
  await grant('clients/acme/pricing.md', 'principal', who.b, 'view'); // one file, one person
  await grant('clients/acme/legal', 'principal', who.v, 'view');
  await grant('clients/acme/legal', 'group', bots, 'view');
  await grant('ops', 'principal', who.ciBot, 'view');
  await grant('ops', 'principal', who.aClaude, 'view'); // the policy refuses this one; it gives nothing
  await grant('ops/runbook.md', 'principal', who.b, 'edit');
  await grant('notes', 'principal', who.out, 'view'); // to someone who is not a member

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
  await database?.drop(); // closes every pool, then drops the database
});

describe('readers_of', () => {
  it('lists a principal exactly when the row-level policy lets it read the node', async () => {
    const listed: Record<string, string[]> = {};
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      for (const [key, nodeId] of Object.entries(node)) {
        listed[key] = await readersOf(tx, nodeId);
      }
    });
    for (const [name] of SIGNED_IN) {
      const caller = callerOf(name);
      const { byFunction, byPolicy } = await withPrincipal(app, caller, async (tx) => ({
        byFunction: Array.from(
          await tx.execute<{ id: string }>(
            sql`select x as id from unnest(readable_node_ids()) as x order by x`,
          ),
          (row) => row.id,
        ),
        byPolicy: Array.from(
          await tx.execute<{ id: string }>(sql`select id from nodes order by id`),
          (row) => row.id,
        ),
      }));
      expect(byPolicy, name).toEqual(byFunction); // the nodes_app policy itself
      for (const [key, nodeId] of Object.entries(node)) {
        // An owned agent is listed through its person: actsAs.
        expect(listed[key]?.includes(caller.actsAs), `${name} on ${key}`).toBe(
          byFunction.includes(nodeId),
        );
      }
    }
  });

  it('lists nobody who cannot open a transaction on the workspace as themselves', async () => {
    const allowed = new Set(SIGNED_IN.map(([name]) => callerOf(name).actsAs));
    expect(allowed.has(who.aClaude)).toBe(false); // an owned agent is never listed under its own id
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      for (const [key, nodeId] of Object.entries(node)) {
        for (const reader of await readersOf(tx, nodeId)) {
          expect(allowed.has(reader), `${nameOf(reader)} on ${key}`).toBe(true);
        }
      }
    });
  });

  it('returns these readers for these nodes', async () => {
    const everyone = ['a', 'admin', 'b', 'v'];
    expect(await readers('clients')).toEqual(everyone);
    expect(await readers('notes/team.md')).toEqual(everyone);
    expect(await readers('notes/drafts/plan.md')).toEqual(everyone);
    expect(await readers('clients/acme')).toEqual(['a', 'admin']); // the group, not removed
    expect(await readers('clients/acme/overview.md')).toEqual(['a', 'admin']);
    expect(await readers('clients/acme/pricing.md')).toEqual(['a', 'admin', 'b']);
    // A restricted folder inside a granted one keeps the grant from above, and adds its own.
    expect(await readers('clients/acme/legal/contract.md')).toEqual(['a', 'admin', 'teamBot', 'v']);
    expect(await readers('ops')).toEqual(['admin', 'ciBot']); // a workspace-owned agent with a grant
    expect(await readers('ops/runbook.md')).toEqual(['admin', 'b', 'ciBot']);
    expect(await readers('vault/secret.md')).toEqual(['admin']);
    expect(await readers('a:me/notes.md')).toEqual(['a']); // not the admin
    expect(await readers('b:me')).toEqual(['b']);
    expect(await readers('gone:me/old-notes.md')).toEqual([]); // its owner cannot sign in
  });

  it('returns the ids sorted, without repeats', async () => {
    const ids = await withPrincipal(app, callerOf('admin'), (tx) =>
      readersOf(tx, id('clients/acme/legal/contract.md')),
    );
    expect(ids).toHaveLength(4);
    expect(ids).toEqual([...new Set(ids)].sort());
  });

  it('is empty for a deleted node, a node under a deleted folder, another workspace and an unknown id', async () => {
    expect(await readers('notes/gone.md')).toEqual([]);
    expect(await readers('old')).toEqual([]);
    expect(await readers('old/x.md')).toEqual([]);
    const unknown = randomUUID();
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      expect(await readersOf(tx, otherNode)).toEqual([]);
      expect(await readersOf(tx, unknown)).toEqual([]);
    });
    // The same node, asked in its own workspace: the setting decides, nothing else.
    expect(await inWorkspace(loop, otherWs, (tx) => readersOf(tx, otherNode))).toEqual([stranger]);
    expect(await inWorkspace(loop, otherWs, (tx) => readersOf(tx, id('notes')))).toEqual([]);
  });

  it("does not count another workspace's group that a grant names", async () => {
    // Nothing in the database stops such a grant: grants.grantee_id has no foreign key. The two groups
    // have the same members, so only the workspace they are in tells them apart.
    const group = async (workspace: string, name: string): Promise<string> => {
      const [row] =
        await seed`insert into groups (workspace_id, name) values (${workspace}, ${name}) returning id`;
      for (const member of ['b', 'v', 'teamBot'] as const) {
        await seed`insert into group_members (workspace_id, group_id, principal_id) values (${workspace}, ${row?.id}, ${who[member]})`;
      }
      return row?.id;
    };
    const groups = [await group(otherWs, 'away'), await group(ws, 'here')] as const;
    try {
      await grant('vault', 'group', groups[0], 'manage');
      expect(await readers('vault/secret.md')).toEqual(['admin']);
      await grant('vault', 'group', groups[1], 'manage'); // the same people, in a group of this workspace
      expect(await readers('vault/secret.md')).toEqual(['admin', 'b', 'teamBot', 'v']);
    } finally {
      await seed`delete from grants where grantee_id in ${seed(groups)}`;
      await seed`delete from groups where id in ${seed(groups)}`;
    }
  });

  it('follows the policy for a workspace-owned agent with a member row, which no API writes', async () => {
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${who.ciBot}, 'viewer')`;
    try {
      const readable = await withPrincipal(app, callerOf('ciBot'), async (tx) =>
        Array.from(await tx.execute<{ id: string }>(sql`select id from nodes`), (row) => row.id),
      );
      expect(readable).toContain(id('notes/team.md')); // the policy counts the row
      await withPrincipal(app, callerOf('admin'), async (tx) => {
        for (const [key, nodeId] of Object.entries(node)) {
          expect((await readersOf(tx, nodeId)).includes(who.ciBot), `ciBot on ${key}`).toBe(
            readable.includes(nodeId),
          );
        }
      });
    } finally {
      await seed`delete from workspace_members where workspace_id = ${ws} and principal_id = ${who.ciBot}`;
    }
  });
});

describe('may_feed', () => {
  const cases: [string, Place, string, boolean][] = [
    [
      'a memory in clients/acme feeds a file of that folder',
      { folder: 'clients/acme' },
      'clients/acme/overview.md',
      true,
    ],
    [
      'not a file one more person was granted',
      { folder: 'clients/acme' },
      'clients/acme/pricing.md',
      false,
    ],
    [
      'not a nested folder that more principals were granted',
      { folder: 'clients/acme' },
      'clients/acme/legal/contract.md',
      false,
    ],
    ['not an open file', { folder: 'clients/acme' }, 'notes/team.md', false],
    [
      'a memory in the nested folder feeds its own file',
      { folder: 'clients/acme/legal' },
      'clients/acme/legal/contract.md',
      true,
    ],
    [
      'and the parent folder file, whose readers all read the nested folder',
      { folder: 'clients/acme/legal' },
      'clients/acme/overview.md',
      true,
    ],
    [
      'an open memory feeds a target that is more restricted',
      { folder: 'notes' },
      'clients/acme/overview.md',
      true,
    ],
    ['an open memory feeds an admins-only file', { folder: 'notes' }, 'vault/secret.md', true],
    [
      'an open memory feeds a file of a nested open folder',
      { folder: 'notes' },
      'notes/drafts/plan.md',
      true,
    ],
    [
      'not a file a workspace agent reads by grant: it reads no open folder',
      { folder: 'notes' },
      'ops/runbook.md',
      false,
    ],
    [
      'a memory in ops does not feed the file b alone was granted',
      { folder: 'ops' },
      'ops/runbook.md',
      false,
    ],
    [
      'a shared memory feeds a private file of someone who reads the folder',
      { folder: 'notes' },
      'a:me/notes.md',
      true,
    ],
    [
      'not a private file of someone who does not',
      { folder: 'clients/acme' },
      'b:me/journal.md',
      false,
    ],
    ['a private memory feeds its owner private file', { owner: 'a' }, 'a:me/notes.md', true],
    ['never an open file', { owner: 'a' }, 'notes/team.md', false],
    [
      'never a restricted file its owner can read',
      { owner: 'a' },
      'clients/acme/overview.md',
      false,
    ],
    ['never another person private file', { owner: 'a' }, 'b:me/journal.md', false],
    ['and not the other way round', { owner: 'b' }, 'a:me/notes.md', false],
    [
      'never a shared file, even when its owner is the only reader',
      { owner: 'admin' },
      'vault/secret.md',
      false,
    ],
    [
      'a memory in a me/ folder is private too: nothing shared',
      { folder: 'admin:me' },
      'vault/secret.md',
      false,
    ],
    [
      'a memory in a me/ folder feeds a file under that me/',
      { folder: 'admin:me' },
      'admin:me/todo.md',
      true,
    ],
    ['not a file under another me/', { folder: 'a:me' }, 'admin:me/todo.md', false],
    ['nothing feeds a file under a deleted folder', { folder: 'clients/acme' }, 'old/x.md', false],
    ['a memory in a deleted folder feeds nothing', { folder: 'old' }, 'notes/team.md', false],
    [
      'with a folder and an owner, the folder decides: allowed',
      { folder: 'notes', owner: 'a' },
      'notes/team.md',
      true,
    ],
    [
      'with a folder and an owner, the folder decides: refused',
      { folder: 'clients/acme', owner: 'a' },
      'notes/team.md',
      false,
    ],
    ['a memory with no place feeds nothing', {}, 'notes/team.md', false],
    [
      'a private memory of a deleted principal feeds nothing, not even its own file',
      { owner: 'gone' },
      'gone:me/old-notes.md',
      false,
    ],
  ];
  it.each(cases)('%s', async (_label, place, target, expected) => {
    expect(await feeds(place, target)).toBe(expected);
  });

  it('stops feeding a file when one person is granted on that file alone, and feeds again when the grant goes', async () => {
    const place = { folder: 'clients/acme' };
    expect(await feeds(place, 'clients/acme/overview.md')).toBe(true);
    await grant('clients/acme/overview.md', 'principal', who.b, 'view');
    try {
      expect(await readers('clients/acme/overview.md')).toEqual(['a', 'admin', 'b']);
      expect(await feeds(place, 'clients/acme/overview.md')).toBe(false);
    } finally {
      await seed`delete from grants where node_id = ${id('clients/acme/overview.md')} and grantee_id = ${who.b}`;
    }
    expect(await feeds(place, 'clients/acme/overview.md')).toBe(true);
  });

  it('is false for a target or a folder of another workspace, and for an unknown id', async () => {
    const unknown = randomUUID();
    await withPrincipal(app, callerOf('admin'), async (tx) => {
      const shared = { folderNodeId: id('notes'), ownerPrincipalId: null };
      expect(await mayFeed(tx, shared, otherNode)).toBe(false);
      expect(await mayFeed(tx, shared, unknown)).toBe(false);
      expect(
        await mayFeed(tx, { folderNodeId: otherNode, ownerPrincipalId: null }, id('notes/team.md')),
      ).toBe(false);
      expect(
        await mayFeed(tx, { folderNodeId: unknown, ownerPrincipalId: null }, id('notes/team.md')),
      ).toBe(false);
      expect(await mayFeed(tx, { folderNodeId: null, ownerPrincipalId: who.a }, otherNode)).toBe(
        false,
      );
    });
  });
});

describe('owner_can_read', () => {
  it('agrees with readers_of for every principal and every node', async () => {
    for (const [key, nodeId] of Object.entries(node)) {
      const listed = await withPrincipal(app, callerOf('admin'), (tx) => readersOf(tx, nodeId));
      for (const name of Object.keys(who) as Name[]) {
        expect(await ownerCanRead(who[name], nodeId), `${name} on ${key}`).toBe(
          listed.includes(who[name]),
        );
      }
    }
  });

  it('says who can read what', async () => {
    const can = (name: Name, key: string) => ownerCanRead(who[name], id(key));
    expect(await can('a', 'clients/acme/overview.md')).toBe(true);
    expect(await can('b', 'clients/acme/overview.md')).toBe(false);
    expect(await can('b', 'clients/acme/pricing.md')).toBe(true);
    expect(await can('v', 'clients/acme/legal/contract.md')).toBe(true);
    expect(await can('v', 'clients/acme')).toBe(false);
    expect(await can('a', 'a:me/notes.md')).toBe(true);
    expect(await can('admin', 'a:me/notes.md')).toBe(false);
    expect(await can('ciBot', 'ops')).toBe(true);
    expect(await can('aClaude', 'notes/team.md')).toBe(false); // ask about the person, not their agent
    expect(await can('removed', 'clients/acme')).toBe(false);
    expect(await can('gone', 'notes')).toBe(false);
    expect(await can('out', 'notes')).toBe(false);
    expect(await can('a', 'old/x.md')).toBe(false);
    expect(await ownerCanRead(null, id('notes'))).toBe(false);
    expect(await ownerCanRead(who.a, otherNode)).toBe(false);
  });
});

describe('who may call them', () => {
  it('can run again, and stays definer, stable, pinned to public and granted by name', async () => {
    const file = new URL('../../../db/sql/73-readers-of.sql', import.meta.url);
    await seed.begin(async (tx) => {
      await tx.unsafe('set local role onebrain_owner');
      await tx.unsafe(readFileSync(file, 'utf8'));
    });
    const rows = await seed`
      select p.proname, p.prosecdef, p.provolatile, p.proconfig, pg_get_userbyid(p.proowner) as owner,
             has_function_privilege('public', p.oid, 'execute') as open,
             has_function_privilege('onebrain_loop', p.oid, 'execute') as loop,
             has_function_privilege('onebrain_app', p.oid, 'execute') as app,
             has_function_privilege('onebrain_worker', p.oid, 'execute') as worker
        from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname in ('readers_of', 'may_feed', 'owner_can_read')
       order by p.proname`;
    expect(rows.map((row) => row.proname)).toEqual(FUNCTIONS);
    for (const row of rows) {
      expect({ ...row }, row.proname).toMatchObject({
        prosecdef: true,
        provolatile: 's',
        proconfig: ['search_path=public, pg_temp'],
        owner: 'onebrain_owner',
        open: false,
        loop: true,
        app: true,
        worker: false,
      });
    }
  });

  it('answers the loop role, refuses the worker role, and raises without a workspace', async () => {
    const call = (tx: Tx) =>
      tx.execute(sql`
        select readers_of(${id('notes')}::uuid),
               may_feed(${id('notes')}::uuid, null::uuid, ${id('notes/team.md')}::uuid),
               owner_can_read(${who.a}::uuid, ${id('notes')}::uuid)`);
    expect(await pgCode(inWorkspace(loop, ws, call))).toBeNull();
    expect(await pgCode(inWorkspace(app, ws, call))).toBeNull();
    expect(await pgCode(inWorkspace(worker, ws, call))).toBe('42501');
    expect(await pgCode(inWorkspace(loop, null, call))).toBe('OB001');
    expect(await pgCode(inWorkspace(app, null, call))).toBe('OB001');
  });

  it('answers the same inside withLoop, where the caller is the one-brain agent', async () => {
    // withLoop refuses a workspace whose key is not active (task 17).
    await seed`insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${ws}, decode('00', 'hex'), 'test')`;
    await withPrincipal(app, callerOf('admin'), (tx) =>
      tx.execute(sql`select ensure_loop_agent()`),
    );
    const answer = await withLoop(loop, ws, async (tx, agentId) => {
      const shared = { folderNodeId: id('clients/acme'), ownerPrincipalId: null };
      const everyReader = new Set<string>();
      for (const nodeId of Object.values(node)) {
        for (const reader of await readersOf(tx, nodeId)) everyReader.add(reader);
      }
      return {
        readers: (await readersOf(tx, id('clients/acme/pricing.md'))).map(nameOf).sort(),
        feeds: await mayFeed(tx, shared, id('clients/acme/overview.md')),
        refused: await mayFeed(tx, shared, id('clients/acme/pricing.md')),
        priv: await mayFeed(
          tx,
          { folderNodeId: null, ownerPrincipalId: who.a },
          id('a:me/notes.md'),
        ),
        loopAgentListed: everyReader.has(agentId),
      };
    });
    expect(answer).toEqual({
      readers: ['a', 'admin', 'b'],
      feeds: true,
      refused: false,
      priv: true,
      loopAgentListed: false, // it has no grant, so it reads nothing as a principal
    });
  });
});

describe('cost', () => {
  it('stays one cheap query on 500 members and 5,000 nodes', async () => {
    const [org] =
      await seed`insert into organizations (name, region) values ('Big', 'eu') returning id`;
    const [workspace] = await seed`
      insert into workspaces (organization_id, name, slug) values (${org?.id}, 'big', 'big') returning id`;
    const big: string = workspace?.id;
    const [boss] = await seed`
      insert into principals (kind, email, display_name) values ('user', 'boss@big.test', 'boss') returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${big}, ${boss?.id}, 'admin')`;
    await seed`
      with p as (
        insert into principals (kind, email, display_name)
        select 'user', 'm' || i || '@big.test', 'm' || i from generate_series(1, 499) as i returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${big}::uuid, p.id, 'editor' from p`;
    await seed`
      with f as (
        insert into nodes (workspace_id, kind, name, path, owner_principal_id, access, write_policy)
        select ${big}::uuid, 'folder', 'f' || i, 'f' || i, ${boss?.id}::uuid,
               case when i % 2 = 0 then 'restricted' else 'open' end, 'inherit'
          from generate_series(1, 50) as i returning id, path, access)
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id)
      select ${big}::uuid, f.id, 'file', 'n' || j || '.md', f.path || '/n' || j || '.md', array[f.id], ${boss?.id}::uuid
        from f cross join generate_series(1, 99) as j`;
    const [half] =
      await seed`insert into groups (workspace_id, name) values (${big}, 'half') returning id`;
    await seed`
      insert into group_members (workspace_id, group_id, principal_id)
      select ${big}::uuid, ${half?.id}::uuid, principal_id from workspace_members
       where workspace_id = ${big} and role = 'editor' order by principal_id limit 100`;
    await seed`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      select ${big}::uuid, id, 'group', ${half?.id}::uuid, 'view' from nodes
       where workspace_id = ${big} and kind = 'folder' and access = 'restricted'`;

    const files = await seed`
      select n.id, f.access from nodes n join nodes f on f.id = n.parent_id
       where n.workspace_id = ${big} and n.kind = 'file' order by n.id limit 200`;
    expect(files).toHaveLength(200);
    const ids = `{${files.map((row) => row.id).join(',')}}`;
    const started = performance.now();
    const rows = await inWorkspace(loop, big, (tx) =>
      tx.execute<{ id: string; readers: number }>(
        sql`select x as id, cardinality(readers_of(x)) as readers from unnest(${ids}::uuid[]) as x`,
      ),
    );
    const msPerCall = (performance.now() - started) / 200;
    for (const row of rows) {
      const access = files.find((file) => file.id === row.id)?.access;
      expect(row.readers, access).toBe(access === 'restricted' ? 101 : 500); // admin + the group, or every member
    }
    expect(msPerCall).toBeLessThan(25); // about 1 ms is expected
  });
});
