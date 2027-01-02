// DEV-33774: what touchFile costs, and who may read what a notice says. What two agents that change
// one file are told is in apps/api/test/agent-messages-overlap.test.ts, over HTTP.
import { type Caller, closeDb, createDb, type Db, withPrincipal } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../../src/index.ts';
import {
  purgeAgentFiles,
  putSession,
  type SessionInput,
  takeMessages,
  touchFile,
} from '../../src/messages/index.ts';
import { FEW, othersByFile } from '../../src/messages/overlap.ts';
import { addRule } from '../access-rules/helpers.ts';
import { costOf } from '../helpers.ts';
import { type LoopFixture, loopFixture, recordingDb } from '../loop/helpers.ts';

type Agent = { by: Caller; address: string };
type Row = Record<string, unknown>;

let fx: LoopFixture;
let ctx: Ctx; // as the API, on ten connections
let alice: Caller; // Alice's agent
let bob: Caller; // Bob's

const rows = async <T extends Row = Row>(query: SQL): Promise<T[]> =>
  [...(await fx.admin.execute(query))] as T[];

let sessions = 0;
const session = async (by: Caller, input: Partial<SessionInput> = {}): Promise<Agent> => {
  const { address } = await putSession(ctx, by, {
    harness: 'claude-code',
    session: `session-${++sessions}`,
    state: 'working',
    ...input,
  });
  return { by, address };
};
const touch = ({ by, address }: Agent, path: string, branch?: string, db: Db = ctx.db) =>
  touchFile({ ...ctx, db }, by, { session: address, repo: 'acme-app', path, branch });
/** One command of the agent changed them all. */
const touchAll = ({ by, address }: Agent, [path, ...also]: string[]) =>
  touchFile(ctx, by, { session: address, repo: 'acme-app', path: path as string, also });
/** So many new sessions, of Alice's and Bob's agent in turns. */
const crowd = async (size: number): Promise<Agent[]> => {
  const agents: Agent[] = [];
  for (let n = 0; n < size; n += 1) agents.push(await session(n % 2 ? alice : bob));
  return agents;
};
const told = async ({ by, address }: Agent) =>
  (await takeMessages(ctx, by, address)).map(({ show }) => show.split(/<[^>]*>/).join(''));

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  ctx = { ...fx.ctx, db: createDb(fx.database.appUrl, { max: 10 }) };
  await rows(sql`update workspaces set agent_messages = true where id = ${fx.kenso}`);
  await rows(sql`
    update principals set display_name = case id when ${fx.a} then 'Alice' else 'Bob' end
     where id in (${fx.a}, ${fx.b})`);
  const agent = async (of: Caller): Promise<Caller> => {
    const [row] = await rows<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind, owner_principal_id)
      values ('agent', ${`${of.displayName}-laptop`}, ${fx.kenso}, 'user', ${of.principalId}) returning id`);
    const ownerPrincipalId = of.principalId;
    return {
      ...of,
      kind: 'agent',
      principalId: row?.id as string,
      ownerPrincipalId,
      actsAs: ownerPrincipalId,
    };
  };
  alice = await agent(fx.asA);
  bob = await agent(fx.asB);
}, 120_000);
afterAll(async () => {
  if (ctx) await closeDb(ctx.db);
  await fx?.close();
});

describe('a change that tells nobody', () => {
  it('takes 8 statements, with 2 agents on the file and with 40', async () => {
    const [mine, theirs] = [await session(alice), await session(bob)];
    await touch(theirs, 'src/busy.ts');
    await touch(mine, 'src/busy.ts');
    const { db, statements } = recordingDb(ctx.db, { selects: true });
    const cost = async () => {
      await touch(mine, 'src/busy.ts', undefined, db);
      return statements.splice(0).map((statement) => statement.sql);
    };
    const two = await cost();
    expect(two.length).toBeLessThanOrEqual(8);

    // 38 more of Bob's, which changed it too, and know of Alice's.
    await rows(sql`
      with me as (select * from agent_sessions where address = ${mine.address}),
           his as (select * from agent_sessions where address = ${theirs.address}),
           file as (select path_hash from agent_files where session_id = (select id from me)
                     and exists (select 1 from agent_overlaps o where o.path_hash = agent_files.path_hash)),
           made as (
             insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id,
                                         job_id, harness, client_session)
             select x.id, his.workspace_id, 'more' || x.n, his.principal_id, his.person_id, x.id, x.id,
                    'claude-code', 'more-' || x.n
               from his, (select gen_random_uuid() as id, n from generate_series(1, 38) n) x
             returning id, workspace_id),
           files as (
             insert into agent_files (workspace_id, session_id, path_hash)
             select made.workspace_id, made.id, file.path_hash from made, file)
      insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
      select made.workspace_id, least(made.id, me.id), greatest(made.id, me.id), file.path_hash
        from made, me, file`);
    const [on] = await rows(sql`
      select count(*)::int as n from agent_files
       where path_hash in (select path_hash from agent_overlaps)`);
    expect(on?.n).toBe(40);
    expect(await cost()).toEqual(two);
    expect(await told(mine)).toHaveLength(1);
  });
});

// DEV-33603: when many sessions report the same files, a report went through all rows once for
// each of its files, and held the API process's thread for seconds.
describe('one command of 1,000 files that 40 others changed too', () => {
  it('has each row looked at once, whoever changed which', () => {
    let reads = 0;
    const row = (file: number, agent: number) => ({
      get hash() {
        reads += 1;
        return `hash-${file}`;
      },
      id: `agent-${agent}`,
    });
    const rows = Array.from({ length: 1_000 }, (_, file) =>
      Array.from({ length: 41 }, (_, agent) => row(file, agent)),
    ).flat();
    const others = othersByFile(rows, 'agent-0');
    expect(reads).toBeLessThanOrEqual(rows.length);
    expect(others.size).toBe(1_000);
    expect(others.get('hash-999')?.map(({ id }) => id)).toEqual(
      Array.from({ length: 40 }, (_, agent) => `agent-${agent + 1}`),
    );
    // One that only this session changed is in no notice.
    expect(othersByFile([row(1, 0), row(2, 0), row(2, 1)], 'agent-0').has('hash-1')).toBe(false);
  });
});

describe('a notice', () => {
  it('that names a private session is read by its own person alone, also on the board', async () => {
    const path = 'src/private.ts';
    const shut = await session(alice, { private: true });
    const bobs = await session(bob);
    const open = await session(alice);
    await touch(shut, path, 'zzsecret');
    await touch(bobs, path); // the newest, which would be whose talk it goes into
    await touch(open, path);
    expect(await told(open)).toEqual([
      `${path} in acme-app was also changed by ${bobs.address} (Bob's agent)\nand by ${shut.address} (another agent of yours) on "zzsecret"`,
    ]);
    const readBy = async (person: Caller, { address }: Agent) =>
      withPrincipal(ctx.db, person, async (tx) => {
        const found = await tx.execute(sql`
          select 1 from agent_messages m join agent_talks t on t.id = m.talk_id
           where m.to_id = (select id from agent_sessions where address = ${address})`);
        return found.length;
      });
    // What Bob's agent got is everybody's. The two that say something of the private one are hers.
    expect([await readBy(fx.asA, bobs), await readBy(fx.asB, bobs)]).toEqual([1, 1]);
    for (const agent of [open, shut]) {
      expect([await readBy(fx.asA, agent), await readBy(fx.asB, agent)]).toEqual([1, 0]);
    }
  });

  it('leaves the task and the branch out between two people while an access rule holds', async () => {
    const path = 'src/ruled.ts';
    const make = (by: Caller, task: string) => session(by, { task });
    const first = await make(alice, 'Prices');
    const second = await make(alice, 'Invoices');
    const bobs = await make(bob, 'Salaries');
    const rule = await addRule(
      { db: fx.admin, keys: fx.keys },
      { workspaceId: fx.kenso, sentence: 'Pay', principalIds: [] },
    );
    try {
      for (const agent of [first, bobs, second]) await touch(agent, path, 'main');
    } finally {
      await rows(sql`delete from access_rules where id = ${rule}`);
    }
    // A branch is whatever its session wrote there: like the task, only its own person reads it.
    const by = ({ address }: Agent, who: string) =>
      `by ${address} (${who})${who.endsWith("'s agent") ? '' : ' on "main"'}`;
    const start = `${path} in acme-app was also changed`;
    expect(await told(second)).toEqual([
      `${start} ${by(bobs, "Bob's agent")}\nand ${by(first, 'another agent of yours')}: "Prices"`,
    ]);
    expect(await told(first)).toEqual([
      `${start} ${by(bobs, "Bob's agent")}`,
      `${start} ${by(second, 'another agent of yours')}: "Invoices"`,
    ]);
    expect(await told(bobs)).toEqual([
      `${start} ${by(first, "Alice's agent")}`,
      `${start} ${by(second, "Alice's agent")}`,
    ]);
  });

  it('names the newest 10, and says how many more there are', async () => {
    // Each of the others changed a file of its own, and one command of the last one all of them.
    const agents = await crowd(13);
    const paths = agents.map((_, n) => `src/crowd-${n}.ts`);
    for (const [n, agent] of agents.slice(0, -1).entries()) await touch(agent, paths[n] as string);
    const [last, ...others] = agents.reverse() as [Agent, ...Agent[]];
    await touchAll(last, paths);
    const [note, ...more] = await told(last);
    expect(more).toEqual([]);
    const lines = (note as string).split('\n');
    expect(lines.map((line) => /by (\w+) \(/.exec(line)?.[1])).toEqual([
      ...others.slice(0, 10).map(({ address }) => address),
      undefined,
    ]);
    expect(lines.at(-1)).toBe('and by 2 more agents');
    // Those it does not name have heard of it all the same.
    for (const other of others)
      expect((await told(other)).at(-1)).toContain(`by ${last.address} (`);
  });

  it('goes to nobody else from inside a private session, also when its sub-agent is not marked', async () => {
    // A sub-agent turns with its session (sessions.ts). Were one left behind, its session decides.
    for (const column of ['private', 'limited'] as const) {
      for (const hiddenFirst of [true, false]) {
        const path = `src/inside-${column}-${hiddenFirst}.ts`;
        const top = await session(alice);
        const { client } = (
          await rows<{ client: string }>(
            sql`select client_session as client from agent_sessions where address = ${top.address}`,
          )
        )[0] as { client: string };
        const inside = await session(alice, { session: client, agent: 'a' });
        await rows(sql`
          update agent_sessions set ${sql.raw(column)} = true where address = ${top.address}`);
        const [bobs, own] = [await session(bob), await session(alice)];
        for (const agent of hiddenFirst ? [inside, bobs] : [bobs, inside]) await touch(agent, path);
        const read = async () =>
          (await takeMessages(ctx, alice, top.address)).map(({ show }) => show);
        expect([path, await told(bobs), await read()]).toEqual([path, [], []]);
        await touch(own, path); // of its own person
        expect([path, (await read()).length]).toEqual([path, 1]);
      }
    }
  });
});

describe('a second report', () => {
  /** The last file that was reported, as if this agent had changed it days ago. */
  const age = (agent: Agent, days: number) =>
    rows(sql`
      update agent_files f set at = now() - make_interval(days => ${days})
        from agent_sessions s
       where s.id = f.session_id and s.address = ${agent.address}
         and f.path_hash = (select path_hash from agent_files order by at desc limit 1)
      returning 1`);

  it('is the time and the branch a later note goes by, and tells nobody twice', async () => {
    const start = (path: string) => `${path} in acme-app was also changed by`;
    const [old, again] = ['src/old.ts', 'src/again.ts'];
    for (const path of [old, again]) {
      const [mine, his] = [await session(alice, { task: 'Prices' }), await session(bob)];
      await touch(mine, path, 'eur');
      expect(await age(mine, 3)).toHaveLength(1);
      if (path === again) await touch(mine, path, 'usd');
      await touch(his, path);
      const said = path === old ? ' 3 days ago on "eur"' : ' on "usd"';
      expect(await told(his)).toEqual([
        `${start(path)} ${mine.address} (Alice's agent)${said}: "Prices"`,
      ]);
      expect(await told(mine)).toEqual([`${start(path)} ${his.address} (Bob's agent)`]);
      for (const agent of [mine, his, mine]) await touch(agent, path);
      expect([(await told(his)).length, (await told(mine)).length]).toEqual([1, 1]);
    }
  });
});

describe('a year of ended sessions', () => {
  /** The pages the look for other agents reads, in memory or not: the statement of touchFile itself. */
  const pages = async (agent: Agent, path: string) => {
    await rows(sql`analyze agent_files, agent_overlaps, agent_sessions, principals`);
    const { db, statements } = recordingDb(ctx.db);
    await touch(agent, path, undefined, db);
    const [look, ...more] = statements.filter(({ sql: text }) => /join agent_files f/.test(text));
    expect(more).toEqual([]);
    const values = look?.params as string[]; // ids and a hash
    const asked = look?.sql.replace(/\$(\d+)/g, (_, n) => `'${values[n - 1]}'`);
    return (await withPrincipal(ctx.db, agent.by, (tx) => costOf(tx, asked as string))).pages;
  };

  it('costs a change what it did on the first day, once the daily purge ran', async () => {
    const path = 'src/year.ts';
    const [mine, theirs] = [await session(alice), await session(bob)];
    await touch(theirs, path);
    await touch(mine, path);
    // 5,000 sessions of Bob's that ended, one an hour back from 2 days ago. The first day has them too:
    // what a look into the table of sessions costs is not what this counts.
    await rows(sql`
      insert into agent_sessions (id, workspace_id, address, principal_id, person_id, root_id, job_id,
                                  harness, client_session, state, seen_at, ended_at)
      select x.id, his.workspace_id, x.id, his.principal_id, his.person_id, x.id, x.id, 'claude-code',
             'year-' || x.id, 'ended', x.at, x.at
        from (select * from agent_sessions where address = ${theirs.address}) his,
             (select gen_random_uuid() as id, now() - interval '2 days' - n * interval '1 hour' as at
                from generate_series(1, 5000) n) x`);
    const first = await pages(mine, path);
    // Then all of them changed the file before they ended, and were told of Alice's.
    await rows(sql`
      with file as (select f.* from agent_files f join agent_sessions s on s.id = f.session_id
                     where s.address = ${mine.address}),
           files as (
             insert into agent_files (workspace_id, session_id, path_hash, at)
             select s.workspace_id, s.id, file.path_hash, s.seen_at
               from agent_sessions s, file where s.client_session like 'year-%')
      insert into agent_overlaps (workspace_id, first_id, second_id, path_hash)
      select s.workspace_id, least(s.id, file.session_id), greatest(s.id, file.session_id), file.path_hash
        from agent_sessions s, file where s.client_session like 'year-%'`);
    const full = await pages(mine, path);
    expect(await purgeAgentFiles({ db: fx.worker })).toEqual({ files: 5_000 });
    await rows(sql`vacuum agent_files, agent_overlaps`); // autovacuum's part
    const after = await pages(mine, path);
    console.log(
      `pages of a change: ${first} on the first day, ${full} before the purge, ${after} after`,
    );
    // The purge is what brings it back. The planner alone makes 44 pages 48, 53 or 92 from run to run.
    expect(first).toBeLessThan(full / 4);
    expect(after).toBeLessThan(full / 4);
    const [pairs] = await rows(sql`
      select count(*)::int as n from agent_overlaps o join agent_files f using (path_hash)
        join agent_sessions s on s.id = f.session_id and s.address = ${mine.address}`);
    expect(pairs?.n).toBe(1); // Alice's and Bob's, which both run
  });

  it('keeps what a session changed until a day after its end, however old the change is', async () => {
    const path = 'src/day.ts';
    // Seen now, a laptop closed 20 hours ago, one closed 25 hours ago, and a sub-agent whose session
    // ended two days ago.
    const [runs, night, gone, top] = await Promise.all([1, 2, 3, 4].map(() => session(alice)));
    const seen = ({ address }: Agent, hours: number, state = 'working') =>
      rows(sql`
        update agent_sessions set seen_at = now() - make_interval(hours => ${hours}), state = ${state},
               ended_at = case when ${state} = 'ended' then now() - make_interval(hours => ${hours}) end
         where address = ${address}`);
    const [row] = await rows(
      sql`select client_session as client from agent_sessions where address = ${(top as Agent).address}`,
    );
    const inside = await session(alice, { session: row?.client as string, agent: 'a' });
    const all = [runs, night, gone, inside] as Agent[];
    for (const agent of all) await touch(agent, path);
    await rows(sql`update agent_files set at = now() - interval '40 days'`);
    await seen(night as Agent, 20);
    await seen(gone as Agent, 25);
    await seen(top as Agent, 48, 'ended');
    // Page by page: the last session of each is where the next one starts.
    expect(await purgeAgentFiles({ db: fx.worker }, { page: 1 })).toEqual({ files: 2 });
    expect(await purgeAgentFiles({ db: fx.worker })).toEqual({ files: 0 });
    const left = await rows(sql`
      select s.address from agent_files f join agent_sessions s on s.id = f.session_id
       where s.address in (${sql.join(
         all.map(({ address }) => sql`${address}`),
         sql`, `,
       )})`);
    expect(left.map(({ address }) => address).sort()).toEqual(
      [runs, night].map((agent) => agent?.address).sort(),
    );
  });
});

// DEV-35730: one edit of a schema catalog that every branch writes anew told 50 agents in the same moment.
describe('a file that many live agents change', () => {
  /** What an agent was told since the last time it was asked here. */
  const read = new Map<string, number>();
  const news = async (agent: Agent) => {
    const all = await told(agent);
    const known = read.get(agent.address) ?? 0;
    read.set(agent.address, all.length);
    return all.slice(known);
  };
  const end = ({ address }: Agent) =>
    rows(sql`update agent_sessions set state = 'ended' where address = ${address}`);
  const pairs = async (agent: Agent) => {
    const [row] = await rows<{ n: number }>(sql`
      select count(*)::int as n from agent_overlaps o join agent_sessions s on s.id in (o.first_id, o.second_id)
       where s.address = ${agent.address}`);
    return row?.n;
  };

  it('is told among the first five, and 45 more that change it tell and hear nothing', async () => {
    const path = 'database/schema-catalog.json';
    const agents = await crowd(50);
    for (const agent of agents) await touch(agent, path);
    const heard: number[] = [];
    for (const agent of agents) heard.push((await news(agent)).length);
    // The second hears of one and the fifth of four, in one notice each, and of each that came after.
    expect(heard).toEqual([4, 4, 3, 2, 1, ...Array(50 - FEW).fill(0)]);
    // Whoever changes it again, there is no more of it, and nobody counts as told.
    for (const agent of [agents[0], agents[49]] as Agent[]) await touch(agent, path);
    for (const agent of agents) expect(await news(agent)).toEqual([]);
    expect(await pairs(agents[49] as Agent)).toBe(0);
  });

  it('stays one for those who were told of each other: they count too', async () => {
    const path = 'src/sixth.ts';
    const agents = await crowd(FEW + 1);
    for (const agent of agents) await touch(agent, path);
    for (const agent of agents) await news(agent);
    // The first knows of four, and the sixth is the only one it was not told of.
    await touch(agents[0] as Agent, path);
    for (const agent of agents) expect(await news(agent)).toEqual([]);
  });

  it('is left out of the notice about a file that two changed', async () => {
    const [shared, own] = ['contracts/routes.json', 'src/invoice.ts'];
    const agents = await crowd(8);
    for (const agent of agents) await touch(agent, shared);
    for (const agent of agents) await news(agent);
    const [one, two] = [await session(alice), await session(bob)];
    await touchAll(one, [shared, own]);
    await touchAll(two, [shared, own]);
    expect(await news(two)).toEqual([
      `${own} in acme-app was also changed by ${one.address} (Alice's agent)`,
    ]);
    expect(await news(one)).toEqual([
      `${own} in acme-app was also changed by ${two.address} (Bob's agent)`,
    ]);
    for (const agent of agents) expect(await news(agent)).toEqual([]);
  });

  it('is told again once only a few of them are at work', async () => {
    const path = 'src/emptied.ts';
    const agents = await crowd(8);
    for (const agent of agents) await touch(agent, path);
    for (const agent of agents) await news(agent);
    // The last two were told of nobody. Of the others all but one end.
    const [stays, ...gone] = agents.slice(0, 6) as [Agent, ...Agent[]];
    for (const agent of gone) await end(agent);
    const [sixth, last] = agents.slice(6) as [Agent, Agent];
    await touch(last, path);
    const names = async (agent: Agent) =>
      (await news(agent)).map((note) => [...note.matchAll(/by (\w+) \(/g)].map(([, by]) => by));
    expect(await names(last)).toEqual([[sixth.address, stays.address]]);
    expect(await names(sixth)).toEqual([[last.address]]);
    expect(await names(stays)).toEqual([[last.address]]);
  });

  it('counts for an agent only those it may know of', async () => {
    const path = 'src/half-hidden.ts';
    // Five private ones of Alice's: Bob's agents know of none, and hers of all.
    const hidden: Agent[] = [];
    for (let n = 0; n < 5; n += 1) hidden.push(await session(alice, { private: true }));
    for (const agent of hidden) await touch(agent, path);
    for (const agent of hidden) await news(agent);
    const [bobs, other, hers] = [await session(bob), await session(bob), await session(alice)];
    await touch(bobs, path);
    await touch(other, path);
    expect([(await news(bobs)).length, (await news(other)).length]).toEqual([1, 1]);
    await touch(hers, path);
    for (const agent of [hers, bobs, ...hidden]) expect(await news(agent)).toEqual([]);
  });
});

// DEV-35730: an orchestrator was told of every file its own piece changed, and the piece of it.
describe('a session and what it started', () => {
  const clientOf = async ({ address }: Agent) =>
    (
      (
        await rows<{ client: string }>(
          sql`select client_session as client from agent_sessions where address = ${address}`,
        )
      )[0] as { client: string }
    ).client;

  it('hear nothing of each other, whoever changes the file first', async () => {
    for (const first of ['top', 'piece'] as const) {
      const path = `src/own-${first}.ts`;
      const top = await session(alice);
      const piece = await session(alice, { parent: top.address });
      const sub = await session(alice, { session: await clientOf(top), agent: 'a' });
      const mine = first === 'top' ? [top, piece, sub] : [sub, piece, top];
      for (const agent of mine) await touch(agent, path);
      // A piece and a sub-agent of one session are two that work side by side: they are told.
      const notices = async ({ address }: Agent) =>
        (
          await rows<{ n: number }>(sql`
            select count(*)::int as n from agent_messages m join agent_sessions s on s.id = m.to_id
             where s.address = ${address} and m.kind = 'notice'`)
        )[0]?.n;
      const pairs = await rows<{ n: number }>(sql`
        select count(*)::int as n from agent_overlaps o join agent_sessions s on s.id in (o.first_id, o.second_id)
         where s.address = ${top.address}`);
      expect([
        first,
        await notices(top),
        await notices(piece),
        await notices(sub),
        pairs[0]?.n,
      ]).toEqual([first, 0, 1, 1, 0]);
    }
  });

  it('are told of anybody else, and a piece of the piece beside it', async () => {
    const path = 'src/own-beside.ts';
    const top = await session(alice);
    const [one, two] = [
      await session(alice, { parent: top.address }),
      await session(alice, { parent: top.address }),
    ];
    const bobs = await session(bob);
    for (const agent of [top, one, two, bobs]) await touch(agent, path);
    const names = async (agent: Agent) =>
      (await told(agent)).flatMap((note) => [...note.matchAll(/by (\w+) \(/g)].map(([, by]) => by));
    expect(await names(top)).toEqual([bobs.address]);
    expect(await names(one)).toEqual([two.address, bobs.address]);
    expect((await names(two)).sort()).toEqual([one.address, bobs.address].sort());
    expect((await names(bobs)).sort()).toEqual([top.address, one.address, two.address].sort());
  });

  it('hear nothing of a sub-agent of its piece either, which works for the piece', async () => {
    for (const first of ['top', 'helper'] as const) {
      const path = `src/own-helper-${first}.ts`;
      const top = await session(alice);
      const piece = await session(alice, { parent: top.address });
      const helper = await session(alice, { session: await clientOf(piece), agent: 'a' });
      for (const agent of first === 'top' ? [top, helper] : [helper, top]) await touch(agent, path);
      const [row] = await rows<{ n: number }>(sql`
        select count(*)::int as n from agent_messages m join agent_sessions s on s.id = m.to_id
         where s.address in (${top.address}, ${helper.address}) and m.kind = 'notice'`);
      expect([first, row?.n]).toEqual([first, 0]);
    }
  });

  it('do not count each other among the five', async () => {
    const path = 'src/own-count.ts';
    const top = await session(alice);
    const pieces: Agent[] = [];
    for (let n = 0; n < FEW; n += 1) pieces.push(await session(alice, { parent: top.address }));
    await touch(top, path);
    for (const agent of pieces.slice(0, FEW - 1)) await touch(agent, path);
    // Five of Alice's changed it, and the session knows of none of them: Bob's is its first.
    const bobs = await session(bob);
    await touch(bobs, path);
    await touch(top, path);
    expect((await told(top)).length).toBe(1);
  });
});
