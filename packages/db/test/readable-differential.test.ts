// DEV-35560, packages/db/sql/440-readable-until-access-changes.sql, with the new nodes of
// 442-readable-new-nodes.sql (DEV-35179), against the function they replace. Sequences of writes and reads are made up from a seed and run over five connections:
// two that change access as the owner, in transactions that stay open, roll back, use savepoints
// and repeatable read, and three that read as the API's role for seven callers. Every read asks,
// in one statement and so under one snapshot, for the set three ways: readable_node_ids() as this
// change has it, 342's function under another name (what `main` answers), and
// readable_node_ids_now() (the set itself, worked out there and then). The three must agree.
//
// Then the same sequences run against nine ways to break the change, each of which must be caught:
// a generator that could not find a kept set that should have ended would prove nothing.
//
//   READABLE_DIFFERENTIAL_SEQUENCES=20000 READABLE_DIFFERENTIAL_SEED=7 pnpm vitest run <this file>
// READABLE_DIFFERENTIAL_REPORT=<file> writes how many reads it made and how many sets were stored.
import { readFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../src/testing.ts';

const SEQUENCES = Number(process.env.READABLE_DIFFERENTIAL_SEQUENCES ?? 2000);
// One seed unless another is given: a required check must not pass or fail by the draw.
const SEED = Number(process.env.READABLE_DIFFERENTIAL_SEED ?? 35560);

/** SQLSTATE lock_not_available: a statement waited longer than lock_timeout. */
const LOCK_NOT_AVAILABLE = '55P03';

type Client = ReturnType<typeof postgres>;
type Session = {
  name: string;
  sql: Client;
  writes: boolean; // the owner's connection: it changes access. Else the API's role, which reads.
  open: boolean;
  caller: Caller | undefined; // whose scope its transaction has
  perRequest: boolean; // app.readable_per_request: the transaction keeps its first set, as a search
  // `main` does not answer for this transaction any more. Either 342's mark was cleared by hand,
  // which 342 trusts. Or the transaction was scoped to one person with and without the board:
  // 342's key does not say the board, so it answers with the set of the other. Nothing in the app
  // scopes a transaction twice; the name this change gives a set says the board.
  forged: boolean;
  boards: Map<string, boolean>; // the board of each person the transaction was scoped to
  readOnly: boolean;
  savepoint: boolean;
};
type Caller = { name: string; id: string; board: boolean };
/**
 * `forge`: how often a writer clears 342's mark by hand. `mostly`: what most changes have in their
 * text, a table's name. `as`: the one caller of all sessions, for a fault that takes several steps
 * with one caller to show.
 * `readAfter`: how often a writer clears the mark and reads right after a change of its own.
 */
type Weights = { forge: number; mostly?: string; as?: string; readAfter?: number };
type Outcome = { reads: number; kept: number; errors: number; wrong: string[] };

let database: TestDatabase;
let admin: Client;
let sessions: Session[] = [];
let ws = '';
const people: Record<string, string> = {};
let callers: Caller[] = [];
let team = '';
let folders: string[] = [];
const files: string[] = [];
let made = 0; // files the sequences made: x1.md, x2.md, ...

/** Mulberry32: the same seed gives the same sequences. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    below: (n: number) => Math.floor(next() * n),
    of: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T,
    chance: (p: number) => next() < p,
  };
}
type Random = ReturnType<typeof random>;

/** 342's readable_node_ids(), word for word, under another name and with a cursor and a key of its own. */
function mainsFunction(): string {
  const file = readFileSync(
    new URL('../sql/342-readable-after-write.sql', import.meta.url),
    'utf8',
  );
  const from = file.indexOf('create or replace function readable_node_ids() returns uuid[]');
  const to = file.indexOf('revoke execute on function readable_node_ids() from public;');
  if (from < 0 || to < from)
    throw new Error('342-readable-after-write.sql no longer has the function');
  return file
    .slice(from, to)
    .replace('function readable_node_ids()', 'function readable_node_ids_main()')
    .replaceAll('readable_node_ids_sorted', 'readable_node_ids_main_kept')
    .replaceAll('app.readable_sorted_key', 'app.readable_main_key');
}

const BASELINE = `
  delete from grants where workspace_id = :ws;
  delete from group_members where workspace_id = :ws;
  delete from nodes where workspace_id = :ws and name like 'x%';
  update nodes set deleted_at = null where workspace_id = :ws and deleted_at is not null;
  update nodes n set parent_id = b.parent_id, ancestors = b.ancestors, path = b.path, access = b.access,
         deleted_at = null, owner_principal_id = b.owner_principal_id
    from test_baseline b
   where b.id = n.id and (n.parent_id, n.ancestors, n.path, n.access, n.deleted_at, n.owner_principal_id)
         is distinct from (b.parent_id, b.ancestors, b.path, b.access, null::timestamptz, b.owner_principal_id);
  delete from workspace_members where workspace_id = :ws and principal_id = ':outsider';
  insert into workspace_members (workspace_id, principal_id, role)
  values (:ws, ':editor', 'editor'), (:ws, ':viewer', 'viewer')
  on conflict on constraint workspace_members_unique do update set role = excluded.role;
  insert into group_members (workspace_id, group_id, principal_id) values (:ws, ':team', ':viewer');
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  select :ws, n.id, g.kind, g.grantee::uuid, 'view' from nodes n,
         (values ('sec', 'principal', ':viewer'), ('pub/b', 'group', ':team'), ('mix/d/e', 'principal', ':outsider'),
                 ('pub', 'principal', ':agent'), ('sec/c', 'principal', ':agent')) g (path, kind, grantee)
   where n.workspace_id = :ws and n.path = g.path`;

const filled = (statement: string) =>
  statement
    .replaceAll(':ws', `'${ws}'`)
    .replaceAll(':team', team)
    .replace(
      /:(admin|editor|viewer|outsider|agent)\b/g,
      (_all, name: string) => people[name] as string,
    );

beforeAll(async () => {
  database = await createTestDatabase();
  admin = postgres(database.url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`
    ${mainsFunction()};
    create function readable_compare() returns table (same_main boolean, same_fresh boolean, ids integer)
    language sql stable security definer set search_path = public, pg_temp as $$
      select s.kept is not distinct from s.main, s.kept is not distinct from s.fresh, cardinality(s.kept)
        from (select readable_node_ids() as kept, readable_node_ids_main() as main, readable_node_ids_now() as fresh) s
    $$;
    alter function readable_node_ids_main() owner to onebrain_owner;
    alter function readable_compare() owner to onebrain_owner;
    revoke execute on function readable_node_ids_main(), readable_compare() from public;
    grant execute on function readable_compare() to onebrain_app`);

  const [org] =
    await admin`insert into organizations (name, region) values ('Kenso', 'eu') returning id`;
  const [workspace] = await admin`
    insert into workspaces (organization_id, name, slug) values (${org?.id}, 'kenso', 'kenso') returning id`;
  ws = workspace?.id;
  for (const [name, role] of [
    ['admin', 'admin'],
    ['editor', 'editor'],
    ['viewer', 'viewer'],
    ['outsider', null],
  ] as const) {
    const [row] = await admin`
      insert into principals (kind, email, display_name) values ('user', ${`${name}@test`}, ${name}) returning id`;
    people[name] = row?.id;
    if (role) {
      await admin`insert into workspace_members (workspace_id, principal_id, role) values (${ws}, ${row?.id}, ${role})`;
    }
  }
  const [agent] = await admin`
    insert into principals (kind, display_name, workspace_id, owner_kind) values ('agent', 'agent', ${ws}, 'workspace') returning id`;
  people.agent = agent?.id;
  const [group] =
    await admin`insert into groups (workspace_id, name) values (${ws}, 'team') returning id`;
  team = group?.id;
  callers = [
    ...['admin', 'editor', 'viewer', 'outsider', 'agent'].map((name) => ({
      name,
      id: people[name] as string,
      board: false,
    })),
    { name: 'admin (board)', id: people.admin as string, board: true },
    { name: 'editor (board)', id: people.editor as string, board: true },
  ];

  // Eight folders three deep, two of them restricted at the start, two files in each, and the
  // editor's private folder with one file.
  const ids: Record<string, string> = {};
  for (const [path, access] of [
    ['pub', 'open'],
    ['sec', 'restricted'],
    ['mix', 'open'],
    ['pub/a', 'open'],
    ['pub/b', 'restricted'],
    ['sec/c', 'open'],
    ['mix/d', 'open'],
    ['mix/d/e', 'open'],
  ] as const) {
    const parts = path.split('/');
    const above = parts.slice(0, -1).map((_, i) => ids[parts.slice(0, i + 1).join('/')] as string);
    const [row] = await admin`
      insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
      values (${ws}, ${above.at(-1) ?? null}, 'folder', ${parts.at(-1) as string}, ${path}, ${`{${above.join(',')}}`}::uuid[],
              ${people.admin as string}, 'workspace', ${access}, 'inherit') returning id`;
    ids[path] = row?.id;
    for (const n of [1, 2]) {
      const name = `${path.replaceAll('/', '-')}-${n}.md`;
      const [file] = await admin`
        insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
        values (${ws}, ${row?.id}, 'file', ${name}, ${`${path}/${name}`}, ${`{${[...above, row?.id].join(',')}}`}::uuid[],
                ${people.admin as string}, 'workspace', 1) returning id`;
      files.push(file?.id);
    }
  }
  folders = Object.values(ids);
  const [mine] = await admin`
    insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility)
    values (${ws}, 'folder', 'me', 'me', ${people.editor as string}, 'private') returning id`;
  await admin`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
    values (${ws}, ${mine?.id}, 'file', 'own.md', 'me/own.md', array[${mine?.id}::uuid], ${people.editor as string}, 'private', 1)`;
  await admin.unsafe(`
    create table test_baseline as
    select id, parent_id, ancestors, path, access, owner_principal_id from nodes where workspace_id = '${ws}'`);
  await admin.unsafe(filled(BASELINE));

  const connect = async (name: string, writes: boolean): Promise<Session> => {
    const sql = postgres(writes ? database.url : database.appUrl, { max: 1, onnotice: () => {} });
    // No statement waits for another connection's open transaction: it fails, and its transaction rolls back.
    await sql.unsafe("set lock_timeout = '50ms'");
    return {
      name,
      sql,
      writes,
      open: false,
      caller: undefined,
      boards: new Map(),
      perRequest: false,
      forged: false,
      readOnly: false,
      savepoint: false,
    };
  };
  sessions = [
    await connect('w1', true),
    await connect('w2', true),
    await connect('r1', false),
    await connect('r2', false),
    await connect('r3', false),
  ];
}, 300_000);

afterAll(async () => {
  await Promise.all(sessions.map((session) => session.sql.end({ timeout: 5 })));
  await admin?.end({ timeout: 5 });
  await database?.drop();
});

const scope = (caller: Caller, extra = '') => `
  select set_config('app.workspace_id', '${ws}', true), set_config('app.acts_as', '${caller.id}', true),
         set_config('app.principal_id', '${caller.id}', true), set_config('app.board', '${caller.board ? 'on' : ''}', true)${extra}`;

/** One change to access, as a statement the owner runs. Some fail on purpose of nobody: a path that is taken, a lock. */
function change(rng: Random): string {
  const node = () => rng.of(rng.chance(0.5) ? folders : files);
  const person = () => people[rng.of(['editor', 'viewer', 'outsider', 'agent'])] as string;
  const salt = rng.below(1_000_000);
  const aGrant = `(select id from grants where workspace_id = '${ws}' order by md5(id::text || '${salt}') limit 1)`;
  const aMade = `(select id from nodes where workspace_id = '${ws}' and name like 'x%' order by md5(id::text || '${salt}') limit 1)`;
  const kinds: (() => string)[] = [
    () => {
      const group = rng.chance(0.3);
      return `insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
              values ('${ws}', '${node()}', '${group ? 'group' : 'principal'}', '${group ? team : person()}', '${rng.of(['view', 'edit', 'manage'])}')
              on conflict do nothing`;
    },
    () => `delete from grants where id = ${aGrant}`,
    () => `update grants set role = '${rng.of(['view', 'edit', 'manage'])}' where id = ${aGrant}`,
    () =>
      `insert into group_members (workspace_id, group_id, principal_id) values ('${ws}', '${team}', '${person()}') on conflict do nothing`,
    () => `delete from group_members where group_id = '${team}' and principal_id = '${person()}'`,
    () => `insert into workspace_members (workspace_id, principal_id, role)
           values ('${ws}', '${people[rng.of(['editor', 'viewer', 'outsider'])]}', '${rng.of(['admin', 'editor', 'viewer'])}')
           on conflict on constraint workspace_members_unique do update set role = excluded.role`,
    () =>
      `delete from workspace_members where workspace_id = '${ws}' and principal_id = '${people[rng.of(['editor', 'viewer', 'outsider'])]}'`,
    () =>
      `update nodes set access = '${rng.of(['open', 'restricted'])}' where id = '${rng.of(folders)}'`,
    () => `update nodes set deleted_at = now() where id = '${node()}'`,
    () => `update nodes set deleted_at = null where id = '${node()}'`,
    () => `update nodes n set parent_id = f.id, ancestors = f.ancestors || f.id, path = f.path || '/' || n.name
             from nodes f where n.id = '${rng.of(files)}' and f.id = '${rng.of(folders)}'`,
    () => {
      made += 1;
      return `insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
              select '${ws}', f.id, 'file', 'x${made}.md', f.path || '/x${made}.md', f.ancestors || f.id, '${people.admin}', 'workspace', 1
                from nodes f where f.id = '${rng.of(folders)}'`;
    },
    // A folder with 1, 2, 30 or 70 files in it, in one statement: enough of them to be looked at one
    // by one, to be stored again, and to end the kept sets as any other change does.
    () => {
      made += 1;
      const access = rng.of(['open', 'open', 'restricted']);
      const gone = rng.chance(0.1) ? 'now()' : 'null';
      return `with above as (select id, path, ancestors from nodes where id = '${rng.of(folders)}'),
                   f as (insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy, deleted_at)
                         select '${ws}', a.id, 'folder', 'x${made}', a.path || '/x${made}', a.ancestors || a.id, '${people.admin}', 'workspace', '${access}', 'inherit', ${gone}
                           from above a returning id, path, ancestors)
              insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, current_version)
              select '${ws}', f.id, 'file', 'x' || i || '.md', f.path || '/x' || i || '.md', f.ancestors || f.id, '${people.admin}', 'workspace', 1
                from f, generate_series(1, ${rng.of([1, 2, 30, 70])}) i`;
    },
    () => {
      made += 1;
      const owner = people[rng.of(['editor', 'viewer', 'admin'])];
      return `insert into nodes (workspace_id, kind, name, path, owner_principal_id, visibility, current_version)
              values ('${ws}', 'file', 'x${made}.md', 'me/x${made}.md', '${owner}', 'private', 1)`;
    },
    () => `delete from nodes where id = ${aMade}`,
    () =>
      `update nodes set owner_principal_id = '${people[rng.of(['editor', 'viewer'])]}' where workspace_id = '${ws}' and visibility = 'private'`,
    // What ends no set: a file's new version, and an update that says a name again.
    () =>
      `update nodes set current_version = coalesce(current_version, 0) + 1, updated_at = now() where id = '${rng.of(files)}'`,
    () => `update nodes set name = name where id = '${node()}'`,
  ];
  return rng.chance(0.01) ? 'truncate grants' : rng.of(kinds)();
}

/**
 * Runs `sequences` of them from `seed`. A read that disagrees is described in `wrong`, with the steps
 * of its sequence before it. `stopAtFirst` ends the run there.
 */
async function run(
  seed: number,
  sequences: number,
  weights: Weights,
  stopAtFirst = false,
): Promise<Outcome> {
  const rng = random(seed);
  const asking = weights.as ? callers.filter((caller) => caller.name === weights.as) : callers;
  const outcome: Outcome = { reads: 0, kept: 0, errors: 0, wrong: [] };
  for (let sequence = 0; sequence < sequences; sequence += 1) {
    const steps: string[] = [];
    const say = (session: Session, what: string) =>
      steps.push(`${session.name}: ${what.replace(/\s+/g, ' ').trim()}`);
    /** One statement of a session. A failure rolls its transaction back: the sequence goes on. */
    let failedWith = '';
    const send = async (session: Session, statement: string) => {
      say(session, statement);
      try {
        return await session.sql.unsafe(statement);
      } catch (error) {
        failedWith = String((error as { code?: unknown }).code);
        steps.push(`   failed: ${failedWith} ${(error as Error).message}`);
        outcome.errors += 1;
        await session.sql.unsafe('rollback').catch(() => {});
        session.open = false;
        return undefined;
      }
    };
    const read = async (session: Session) => {
      const caller = session.caller as Caller;
      const answer = await send(session, 'select * from readable_compare()');
      if (!answer) {
        // A change may fail (a path that is taken, a row another transaction holds). A read may
        // only wait too long for a table a truncate holds: any other error is the function's.
        if (failedWith !== LOCK_NOT_AVAILABLE) {
          outcome.wrong.push(
            `seed ${seed}, sequence ${sequence}: ${session.name} as ${caller.name} could not read, after:\n  ${steps.join('\n  ')}`,
          );
        }
        return;
      }
      const [row] = answer;
      if (!row) return;
      outcome.reads += 1;
      // A transaction that keeps its first set answers as `main` does, not as the moment does. One
      // whose mark was cleared by hand has no `main` to agree with: 342 trusts the mark.
      const agrees = (session.forged || row.same_main) && (session.perRequest || row.same_fresh);
      if (!agrees) {
        outcome.wrong.push(
          `seed ${seed}, sequence ${sequence}: ${session.name} as ${caller.name} read ${row.ids} ids, ` +
            `${row.same_main ? '' : 'not what main answers, '}${row.same_fresh ? '' : 'not the set of its snapshot, '}after:\n  ${steps.join('\n  ')}`,
        );
      }
    };
    const begin = async (session: Session) => {
      const caller = rng.of(asking);
      session.caller = caller;
      session.forged = false;
      session.boards = new Map([[caller.id, caller.board]]);
      session.savepoint = false;
      if (session.writes) {
        session.perRequest = false;
        session.readOnly = false;
        const level = rng.chance(0.2) ? 'repeatable read' : 'read committed';
        session.open =
          (await send(session, `begin isolation level ${level}; ${scope(caller)}`)) !== undefined;
        return;
      }
      const level = rng.chance(0.25) ? 'repeatable read' : 'read committed';
      session.readOnly = rng.chance(0.15);
      session.perRequest = rng.chance(0.1);
      const keep = rng.chance(0.8) ? '' : rng.chance(0.6) ? 'transaction' : 'snapshot';
      const extra = `, set_config('app.readable_per_request', '${session.perRequest ? 'on' : ''}', true), set_config('app.readable_keep', '${keep}', true)`;
      session.open =
        (await send(
          session,
          `begin isolation level ${level}${session.readOnly ? ' read only' : ''}; ${scope(caller, extra)}`,
        )) !== undefined;
      if (session.open) await read(session);
    };
    const end = async (session: Session) => {
      await send(session, rng.chance(0.75) ? 'commit' : 'rollback');
      session.open = false;
    };

    const length = 20 + rng.below(20);
    for (let step = 0; step < length; step += 1) {
      const session = rng.of(sessions);
      if (!session.open) {
        await begin(session);
        continue;
      }
      const dice = rng.next();
      if (!session.writes) {
        if (dice < 0.7) await read(session);
        else if (dice < 0.8 && !session.readOnly)
          await send(session, 'select pg_current_xact_id()');
        else await end(session);
        continue;
      }
      if (dice < 0.5) {
        // A planted fault is in one table's trigger: up to four draws for a change to that table.
        let statement = change(rng);
        for (
          let draw = 0;
          weights.mostly && draw < 4 && !statement.includes(weights.mostly);
          draw += 1
        )
          statement = change(rng);
        await send(session, statement);
        // The writer's own guard shows only where it reads between two changes of its own.
        if (weights.readAfter && session.open && rng.chance(weights.readAfter)) {
          if (
            (await send(session, "select set_config('app.readable_written', 'off', true)")) !==
            undefined
          ) {
            session.forged = true;
            await read(session);
          }
        }
      } else if (dice < 0.7) {
        // The owner reads as a caller in the middle of its own changes: mostly the one it was.
        const caller = session.caller && rng.chance(0.6) ? session.caller : rng.of(asking);
        if ((await send(session, scope(caller))) !== undefined) {
          if ((session.boards.get(caller.id) ?? caller.board) !== caller.board)
            session.forged = true;
          session.boards.set(caller.id, caller.board);
          session.caller = caller;
          await read(session);
        }
      } else if (dice < 0.7 + weights.forge) {
        if (
          (await send(session, "select set_config('app.readable_written', 'off', true)")) !==
          undefined
        )
          session.forged = true;
      } else if (dice < 0.85) {
        if (!session.savepoint) {
          session.savepoint = (await send(session, 'savepoint s')) !== undefined;
        } else {
          await send(session, rng.chance(0.6) ? 'rollback to savepoint s' : 'release savepoint s');
          session.savepoint = false;
        }
      } else await end(session);
      if (stopAtFirst && outcome.wrong.length > 0) break;
    }
    for (const session of sessions) if (session.open) await end(session);
    if (stopAtFirst && outcome.wrong.length > 0) break;
    // Now and then the workspace is put back as it began, by statements that fire the triggers.
    if (sequence % 40 === 39) await admin.unsafe(filled(BASELINE));
  }
  const [kept] = await admin`select coalesce(max(id), 0)::int as n from readable_kept`;
  outcome.kept = kept?.n;
  return outcome;
}

describe('every read, against the function this change replaces', () => {
  it(`agrees with it over ${SEQUENCES} sequences of writes and reads (seed ${SEED})`, async () => {
    const outcome = await run(SEED, SEQUENCES, { forge: 0.02 });
    if (process.env.READABLE_DIFFERENTIAL_REPORT) {
      writeFileSync(
        process.env.READABLE_DIFFERENTIAL_REPORT,
        JSON.stringify({
          ...outcome,
          wrong: outcome.wrong.length,
          seed: SEED,
          sequences: SEQUENCES,
        }),
      );
    }
    expect(outcome.wrong.slice(0, 3)).toEqual([]);
    // It read, it found sets to take (far fewer were stored than read), and most steps went through.
    expect(outcome.reads).toBeGreaterThan(SEQUENCES * 5);
    expect(outcome.kept).toBeGreaterThan(SEQUENCES / 4);
    expect(outcome.kept).toBeLessThan(outcome.reads / 2);
    expect(outcome.errors).toBeLessThan(outcome.reads);
  }, 3_600_000);
});

describe('a change that is broken is caught by the same sequences', () => {
  /** The triggers of those names dropped; the answer puts them back. */
  const without = async (table: string, ...triggers: string[]) => {
    const made: string[] = [];
    for (const trigger of triggers) {
      const [row] =
        await admin`select pg_get_triggerdef(oid) as made from pg_trigger where tgname = ${trigger}`;
      made.push(String(row?.made));
      await admin.unsafe(`drop trigger ${trigger} on ${table}`);
    }
    return () => admin.unsafe(made.join(';\n'));
  };
  /** The function with `from` in its text replaced by `to`; the answer puts it back. */
  const rewritten = async (from: string, to: string, signature = 'readable_node_ids()') => {
    const [row] = await admin`select pg_get_functiondef(${signature}::regprocedure) as made`;
    const text = String(row?.made);
    if (!text.includes(from)) throw new Error(`${signature} no longer says: ${from}`);
    await admin.unsafe(text.replace(from, to));
    return () => admin.unsafe(text);
  };
  const BROKEN: [string, () => Promise<() => Promise<unknown>>, Weights][] = [
    [
      'no trigger on grants',
      () => without('grants', 'grants_access_changed'),
      { forge: 0, mostly: ' grants ' },
    ],
    [
      'no trigger on group_members',
      () => without('group_members', 'group_members_access_changed'),
      { forge: 0, mostly: ' group_members ' },
    ],
    [
      'no trigger on workspace_members',
      () => without('workspace_members', 'workspace_members_access_changed'),
      { forge: 0, mostly: ' workspace_members ' },
    ],
    [
      // Either of the two alone still says most changes: the second one an update, and the cascade
      // to grants a delete.
      'no trigger on nodes for a change',
      () => without('nodes', 'nodes_access_changed', 'nodes_access_changed_rows'),
      { forge: 0, mostly: ' nodes ' },
    ],
    [
      'no trigger on nodes for a new one',
      () => without('nodes', 'nodes_access_added'),
      { forge: 0, mostly: 'insert into nodes ' },
    ],
    [
      'a new node that is noted and not looked at',
      () => rewritten('v_ids := readable_with_new(v_ids, v_new)', 'null'),
      { forge: 0, mostly: 'insert into nodes ' },
    ],
    [
      'a new node that every caller is given',
      () =>
        rewritten(
          'n.deleted_at is not null) is not null',
          "n.deleted_at is not null) is distinct from 'none'",
          'readable_with_new(uuid[],uuid[])',
        ),
      { forge: 0, mostly: 'insert into nodes ' },
    ],
    [
      'a name that does not say the board',
      () => rewritten("case when app_board() then ' board' else '' end", "''"),
      { forge: 0 },
    ],
    [
      'a transaction that changed access itself takes and leaves kept sets',
      () =>
        rewritten(
          'bool_or(c.xid = pg_current_xact_id_if_assigned() and c.began = transaction_timestamp())',
          'false',
        ),
      { forge: 0.15, as: 'viewer', readAfter: 0.5 },
    ],
  ];

  it.each(BROKEN)(
    '%s',
    async (_what, breakIt, weights) => {
      const repair = await breakIt();
      try {
        const outcome = await run(SEED + 1, 600, weights, true);
        expect(outcome.wrong.length).toBeGreaterThan(0);
      } finally {
        for (const session of sessions) {
          await session.sql.unsafe('rollback').catch(() => {});
          session.open = false;
        }
        await repair();
        // No set kept while it was broken outlives the repair.
        await admin.unsafe('insert into access_changes default values; delete from readable_kept');
        await admin.unsafe(filled(BASELINE));
      }
    },
    900_000,
  );

  it('and agrees again once each is repaired', async () => {
    const outcome = await run(SEED + 2, 200, { forge: 0.02 });
    expect(outcome.wrong.slice(0, 3)).toEqual([]);
    expect(outcome.reads).toBeGreaterThan(1000);
  }, 900_000);
});
