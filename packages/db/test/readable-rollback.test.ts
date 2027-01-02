// The deploys that bring the sets kept until access changes (sql/440-readable-until-access-changes.sql
// and sql/442-readable-new-nodes.sql, DEV-35179), run backwards and forwards by the real migrate step,
// beside requests that stay open across them: from the security review of both. A rollback leaves the
// tables and the triggers and puts the function of before back, so the older function has to read right
// among them, and what it leaves must not be taken when the newer one comes back.
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runMigrations } from '../src/index.ts';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

type Sql = postgres.Sql;
const NOW = fileURLToPath(new URL('../sql', import.meta.url));
const folders: string[] = [];
/** sql/ without these files: as it was before the change that brought them. */
function before(...files: string[]): string {
  const folder = mkdtempSync(join(tmpdir(), 'ob-kept-'));
  folders.push(folder);
  cpSync(NOW, folder, { recursive: true });
  for (const file of files) rmSync(join(folder, file)); // throws when a file has another name now
  return folder;
}
const NO_KEPT_SET = before('440-readable-until-access-changes.sql', '442-readable-new-nodes.sql');
const FIRST_CHANGE = before('442-readable-new-nodes.sql');
// And with 442 as it was live before an edit in place.
const EDITED = before();
cpSync(
  new URL('./support/442-readable-new-nodes-before.sql', import.meta.url),
  join(EDITED, '442-readable-new-nodes.sql'),
);
const SCHEDULE = { timeoutMs: 60_000, attempts: 5, retryWaitMs: 50, maxRetryWaitMs: 50 };

let database: TestDatabase;
let seed: Sql;
const opened: Sql[] = [];
let ws = '';
const p: Record<string, string> = {};
const node: Record<string, string> = {};
const open = (url: string) => {
  const c = postgres(url, { max: 1, onnotice: () => {} });
  opened.push(c);
  return c;
};

async function addNode(path: string, restricted = false) {
  const parts = path.split('/');
  const anc = parts.slice(0, -1).map((_, i) => node[parts.slice(0, i + 1).join('/')] as string);
  const file = path.endsWith('.md');
  const [row] = await seed`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, current_version)
    values (${ws}, ${anc.at(-1) ?? null}, ${file ? 'file' : 'folder'}, ${parts.at(-1) ?? path}, ${path},
            ${`{${anc.join(',')}}`}::uuid[], ${p.admin as string}, 'workspace',
            ${file ? null : restricted ? 'restricted' : 'open'}, ${file ? null : 'inherit'}, ${file ? 1 : null})
    returning id`;
  node[path] = row?.id;
}
const scope = (tx: postgres.TransactionSql | postgres.ReservedSql, who: string) => tx`
  select set_config('app.workspace_id', ${ws}, true), set_config('app.principal_id', ${who}, true),
         set_config('app.acts_as', ${who}, true), set_config('app.request_id', ${randomUUID()}, true)`;
const look = async (tx: postgres.TransactionSql | postgres.ReservedSql) => {
  const [row] = await tx`
    select readable_node_ids() = test_now() as same,
           (select coalesce(array_agg(n.id order by n.id), '{}') from nodes n) = test_now() as same_rows,
           (select coalesce(array_agg(n.path order by n.path), '{}') from nodes n) as paths`;
  return row as unknown as { same: boolean; same_rows: boolean; paths: string[] };
};
const once = async (c: Sql, who: string) =>
  (await c.begin(async (tx) => {
    await scope(tx, who);
    return look(tx);
  })) as Awaited<ReturnType<typeof look>>;
/** A request that stays open: its connection, with a transaction begun and scoped. */
async function request(who: string, extra = '') {
  const c = open(database.appUrl);
  const r = await c.reserve();
  await r`begin`;
  await scope(r, who);
  if (extra) await r.unsafe(extra);
  // The API's role ends a transaction left idle for a minute: a statement that asks for no set keeps it open.
  const beat = setInterval(() => void r`select 1`.catch(() => {}), 10_000);
  return {
    look: () => look(r),
    end: async () => {
      clearInterval(beat);
      await r`commit`;
      r.release();
    },
  };
}
const facts = async () => {
  const [f] = await seed`
    select pg_get_functiondef('readable_node_ids()'::regprocedure) as text,
           (select string_agg(tgname, ',' order by tgname) from pg_trigger where not tgisinternal and tgname like '%access\\_%' and tgrelid = 'nodes'::regclass and tgname not like '%audit%' and tgname <> 'nodes_access_back') as triggers,
           (select pg_get_triggerdef(oid) from pg_trigger where tgname = 'nodes_access_changed') as changed,
           (select count(*)::int from readable_kept) as kept,
           (select string_agg(seq::text, ',' order by seq) from access_changes) as changes`;
  const text = f?.text as string;
  return {
    form: text.includes('access_new_nodes')
      ? '442'
      : text.includes('readable_kept')
        ? '440'
        : 'before',
    triggers: f?.triggers as string,
    insertEnds: /BEFORE INSERT/.test(f?.changed as string),
    kept: f?.kept as number,
    changes: f?.changes as string,
  };
};
const grant = (path: string, who: string) =>
  seed`insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role) values (${ws}, ${node[path] as string}, 'principal', ${p[who] as string}, 'view')`;
const revoke = (path: string, who: string) =>
  seed`delete from grants where node_id = ${node[path] as string} and grantee_id = ${p[who] as string}`;
const good = (...of: { same: boolean; same_rows: boolean }[]) => {
  for (const r of of) expect([r.same, r.same_rows]).toEqual([true, true]);
};

beforeAll(async () => {
  database = await createTestDatabase();
  seed = open(database.url);
  const [org] =
    await seed`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  ws = (
    await seed`insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`
  )[0]?.id;
  for (const [name, role] of [
    ['admin', 'admin'],
    ['viewer', 'viewer'],
  ] as const) {
    const [row] =
      await seed`insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    await seed`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    p[name] = row?.id;
  }
  await addNode('pub');
  await addNode('pub/a.md');
  await addNode('ops', true);
  await addNode('ops/runbook.md');
  await addNode('vault', true);
  await grant('ops', 'viewer');
  await seed.unsafe(`
    create function test_now() returns uuid[]
    language sql stable security definer set search_path = public, pg_temp as $$ select readable_node_ids_now() $$;
    alter function test_now() owner to onebrain_owner;
    revoke execute on function test_now() from public;
    grant execute on function test_now() to onebrain_app;`);
}, 120_000);
afterAll(async () => {
  for (const c of opened) await c.end({ timeout: 5 }).catch(() => {});
  await database?.drop();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

it('back to before both and forward again: requests open across each deploy and the ones after read what a fresh computation gives', async () => {
  const c = open(database.appUrl);
  const first = await once(c, p.viewer as string);
  expect(first.paths).toContain('ops/runbook.md');
  const start = await facts();
  expect([start.form, start.kept]).toEqual(['442', 1]);

  // Open across the rollback: one that checks at every statement, one that keeps its set to its end.
  const changes = await request(
    p.viewer as string,
    "select set_config('app.readable_per_request', 'changes', true)",
  );
  const whole = await request(
    p.viewer as string,
    "select set_config('app.readable_per_request', 'on', true)",
  );
  good(await changes.look(), await whole.look());

  await runMigrations(database.url, SCHEDULE, NO_KEPT_SET);
  const back = await facts();
  expect(back.form).toBe('before');
  expect(back.triggers).toBe(start.triggers); // the triggers stay
  expect(back.kept).toBe(1); // the stored set stays, and nothing reads it

  // The old function, with this change's triggers and tables in place.
  good(await changes.look());
  await revoke('ops', 'viewer');
  const revoked = (await facts()).changes;
  expect(revoked).not.toBe(back.changes); // a change still leaves its row
  const after = await changes.look();
  good(after);
  expect(after.paths).not.toContain('ops/runbook.md');
  // The one that keeps its set to its end keeps it, as a search does.
  expect((await whole.look()).paths).toContain('ops/runbook.md');
  const fresh = await once(c, p.viewer as string);
  good(fresh);
  expect(fresh.paths).not.toContain('ops/runbook.md');
  await changes.end();
  await whole.end();

  // Open across the deploy forward, under the older function: by snapshot, and to its end.
  const snap = await request(p.viewer as string);
  const whole2 = await request(
    p.viewer as string,
    "select set_config('app.readable_per_request', 'on', true)",
  );
  good(await snap.look(), await whole2.look());

  await runMigrations(database.url, SCHEDULE, NOW);
  const again = await facts();
  expect([again.form, again.insertEnds]).toEqual(['442', false]);
  expect(again.kept).toBe(0); // the deploy took the stored sets
  expect(again.changes).not.toBe(revoked); // and left a row, which ends any set worked out before it

  await grant('vault', 'viewer');
  const s2 = await snap.look();
  good(s2);
  expect(s2.paths).toContain('vault');
  expect(s2.paths).not.toContain('ops/runbook.md');
  // To its end: the set of its first statement, in the same form (sorted ids), never the stored one from before.
  const w2 = await whole2.look();
  expect(w2.paths).not.toContain('ops/runbook.md');
  expect(w2.paths).not.toContain('vault');
  await snap.end();
  await whole2.end();
  const done = await once(c, p.viewer as string);
  good(done);
  expect(done.paths).toContain('vault');
  expect(done.paths).not.toContain('ops/runbook.md');
  await revoke('vault', 'viewer');
  await grant('ops', 'viewer');
}, 900_000);

/** The caller's set, worked out there and then by the owner's connection. */
const expected = async (who: string) =>
  (await seed.begin(async (tx) => {
    await scope(tx, who);
    return (await tx`select readable_node_ids_now()::text as ids`)[0]?.ids as string;
  })) as string;
/** A request that asks for its set and reads no table itself, so it can hold no lock on nodes. */
async function setOnly(who: string) {
  const c = open(database.appUrl);
  const r = await c.reserve();
  await r`begin`;
  await scope(r, who);
  await r`select set_config('app.readable_per_request', 'changes', true)`;
  const [me] = await r`select pg_backend_pid() as pid`;
  const beat = setInterval(() => void r`select 1`.catch(() => {}), 10_000);
  return {
    ids: async () => (await r`select readable_node_ids()::text as ids`)[0]?.ids as string,
    locksNodes: async () =>
      (
        await seed`select count(*)::int as n from pg_locks where pid = ${me?.pid} and relation = 'nodes'::regclass`
      )[0]?.n as number,
    end: async () => {
      clearInterval(beat);
      await r`commit`;
      r.release();
    },
  };
}

it('back to before 442 and forward again: a new node ends every set there, and neither form takes the other', async () => {
  const c = open(database.appUrl);
  good(await once(c, p.viewer as string)); // stored, so the next request takes it and reads no node
  const start = await facts();
  expect([start.form, start.kept]).toEqual(['442', 1]);
  const a = await setOnly(p.viewer as string);
  expect(await a.ids()).toBe(await expected(p.viewer as string));
  expect(await a.locksNodes()).toBe(0);

  // 442's trigger on nodes is replaced by 440's: the deploy takes the table's exclusive lock.
  await runMigrations(database.url, SCHEDULE, FIRST_CHANGE);
  const back = await facts();
  expect([back.form, back.insertEnds, back.kept]).toEqual(['440', true, 0]);
  expect(back.triggers).toBe(start.triggers); // nodes_access_added stays, and costs a note

  await revoke('ops', 'viewer');
  expect(await a.ids()).toBe(await expected(p.viewer as string)); // the request open across it, at its next statement
  await a.end();
  await addNode('vault/hidden.md');
  await addNode('pub/shown.md');
  expect((await facts()).changes).not.toBe(back.changes); // an insert is a change again
  const one = await once(c, p.viewer as string); // stores under 440's name
  good(one);
  expect(one.paths).toContain('pub/shown.md');
  expect(one.paths).not.toContain('vault/hidden.md');
  expect(one.paths).not.toContain('ops/runbook.md');
  const [stale] = await seed`select caller, name, ids from readable_kept`;
  expect(stale?.name).not.toContain(' new ');
  const b = await setOnly(p.viewer as string);
  expect(await b.ids()).toBe(await expected(p.viewer as string));
  expect(await b.locksNodes()).toBe(0);

  await runMigrations(database.url, SCHEDULE, NOW);
  const again = await facts();
  expect([again.form, again.insertEnds, again.kept]).toEqual(['442', false, 0]);
  // A row of 440's form in the table under 442's function, as a request that was still running
  // the old function when the deploy committed would leave it.
  await seed`insert into readable_kept (caller, name, ids) values (${stale?.caller}, ${stale?.name}, ${stale?.ids})`;
  await grant('vault', 'viewer'); // what that row and the open request's set do not know
  const want = await expected(p.viewer as string);
  expect(want).toContain(node['vault/hidden.md'] as string);
  expect(await b.ids()).toBe(want);
  const five = await once(c, p.viewer as string);
  good(five);
  expect(five.paths).toContain('vault/hidden.md');
  await b.end();
}, 900_000);

/** Every function and trigger of public, with its text. */
const definitions = (c: Sql) => c`
  select oid::regprocedure::text as name, pg_get_functiondef(oid) as text from pg_proc
   where pronamespace = 'public'::regnamespace and prokind = 'f' and proname <> 'test_now'
  union all
  select tgrelid::regclass || ' ' || tgname, pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
  order by 1`;

it('442 as it was live, and then as it was edited in place: a live server has what a new database has', async () => {
  await runMigrations(database.url, SCHEDULE, EDITED);
  const live = await definitions(seed);
  await runMigrations(database.url, SCHEDULE, NOW);
  const fresh = await createTestDatabase();
  try {
    const want = await definitions(fresh.connect('admin').$client);
    expect(live).not.toEqual(want); // the older file was the one that ran
    expect(await definitions(seed)).toEqual(want);
  } finally {
    await fresh.drop();
  }
}, 900_000);
