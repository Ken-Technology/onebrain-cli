// The longer lists of sql/442-readable-new-nodes.sql (DEV-35179), from its security review: on a server
// with 20,000 nodes a kept readable set lives through 512 notes of new files and 250 nodes its caller has
// not seen. Here, at 21,000 nodes: a grant taken at each note count from 129 to 512, the unseen files a
// caller must never get (below a shut folder, in a folder the caller lost, another workspace's, somebody's
// private one, a memory an access rule hides), a caller who stops being an admin, the server crossing
// 20,000 nodes in both directions with sets open, and readers beside writers truly at once. Every
// statement holds the kept path to the set worked out anew under its own snapshot, and to the rows the
// policy shows. readable-races.test.ts does the same below 20,000 nodes, so with the shorter lists.
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;
let database: TestDatabase;
let seed: Sql; // the server's admin: policies do not apply
const opened: Sql[] = [];
let ws = '';
let ws2 = '';
let team = '';
let rule = '';
const p: Record<string, string> = {};
const top: Record<string, string> = {};
const wsOf: Record<string, string> = {};
const con: Record<string, Sql> = {};

const open = (url: string) => {
  const c = postgres(url, { max: 1, onnotice: () => {} });
  opened.push(c);
  return c;
};
const sorted = (ids: (string | undefined)[]) => (ids as string[]).slice().sort();

/** One node, by one statement: so one note, or a change when it is restricted. */
async function put(
  folder: string,
  o: {
    priv?: boolean;
    owner?: string;
    on?: Sql | Tx;
    kind?: 'file' | 'folder';
    restricted?: boolean;
    below?: string; // a folder made by put, under `folder`
  } = {},
): Promise<string> {
  const name = randomUUID();
  const kind = o.kind ?? 'file';
  // A private node lies under me/, whatever folder was named (nodes_private_path_check).
  const parent = o.priv ? null : (o.below ?? (top[folder] as string));
  const ancestors = o.priv ? [] : o.below ? [top[folder], o.below] : [top[folder]];
  const [row] = await (o.on ?? seed)`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility,
                       access, write_policy, current_version)
    values (${wsOf[folder] as string}, ${parent}, ${kind}, ${name}, ${`${o.priv ? 'me' : folder}/${name}`},
            ${`{${ancestors.join(',')}}`}::uuid[], ${o.owner ?? (p.admin as string)},
            ${o.priv ? 'private' : 'workspace'},
            ${kind === 'folder' ? (o.restricted ? 'restricted' : 'open') : null},
            ${kind === 'folder' ? 'inherit' : null}, ${kind === 'file' ? 1 : null})
    returning id`;
  return row?.id as string;
}
/** `count` files in a folder, one statement each, so `count` notes. */
const many = (count: number, folder = 'notes', on: Sql = seed) =>
  count > 0
    ? on.unsafe(`
      do $$ begin
        for i in 1..${count} loop
          insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                             visibility, current_version)
          select '${wsOf[folder]}', '${top[folder]}', 'file', n, '${folder}/' || n,
                 array['${top[folder]}'::uuid], '${p.admin}', 'workspace', 1
            from (select gen_random_uuid()::text as n) f;
        end loop;
      end $$`)
    : Promise.resolve();
/** `count` files by one statement: one note when there are at most 64. */
const batch = (count: number, folder = 'notes') => seed`
  insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility,
                     current_version)
  select ${wsOf[folder] as string}, ${top[folder] as string}, 'file', n, ${`${folder}/`} || n,
         array[${top[folder] as string}::uuid], ${p.admin as string}, 'workspace', 1
    from (select gen_random_uuid()::text as n from generate_series(1, ${count})) f`;

type Seen = { same: boolean; once: boolean; inSet: string[]; rows: string[]; computed: boolean };
const LOOK = (tx: Tx, ids: string[]) => tx`
  select r.ids = test_now() as same,
         cardinality(r.ids) = (select count(distinct x) from unnest(r.ids) x) as once,
         array(select x from unnest(${`{${ids.join(',')}}`}::uuid[]) x where x = any (r.ids) order by 1)::text[] as in_set,
         array(select n.id from nodes n where n.id = any (${`{${ids.join(',')}}`}::uuid[]) order by 1)::text[] as rows
    from (select readable_node_ids() as ids offset 0) r`;
/** One transaction of a caller as onebrain_app, on the caller's own connection. */
async function as<T>(
  who: string,
  fn: (tx: Tx) => Promise<T>,
  o: { board?: boolean; workspace?: string; options?: string; mode?: string; c?: Sql } = {},
): Promise<T> {
  con[who] ??= open(database.appUrl);
  const c = o.c ?? (con[who] as Sql);
  return (await c.begin(o.options ?? '', async (tx) => {
    await tx`select set_config('app.workspace_id', ${o.workspace ?? ws}, true),
                    set_config('app.principal_id', ${p[who] as string}, true),
                    set_config('app.acts_as', ${p[who] as string}, true),
                    set_config('app.request_id', ${randomUUID()}, true)`;
    if (o.board) await tx`select set_config('app.board', 'on', true)`;
    if (o.mode) await tx`select set_config('app.readable_per_request', ${o.mode}, true)`;
    return fn(tx);
  })) as T;
}
/** What a request of `who` gets: held to a fresh computation and to the policy's rows, and with no id twice. */
async function ask(
  who: string,
  ids: (string | undefined)[] = [],
  o: Parameters<typeof as>[2] = {},
): Promise<Seen> {
  return as(
    who,
    async (tx) => {
      const [row] = await LOOK(tx, ids as string[]);
      const [n] =
        await tx`select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`;
      const seen: Seen = {
        same: row?.same,
        once: row?.once,
        inSet: sorted(row?.in_set),
        rows: sorted(row?.rows),
        computed: (n?.n as number) > 0,
      };
      expect([who, seen.same, seen.once], 'the kept path is the fresh set, no id twice').toEqual([
        who,
        true,
        true,
      ]);
      expect(seen.rows, `${who}: the policy shows what is in the set`).toEqual(seen.inSet);
      return seen;
    },
    o,
  );
}
const notes = async () =>
  (await seed`select count(*)::int as n from access_new_nodes`)[0]?.n as number;
const count = async () =>
  (await seed`select reltuples::int as n from pg_class where oid = 'nodes'::regclass`)[0]
    ?.n as number;
const PEOPLE = ['admin', 'editor', 'viewer', 'viewer2', 'agent', 'flip'];
/** A change to access, so no note is left, and then every caller's set kept. */
async function reset() {
  // Past 128,000 dead pieces nothing is stored until vacuum has been (440): a run of many stores gets there.
  await seed.unsafe('vacuum readable_kept');
  await seed`delete from grants where false`; // the trigger fires for the statement
  for (const who of PEOPLE) await ask(who);
  await ask('other', [], { workspace: ws2 });
  await ask('editor', [], { workspace: ws2 });
  for (const who of PEOPLE) expect([who, (await ask(who)).computed]).toEqual([who, false]);
  expect(await notes()).toBe(0);
}
const grantOps = (who: string) => seed`
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  values (${ws}, ${top.ops as string}, 'principal', ${p[who] as string}, 'view')`;
const revokeOps = (who: string) =>
  seed`delete from grants where node_id = ${top.ops as string} and grantee_id = ${p[who] as string}`;

beforeAll(async () => {
  database = await createTestDatabase();
  seed = open(database.url);
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const mk = async (slug: string) =>
    (
      await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, ${slug}, ${slug}) returning id`
    )[0]?.id as string;
  ws = await mk('kenso');
  ws2 = await mk('other');
  const person = async (name: string, role: string | null, workspace = ws) => {
    const [row] = role
      ? await seed`insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`
      : await seed`insert into principals (kind, display_name, workspace_id, owner_kind) values ('agent', ${name}, ${workspace}, 'workspace') returning id`;
    if (role)
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${workspace}, ${row?.id}, ${role})`;
    p[name] = row?.id;
  };
  await person('admin', 'admin');
  await person('editor', 'editor');
  await person('viewer', 'viewer'); // in the team that was granted deals
  await person('viewer2', 'viewer'); // granted ops
  await person('flip', 'admin'); // whose role the tests change
  await person('agent', null); // reads what it was granted: ops
  await person('other', 'admin', ws2);
  // The editor is in the other workspace too, as its admin: one person, two sets.
  await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws2}, ${p.editor as string}, 'admin')`;
  for (const [name, access, workspace] of [
    ['notes', 'open', ws],
    ['ops', 'restricted', ws],
    ['deals', 'restricted', ws],
    ['shut', 'restricted', ws],
    ['theirs', 'open', ws2],
  ] as const) {
    const owner = workspace === ws ? p.admin : p.other;
    const [row] = await seed`
      insert into nodes (workspace_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${workspace}, 'folder', ${name}, ${name}, '{}', ${owner as string}, 'workspace', ${access}, 'inherit') returning id`;
    top[name] = row?.id;
    wsOf[name] = workspace;
  }
  team = (
    await seed`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`
  )[0]?.id;
  await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${p.viewer as string})`;
  await seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
             values (${ws}, ${top.deals as string}, 'group', ${team}, 'view')`;
  await grantOps('agent');
  await grantOps('viewer2');
  rule = (
    await seed`insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
               values (${ws}, '\\x00', ${p.admin as string}, 'active', ${`{${p.admin}}`}::uuid[]) returning id`
  )[0]?.id;
  for (let i = 0; i < 21; i += 1) await batch(1000);
  // The limits go by Postgres's count, which only analyze and vacuum set: the tests say when.
  await seed`alter table nodes set (autovacuum_enabled = false)`;
  await seed`analyze nodes`;
  await seed`alter function readable_node_ids_now() rename to readable_node_ids_counted`;
  await seed.unsafe(`
    create function readable_node_ids_now() returns uuid[]
    language plpgsql stable security definer set search_path = public, pg_temp as $$
    begin
      perform set_config('test.computed',
        (coalesce(nullif(current_setting('test.computed', true), ''), '0')::int + 1)::text, true);
      return readable_node_ids_counted();
    end $$;
    create function test_now() returns uuid[]
    language sql stable security definer set search_path = public, pg_temp as $$ select readable_node_ids_counted() $$;
    alter function readable_node_ids_now() owner to onebrain_owner;
    alter function test_now() owner to onebrain_owner;
    revoke execute on function readable_node_ids_now(), test_now() from public;
    grant execute on function test_now() to onebrain_app;`);
}, 300_000);
afterAll(async () => {
  for (const c of opened) await c.end({ timeout: 5 }).catch(() => {});
  await database?.drop();
});

describe('at 21,000 nodes, with the longer lists', () => {
  it('goes by the limits of a big server', async () => {
    expect(await count()).toBeGreaterThanOrEqual(20_000);
  });

  it.each([129, 130, 200, 256, 257, 384, 511, 512])(
    'a set that lived through %i notes ends with the grant that is taken then',
    async (wanted) => {
      await reset();
      const mine = await put('ops'); // the agent and viewer2 read it by their grants
      const open1 = await put('notes');
      const shut = await put('shut');
      let made = 3;
      while (made < wanted) {
        const step = Math.min(200, wanted - made);
        await many(step);
        made += step;
        // Never more than 250 unseen: the sets live on.
        for (const who of ['agent', 'viewer', 'viewer2', 'editor']) {
          expect([who, (await ask(who, [mine, open1, shut])).computed]).toEqual([who, false]);
        }
      }
      expect(await notes()).toBe(wanted);
      expect((await ask('agent', [mine, open1, shut])).inSet).toEqual([mine]);
      expect((await ask('viewer2', [mine, open1, shut])).inSet).toEqual(sorted([mine, open1]));
      await revokeOps('agent');
      const after = await ask('agent', [mine, open1, shut]);
      expect(after).toMatchObject({ computed: true, inSet: [], rows: [] });
      expect(await notes()).toBe(0);
      // Who kept the grant reads on, from a set worked out anew.
      expect(await ask('viewer2', [mine, open1, shut])).toMatchObject({
        computed: true,
        inSet: sorted([mine, open1]),
      });
      expect((await ask('viewer', [mine, open1, shut])).inSet).toEqual([open1]);
      await grantOps('agent');
      expect((await ask('agent', [mine])).inSet).toEqual([mine]);
    },
    240_000,
  );

  it('a grant taken while a caller has 300 to 500 notes unseen counts at once too', async () => {
    for (const unseen of [300, 500]) {
      await reset();
      const mine = await put('ops');
      await many(unseen - 1);
      await revokeOps('agent');
      expect(await ask('agent', [mine])).toMatchObject({ computed: true, inSet: [] });
      await grantOps('agent');
    }
  }, 240_000);

  it.each([101, 150, 249, 250, 251])(
    '%i unseen files: none below a shut folder, of another workspace, private to another or in a lost folder is sorted in',
    async (unseen) => {
      await reset();
      const s = {
        open: await put('notes'),
        shut: await put('shut'),
        ops: await put('ops'),
        deals: await put('deals'),
        theirs: await put('theirs', { owner: p.other }),
        priv: await put('notes', { priv: true, owner: p.editor }),
      };
      const folder = await put('notes', { kind: 'folder' });
      const memory = async (keys: string) =>
        (
          await seed`
            insert into memories (workspace_id, folder_node_id, text_enc, author_principal_id, dedupe_key, access_keys)
            values (${ws}, ${folder}, '\\x00', ${p.admin as string}, ${randomUUID()}, ${keys}::uuid[]) returning id`
        )[0]?.id as string;
      const hidden = await memory(`{${rule}}`);
      const shown = await memory('{}');
      await many(unseen - 7);
      const all = Object.values(s);
      const reads: Record<string, string[]> = {
        viewer: [s.open, s.deals],
        viewer2: [s.open, s.ops],
        editor: [s.open, s.priv],
        agent: [s.ops],
        admin: [s.open, s.shut, s.ops, s.deals],
        flip: [s.open, s.shut, s.ops, s.deals],
      };
      for (const [who, mine] of Object.entries(reads)) {
        const admin = who === 'admin' || who === 'flip';
        const got = await ask(who, all);
        expect([who, got.inSet]).toEqual([who, sorted(mine)]);
        expect([who, got.computed]).toEqual([who, unseen > (admin ? 100 : 250)]);
      }
      const theirs = await ask('other', all, { workspace: ws2 });
      expect(theirs.inSet).toEqual([s.theirs]);
      // The same person in the other workspace: that workspace's file alone, and none of their own from here.
      expect((await ask('editor', all, { workspace: ws2 })).inSet).toEqual([s.theirs]);
      // The rule hides its memory in the new folder from the viewer, whichever way the set came to be.
      const memories = (who: string) =>
        as(who, async (tx) =>
          (await tx`select id from memories where id = any (${[hidden, shown]}::uuid[])`).map(
            (r) => r.id as string,
          ),
        );
      expect(await memories('viewer')).toEqual([shown]);
      expect(sorted(await memories('admin'))).toEqual(sorted([hidden, shown]));

      // A folder the caller loses after the file came, with the file still unseen.
      const ops2 = await put('ops');
      const deals2 = await put('deals');
      await many(unseen - 2);
      await revokeOps('agent');
      await seed`delete from group_members where group_id = ${team} and principal_id = ${p.viewer as string}`;
      expect((await ask('agent', [s.ops, ops2])).inSet).toEqual([]);
      expect((await ask('viewer', [s.deals, deals2, s.open])).inSet).toEqual([s.open]);
      // And a file that comes after the loss: looked at, never sorted in.
      const ops3 = await put('ops');
      const deals3 = await put('deals');
      await many(unseen - 2);
      expect(await ask('agent', [ops2, ops3])).toMatchObject({ computed: unseen > 250, inSet: [] });
      expect(await ask('viewer', [deals2, deals3])).toMatchObject({
        computed: unseen > 250,
        inSet: [],
      });
      expect((await ask('viewer2', [ops2, ops3])).inSet).toEqual(sorted([ops2, ops3]));
      await grantOps('agent');
      await seed`insert into group_members (workspace_id, group_id, principal_id) values (${ws}, ${team}, ${p.viewer as string})`;
      expect((await ask('agent', [ops2, ops3])).inSet).toEqual(sorted([ops2, ops3]));
      expect((await ask('viewer', [deals2, deals3])).inSet).toEqual(sorted([deals2, deals3]));
    },
    240_000,
  );

  it('200 unseen and a file whose writer was still open when the grant went: not sorted in', async () => {
    await reset();
    const writer = open(database.url);
    const r = await writer.reserve();
    await r`begin`;
    const late = await put('ops', { on: r as unknown as Sql });
    await revokeOps('agent'); // commits, and cannot take the open writer's note
    expect((await ask('agent', [late])).inSet).toEqual([]); // stores a set that saw neither
    await r`commit`;
    r.release();
    await many(199);
    expect(await notes()).toBe(200);
    expect(await ask('agent', [late])).toMatchObject({ computed: false, inSet: [] });
    expect((await ask('viewer2', [late])).inSet).toEqual([late]);
    await grantOps('agent');
    expect((await ask('agent', [late])).inSet).toEqual([late]);
  }, 120_000);

  it('a new restricted folder among 200 unseen ends every set, and what comes below it stays shut', async () => {
    await reset();
    await many(120);
    const closed = await put('notes', { kind: 'folder', restricted: true });
    expect(await notes()).toBe(0);
    await many(79);
    const below = await put('notes', { below: closed });
    for (const who of ['viewer', 'editor', 'agent']) {
      expect([who, (await ask(who, [closed, below])).inSet]).toEqual([who, []]);
    }
    expect((await ask('admin', [closed, below])).inSet).toEqual(sorted([closed, below]));
    await many(150);
    const below2 = await put('notes', { below: closed });
    expect(await ask('viewer', [closed, below, below2])).toMatchObject({
      computed: false,
      inSet: [],
    });
  }, 120_000);

  it('a caller who stops being an admin, or leaves, keeps no set of before, with 0 to 200 unseen', async () => {
    for (const unseen of [0, 60, 100, 200]) {
      await reset();
      const shut = await put('shut');
      const open1 = await put('notes');
      await many(40);
      // 42 unseen: an admin looks.
      expect(await ask('flip', [shut, open1])).toMatchObject({
        computed: false,
        inSet: sorted([shut, open1]),
      });
      const shut2 = unseen > 0 ? await put('shut') : undefined;
      await many(unseen - 1);
      await seed`update workspace_members set role = 'viewer' where principal_id = ${p.flip as string}`;
      const ids = [shut, open1, ...(shut2 ? [shut2] : [])];
      expect(await ask('flip', ids)).toMatchObject({ computed: true, inSet: [open1] });
      // As a viewer the same person looks at up to 250.
      const shut3 = await put('shut');
      await many(199);
      expect(await ask('flip', [...ids, shut3])).toMatchObject({ computed: false, inSet: [open1] });
      // Out of the workspace: nothing, at once.
      await many(60);
      await seed`delete from workspace_members where principal_id = ${p.flip as string}`;
      expect(await ask('flip', [...ids, shut3])).toMatchObject({ computed: true, inSet: [] });
      await many(120);
      expect(await ask('flip', [...ids, shut3])).toMatchObject({ computed: false, inSet: [] });
      await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${p.flip as string}, 'admin')`;
      expect((await ask('flip', [...ids, shut3])).inSet).toEqual(sorted([...ids, shut3]));
    }
  }, 240_000);

  it("an admin's board has an editor's set and an editor's list, and never the admin's own set", async () => {
    await reset();
    await ask('admin', [], { board: true });
    const shut = await put('shut');
    const open1 = await put('notes');
    await many(198);
    // 200 unseen: over an admin's 100, under a board's 250.
    expect(await ask('admin', [shut, open1], { board: true })).toMatchObject({
      computed: false,
      inSet: [open1],
    });
    expect(await ask('admin', [shut, open1])).toMatchObject({
      computed: true,
      inSet: sorted([shut, open1]),
    });
    expect((await ask('admin', [shut, open1], { board: true })).inSet).toEqual([open1]);
  }, 120_000);

  it('two requests of one caller at the same moment store one set each at most, with no id twice and none that was taken', async () => {
    for (let round = 0; round < 6; round += 1) {
      await reset();
      const mine = await put('ops');
      await many(60 + round * 30);
      const second = open(database.appUrl);
      const both = () => Promise.all([ask('agent', [mine]), ask('agent', [mine], { c: second })]);
      for (const got of await both()) expect(got.inSet).toEqual([mine]);
      // The grant goes between two pairs: neither of the next pair has the file.
      const pair = both();
      await revokeOps('agent');
      await pair;
      for (const got of await both()) expect(got.inSet).toEqual([]);
      const rows = await seed`
        select name, cardinality(ids) = (select count(distinct x) from unnest(ids) x) as once,
               ${mine}::uuid = any (ids) as has
          from readable_kept where caller = ${`${ws} ${p.agent}`} order by id desc`;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.once).toBe(true);
      expect(rows[0]?.has).toBe(false); // the newest is the one a next request takes
      expect(new Set(rows.map((row) => row.name)).size).toBe(rows.length);
      await grantOps('agent');
      await second.end({ timeout: 5 });
    }
  }, 240_000);
});

/**
 * Readers and writers at once, every reader statement held to its own snapshot. It ends when the readers
 * have made `statements` and the writers `writes`, or at the first wrong set where that is what the run is
 * for. Whichever side is ahead of the other waits, so what a run holds does not hang on how fast the
 * machine is. One write in `changeEvery` is a change to access.
 */
async function run(o: {
  statements: number;
  writes: number;
  changeEvery: number;
  untilWrong?: boolean;
}) {
  const wrong: string[] = [];
  const tally = { statements: 0, kept: 0, writes: 0, mostNotes: 0 };
  let failed = false; // one that throws ends the others too
  const running = () =>
    !failed &&
    !(o.untilWrong && wrong.length > 0) &&
    (tally.statements < o.statements || tally.writes < o.writes);
  // How far the readers are ahead of the writers, as a part of the whole run.
  const ahead = () => tally.statements / o.statements - tally.writes / o.writes;
  const any = <T>(of: T[]) => of[Math.floor(Math.random() * of.length)] as T;
  const sleep = (t: number) => new Promise((done) => setTimeout(done, t));
  const reader = async (who: string, c: Sql) => {
    while (running()) {
      if (ahead() > 0.05) {
        await sleep(2);
        continue;
      }
      const mode = any(['', '', 'changes']);
      const options = Math.random() < 0.15 ? 'isolation level repeatable read read only' : '';
      await as(
        who,
        async (tx) => {
          for (let i = 0; i < (mode ? 3 : 1); i += 1) {
            const [row] = await LOOK(tx, []);
            const [n] =
              await tx`select coalesce(nullif(current_setting('test.computed', true), ''), '0')::int as n`;
            tally.statements += 1;
            if (i === 0 && (n?.n as number) === 0) tally.kept += 1;
            if (!row?.same || !row?.once) wrong.push(`${who} ${mode} ${options} ${i}`);
          }
        },
        { c, mode: mode || undefined, options, board: who === 'admin' && Math.random() < 0.3 },
      );
    }
  };
  const writer = async (c: Sql) => {
    let made: string[] = [];
    while (running()) {
      if (ahead() < -0.05) {
        await sleep(2);
        continue;
      }
      tally.writes += 1;
      if (tally.writes % o.changeEvery === 0) {
        const kind = Math.floor(Math.random() * 7);
        if (kind === 0) {
          await c`delete from grants where node_id = ${top.ops as string} and grantee_id = ${p.agent as string}`;
          await sleep(30);
          await c`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
                  select ${ws}, ${top.ops as string}, 'principal', ${p.agent as string}, 'view'
                   where not exists (select 1 from grants where node_id = ${top.ops as string} and grantee_id = ${p.agent as string})`;
        } else if (kind === 1) {
          await c`update workspace_members set role = case role when 'admin' then 'viewer' else 'admin' end
                   where principal_id = ${p.flip as string}`;
        } else if (kind === 2) {
          await c`delete from group_members where group_id = ${team} and principal_id = ${p.viewer as string}`;
          await sleep(30);
          await c`insert into group_members (workspace_id, group_id, principal_id)
                  select ${ws}, ${team}, ${p.viewer as string}
                   where not exists (select 1 from group_members where group_id = ${team} and principal_id = ${p.viewer as string})`;
        } else if (kind === 3 && made.length) {
          await c`update nodes set deleted_at = now() where id = ${any(made)}`;
        } else if (kind === 4) {
          const closed = await put('notes', { kind: 'folder', restricted: true, on: c });
          await put('notes', { below: closed, on: c });
        } else if (kind === 5 && made.length) {
          await c`update nodes set parent_id = ${top.shut as string}, ancestors = array[${top.shut as string}::uuid]
                   where id = ${any(made)} and workspace_id = ${ws}`;
        } else {
          await batch(70);
        }
      } else if (Math.random() < 0.1) {
        // A writer that stays open over other commits, and sometimes takes it all back.
        await c
          .begin(async (tx) => {
            made.push(await put(any(['notes', 'ops', 'shut']), { on: tx }));
            await sleep(40);
            made.push(await put(any(['deals', 'theirs']), { on: tx }));
            if (Math.random() < 0.3) throw new Error('back');
          })
          .catch((error: Error) => {
            if (error.message !== 'back') throw error;
            made = made.slice(0, -2);
          });
      } else {
        const folder = any(['notes', 'notes', 'ops', 'deals', 'shut', 'theirs']);
        made.push(
          await put(folder, {
            on: c,
            ...(folder === 'notes' && Math.random() < 0.2 ? { priv: true, owner: p.editor } : {}),
            ...(folder === 'theirs' ? { owner: p.other } : {}),
          }),
        );
      }
      tally.mostNotes = Math.max(tally.mostNotes, await notes());
      await sleep(8);
    }
  };
  const tidy = async () => {
    for (let next = 0; running(); await sleep(20)) {
      if (tally.statements < next) continue;
      next += 400;
      await seed.unsafe('vacuum readable_kept');
    }
  };
  const readers = ['viewer', 'viewer', 'agent', 'flip', 'editor', 'admin', 'viewer2'];
  // All of them end before the next test starts, also when one fails.
  const ended = await Promise.allSettled(
    [
      ...readers.map((who) => reader(who, open(database.appUrl))),
      writer(open(database.url)),
      writer(open(database.url)),
      tidy(),
    ].map((one) =>
      one.catch((error) => {
        failed = true;
        throw error;
      }),
    ),
  );
  for (const end of ended) if (end.status === 'rejected') throw end.reason;
  return { wrong, ...tally };
}

describe('readers beside writers at 21,000 nodes', () => {
  it('with a change to access now and then: every statement has the set of its snapshot', async () => {
    await reset();
    const rare = await run({ statements: 5_700, writes: 4_500, changeEvery: 400 });
    expect(rare.wrong).toEqual([]);
    expect(rare.mostNotes).toBeGreaterThan(128); // lists longer than a small server's were lived through
    expect(rare.kept).toBeGreaterThan(0);
    const often = await run({ statements: 2_400, writes: 3_150, changeEvery: 15 });
    expect(often.wrong).toEqual([]);
  }, 400_000);

  it('the same run reports a look that asks no rule, so it would catch one', async () => {
    await reset();
    const [was] =
      await seed`select pg_get_functiondef('readable_with_new(uuid[],uuid[])'::regprocedure) as text`;
    const text = was?.text as string;
    const faulty = text.replace(/and access_level\([\s\S]*?\) is not null/, '');
    expect(faulty).not.toBe(text);
    await seed.unsafe(faulty);
    try {
      const planted = await run({
        statements: 1_600,
        writes: 1_600,
        changeEvery: 400,
        untilWrong: true,
      });
      expect(planted.wrong.length).toBeGreaterThan(0);
    } finally {
      await seed.unsafe(text);
    }
  }, 200_000);
});

describe('the server crosses 20,000 nodes with sets open', () => {
  it('downwards: a longer list than a small server keeps ends with the next new file, and reads stay right', async () => {
    await reset();
    // Rows go, and Postgres's count stays until the next analyze: the limits are still a big server's.
    await seed`delete from nodes where id in (
      select id from nodes where parent_id = ${top.notes as string} and kind = 'file' limit
        (select greatest(count(*) - 19200, 0) from nodes))`;
    expect(await count()).toBeGreaterThanOrEqual(20_000);
    await reset();
    const shut = await put('shut');
    const ops = await put('ops');
    await many(198);
    for (const who of ['viewer', 'agent'])
      expect((await ask(who, [shut, ops])).computed).toBe(false);
    await many(100);
    expect((await ask('agent', [shut, ops])).computed).toBe(false); // has seen all 300
    const shut2 = await put('shut');
    const ops2 = await put('ops');
    await many(148); // the viewer has 250 unseen, the agent 150
    expect(await notes()).toBe(450);
    await seed`analyze nodes`;
    expect(await count()).toBeLessThan(20_000);
    const ids = [shut, ops, shut2, ops2];
    // Now over a small server's 100: worked out again, and right.
    expect(await ask('viewer', ids)).toMatchObject({ computed: true, inSet: [] });
    expect(await ask('agent', ids)).toMatchObject({ computed: true, inSet: sorted([ops, ops2]) });
    expect(await ask('admin', ids)).toMatchObject({ inSet: sorted(ids) });
    // A set that has seen every note lives on, with 450 notes in its name, until the next file.
    expect(await ask('viewer', ids)).toMatchObject({ computed: false, inSet: [] });
    const shut3 = await put('shut');
    expect(await notes()).toBe(0);
    expect(await ask('viewer', [...ids, shut3])).toMatchObject({ computed: true, inSet: [] });
  }, 240_000);

  it('upwards: sets and notes of a small server go on under the longer limits, and reads stay right', async () => {
    expect(await count()).toBeLessThan(20_000);
    await reset();
    const shut = await put('shut');
    const ops = await put('ops');
    for (let i = 0; i < 10; i += 1) await batch(60); // 12 notes, 602 nodes
    expect(await notes()).toBe(12);
    // Over a small server's 100 unseen.
    expect(await ask('editor', [shut, ops])).toMatchObject({ computed: true, inSet: [] });
    await seed`analyze nodes`;
    expect(await count()).toBeGreaterThanOrEqual(20_000);
    await reset();
    const shut2 = await put('shut');
    const ops2 = await put('ops');
    for (let i = 0; i < 4; i += 1) await batch(60); // 242 unseen in 6 notes
    const ids = [shut, ops, shut2, ops2];
    expect(await ask('viewer', ids)).toMatchObject({ computed: false, inSet: [] });
    expect(await ask('agent', ids)).toMatchObject({ computed: false, inSet: sorted([ops, ops2]) });
    await many(200);
    expect(await notes()).toBe(206); // past a small server's 128, and no set ended
    expect(await ask('viewer', ids)).toMatchObject({ computed: false, inSet: [] });
  }, 240_000);
});
