// DEV-38814: what a search found is read again before it is shown, and that read asks the search's own
// filter once more, not only the policies. So what somebody forgets, archives, moves or replaces while the
// search still works is not shown because one of its halves had found it before.
//
// A half finds an item, the change is committed, and only then does the search read what it found again.
// Each change is made by the product's own functions, by an admin on a connection of its own. Each item is
// found by one half alone, by its meaning or by its words: what both find, the later of the two leaves out.
import { type Caller, createDb, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { topicItems } from '../../src/experts/experts.ts';
import type { Ctx } from '../../src/index.ts';
import { archiveMemories } from '../../src/memories/archive.ts';
import { forget } from '../../src/memories/forget.ts';
import { moveMemories } from '../../src/memories/move.ts';
import { search } from '../../src/search/search.ts';
import { deleteNode } from '../../src/tree/delete.ts';
import { updateNodeMeta } from '../../src/tree/meta.ts';
import { moveNode } from '../../src/tree/move.ts';
import type { SearchInput } from '../../src/types.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS). */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db']; // through the wire
let boss: Caller; // an admin, who makes the changes
let agent: Caller; // its key opens clients/acme alone, and its grants all of clients/

beforeAll(async () => {
  fx = await setup();
  for (const folder of ['clients/acme', 'clients/globex', 'vault']) {
    await fx.file(`${folder}/start.md`, 'start');
  }
  const [admin] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'boss@test', 'boss@test') returning id`);
  const [bot] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'bot', ${fx.kenso}, 'workspace') returning id`);
  const [bossId, botId] = [admin?.id as string, bot?.id as string];
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${bossId}, 'admin')`);
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${fx.kenso}, id, 'principal', ${botId}, 'view' from nodes
     where workspace_id = ${fx.kenso} and path = 'clients'`);
  boss = { ...fx.asA, principalId: bossId, actsAs: bossId, email: 'boss@test', role: 'admin' };
  agent = {
    ...{ ...fx.asA, principalId: botId, actsAs: botId, kind: 'agent', email: null, role: null },
    ...{ scopes: ['read'], pathPrefix: 'clients/acme' },
  };
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 10 });
}, 120_000);
afterEach(() => {
  through.after();
  through.before();
});
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

type Item = { id: string; path: string }; // a memory's path is its folder
type By = 'meaning' | 'words';
type Case = {
  what: string;
  kind: 'file' | 'memory';
  /** What the search asks for, besides its words. */
  input?: Partial<SearchInput>;
  as?: 'an agent key';
  change: (item: Item) => Promise<unknown>;
};

const moved = (item: Item, to: string) =>
  moveNode(fx.ctx, boss, { path: item.path, to: `${to}/${item.path.split('/').at(-1)}` });

/** The filter alone hides these: the caller may still read each of them. */
const FILTERED: Case[] = [
  {
    what: 'a memory forgotten',
    kind: 'memory',
    change: ({ id }) => forget(fx.ctx, boss, { id, reason: 'no longer so' }),
  },
  {
    what: 'a memory archived',
    kind: 'memory',
    change: ({ id }) => archiveMemories(fx.ctx, boss, { ids: [id] }),
  },
  {
    what: "a file moved out of the key's folder", // to one the agent has a grant for
    kind: 'file',
    as: 'an agent key',
    change: (item) => moved(item, 'clients/globex'),
  },
  {
    what: 'a file moved out of the folder asked for',
    kind: 'file',
    input: { folder: 'clients/acme' },
    change: (item) => moved(item, 'clients/globex'),
  },
  {
    what: "a file's text before its new version",
    kind: 'file',
    change: ({ path }) => fx.file(path, 'Now about something else', { caller: boss }),
  },
  {
    what: 'a file whose sensitivity was raised', // past the one asked for
    kind: 'file',
    input: { sensitivity: ['internal'] },
    change: ({ path }) => updateNodeMeta(fx.ctx, boss, { path, sensitivity: 'confidential' }),
  },
  {
    what: "a memory moved out of the key's folder", // to one the agent has a grant for
    kind: 'memory',
    as: 'an agent key',
    change: ({ id }) => moveMemories(fx.ctx, boss, { ids: [id], to: 'clients/globex' }),
  },
];
/**
 * The policies hide these too, or the row is gone. Not always at once: a search keeps the folders it may
 * read as they were when it first asked (255-stier-latency.sql), so of a file that moved it is the filter
 * that says so in the same search.
 */
const HIDDEN: Case[] = [
  {
    what: 'a memory deleted',
    kind: 'memory',
    change: ({ id }) => fx.admin.execute(sql`delete from memories where id = ${id}`),
  },
  {
    what: 'a file deleted',
    kind: 'file',
    change: ({ path }) => deleteNode(fx.ctx, boss, { path }),
  },
  {
    what: 'a memory moved out of key and grant',
    kind: 'memory',
    as: 'an agent key',
    change: ({ id }) => moveMemories(fx.ctx, boss, { ids: [id], to: 'vault' }),
  },
  {
    what: 'a file moved out of key and grant',
    kind: 'file',
    as: 'an agent key',
    change: (item) => moved(item, 'vault'),
  },
];

/** Each test has an axis of its own, and a word: it finds its own two items and no other test's. */
let tests = 0;
/** A vector this near to basis(axis), and off it on `other`. */
const near = (axis: number, similarity: number, other: number) =>
  basis(other).map((v, i) => (i === axis ? similarity : v * Math.sqrt(1 - similarity ** 2)));

/**
 * Two items in clients/acme, both of `kind`: `kept`, which both halves find, and `lost`, which only `by`
 * does. Its words are in its text, or nothing but its meaning is near.
 */
const items = async (kind: Case['kind'], by: By, modelId = 'fake') => {
  tests += 1;
  const [n, word] = [tests, `quokka${tests}`];
  const secret = `feeding hours ${n}`; // what no answer may say once the item is lost
  const add = async (name: string, text: string, embedding?: number[]): Promise<Item> => {
    if (kind === 'file') {
      const path = `clients/acme/${name}-${n}.md`;
      await fx.file(path, text, { modelId, ...(embedding && { embedding }) });
      await updateNodeMeta(fx.ctx, boss, { path, sensitivity: 'internal' });
      const [node] = await fx.admin.execute<{ id: string }>(
        sql`select id from nodes where workspace_id = ${fx.kenso} and path = ${path}`,
      );
      return { id: node?.id as string, path };
    }
    const id = await fx.memory(text, 'clients/acme', 'accepted');
    await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`);
    if (embedding) {
      await fx.admin.execute(sql`
        insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
        select workspace_id, id, node_id, ${modelId}, ${`[${embedding.join(',')}]`}::halfvec(1024)
          from chunks where owner_id = ${id}`);
    }
    return { id, path: 'clients/acme' };
  };
  const kept = await add('kept', `The ${word} lives on an island`, near(n, 0.9, n + 300));
  const lost = await add(
    'lost',
    by === 'words' ? `The ${word} and its ${secret}` : `Its ${secret}`,
    by === 'words' ? undefined : near(n, 0.85, n + 600),
  );
  const embed = async () => ({ embedding: basis(n), modelId });
  return { word, secret, kept, lost, embed };
};

const isWords = (text: string) => text.includes('chunks_telling(') || text.includes('c.search @@');
const isRanking = (text: string) => text.includes('<=>');
const isBeside = (text: string) => text.includes("set_config('lock_timeout'");
const isReadAgain = (text: string) => text.includes('array_fill(null::uuid');
/** A moment that a test waits for. */
const moment = () => {
  let come = () => {};
  const at = new Promise<void>((resolve) => {
    come = resolve;
  });
  return { at, come };
};

/**
 * Asks, and commits `change` when `by` has answered in Postgres and the search does not know yet. Side by
 * side, the words are held back until the meaning is found and the change is in, or the meaning until the
 * words are. Answers what `asked` gave, and the order in which things ran.
 */
const overtaken = async <T>(
  by: By,
  beside: boolean,
  change: () => Promise<unknown>,
  asked: (vectorComes: Promise<void>) => Promise<T>,
) => {
  const order: string[] = [];
  const [changed, meant] = [moment(), moment()];
  const make = async () => {
    if (order.includes('change')) return;
    order.push('change');
    await change();
    changed.come();
  };
  through.before(async (text) => {
    if (beside && by === 'meaning' && isWords(text)) await changed.at;
  });
  through.after(async (text) => {
    if (isWords(text)) {
      order.push('words');
      if (by === 'words') await make();
      if (beside) await meant.at; // its answer waits, so that the meaning is asked for beside it
    } else if (isRanking(text)) {
      order.push('meaning');
      if (by === 'meaning') await make();
      meant.come();
    } else if (isReadAgain(text)) {
      order.push('read again');
    }
    return undefined;
  });
  through.reset();
  try {
    const got = await asked(by === 'words' ? changed.at : Promise.resolve());
    return { got, order, besides: through.sent().filter(isBeside).length };
  } finally {
    through.after();
    through.before();
  }
};

/** What the last search of `caller` wrote down that it showed. */
const written = async (caller: Caller, item: Item) => {
  const [event] = await fx.admin.execute<{ detail: { resultIds: string[]; count: number } }>(sql`
    select detail from audit_events
     where workspace_id = ${fx.kenso} and action = 'search' and actor_principal_id = ${caller.principalId}
     order by seq desc limit 1`);
  const [shown] = await fx.admin.execute<{ n: number }>(sql`
    select count(*)::int as n from usage_events where item_id = ${item.id} and event = 'shown'`);
  return { ids: event?.detail.resultIds, count: event?.detail.count, shown: shown?.n };
};
const newDay = (item: Item) =>
  fx.admin.execute(sql`delete from usage_events where item_id = ${item.id}`);

const WAYS = [
  { by: 'meaning', beside: true, how: 'found by its meaning alone, side by side' },
  { by: 'meaning', beside: false, how: 'found by its meaning alone, in turn' },
  { by: 'words', beside: true, how: 'found by its words alone, side by side' },
  { by: 'words', beside: false, how: 'found by its words alone, in turn' },
] as const;
const everyWay = (cases: Case[]) =>
  cases.flatMap((one) => WAYS.map((way) => ({ ...one, ...way, who: one.as ?? 'a person' })));

const notShown = async ({ kind, input, as, change, by, beside }: Case & (typeof WAYS)[number]) => {
  const { word, secret, kept, lost, embed } = await items(kind, by);
  const caller = as ? agent : fx.asA;
  const find = async (vectorComes?: Promise<void>) =>
    search(
      {
        ...{ ...fx.ctx, db, env: { ...fx.ctx.env, SEARCH_SIDE_BY_SIDE: beside } },
        embed: () => Promise.resolve(vectorComes).then(embed),
      },
      caller,
      { query: word, ...input },
    );
  // Nothing changed: both are shown, and the one at stake because of the one half.
  const before = await find();
  expect(before.data.map(({ id, match }) => [id, match])).toEqual([
    [kept.id, 'both'],
    [lost.id, by],
  ]);
  expect(JSON.stringify(before.data)).toContain(secret);
  expect(await written(caller, lost)).toEqual({ ids: [kept.id, lost.id], count: 2, shown: 1 });
  await newDay(lost);

  const { got, order, besides } = await overtaken(by, beside, () => change(lost), find);
  const first = by === 'words' ? ['words', 'change', 'meaning'] : ['meaning', 'change', 'words'];
  const inTurn = by === 'words' ? first : ['words', 'meaning', 'change'];
  expect(order.slice(0, 4)).toEqual([...(beside ? first : inTurn), 'read again']);
  expect(besides).toBe(beside ? 1 : 0);
  expect(got.vector).toBe(true);
  expect(got.data.map(({ title, snippet }) => ({ title, snippet }))).toEqual(
    before.data.slice(0, 1).map(({ title, snippet }) => ({ title, snippet })),
  );
  expect(got.data.map(({ id }) => id)).toEqual([kept.id]);
  expect(JSON.stringify(got)).not.toContain(secret);
  expect(JSON.stringify(got)).not.toContain(lost.id);
  expect(await written(caller, lost)).toEqual({ ids: [kept.id], count: 1, shown: 0 });
  // The next search finds the same: the change is what took it away.
  expect((await find()).data.map(({ id }) => id)).toEqual([kept.id]);
};

describe('what the filter hides since a half found it is not shown', () => {
  it.each(everyWay(FILTERED))('$what, for $who, $how', notShown, 60_000);
});

describe('what is gone, or what the policies hide, is not shown either', () => {
  it.each(everyWay(HIDDEN))('$what, for $who, $how', notShown, 60_000);
});

describe('the others that read again what a half found', () => {
  // Nothing is held back here, so the search alone decides whether the meaning is asked for beside the
  // words. A change between a recall's two transactions is in recall-beside.test.ts.
  it.each(FILTERED.filter(({ kind, as }) => kind === 'memory' && !as))(
    'a recall does not show $what',
    async ({ change }) => {
      const { kept, lost, embed } = await items('memory', 'meaning', MODEL);
      // A word neither holds: both are as close as their meaning is, and within recall's gap.
      const recall = async () =>
        (
          await search({ ...fx.ctx, db, embed }, fx.asA, { query: 'zebu', mode: 'recall' })
        ).data.map(({ id }) => id);
      expect((await recall()).sort()).toEqual([kept.id, lost.id].sort());
      await newDay(lost);
      const { got, order } = await overtaken('meaning', false, () => change(lost), recall);
      expect(order.indexOf('change')).toBeGreaterThan(-1);
      expect(order.indexOf('read again')).toBeGreaterThan(order.indexOf('change'));
      expect(got).toEqual([kept.id]);
      expect(await written(fx.asA, lost)).toEqual({ ids: [kept.id], count: 1, shown: 0 });
    },
    60_000,
  );

  // Who knows about a topic is counted from the items it is made of, which that search finds by itself.
  it.each(FILTERED.filter(({ input }) => !input))(
    'a question for who knows takes nobody for $what',
    async ({ kind, as, change }) => {
      const { word, kept, lost } = await items(kind, 'words');
      const caller = as ? agent : fx.asA;
      const topic = async () =>
        (await withPrincipal(db, caller, (tx) => topicItems(tx, caller, word, null))).map(
          ({ id }) => id,
        );
      expect((await topic()).sort()).toEqual([kept.id, lost.id].sort());
      const { got, order } = await overtaken('words', false, () => change(lost), topic);
      expect(order).toEqual(['words', 'change', 'read again']);
      expect(got).toEqual([kept.id]);
    },
    60_000,
  );
});
