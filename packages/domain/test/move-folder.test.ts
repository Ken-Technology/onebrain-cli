// Web wiring, task 08 (DEV-11994): POST nodes/move for a folder. Everything under the folder
// changes its line of inheritance at once, so every refusal is a test here.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { type Caller, type Db, withPrincipal } from '@onebrain/db';
import { createTestDatabase, type TestDatabase } from '@onebrain/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap } from '../src/bootstrap.ts';
import { getCaptureConfig } from '../src/capture/config.ts';
import { LocalKeyStore } from '../src/crypto/index.ts';
import { pgErrorCode } from '../src/errors.ts';
import { getFile } from '../src/files/get.ts';
import { putFile } from '../src/files/put.ts';
import { putGrant } from '../src/grants/grants.ts';
import { updateWorkspace } from '../src/lifecycle/update.ts';
import { lockForLoop } from '../src/loop/lock.ts';
import { getMemory } from '../src/memories/get.ts';
import { remember } from '../src/memories/remember.ts';
import { getSkill } from '../src/skills/get.ts';
import { deleteNode } from '../src/tree/delete.ts';
import { createFolder } from '../src/tree/folders.ts';
import { moveNode } from '../src/tree/move.ts';
import type { Ctx } from '../src/types.ts';
import { testCaller } from './helpers.ts';
import { skillMd } from './skills/fixture.ts';

// The tree before a test moves anything:
//   clients/acme            restricted; edit for the group acme-team (a@test), manage for m@test
//   clients/acme/plan.md, clients/acme/deals/q3.md     a@test's files
//   clients/acme/sub        a view grant for b@test, who cannot see clients/acme
//   clients/acme/lent/l.md  the folder lent has a view grant for v@test
//   clients/globex/note.md  clients/globex is restricted, manage for m@test
//   projects/alpha/readme.md, projects/alpha/docs/spec.md   open; m@test manages projects/alpha
//   projects/pocket/fast    fast has writePolicy direct; m@test manages projects/pocket
//   archive/b-box           open; b@test manages the folder b-box
//   skills/pricing          a skill: SKILL.md, scripts/run.md
//   skills/quotes, bundle/tools   two more skills
//   me/work/notes.md, me/archive  a@test's private folders
// owner is the workspace admin. a, b and m are editors, v is a viewer.

let database: TestDatabase;
let admin: Db;
let ctx: Ctx;
let workspaceId: string;
let owner: Caller;
let a: Caller;
let b: Caller;
let m: Caller;
let v: Caller;

type Refusal = { code: string; message: string; extra: Record<string, unknown> };
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => {
  try {
    await promise;
  } catch (error) {
    const { code, message, extra } = error as Refusal;
    return { code, message, extra };
  }
  throw new Error('Expected the call to fail');
};
const typed = (found: Refusal, path: string) => JSON.stringify(found).replaceAll(path, '<path>');
const write = (path: string, by: Caller = owner, body = `body of ${path}`) =>
  putFile(ctx, by, { path, body, baseVersion: 0 });
const move = (by: Caller, path: string, to: string) => moveNode(ctx, by, { path, to });
const reads = (by: Caller, path: string) =>
  getFile(ctx, by, { path }).then(
    () => true,
    () => false,
  );
type Row = {
  id: string;
  parent_id: string | null;
  path: string;
  ancestors: string[];
  updated_at: string;
};
/** The shared row at a path, live or deleted, as the superuser sees it. */
const rowAt = async (path: string, deleted = false) => {
  const [row] = await admin.$client`
    select id, parent_id, path, ancestors, updated_at from nodes
     where workspace_id = ${workspaceId} and path = ${path} and visibility = 'workspace'
       and (deleted_at is not null) = ${deleted}`;
  return row as Row | undefined;
};
const idAt = async (path: string) => (await rowAt(path))?.id as string;
/** a@test's private row at a path under me/. */
const privateId = async (path: string) => {
  const [row] = await admin.$client`
    select id from nodes
     where workspace_id = ${workspaceId} and path = ${path} and visibility = 'private'
       and owner_principal_id = ${a.principalId} and deleted_at is null`;
  return row?.id as string;
};
// The admin client hands a timestamp back as text.
const at = (row: Row | undefined) => new Date(row?.updated_at ?? 0).getTime();
/** Rows, deleted ones included, whose path or ancestors do not follow their parent's. 0 after every move. */
const broken = async () => {
  const [found] = await admin.$client`
    select count(*)::int as n from nodes c left join nodes p on p.id = c.parent_id
     where c.workspace_id = ${workspaceId}
       and case when c.parent_id is null then c.path <> c.name or cardinality(c.ancestors) <> 0
                else c.path <> p.path || '/' || c.name or c.ancestors <> p.ancestors || p.id end`;
  return found?.n as number;
};
const moveEvents = (nodeId: string) =>
  admin.$client`
    select resource_kind, detail from audit_events
     where workspace_id = ${workspaceId} and action = 'node.move' and resource_id = ${nodeId}
     order by seq`;
/** The database's own access.change events for these nodes. */
const accessChanges = async (nodeIds: string[]) => {
  const [found] = await admin.$client`
    select count(*)::int as n from audit_events
     where workspace_id = ${workspaceId} and action = 'access.change' and resource_kind = 'node'
       and detail ->> 'op' = 'update' and resource_id = any (${nodeIds}::uuid[])`;
  return found?.n as number;
};
/** move_subtree called directly as the API role: 'moved', or the SQLSTATE it raised. */
const direct = async (by: Caller, node: string, parent: string | null, name: string) => {
  try {
    await withPrincipal(ctx.db, by, (tx) =>
      tx.execute(sql`select move_subtree(${node}::uuid, ${parent}::uuid, ${name})`),
    );
    return 'moved';
  } catch (error) {
    return pgErrorCode(error);
  }
};

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  const kekFile = join(mkdtempSync(join(tmpdir(), 'onebrain-kek-')), 'kek.key');
  writeFileSync(kekFile, randomBytes(32).toString('base64'));
  const keys = new LocalKeyStore(kekFile);
  const made = await bootstrap({
    databaseUrl: database.url,
    keys,
    org: 'Kenso',
    ownerEmail: 'admin@test',
    workspace: 'kenso',
  });
  workspaceId = made.workspaceId as string;
  const person = async (email: string, role: 'editor' | 'viewer'): Promise<Caller> => {
    const [row] = await admin.$client`
      with p as (insert into principals (kind, display_name, email) values ('user', ${email}, ${email}) returning id)
      insert into workspace_members (workspace_id, principal_id, role)
      select ${workspaceId}, p.id, ${role} from p returning principal_id`;
    return testCaller({ principalId: row?.principal_id, workspaceId, role, email });
  };
  owner = testCaller({ principalId: made.ownerPrincipalId, workspaceId, email: 'admin@test' });
  a = await person('a@test', 'editor');
  b = await person('b@test', 'editor');
  m = await person('m@test', 'editor');
  v = await person('v@test', 'viewer');
  ctx = {
    db: database.connect('app'),
    queue: { send: async () => 'job', insert: async () => null } as unknown as Ctx['queue'],
    keys,
    identity: {} as Ctx['identity'],
    embed: async () => null,
    env: loadEnv({}),
  };
  const [team] = await admin.$client`
    insert into groups (workspace_id, name) values (${workspaceId}, 'acme-team') returning id`;
  await admin.$client`
    insert into group_members (workspace_id, group_id, principal_id)
    values (${workspaceId}, ${team?.id}, ${a.principalId})`;
  const grant = (path: string, principal: string, role: 'view' | 'edit' | 'manage') =>
    putGrant(ctx, owner, { path, principal, role });
  await createFolder(ctx, owner, { path: 'clients/acme', access: 'restricted' });
  await putGrant(ctx, owner, { path: 'clients/acme', group: 'acme-team', role: 'edit' });
  await grant('clients/acme', 'm@test', 'manage');
  await write('clients/acme/plan.md', a);
  await write('clients/acme/deals/q3.md', a);
  await createFolder(ctx, owner, { path: 'clients/acme/sub' });
  await grant('clients/acme/sub', 'b@test', 'view');
  await write('clients/acme/lent/l.md');
  await grant('clients/acme/lent', 'v@test', 'view');
  await createFolder(ctx, owner, { path: 'clients/globex', access: 'restricted' });
  await grant('clients/globex', 'm@test', 'manage');
  await write('clients/globex/note.md');
  for (const path of ['projects', 'archive', 'notes']) await createFolder(ctx, owner, { path });
  await write('projects/alpha/readme.md');
  await write('projects/alpha/docs/spec.md');
  await grant('projects/alpha', 'm@test', 'manage');
  await createFolder(ctx, owner, { path: 'projects/pocket' });
  await createFolder(ctx, owner, { path: 'projects/pocket/fast', writePolicy: 'direct' });
  await grant('projects/pocket', 'm@test', 'manage');
  await createFolder(ctx, owner, { path: 'archive/b-box' });
  await grant('archive/b-box', 'b@test', 'manage');
  await write('skills/pricing/SKILL.md', owner, skillMd('pricing'));
  await write('skills/pricing/scripts/run.md');
  await write('skills/quotes/SKILL.md', owner, skillMd('quotes'));
  await write('bundle/tools/SKILL.md', owner, skillMd('tools'));
  await write('me/work/notes.md', a);
  await createFolder(ctx, a, { path: 'me/archive' });
});
afterAll(() => database?.drop());

describe('moving a folder', () => {
  const under = ['', '/readme.md', '/docs', '/docs/spec.md'];

  it('renames it with everything in it: same ids, one node.move event, no access.change', async () => {
    const before = await Promise.all(under.map((rest) => rowAt(`projects/alpha${rest}`)));
    const projects = await idAt('projects');
    // m manages projects/alpha through a grant on it. A rename asks nothing of projects.
    const result = await move(m, 'projects/alpha', 'projects/beta');
    expect(result.moved).toBe(4);
    expect(result.node).toMatchObject({
      id: before[0]?.id,
      kind: 'folder',
      name: 'beta',
      path: 'projects/beta',
      level: 'manage',
    });
    const after = await Promise.all(under.map((rest) => rowAt(`projects/beta${rest}`)));
    expect(after.map((row) => row?.id)).toEqual(before.map((row) => row?.id));
    expect(after.map((row) => row?.ancestors)).toEqual(before.map((row) => row?.ancestors));
    // Only the folder's own updated_at moves.
    expect(at(after[0])).toBeGreaterThan(at(before[0]));
    expect(after[3]?.updated_at).toBe(before[3]?.updated_at);
    expect(await rowAt('projects/alpha')).toBeUndefined();
    expect(await reads(owner, 'projects/alpha/readme.md')).toBe(false);
    expect((await getFile(ctx, owner, { path: 'projects/beta/docs/spec.md' })).body).toBe(
      'body of projects/alpha/docs/spec.md',
    );
    expect((await moveEvents(before[0]?.id as string)).map((row) => ({ ...row }))).toEqual([
      {
        resource_kind: 'folder',
        detail: { count: 4, from: projects, to: projects, renamed: true },
      },
    ]);
    expect(await accessChanges(before.map((row) => row?.id as string))).toBe(0);
    expect(await broken()).toBe(0);
  });

  it('moves it under another folder, and the database records every row that changed its place', async () => {
    const ids = await Promise.all(under.map((rest) => idAt(`projects/beta${rest}`)));
    const [projects, archive] = [await idAt('projects'), await idAt('archive')];
    const result = await move(m, 'projects/beta', 'archive/beta');
    expect(result.moved).toBe(4);
    // The manage grant sits on the folder itself and goes with it.
    expect(result.node).toMatchObject({ path: 'archive/beta', level: 'manage', restricted: false });
    expect((await rowAt('archive/beta'))?.parent_id).toBe(archive);
    expect((await rowAt('archive/beta/docs/spec.md'))?.ancestors).toEqual([
      archive,
      ids[0],
      ids[2],
    ]);
    expect((await moveEvents(ids[0] as string)).at(-1)?.detail).toEqual({
      count: 4,
      from: projects,
      to: archive,
      renamed: false,
    });
    expect(await accessChanges(ids)).toBe(4);
    expect(await broken()).toBe(0);
  });

  it('moves it to the top of the workspace and back under a folder', async () => {
    const beta = await idAt('archive/beta');
    const up = await move(owner, 'archive/beta', 'beta');
    expect(up.node).toMatchObject({ id: beta, path: 'beta' });
    expect((await rowAt('beta'))?.parent_id).toBeNull();
    expect((await rowAt('beta/docs/spec.md'))?.ancestors).toEqual([beta, await idAt('beta/docs')]);
    // m manages the folder and is an editor at the top: edit is enough there for a plain folder.
    expect((await move(m, 'beta', 'archive/beta')).moved).toBe(4);
    expect(await broken()).toBe(0);
  });

  it('opens every file in it when a manager moves it out from under a restricted folder', async () => {
    expect(await reads(b, 'clients/acme/deals/q3.md')).toBe(false);
    const result = await move(owner, 'clients/acme/deals', 'projects/deals');
    expect(result.node.restricted).toBe(false);
    expect(await reads(b, 'projects/deals/q3.md')).toBe(true);
    expect(await broken()).toBe(0);
  });

  it('closes every file in it when it moves under a restricted folder', async () => {
    const result = await move(owner, 'projects/deals', 'clients/acme/deals');
    expect(result.node.restricted).toBe(true);
    expect(await reads(b, 'clients/acme/deals/q3.md')).toBe(false);
    expect(await reads(a, 'clients/acme/deals/q3.md')).toBe(true);
  });

  it('takes a grant on the folder with it', async () => {
    expect(await reads(v, 'clients/acme/lent/l.md')).toBe(true);
    await move(owner, 'clients/acme/lent', 'clients/globex/lent');
    expect(await reads(v, 'clients/globex/lent/l.md')).toBe(true);
    expect(await reads(v, 'clients/globex/note.md')).toBe(false);
  });

  it('rewrites the deleted rows under it too', async () => {
    await write('archive/old/keep.md');
    await write('archive/old/gone.md');
    await deleteNode(ctx, owner, { path: 'archive/old/gone.md' });
    const [old, keep, gone] = [
      await idAt('archive/old'),
      await idAt('archive/old/keep.md'),
      (await rowAt('archive/old/gone.md', true))?.id as string,
    ];
    const result = await move(owner, 'archive/old', 'projects/old');
    expect(result.moved).toBe(2); // live nodes: the folder and keep.md
    const after = await rowAt('projects/old/gone.md', true);
    expect(after?.id).toBe(gone);
    expect(after?.ancestors).toEqual([await idAt('projects'), old]);
    expect(await rowAt('archive/old/gone.md', true)).toBeUndefined();
    expect(await accessChanges([old, keep, gone])).toBe(3);
    // A rename rewrites the deleted row's path as well, and records nothing more.
    await move(owner, 'projects/old', 'projects/olden');
    expect((await rowAt('projects/olden/gone.md', true))?.id).toBe(gone);
    expect(await accessChanges([old, keep, gone])).toBe(3);
    await move(owner, 'projects/olden', 'projects/old');
    expect(await broken()).toBe(0);
  });

  it('keeps what names a node id: a loop lock, a memory in the folder, a search row', async () => {
    const [old, keep] = [await idAt('projects/old'), await idAt('projects/old/keep.md')];
    await lockForLoop(ctx, owner, { path: 'projects/old' });
    const { memory } = await remember(ctx, owner, {
      text: 'Old plans are kept',
      folder: 'projects/old',
    });
    const [version] = await admin.$client`select id from file_versions where node_id = ${keep}`;
    await admin.$client`
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      values (${workspaceId}, 'file_version', ${version?.id}, ${keep}, 999, decode('00', 'hex'), to_tsvector('english', 'keep'))`;
    await move(owner, 'projects/old', 'projects/older');
    const [lock] = await admin.$client`
      select count(*)::int as n from loop_locks where workspace_id = ${workspaceId} and node_id = ${old}`;
    expect(lock?.n).toBe(1);
    expect((await getMemory(ctx, owner, { id: memory.id })).folder).toBe('projects/older');
    const [chunk] = await admin.$client`
      select n.path from chunks c join nodes n on n.id = c.node_id
       where c.owner_id = ${version?.id} and c.ordinal = 999`;
    expect(chunk?.path).toBe('projects/older/keep.md');
  });

  it('moves a private folder inside me/ with no access check', async () => {
    const result = await move(a, 'me/work', 'me/archive/work');
    expect(result.moved).toBe(2);
    expect(result.node).toMatchObject({ path: 'me/archive/work', visibility: 'private' });
    expect((await getFile(ctx, a, { path: 'me/archive/work/notes.md' })).body).toBe(
      'body of me/work/notes.md',
    );
  });
});

describe('a folder move and skills', () => {
  const pricing = () => getSkill(ctx, owner, { name: 'pricing' });
  const names = async () => (await pricing()).files.map((file) => file.path).sort();

  it('moves a skill folder under its own name, with no new release', async () => {
    const before = await getSkill(ctx, owner, { name: 'quotes' });
    const result = await move(owner, 'skills/quotes', 'archive/quotes');
    expect(result.node).toMatchObject({ kind: 'skill', path: 'archive/quotes' });
    expect((await moveEvents(result.node.id)).map((row) => row.resource_kind)).toEqual(['skill']);
    const after = await getSkill(ctx, owner, { name: 'quotes' });
    expect(after.path).toBe('archive/quotes');
    expect(after.version).toBe(before.version);
    expect(after.files).toEqual(before.files);
  });

  it('refuses to rename a skill folder', async () => {
    expect(await refusal(move(owner, 'skills/pricing', 'skills/prices'))).toMatchObject({
      code: 'invalid_request',
      message: 'A skill keeps its folder name: the name in SKILL.md must equal it',
    });
    expect(await refusal(move(owner, 'skills/pricing', 'archive/prices'))).toMatchObject({
      code: 'invalid_request',
    });
    expect((await pricing()).path).toBe('skills/pricing');
  });

  it('refuses to put a skill, or a folder that holds one, inside a skill', async () => {
    const message = 'A skill cannot sit inside another skill';
    for (const [path, to] of [
      ['archive/quotes', 'skills/pricing/quotes'],
      ['bundle', 'skills/pricing/bundle'],
      ['bundle', 'skills/pricing/scripts/bundle'],
    ] as const) {
      expect(await refusal(move(owner, path, to)), `${path} -> ${to}`).toMatchObject({
        code: 'invalid_request',
        message,
      });
    }
    expect((await getSkill(ctx, owner, { name: 'tools' })).path).toBe('bundle/tools');
  });

  it('releases the skill a folder of files leaves, and the one it arrives in', async () => {
    const { version } = await pricing();
    await move(owner, 'skills/pricing/scripts', 'archive/scripts');
    expect((await pricing()).version).toBe(version + 1);
    expect(await names()).toEqual(['SKILL.md']);
    await move(owner, 'archive/scripts', 'skills/pricing/scripts');
    expect((await pricing()).version).toBe(version + 2);
    expect(await names()).toEqual(['SKILL.md', 'scripts/run.md']);
    // Inside one skill: one release.
    await move(owner, 'skills/pricing/scripts', 'skills/pricing/tools');
    expect((await pricing()).version).toBe(version + 3);
    expect(await names()).toEqual(['SKILL.md', 'tools/run.md']);
  });

  it('makes no release for a folder with no file in it', async () => {
    await createFolder(ctx, owner, { path: 'skills/pricing/empty' });
    const { version } = await pricing();
    await move(owner, 'skills/pricing/empty', 'archive/empty');
    expect((await pricing()).version).toBe(version);
  });
});

describe('who may move a folder', () => {
  it('refuses an editor of a restricted folder: nothing in it can be moved out, or renamed', async () => {
    const out = await refusal(move(a, 'clients/acme/deals', 'projects/deals'));
    expect(out).toMatchObject({ code: 'forbidden', message: 'This change needs manage access' });
    expect((await refusal(move(a, 'clients/acme/deals', 'clients/acme/deals-2'))).code).toBe(
      'forbidden',
    );
    expect((await rowAt('clients/acme/deals'))?.id).toBeDefined();
    expect(await rowAt('projects/deals')).toBeUndefined();
    expect(await reads(b, 'clients/acme/deals/q3.md')).toBe(false);
    expect(await reads(b, 'projects/deals/q3.md')).toBe(false);
  });

  it('refuses an editor in an open folder and a viewer, and never an agent', async () => {
    for (const by of [b, v]) {
      expect(await refusal(move(by, 'notes', 'notes-2'))).toMatchObject({
        code: 'forbidden',
        message: 'This change needs manage access',
      });
    }
    const agent: Caller = { ...owner, kind: 'agent', ownerPrincipalId: owner.principalId };
    expect((await refusal(move(agent, 'notes', 'notes-2'))).code).toBe('forbidden');
    expect((await refusal(move({ ...owner, scopes: ['read'] }, 'notes', 'notes-2'))).code).toBe(
      'insufficient_scope',
    );
    expect((await rowAt('notes'))?.id).toBeDefined();
  });

  it('answers the same 404 for a folder the caller cannot see and for one that is not there', async () => {
    const hidden = await refusal(move(b, 'clients/acme/deals', 'notes/deals'));
    const missing = await refusal(move(b, 'clients/acme/none', 'notes/deals'));
    expect([hidden.code, missing.code]).toEqual(['not_found', 'not_found']);
    expect(typed(hidden, 'clients/acme/deals')).toBe(typed(missing, 'clients/acme/none'));
  });

  it('answers the same 404 for a hidden and a missing target folder, and 403 for one it can only read', async () => {
    const hidden = await refusal(move(b, 'archive/b-box', 'clients/acme/b-box'));
    const missing = await refusal(move(b, 'archive/b-box', 'clients/nothing/b-box'));
    expect(hidden).toMatchObject({
      code: 'not_found',
      message: 'The folder to move into was not found',
    });
    expect(typed(hidden, 'clients/acme/b-box')).toBe(typed(missing, 'clients/nothing/b-box'));
    expect(await refusal(move(b, 'archive/b-box', 'clients/acme/sub/b-box'))).toMatchObject({
      code: 'forbidden',
      message: 'You can read this but not change it',
    });
    expect(await refusal(move(b, 'archive/b-box', 'clients/acme/plan.md/b-box'))).toMatchObject({
      code: 'not_found',
    });
    expect(await refusal(move(owner, 'archive/b-box', 'clients/acme/plan.md/b-box'))).toMatchObject(
      { code: 'invalid_request', message: 'clients/acme/plan.md is a file, not a folder' },
    );
    expect((await rowAt('archive/b-box'))?.id).toBeDefined();
  });

  it('asks for manage where a folder with its own access or write policy arrives', async () => {
    // m manages both folders and may only edit archive. clients/globex is restricted; fast, under
    // projects/pocket, has writePolicy direct.
    for (const [path, to] of [
      ['clients/globex', 'archive/globex'],
      ['projects/pocket', 'archive/pocket'],
      ['projects/pocket', 'pocket'],
    ] as const) {
      expect(await refusal(move(m, path, to)), `${path} -> ${to}`).toMatchObject({
        code: 'forbidden',
        message: 'This change needs manage access',
      });
    }
    expect((await rowAt('clients/globex'))?.id).toBeDefined();
    expect((await rowAt('projects/pocket/fast'))?.id).toBeDefined();
    // A rename brings no rule anywhere, and an admin manages every place.
    expect((await move(m, 'clients/globex', 'clients/globex-inc')).node.path).toBe(
      'clients/globex-inc',
    );
    expect((await move(owner, 'projects/pocket', 'archive/pocket')).node.path).toBe(
      'archive/pocket',
    );
    expect(await broken()).toBe(0);
  });

  it('keeps the function shut to a caller the domain would have refused', async () => {
    const [deals, archive, globex, plan] = [
      await idAt('clients/acme/deals'),
      await idAt('archive'),
      await idAt('clients/globex-inc'),
      await idAt('clients/acme/plan.md'),
    ];
    // a edits clients/acme/deals and does not manage it: not out, and not a rename either.
    expect(await direct(a, deals, archive, 'deals')).toBe('OB403');
    expect(await direct(a, deals, await idAt('clients/acme'), 'deals-2')).toBe('OB403');
    // b cannot see it at all.
    expect(await direct(b, deals, archive, 'deals')).toBe('OB403');
    // m manages a restricted folder and only edits archive.
    expect(await direct(m, globex, archive, 'globex')).toBe('OB403');
    // An admin: a name that is not one path part, a file, a folder under itself or into itself,
    // a parent that is a file, a parent of another workspace or of nobody.
    expect(await direct(owner, deals, archive, 'x/y')).toBe('OB403');
    expect(await direct(owner, deals, archive, '..')).toBe('OB403');
    expect(await direct(owner, plan, archive, 'plan.md')).toBe('OB403');
    expect(await direct(owner, await idAt('clients/acme'), deals, 'acme')).toBe('OB403');
    expect(await direct(owner, deals, deals, 'deals')).toBe('OB403');
    expect(await direct(owner, deals, plan, 'deals')).toBe('OB403');
    expect(await direct(owner, deals, '00000000-0000-4000-8000-000000000000', 'deals')).toBe(
      'OB403',
    );
    // Across me/, either way, and a's private folder is nobody else's to move.
    const [mine, work] = [await privateId('me'), await privateId('me/archive/work')];
    expect(await direct(a, work, archive, 'work')).toBe('OB403');
    expect(await direct(a, work, null, 'work')).toBe('OB403');
    expect(await direct(owner, deals, mine, 'deals')).toBe('OB403');
    expect(await direct(owner, archive, null, 'me')).toBe('OB403');
    expect(await direct(owner, work, await privateId('me'), 'work')).toBe('OB403');
    expect((await rowAt('clients/acme/deals'))?.id).toBeDefined();
    expect(await privateId('me/archive/work')).toBeDefined();
    expect(await broken()).toBe(0);
  });
});

describe('what a folder move may not do', () => {
  it('never moves a folder into itself', async () => {
    for (const to of ['projects/inner', 'projects/older/projects']) {
      expect(await refusal(move(owner, 'projects', to)), to).toMatchObject({
        code: 'invalid_request',
        message: 'A folder cannot be moved into itself',
      });
    }
    expect((await refusal(move(a, 'me', 'me/me'))).code).toBe('invalid_request');
  });

  it('answers 409 for a node the caller sees at the new path, and 404 for one it cannot see', async () => {
    expect(await refusal(move(owner, 'archive/b-box', 'projects'))).toMatchObject({
      code: 'conflict',
      message: 'projects already exists',
    });
    // clients is open and b may write there. clients/acme is there, and b cannot see it.
    expect(await refusal(move(b, 'archive/b-box', 'clients/acme'))).toMatchObject({
      code: 'not_found',
      message: 'Not found',
    });
    expect((await rowAt('archive/b-box'))?.id).toBeDefined();
    expect(await broken()).toBe(0);
  });

  it('never crosses me/, in either direction', async () => {
    expect((await refusal(move(a, 'me/archive', 'notes/archive'))).code).toBe('invalid_request');
    expect((await refusal(move(owner, 'notes', 'me/notes'))).code).toBe('invalid_request');
    expect((await rowAt('notes'))?.id).toBeDefined();
  });

  it('refuses a move that would make a path under the folder longer than 1,024 characters', async () => {
    const long = 'x'.repeat(200);
    const deep = `notes/deep/${[long, long, long, long, long].join('/')}`; // 1,015 characters
    await createFolder(ctx, owner, { path: deep });
    await createFolder(ctx, owner, { path: `archive/${long}` });
    expect(await refusal(move(owner, 'notes/deep', `archive/${long}/deep`))).toMatchObject({
      code: 'invalid_request',
      message: 'A path under this folder would be longer than 1,024 characters at the new place',
    });
    expect((await rowAt(deep))?.id).toBeDefined();
    // A shorter place takes it.
    expect((await move(owner, 'notes/deep', 'archive/deep')).moved).toBe(6);
  });

  it('refuses more than 5,000 nodes and changes nothing, and moves exactly 5,000', async () => {
    await createFolder(ctx, owner, { path: 'big' });
    const big = await idAt('big');
    await admin.$client`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, current_version)
      select ${workspaceId}, ${big}, 'file', 'f' || i, 'big/f' || i, array[${big}]::uuid[],
             ${owner.principalId}, 0
        from generate_series(1, 5000) as i`;
    // The table just grew fifty times in one statement. Until it is analyzed, every read through
    // row-level security plans readable_node_ids (30-access.sql) for a table of a hundred rows and
    // takes seconds. Autovacuum does this within a minute; the test does not wait for it.
    await admin.$client`analyze nodes`;
    expect(await refusal(move(owner, 'big', 'huge'))).toMatchObject({
      code: 'conflict',
      message:
        'This folder holds more than 5,000 files and folders, too many to move in one step. Move the folders inside it one at a time, or import a copy at the new path with the CLI: onebrain import <path> --into <folder>',
    });
    expect((await rowAt('big/f5000'))?.id).toBeDefined();
    expect(await rowAt('huge')).toBeUndefined();
    expect(await moveEvents(big)).toHaveLength(0);
    // A deleted row counts toward the limit: it is rewritten too.
    await admin.$client`
      update nodes set deleted_at = now() where workspace_id = ${workspaceId} and path = 'big/f2'`;
    expect((await refusal(move(owner, 'big', 'huge'))).code).toBe('conflict');
    await admin.$client`delete from nodes where workspace_id = ${workspaceId} and path = 'big/f1'`;
    const result = await move(owner, 'big', 'huge');
    expect(result.moved).toBe(4999); // live nodes: the folder and 4,998 files
    expect((await rowAt('huge/f5000'))?.id).toBeDefined();
    expect((await rowAt('huge/f2', true))?.id).toBeDefined();
    // To another parent: one access.change for each of the 5,000 rows, the deleted one included.
    expect((await move(owner, 'huge', 'archive/huge')).moved).toBe(4999);
    const [changes] = await admin.$client`
      select count(*)::int as n from audit_events
       where workspace_id = ${workspaceId} and action = 'access.change'
         and detail -> 'after' -> 'ancestors' @> to_jsonb(${big}::text)`;
    expect((changes?.n as number) + (await accessChanges([big]))).toBe(5000);
    expect(await broken()).toBe(0);
  });
});

describe('the settings that name a folder by its path', () => {
  const settings = async () => {
    const [row] = await admin.$client`
      select capture_folder as capture, global_paths as global from workspaces
       where id = ${workspaceId}`;
    return { capture: row?.capture, global: row?.global?.toSorted() ?? null };
  };
  /** Where a session of a@test, no admin, lands. */
  const landsIn = async () => (await getCaptureConfig(ctx, a)).captureFolder;

  beforeAll(async () => {
    for (const path of ['team/calls', 'team/calls-old', 'elsewhere']) {
      await createFolder(ctx, owner, { path });
    }
    await updateWorkspace(ctx, owner, {
      captureFolder: 'team/calls',
      // The last names no folder: a setting may name one that is still to come.
      globalPaths: ['team/calls', 'team/calls-old', 'team/calls/later'],
    });
  });

  it.each([
    ['a rename', 'team/calls', 'team/talks', 'team/talks', 'team/calls-old'],
    ['a move', 'team/talks', 'elsewhere/talks', 'elsewhere/talks', 'team/calls-old'],
    ['a rename above it', 'elsewhere', 'other', 'other/talks', 'team/calls-old'],
    ['a move above it', 'other', 'team/other', 'team/other/talks', 'team/calls-old'],
    ['a move of another alone', 'team/calls-old', 'team/old', 'team/other/talks', 'team/old'],
  ])('follow their folder through %s', async (_what, from, to, capture, other) => {
    await move(owner, from, to);
    expect(await settings()).toEqual({
      capture,
      global: [capture, `${capture}/later`, other].toSorted(),
    });
    expect(await landsIn()).toBe(capture);
  });

  it('stay as they are when the move is refused, and when the folder is deleted', async () => {
    const before = await settings();
    expect((await refusal(move(owner, 'team/other', 'archive'))).code).toBe('conflict');
    expect((await refusal(move(b, 'team/other', 'team/mine'))).code).toBe('forbidden');
    expect(await settings()).toEqual(before);
    await deleteNode(ctx, owner, { path: 'team/other/talks' });
    expect(await settings()).toEqual(before);
    expect(await landsIn()).toBeNull();
  });

  it('stay empty where there is none', async () => {
    await updateWorkspace(ctx, owner, { captureFolder: null, globalPaths: [] });
    await move(owner, 'team/old', 'team/older');
    expect(await settings()).toEqual({ capture: null, global: null });
  });
});
