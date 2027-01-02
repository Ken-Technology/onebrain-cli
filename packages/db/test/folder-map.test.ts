// DEV-20545: the folder map's tables at the database level (sql/361-folder-map.sql). Who reads and
// writes the map, its entries, the profiles and the router's picks, whatever the query: a
// restricted folder's entry, and so its line, never reaches someone who cannot read that folder,
// and the API role reads no profile. Plus folder_route's write check, for the caller and for the
// loop's saver, and the index the profiles job reads a folder's newest memories by
// (sql/362-memories-folder-created.sql). The router's rules over these rows are in
// packages/domain/test/folder-map.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Db,
  type Tx,
  withLoop,
  withPrincipal,
  withWorkspaceWorker,
} from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';
import { seed } from './helpers.ts';

const DENIED = '42501';

let database: TestDatabase;
let admin: Db;
let app: Db;
let worker: Db;
let loop: Db;
let a: Caller; // the admin of workspace a
let editor: Caller; // an editor of a: reads and writes open folders, not restricted ones
let b: Caller; // the admin of another workspace
let landing: string; // restricted
let open: string;
let secret: string; // restricted: the admin alone reads it
let entryOpen: string;
let entrySecret: string;

const outcome = async (run: Promise<unknown>) => {
  try {
    await run;
    return 'ok';
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause ?? (error as { code?: string });
    return cause.code;
  }
};
const as = <T>(caller: Caller, run: (tx: Tx) => Promise<T>) => withPrincipal(app, caller, run);

const folder = async (of: Caller, name: string, access: 'open' | 'restricted') => {
  const [row] = await admin.$client`
    insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, access)
    values (${of.workspaceId}, 'folder', ${name}, ${name}, '{}'::uuid[], ${of.principalId}, ${access})
    returning id`;
  return row?.id as string;
};
/** A unit vector along one axis, as halfvec text. */
const axis = (n: number) =>
  `[${Array.from({ length: 1024 }, (_, i) => (i === n ? 1 : 0)).join(',')}]`;

type Route = { kind: string; path: string; writable: boolean | null };
/** folder_route for a save that names no folder (remember), as the transaction's caller. */
const named = (tx: Tx) =>
  tx.execute<Route>(sql`
    select kind, path, writable from folder_route(null::uuid, 'named', 'one-repo', null::uuid,
                                                  null::halfvec(1024), null)
     order by kind, path`);

beforeAll(async () => {
  database = await createTestDatabase();
  admin = database.connect('admin');
  app = database.connect('app');
  worker = database.connect('worker');
  loop = database.connect('loop');
  a = await seed(admin, 'a');
  b = await seed(admin, 'b');
  const [user] = await admin.$client`
    insert into principals (kind, display_name, email) values ('user', 'ed', 'ed@test') returning id`;
  await admin.$client`
    insert into workspace_members (workspace_id, principal_id, role)
    values (${a.workspaceId}, ${user?.id}, 'editor')`;
  editor = { ...a, principalId: user?.id, actsAs: user?.id, role: 'editor', displayName: 'ed' };
  landing = await folder(a, 'landing', 'restricted');
  open = await folder(a, 'open', 'open');
  secret = await folder(a, 'secret', 'restricted');
});

afterAll(async () => {
  await database?.drop();
});

describe('who writes the map', () => {
  it('lets only an admin who is a person set the map, through folder_map_put alone', async () => {
    const put = (tx: Tx) => tx.execute(sql`select folder_map_put(${landing}::uuid, true)`);
    expect(await outcome(as(editor, put))).toBe('OB403');
    expect(
      await outcome(
        as(editor, (tx) =>
          tx.execute(sql`
            insert into folder_maps (workspace_id, landing_node_id, updated_by)
            values (${a.workspaceId}, ${landing}, ${editor.principalId})`),
        ),
      ),
    ).toBe(DENIED);
    expect(await outcome(as(a, put))).toBe('ok');
    expect(await outcome(as(a, (tx) => tx.execute(sql`update folder_maps set floor = 0.5`)))).toBe(
      DENIED,
    );
  });

  it('lets an admin write the entries and nobody else', async () => {
    const entry = (tx: Tx, node: string, repos: string, similarity: boolean) =>
      tx.execute<{ id: string }>(sql`
        insert into folder_map_entries (workspace_id, folder_node_id, description_enc, repos, similarity)
        values (${a.workspaceId}, ${node}, '\\x00'::bytea, ${repos}::text[], ${similarity})
        returning id`);
    expect(await outcome(as(editor, (tx) => entry(tx, open, '{}', true)))).toBe(DENIED);
    const [first] = await as(a, (tx) => entry(tx, open, '{one-repo}', true));
    const [second] = await as(a, (tx) => entry(tx, secret, '{}', false));
    entryOpen = first?.id as string;
    entrySecret = second?.id as string;
    expect(await outcome(as(editor, (tx) => tx.execute(sql`delete from folder_map_entries`)))).toBe(
      'ok',
    );
    // The editor's delete matched no row it may write: both entries are still there.
    const [left] = await admin.$client`
      select count(*)::int as n from folder_map_entries where workspace_id = ${a.workspaceId}`;
    expect(left?.n).toBe(2);
  });
});

describe('who reads the map', () => {
  it('shows an entry only to whoever reads its folder, whatever the query', async () => {
    const ids = (of: Caller) =>
      as(of, async (tx) =>
        (
          await tx.execute<{ id: string }>(sql`
            select id from folder_map_entries order by id`)
        ).map((row) => row.id),
      );
    expect(await ids(a)).toEqual([entryOpen, entrySecret].sort());
    // No join to nodes, no domain: the table itself hides the restricted folder's entry and line.
    expect(await ids(editor)).toEqual([entryOpen]);
    expect(await ids(b)).toEqual([]);
    const maps = (of: Caller) =>
      as(of, async (tx) => (await tx.execute(sql`select 1 from folder_maps`)).length);
    expect(await maps(editor)).toBe(1);
    expect(await maps(b)).toBe(0);
  });

  it('shows the API role no profile and no router pick, and lets the worker write the tuning only', async () => {
    await withWorkspaceWorker(worker, a.workspaceId, (tx) =>
      tx.execute(sql`
        insert into folder_profiles (entry_id, workspace_id, model_id, description_vec, centroid)
        values (${entryOpen}, ${a.workspaceId}, 'fake', ${axis(0)}::halfvec(1024), ${axis(0)}::halfvec(1024)),
               (${entrySecret}, ${a.workspaceId}, 'fake', ${axis(1)}::halfvec(1024), ${axis(1)}::halfvec(1024))`),
    );
    // No grant at all: a profile is read only as a score, inside folder_route.
    for (const who of [a, editor]) {
      expect(await outcome(as(who, (tx) => tx.execute(sql`select 1 from folder_profiles`)))).toBe(
        DENIED,
      );
    }
    expect(await outcome(as(a, (tx) => tx.execute(sql`select 1 from memory_routes`)))).toBe(DENIED);
    const set = (column: string) =>
      withWorkspaceWorker(worker, a.workspaceId, (tx) =>
        tx.execute(sql`update folder_maps set ${sql.raw(column)}`),
      );
    expect(await outcome(set('similarity = false'))).toBe(DENIED);
    expect(await outcome(set(`landing_node_id = '${open}'`))).toBe(DENIED);
    expect(await outcome(set('tune_sample = 3, tune_reason = null'))).toBe('ok');
    expect(
      await outcome(
        withWorkspaceWorker(worker, a.workspaceId, (tx) =>
          tx.execute(sql`delete from folder_map_entries`),
        ),
      ),
    ).toBe(DENIED);
  });
});

describe('folder_route', () => {
  it("checks the caller's write right only for the folders a save can go to", async () => {
    // The repository names `open`; the landing folder is restricted: the admin writes it, the
    // editor does not. `secret` can be no pick (no vector), so it is not checked.
    expect(await as(a, named)).toEqual([
      { kind: 'entry', path: 'open', writable: true },
      { kind: 'entry', path: 'secret', writable: null },
      { kind: 'landing', path: 'landing', writable: true },
    ]);
    const forEditor = await as(editor, named);
    expect(forEditor.find((row) => row.kind === 'landing')?.writable).toBe(false);
    expect(await as(b, named)).toEqual([]);
  });

  it("answers the loop for whom the session was captured, never for the loop's own role", async () => {
    await admin.$client`
      insert into loop_settings (workspace_id) values (${a.workspaceId}) on conflict do nothing`;
    const [agent] = await admin.$client`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'one-brain', ${a.workspaceId}, 'workspace') returning id`;
    await admin.$client`
      update loop_settings set agent_id = ${agent?.id} where workspace_id = ${a.workspaceId}`;
    await admin.$client`
      insert into workspace_keys (workspace_id, wrapped_key, key_ref)
      values (${a.workspaceId}, '\\x00', 'test') on conflict do nothing`;
    const [capture] = await admin.$client`
      update workspaces set capture_folder = 'open' where id = ${a.workspaceId}
      returning capture_folder`;
    expect(capture?.capture_folder).toBe('open');
    const forSaver = (saver: string) =>
      withLoop(loop, a.workspaceId, async (tx) =>
        Object.fromEntries(
          (
            await tx.execute<Route>(sql`
              select kind, path, writable from folder_route(${open}::uuid, 'captured', 'one-repo',
                                                            ${saver}::uuid, null::halfvec(1024), null)`)
          ).map((row) => [`${row.kind} ${row.path}`, row.writable]),
        ),
      );
    // The capture folder is never a pick; its entry is still listed for the repository.
    expect(await forSaver(a.principalId)).toMatchObject({ 'landing landing': true });
    expect(await forSaver(editor.principalId)).toMatchObject({ 'landing landing': false });
  });
});

describe('the profiles read', () => {
  it("has each folder's memories by time, newest first, built as 362-memories-folder-created.sql states it", async () => {
    // The profiles job takes a folder's newest memories through it (profiles.ts): without it each
    // map folder walked every memory of the workspace. onebrain_deploy.index skips a name that
    // exists, so a concurrent build by hand must state the index exactly so.
    const [index] = await admin.$client`
      select pg_get_indexdef('memories_folder_created_idx'::regclass) as def`;
    expect(index?.def).toBe(
      'CREATE INDEX memories_folder_created_idx ON public.memories USING btree (workspace_id, folder_node_id, created_at DESC, id DESC)',
    );
  });
});
