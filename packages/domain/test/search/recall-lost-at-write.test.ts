// DEV-32571: a recall ranks, and then writes down what it shows: a `shown` in usage_events, once a day for
// a caller and a memory, and its audit event. Each statement reads what the caller may read at that moment
// (442-readable-new-nodes.sql), and the policy on usage_events lets a caller write only about what they
// read. So a caller who lost the memory between the ranking and the write was refused by that policy, and
// the whole recall ended in "You may not change this": an error where it should answer, and one that tells
// the caller something was taken from them.
//
// Here each way to lose a memory is committed between those two statements, for a person and for an agent
// that signed in with its key. The refused recall is undone whole and asked again (usage/lost.ts), so it
// answers with what the caller may read at the write: the memory is not shown and no row says it was. The
// policy is the one it was, and it alone decides (packages/db/test/rls.test.ts holds it).
import { type Caller, createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateAgentKey, createKey } from '../../src/agents/keys.ts';
import { getBrief } from '../../src/brief/brief.ts';
import { getFile } from '../../src/files/get.ts';
import type { Ctx } from '../../src/index.ts';
import { getMemory } from '../../src/memories/get.ts';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import { USE_TRIES } from '../../src/usage/lost.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS). */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';
/** More than recall reads all of (chunks_kept), and than it looks a word up in (WORDS_READ). */
const MANY = 5_100;

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];
let shown = ''; // the one memory near the prompt, in clients/acme
let agent = ''; // a workspace agent: it reads what it was granted
let key = ''; // its key
let someone = ''; // another person
let rule = ''; // an active access rule that admits someone alone
const row = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const run = (...statements: SQL[]) =>
  fx.admin.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  });
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`;
/** A memory in clients/acme with these words, this near the prompt. */
const near = async (text: string, similarity: number, axis: number) => {
  const id = await fx.memory(text, 'clients/acme', 'accepted');
  const vector = basis(axis).map((v, i) =>
    i === 0 ? similarity : v * Math.sqrt(1 - similarity ** 2),
  );
  await run(
    sql`update memories set source_tier = 1 where id = ${id}`,
    sql`insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        select workspace_id, id, node_id, ${MODEL}, ${`[${vector.join(',')}]`}::halfvec(1024)
          from chunks where owner_id = ${id}`,
  );
  return id;
};

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'start');
  // Admins alone read it: where a memory goes that is moved away from everybody here.
  await fx.file('vault/x.md', 'start');
  await run(sql`update nodes set access = 'restricted' where id = ${node('vault')}`);
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  // In a folder of their own, which every caller here keeps: only the one near the prompt is at stake.
  await fx.file('notes/x.md', 'start');
  await fx.admin.execute(sql`
    with m as (
      insert into memories (workspace_id, folder_node_id, text_enc, status, author_principal_id,
                            dedupe_key, source_tier)
      select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', ${fx.a}, 'far ' || i, 1
        from nodes f, generate_series(1, ${MANY}) i
       where f.workspace_id = ${fx.kenso} and f.path = 'notes'
      returning id, workspace_id, folder_node_id),
    c as (
      insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
      select workspace_id, 'memory', id, folder_node_id, 0, '\\x00'::bytea,
             to_tsvector('english', 'renewal') from m
      returning id, workspace_id, node_id)
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${`[${basis(900).join(',')}]`}::halfvec(1024) from c`);
  shown = await near('The ferry renewal is in March', 0.8, 1);
  await run(
    sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
      using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 5)`),
    sql`analyze`,
  );
  agent = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, workspace_id, owner_kind)
      values ('agent', 'bot', ${fx.kenso}, 'workspace') returning id`)
  ).id;
  someone = (
    await row<{ id: string }>(sql`
      insert into principals (kind, display_name, email) values ('user', 's@test', 's@test') returning id`)
  ).id;
  await run(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${someone}, 'editor')`);
  rule = (
    await row<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
      values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${someone}}`}::uuid[]) returning id`)
  ).id;
  // The agent's key, made by an admin, who is an editor again after it: an admin reads every folder.
  const role = (is: string) =>
    sql`update workspace_members set role = ${is} where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`;
  await run(role('admin'));
  ({ key } = await createKey(
    fx.ctx,
    { ...fx.asA, role: 'admin' },
    { agentId: agent, scopes: ['read'] },
  ));
  await run(role('editor'));
  const { name } = await row<{ name: string }>(sql`select current_database() as name`);
  // As on a table of over twice what a walk of the graph visits.
  await fx.admin.execute(sql.raw(`alter database ${name} set hnsw.max_scan_tuples = 1000`));
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  await recall(fx.asA); // opens the one connection
}, 180_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

const embed = async () => ({ embedding: basis(0), modelId: MODEL });
const recall = async (caller: Caller, more: { mode?: 'hybrid'; folder?: string } = {}) => {
  const input = { query: 'ferry renewal', mode: 'recall' as const, ...more };
  return (await search({ ...fx.ctx, db, embed }, caller, input)).data.map((hit) => hit.id);
};

const grant = (path: string, to = sql`'principal', ${agent}::uuid`) => sql`
  insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
  select ${fx.kenso}, ${node(path)}, k, id, 'view' from (select ${to}) g(k, id)`;
/** The folder and what is in it, moved: it is `from` and becomes `to`, below `above`. */
const move = (from: string, to: string, above: string) => sql`
  update nodes n set path = ${to}::text || substr(n.path, length(${from}::text) + 1),
         parent_id = case when n.path = ${from} then ${node(above)} else n.parent_id end,
         ancestors = array[${node(above)}]
                     || case when n.path = ${from} then '{}'::uuid[] else n.ancestors[array_position(n.ancestors, ${node(from)}):] end
   where n.workspace_id = ${fx.kenso} and (n.path = ${from} or starts_with(n.path, ${`${from}/`}))`;

type Who = 'a person' | 'an agent key';
type Change = {
  what: string;
  who: Who[]; // who is shown the memory before the change, and not after it
  before?: () => SQL[]; // what gives it to them, besides the agent's two grants
  change: () => SQL[];
  after: () => SQL[]; // puts everything back
};
const both: Who[] = ['a person', 'an agent key'];
const none = () => [sql`delete from grants where workspace_id = ${fx.kenso}`];
/** What the agent reads by, unless a change says how else: the memory's folder and the far ones'. */
const granted = () => [grant('clients/acme'), grant('notes')];
const CHANGES: Change[] = [
  {
    what: 'a grant taken back',
    who: ['an agent key'],
    change: () => [sql`delete from grants where node_id = ${node('clients/acme')}`],
    after: () => [],
  },
  {
    what: 'the caller taken out of the group that has the grant',
    who: ['an agent key'],
    before: () => [
      sql`insert into groups (id, workspace_id, name) values (${rule}, ${fx.kenso}, 'team')`,
      sql`insert into group_members (workspace_id, group_id, principal_id) values (${fx.kenso}, ${rule}, ${agent})`,
      grant('clients/acme', sql`'group', ${rule}::uuid`),
      grant('notes'),
    ],
    change: () => [sql`delete from group_members where principal_id = ${agent}`],
    after: () => [...none(), sql`delete from groups where id = ${rule}`],
  },
  {
    what: 'the caller removed from the workspace',
    who: ['a person'],
    change: () => [
      sql`delete from workspace_members where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    after: () => [
      sql`insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${fx.a}, 'editor')`,
    ],
  },
  {
    what: "the caller's role taken down, in a folder that admins alone read",
    who: ['a person'],
    before: () => [
      sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`,
      sql`update workspace_members set role = 'admin' where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    change: () => [
      sql`update workspace_members set role = 'editor' where workspace_id = ${fx.kenso} and principal_id = ${fx.a}`,
    ],
    after: () => [sql`update nodes set access = 'open' where id = ${node('clients/acme')}`],
  },
  {
    what: 'the folder restricted',
    who: ['a person'],
    change: () => [sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`],
    after: () => [sql`update nodes set access = 'open' where id = ${node('clients/acme')}`],
  },
  {
    what: 'the folder deleted',
    who: both,
    change: () => [sql`update nodes set deleted_at = now() where id = ${node('clients/acme')}`],
    after: () => [sql`update nodes set deleted_at = null where id = ${node('clients/acme')}`],
  },
  {
    what: 'the folder moved out from under the grant',
    who: ['an agent key'],
    before: () => [grant('clients'), grant('notes')],
    change: () => [move('clients/acme', 'vault/acme', 'vault')],
    after: () => [move('vault/acme', 'clients/acme', 'clients')],
  },
  {
    what: 'the folder made private to another person',
    who: both,
    change: () => [
      sql`update nodes set visibility = 'private', owner_principal_id = ${someone}, path = 'me/' || path,
                 ancestors = case when path = 'clients/acme' then '{}' else ancestors[2:] end,
                 parent_id = case when path = 'clients/acme' then null else parent_id end
           where workspace_id = ${fx.kenso} and path like 'clients/acme%'`,
    ],
    after: () => [
      sql`update nodes n set visibility = 'workspace', path = substr(n.path, 4),
                 ancestors = ${node('clients')} || n.ancestors,
                 parent_id = case when n.path = 'me/clients/acme' then ${node('clients')} else n.parent_id end
           where n.workspace_id = ${fx.kenso} and n.path like 'me/clients/acme%'`,
    ],
  },
  {
    what: 'the memory moved to a folder the caller does not read',
    who: both,
    change: () => [sql`update memories set folder_node_id = ${node('vault')} where id = ${shown}`],
    after: () => [
      sql`update memories set folder_node_id = ${node('clients/acme')} where id = ${shown}`,
    ],
  },
  {
    what: 'the memory made private to another person',
    who: both,
    change: () => [
      sql`update memories set folder_node_id = null, owner_principal_id = ${someone} where id = ${shown}`,
    ],
    after: () => [
      sql`update memories set folder_node_id = ${node('clients/acme')}, owner_principal_id = null where id = ${shown}`,
      // A memory that comes out of a private place while a rule is on is held back until the rule was
      // asked about it: here it was.
      sql`update memories set access_keys = '{}' where id = ${shown}`,
    ],
  },
  {
    what: 'an access rule that starts to cover the memory',
    who: both,
    change: () => [sql`update memories set access_keys = array[${rule}::uuid] where id = ${shown}`],
    after: () => [sql`update memories set access_keys = '{}' where id = ${shown}`],
  },
];

const person = async () => fx.asA;
const signedIn = () => authenticateAgentKey(fx.ctx, key, null, 'cli');
const callerOf = (who: Who) => (who === 'a person' ? person() : signedIn());
const idOf = (who: Who) => (who === 'a person' ? fx.a : agent);

/** The `shown` rows that say `who` was shown these memories. */
const said = async (who: Who, ...memories: string[]) =>
  (
    await row<{ n: number }>(sql`
      select count(*)::int as n from usage_events
       where item_id in (${sql.join(memories, sql`, `)}) and principal_id = ${idOf(who)} and event = 'shown'`)
  ).n;
/** As on the first recall of a day: nothing says yet that anybody was shown these. */
const newDay = (...memories: string[]) =>
  run(sql`delete from usage_events where item_id in (${sql.join(memories, sql`, `)})`);
/** What the audit event of `who`'s last search or recall says it showed. */
const audited = async (who: Who) =>
  (
    await row<{ detail: { resultIds: string[]; count: number } }>(sql`
      select detail from audit_events
       where workspace_id = ${fx.kenso} and action = 'search' and actor_principal_id = ${idOf(who)}
       order by seq desc limit 1`)
  ).detail;

const isRanking = (text: string) => text.includes('from memories m left join item_usage');
/** Where between the two the change lands: Postgres ran that statement, and the client does not know yet. */
const PLACES = ['right after the ranking', 'right before the write'] as const;
/** Runs `asked` and commits `change` at `place` in it. Answers what `asked` gave. */
const overtaken = async <T>(
  place: (typeof PLACES)[number],
  change: SQL[],
  asked: () => Promise<T>,
): Promise<T> => {
  let ranked = false;
  let made = false;
  through.after(async (text) => {
    if (made) return undefined;
    const here =
      place === 'right after the ranking'
        ? isRanking(text)
        : ranked && text.includes('from "workspace_keys"');
    ranked ||= isRanking(text);
    if (here) {
      made = true;
      await run(...change);
    }
    return undefined;
  });
  try {
    const got = await asked();
    expect(made, `the change was made ${place}`).toBe(true);
    return got;
  } finally {
    through.after();
  }
};

describe('a memory lost between the ranking and the write, the first time that day', () => {
  const cases = CHANGES.flatMap((one) => one.who.map((who) => ({ ...one, as: who })));
  it.each(cases)(
    '$what, for $as: the recall answers without it, and no row says it was shown',
    async ({ as, before, change, after }) => {
      const given = () => [...(before ? before() : as === 'an agent key' ? granted() : [])];
      const told = async (got: string[]) => ({
        got,
        rows: await said(as, shown),
        event: await audited(as),
      });
      for (const place of PLACES) {
        await run(...given());
        const undo = [...after(), ...(as === 'an agent key' ? none() : [])];
        // Put back whatever comes of it: a recall that fails here must not fail the cases behind it.
        const { kept, lost } = await (async () => {
          // Without the change, the first recall of a day shows it and writes both rows.
          await newDay(shown);
          const kept = await told(await recall(await callerOf(as)));
          await newDay(shown);
          const asked = async () => recall(await callerOf(as));
          return { kept, lost: await told(await overtaken(place, change(), asked)) };
        })().finally(() => run(...undo));
        expect(kept.got, `${place}: without the change`).toEqual([shown]);
        expect(kept.rows).toBe(1);
        expect(kept.event).toMatchObject({ resultIds: [shown], count: 1 });
        expect(lost.got, place).toEqual([]);
        expect(lost.rows, `${place}: no usage row`).toBe(0);
        expect(lost.event, `${place}: the audit event`).toMatchObject({ resultIds: [], count: 0 });
      }
    },
    180_000,
  );

  it('the memory deleted: the recall answers without it', async () => {
    // One of its own, as near as the other and with other words, so that a recall shows the two.
    const gone = await near('The ferry timetable changes in June', 0.8, 2);
    try {
      await newDay(shown, gone);
      expect((await recall(fx.asA)).sort()).toEqual([shown, gone].sort());
      await newDay(shown, gone);
      const remove = [sql`delete from memories where id = ${gone}`];
      const got = await overtaken('right after the ranking', remove, () => recall(fx.asA));
      expect(got).toEqual([shown]);
      expect([await said('a person', shown), await said('a person', gone)]).toEqual([1, 0]);
      expect(await audited('a person')).toMatchObject({ resultIds: [shown], count: 1 });
    } finally {
      await run(
        sql`delete from memories where id = ${gone}`,
        sql`delete from chunks where owner_id = ${gone}`,
      );
    }
  }, 120_000);
});

// DEV-38814: a search looks for its words and for its meaning at the same time, the meaning in a second
// transaction as the same caller. So a change can land where none could before: after the meaning was read
// and before the words were. Whatever it is and wherever it lands, the search shows what it shows with one
// half after the other, in one transaction: its folders as they were when it began, which it keeps to its
// end (255-stier-latency.sql), and each memory's own row as it is when what the halves found is read again.
// Asked twice for each: on a day nobody was shown the memory yet, and once more when it was shown that day
// already. Then the write has no row to ask the policy about, no refusal that runs the search again, and
// what the halves themselves let through is what comes out.
describe.each(['hybrid', 'recall'] as const)(
  'a memory lost around the two halves of a %s',
  (mode) => {
    const MOMENTS = [
      'before either half',
      'between the words and the meaning',
      'between the meaning and the words', // in turn there is no such moment: there it is the one above
      'after both, before what they found is read again',
    ] as const;
    const isKnown = (text: string) => text.includes('workspace_vectors_estimate');
    const isWords = (text: string) =>
      text.includes('chunks_telling(') ||
      (mode === 'recall' && (text.includes('chunks_matching(') || text.includes('c.search @@')));
    const isMeaning = (text: string) => text.includes('<#>') || text.includes('<=>');
    const isBeside = (text: string) => text.includes("set_config('lock_timeout'");
    // A recall's words come through a function joined the same way, as `hit(id)`.
    const isReadAgain = (text: string) =>
      text.includes('as hit(id) join chunks c') && !isWords(text);
    let wide: Ctx['db'];
    beforeAll(() => {
      wide = createDb(through.url, { max: 10 });
    });
    afterAll(() => wide?.$client.end({ timeout: 5 }));

    /** A gate that opens once. */
    const gate = () => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    };
    /** Asks as `caller`, and commits `change` at `when`. Answers the ids, and in what order things ran. */
    const asked = async (
      caller: Caller,
      beside: boolean,
      when?: (typeof MOMENTS)[number],
      change: SQL[] = [],
    ) => {
      const vectorComes = gate();
      const meant = gate();
      const meaningFirst = beside && when === MOMENTS[2];
      const order: string[] = [];
      // Every statement of a search, so that a second walk shows. The first of each for a recall, which
      // may walk again, and measures the distance of what its words alone found once more.
      const note = (what: string) =>
        mode === 'recall' ? order.includes(what) || order.push(what) : order.push(what);
      const make = async (here: boolean) => {
        if (!here || order.includes('change')) return;
        order.push('change');
        await run(...change);
      };
      if (when === undefined || when === MOMENTS[0] || meaningFirst) vectorComes.open();
      through.before(async (text) => {
        if (meaningFirst && isWords(text)) await meant.opened;
      });
      through.after(async (text) => {
        if (isKnown(text)) await make(when === MOMENTS[0]);
        if (isWords(text)) {
          note('words');
          await make(when === MOMENTS[1] || (when === MOMENTS[2] && !beside));
          vectorComes.open();
          // Its answer waits, so that the meaning is asked for beside it.
          if (beside) await meant.opened;
        }
        if (isMeaning(text)) {
          note('meaning');
          await make(when === MOMENTS[3] || meaningFirst);
          meant.open();
        }
        if (isReadAgain(text)) note('read again');
        return undefined;
      });
      through.reset();
      try {
        const { data, vector } = await search(
          {
            ...{ ...fx.ctx, db: wide, env: { ...fx.ctx.env, SEARCH_SIDE_BY_SIDE: beside } },
            embed: () => vectorComes.opened.then(embed),
          },
          caller,
          { query: 'ferry', kinds: ['memory'], mode },
        );
        expect(vector).toBe(true);
        expect(through.sent().some(isBeside), 'a second transaction').toBe(beside);
        return { got: data.map(({ id }) => id), order };
      } finally {
        through.after();
        through.before();
      }
    };
    /** The order of the first run: a search that was refused at the write runs again behind it. */
    const orderOf = (when: (typeof MOMENTS)[number], beside: boolean) =>
      ({
        [MOMENTS[0]]: null, // side by side, either half may be the first
        [MOMENTS[1]]: ['words', 'change', 'meaning', 'read again'],
        [MOMENTS[2]]: beside
          ? ['meaning', 'change', 'words', 'read again']
          : ['words', 'change', 'meaning', 'read again'],
        [MOMENTS[3]]: ['words', 'meaning', 'change', 'read again'],
      })[when];

    const cases = CHANGES.flatMap((one) => one.who.map((who) => ({ ...one, as: who })));
    it.each(cases)(
      '$what, for $as: side by side shows nothing that in turn hides',
      async ({ what, as, before, change, after }) => {
        const given = () => [...(before ? before() : as === 'an agent key' ? granted() : [])];
        const ownRow = what.startsWith('the memory') || what.startsWith('an access rule');
        const undo = () => [...after(), ...(as === 'an agent key' ? none() : [])];
        for (const when of MOMENTS) {
          for (const day of ['a new day', 'shown that day already'] as const) {
            const answers: Record<string, unknown>[] = [];
            for (const beside of [false, true]) {
              const how = `${when}, ${day}, ${beside ? 'side by side' : 'in turn'}`;
              await run(...given());
              try {
                await newDay(shown);
                // Without the change it is found, and that writes the row of the day.
                const next = async () => (await asked(await callerOf(as), beside)).got;
                if (day !== 'a new day') expect(await next(), how).toEqual([shown]);
                const { got, order } = await asked(await callerOf(as), beside, when, change());
                expect(order.filter((one) => one === 'change')).toHaveLength(1);
                const wanted = orderOf(when, beside);
                // A recall reads again only what is close enough, which what it lost here is not.
                const told = (all: string[]) =>
                  mode === 'recall' ? all.filter((one) => one !== 'read again') : all.slice(0, 4);
                if (wanted) expect(told(order), how).toEqual(told([...wanted]));
                else expect(order[0], how).toBe('change');
                answers.push({ got, rows: await said(as, shown), event: await audited(as) });
                // What the memory's own row says holds at once, wherever it lands. The folders' part holds
                // from the next search on: the change did take the memory away.
                if (ownRow) expect(got, how).toEqual([]);
                if (day !== 'a new day') expect(await next(), `${how}: the next`).toEqual([]);
              } finally {
                // Put back whatever comes of it, for the cases behind it.
                await run(...undo());
              }
            }
            const [inTurn, beside] = answers;
            expect(beside, `${when}, ${day}`).toEqual(inTurn);
          }
        }
      },
      180_000,
    );
  },
);

describe('what the write asks about', () => {
  const taken = () => [sql`delete from grants where node_id = ${node('clients/acme')}`];

  // The write has a row for a memory once a day. With no row to write, nothing asks the policy, and the
  // recall answers as it ranked: what the caller read a moment before, as every statement of a recall
  // does. Asking here too would have every recall read the memories once more, to no row's end.
  it('shown that day already: there is nothing to write, and the recall answers as it ranked', async () => {
    await run(...granted());
    try {
      const caller = await signedIn();
      await newDay(shown);
      expect(await recall(caller)).toEqual([shown]);
      const got = await overtaken('right after the ranking', taken(), () => recall(caller));
      expect(got).toEqual([shown]);
      expect(await said('an agent key', shown)).toBe(1);
      expect(await recall(caller), 'the next one').toEqual([]);
    } finally {
      await run(...none());
    }
  }, 120_000);

  // Two memories of the lost folder, one of them shown that day already. The write has a row for the
  // other, so it asks about both: an answer is of one moment, never the new one gone and the old one there.
  it('one new and one shown that day, both lost: neither is shown', async () => {
    const twin = await near('The ferry timetable changes in June', 0.8, 3);
    const rows = async () => [await said('an agent key', shown), await said('an agent key', twin)];
    try {
      await run(...granted());
      const caller = await signedIn();
      await newDay(shown, twin);
      expect((await recall(caller)).sort()).toEqual([shown, twin].sort());
      await newDay(twin);
      expect(await overtaken('right after the ranking', taken(), () => recall(caller))).toEqual([]);
      expect(await rows()).toEqual([1, 0]);
      expect(await audited('an agent key')).toMatchObject({ resultIds: [], count: 0 });

      // One of the two lost alone (a rule covers it), and new that day: the other is shown, with its row.
      await run(...none(), ...granted());
      await newDay(shown, twin);
      const covers = [
        sql`update memories set access_keys = array[${rule}::uuid] where id = ${twin}`,
      ];
      const got = await overtaken('right before the write', covers, () => recall(caller));
      expect(got).toEqual([shown]);
      expect(await rows()).toEqual([1, 0]);
      expect(await audited('an agent key')).toMatchObject({ resultIds: [shown], count: 1 });
    } finally {
      await run(
        sql`delete from memories where id = ${twin}`,
        sql`delete from chunks where owner_id = ${twin}`,
        ...none(),
      );
    }
  }, 120_000);
});

describe('a write that is refused each time', () => {
  // Not a race then, or one that no second try gets past: it ends as it did, and nothing is written.
  it('is asked for three times, and then the refusal comes out as before', async () => {
    await run(...granted());
    try {
      const caller = await signedIn();
      await newDay(shown);
      let ranked = 0;
      // Taken after each ranking, and given again before the next try begins.
      through.after(async (text) => {
        if (isRanking(text)) {
          ranked += 1;
          await run(sql`delete from grants where node_id = ${node('clients/acme')}`);
        } else if (text === 'rollback') {
          await run(grant('clients/acme'));
        }
        return undefined;
      });
      await expect(recall(caller)).rejects.toMatchObject({
        message: expect.stringContaining('row-level security policy for table "usage_events"'),
      });
      expect(ranked).toBe(USE_TRIES);
      expect(await said('an agent key', shown)).toBe(0);
    } finally {
      through.after();
      await run(...none());
    }
  }, 120_000);
});

describe('the neighbours that read and then write', () => {
  const covers = () => [
    sql`update memories set access_keys = array[${rule}::uuid] where id = ${shown}`,
  ];
  const open = () => run(sql`update memories set access_keys = '{}' where id = ${shown}`);
  const answer = <T>(asked: Promise<T>) =>
    asked.then(
      () => 'answered',
      (error: { code?: string; message?: string }) => `${error.code}: ${error.message}`,
    );
  /**
   * Runs `asked` once to see what it sends, then again with `change` committed right before the
   * statement that writes its use down (`write`). Answers what that gave, and what the same request
   * gives right after it, when the change is long done.
   */
  const lostBefore = async <T>(write: string, change: SQL[], asked: () => Promise<T>) => {
    through.reset();
    await asked();
    const sent = through.sent();
    const before = sent[sent.findIndex((text) => text.includes(write)) - 1];
    expect(before, sent.join('\n')).toBeDefined();
    let made = false;
    through.after(async (text) => {
      if (made || text !== before) return undefined;
      made = true;
      await run(...change);
      return undefined;
    });
    const lost = await answer(asked()).finally(() => through.after());
    expect(made).toBe(true);
    return { lost, after: await answer(asked()) };
  };

  // A search keeps its folders to its end (255-stier-latency.sql), so a grant taken beside it changes
  // nothing for it. What the memory's own row says is read anew by every statement.
  it('a search: a rule that starts to cover a memory it found is not shown, and the rest is', async () => {
    await fx.file('clients/acme/ferry.md', 'The ferry renewal dates');
    const find = () => recall(fx.asA, { mode: 'hybrid', folder: 'clients/acme' });
    const ids = await find();
    expect(ids).toHaveLength(2); // the file and the memory
    expect(ids).toContain(shown);
    await newDay(...ids);
    const lost = await overtaken('right after the ranking', covers(), find)
      .then(async (got) => ({
        got,
        rows: [await said('a person', ...ids), await said('a person', shown)],
        event: await audited('a person'),
      }))
      .finally(open);
    expect(lost.got).toEqual(ids.filter((id) => id !== shown));
    expect(lost.rows).toEqual([1, 0]);
    expect(lost.event).toMatchObject({ resultIds: lost.got, count: 1 });
  }, 120_000);

  /** The rows that say somebody read or was shown this item, and the audit events about it. */
  const rowsOf = async (item: string) =>
    (
      await row<{ n: number }>(sql`
        select (select count(*) from usage_events where item_id = ${item})::int
             + (select count(*) from audit_events where resource_id = ${item})::int as n`)
    ).n;

  it('a memory read by its id: lost before the read is written down, it is no such memory', async () => {
    const had = await rowsOf(shown);
    const got = await lostBefore('insert into usage_events', covers(), async () => {
      expect((await getMemory({ ...fx.ctx, db }, fx.asA, { id: shown })).id).toBe(shown);
    }).finally(open);
    // The answer of a memory that is not there, word for word. The rows are those of the first read.
    expect(got).toEqual({ lost: 'not_found: No such memory', after: 'not_found: No such memory' });
    expect((await rowsOf(shown)) - had).toBe(2);
  }, 120_000);

  it('a file read: lost before the read is written down, it is no such file', async () => {
    const path = 'clients/acme/x.md';
    const { id } = await row<{ id: string }>(sql`select ${node(path)} as id`);
    const had = await rowsOf(id);
    const closes = [sql`update nodes set access = 'restricted' where id = ${node('clients/acme')}`];
    const got = await lostBefore('record_file_read(', closes, async () => {
      expect((await getFile({ ...fx.ctx, db }, fx.asA, { path })).path).toBe(path);
    }).finally(() => run(sql`update nodes set access = 'open' where id = ${node('clients/acme')}`));
    expect(got.lost).toMatch(/^not_found: /);
    expect(got.lost).toBe(got.after);
    expect((await rowsOf(id)) - had).toBe(2);
  }, 120_000);

  it('a brief: lost before it is written down as shown, the brief comes without it', async () => {
    // A budget of its own each time: a brief is kept ten minutes for a caller, a scope and a budget.
    let budget = 2_000;
    const briefs: string[][] = [];
    const got = await lostBefore('insert into usage_events', covers(), async () => {
      await newDay(shown);
      const { items } = await getBrief({ ...fx.ctx, db }, fx.asA, {
        scope: ['clients/acme'], // the far ones in notes have no text to open
        budget: budget++,
      });
      briefs.push(items.map(({ id }) => id));
    }).finally(open);
    expect(got).toEqual({ lost: 'answered', after: 'answered' });
    expect(briefs[0]).toContain(shown);
    expect(briefs[1]).toEqual(briefs[0]?.filter((id) => id !== shown));
    expect(briefs[2]).toEqual(briefs[1]);
    expect(await said('a person', shown)).toBe(0);
  }, 120_000);
});
