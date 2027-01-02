// DEV-35179: a recall walks for its meaning while it looks for its words, the walk in a second transaction
// as the same caller (nearestBeside in search.ts, halves.test.ts for its guards). It shows what it shows
// one half after the other. The walk needs nothing the words half finds, but for a long one, which asks
// which memories recall may show: it has the words by then, or it gives up and the recall walks in turn.
// What a change between the walk and the read does is at the end here, and around the two halves in
// recall-lost-at-write.test.ts.
import { log } from '@onebrain/core';
import { type Caller, createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../../src/index.ts';
import { LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import type { SearchInput } from '../../src/types.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

/** A model recall has a bar for (RECALL_BARS): similarity 0.6, and 0.66 with the words. */
const MODEL = 'qwen3-embedding-8b@api.melious.ai/v1';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db']; // through the wire
let agent: Caller; // reads big/ alone, by a grant and by its key's prefix
let outsider: Caller; // a member an access rule shuts out
let shownId = ''; // the procedure to show
let rule = ''; // the access rule, which admits a@kenso alone

/** A unit vector at cosine similarity s to basis(0), turned k golden angles around it (vector-index.test.ts). */
const vector = (s: string, k: string) =>
  sql.raw(`(array[${s}, sqrt(1 - (${s}) ^ 2) * cos(${k} * 2.39996323),
    sqrt(1 - (${s}) ^ 2) * sin(${k} * 2.39996323)]::real[] || array_fill(0::real, array[1021]))::halfvec(1024)`);

/** `count` memories of a kind in the folder, at similarity `from` and up to `span` more, one chunk each. */
async function crowd(
  tag: string,
  count: number,
  kind: string | null,
  from: number,
  span: number,
  folder = 'big',
) {
  await fx.admin.execute(sql`
    insert into memories (workspace_id, folder_node_id, text_enc, status, valid_from, kind,
                          author_principal_id, dedupe_key, source_tier)
    select f.workspace_id, f.id, '\\x00'::bytea, 'accepted', now(), ${kind}, ${fx.a},
           ${tag} || '-' || i, 1
      from nodes f, generate_series(1, ${count}) i
     where f.workspace_id = ${fx.kenso} and f.path = ${folder}`);
  await fx.admin.execute(sql`
    insert into chunks (workspace_id, owner_kind, owner_id, node_id, ordinal, text_enc, search)
    select m.workspace_id, 'memory', m.id, m.folder_node_id, 0, '\\x00'::bytea, to_tsvector('english', 'x')
      from memories m where m.workspace_id = ${fx.kenso} and starts_with(m.dedupe_key, ${`${tag}-`})`);
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${vector(`${from} + ${span} * random()`, 'k')}
      from (select c.*, row_number() over () as k from chunks c join memories m on m.id = c.owner_id
             where starts_with(m.dedupe_key, ${`${tag}-`})) c`);
}

/** A procedure with a text of its own, as near to the prompt as said. */
async function procedure(text: string, similarity: number, folder = 'big'): Promise<string> {
  const id = await fx.memory(text, folder, 'accepted');
  await fx.admin.execute(
    sql`update memories set kind = 'procedure', source_tier = 1 where id = ${id}`,
  );
  await fx.admin.execute(sql`
    insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
    select workspace_id, id, node_id, ${MODEL}, ${vector(String(similarity), '1')}
      from chunks where owner_id = ${id}`);
  return id;
}

const folder = (path: string, access: 'open' | 'restricted' = 'open') =>
  fx.admin.execute(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id,
                       visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', ${path}, ${path}, '{}'::uuid[], ${fx.a}, 'workspace', ${access}, 'inherit')`);
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`;
/** Puts a memory and its chunk behind the rule. */
const behindRule = async (where: SQL) => {
  await fx.admin.execute(
    sql`update memories set access_keys = array[${rule}::uuid] where ${where}`,
  );
  await fx.admin.execute(sql`
    update chunks set access_keys = array[${rule}::uuid]
     where owner_id in (select id from memories where ${where})`);
};
/** An agent that reads these folders, and nothing else. */
const reads = async (name: string, paths: string[], pathPrefix: string | null): Promise<Caller> => {
  const [bot] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', ${name}, ${fx.kenso}, 'workspace') returning id`);
  const id = (bot as { id: string }).id;
  for (const path of paths) {
    await fx.admin.execute(sql`
      insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
      values (${fx.kenso}, ${node(path)}, 'principal', ${id}, 'view')`);
  }
  return {
    ...{ ...fx.asA, principalId: id, actsAs: id, kind: 'agent', email: null, role: null },
    ...{ scopes: ['read'], pathPrefix },
  };
};

beforeAll(async () => {
  fx = await setup();
  await folder('big');
  await fx.admin.execute(sql`drop index chunk_embeddings_embedding_hnsw_idx`);
  await crowd('fact', 2_100, null, 0.8, 0.05);
  await crowd('far', 10_100, 'procedure', -0.5, 0.3);
  shownId = await procedure('Restart the ferry pump by hand', 0.75);
  // Three nearer that recall never shows, so that the long walk has to ask which it may show.
  const not = [];
  for (const similarity of [0.9, 0.905, 0.91]) {
    not.push(await procedure(`Restart the ferry, not so any more ${similarity}`, similarity));
  }
  await fx.admin.execute(
    sql`update memories set verify_state = 'unsupported' where id = any(${`{${not.join(',')}}`}::uuid[])`,
  );
  // One behind a rule, nearer than the one to show, for the rule's person alone.
  const hidden = await procedure('Restart the ferry pump from the office', 0.86);
  const [row] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'b@test', 'b@test') returning id`);
  const b = row?.id as string;
  await fx.admin.execute(sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${fx.kenso}, ${b}, 'editor')`);
  outsider = { ...fx.asA, principalId: b, actsAs: b, displayName: 'b@test', email: 'b@test' };
  const [made] = await fx.admin.execute<{ id: string }>(sql`
    insert into access_rules (workspace_id, sentence_enc, created_by, state, principal_ids)
    values (${fx.kenso}, '\\x00', ${fx.a}, 'active', ${`{${fx.a}}`}::uuid[]) returning id`);
  rule = (made as { id: string }).id;
  await behindRule(sql`id = ${hidden}`);
  agent = await reads('bot', ['big'], 'big');
  through = await wire(fx.database.appUrl);
}, 180_000);

afterEach(() => {
  through.after();
  through.before();
});
afterAll(async () => {
  await db?.$client.end({ timeout: 1 });
  through?.close();
  await fx?.close();
});

const found = { embedding: basis(0), modelId: MODEL };
const recall = async (
  input: Partial<SearchInput>,
  { beside, caller = fx.asA, ctx }: { beside: boolean; caller?: Caller; ctx?: Partial<Ctx> },
) => {
  through.reset();
  const got = await search(
    {
      ...{ ...fx.ctx, db, embed: async () => found },
      ...{ env: { ...fx.ctx.env, SEARCH_SIDE_BY_SIDE: beside }, ...ctx },
    },
    caller,
    { query: 'how do I restart the ferry pump', mode: 'recall', ...input },
  );
  return { got, sent: through.sent() };
};
const isBeside = (text: string) => text.includes("set_config('lock_timeout'");
const isWords = (text: string) => text.includes('chunks_matching(') || text.includes('c.search @@');
const isWalk = (text: string) => text.includes('declare nearest_walk');
/** A moment that a test waits for. */
const moment = () => {
  let come = () => {};
  const at = new Promise<void>((resolve) => {
    come = resolve;
  });
  return { at, come };
};

const ASKED: [string, Partial<SearchInput>][] = [
  ['a long walk', {}],
  ['a prompt without rare words', { query: 'how do I' }],
  ['a kind', { query: 'what did we decide about the ferry' }],
  ['a time phrase', { query: 'how did we restart the ferry pump last week' }],
  ['no kind', { query: 'restart the ferry pump' }],
  ['a folder', { folder: 'big' }],
  ['a scope', { scope: ['big'] }],
  ['one shown', { limit: 1 }],
];

/** Every question for every caller, both ways. */
const same = async () => {
  let shown = 0;
  let besides = 0;
  for (const [what, input] of ASKED) {
    for (const [who, caller] of [
      ['a person', fx.asA],
      ['an agent key', agent],
      ['somebody a rule shuts out', outsider],
    ] as const) {
      if (caller === agent && input.scope) continue; // its prefix is its scope
      const inTurn = await recall(input, { beside: false, caller });
      const beside = await recall(input, { beside: true, caller });
      expect(inTurn.sent.filter(isBeside), `${what}, ${who}: in turn`).toHaveLength(0);
      expect(beside.sent.filter(isBeside).length, `${what}, ${who}: beside`).toBeLessThanOrEqual(1);
      besides += beside.sent.filter(isBeside).length;
      expect(beside.got, `${what}, ${who}`).toEqual(inTurn.got);
      expect(beside.got.vector).toBe(true);
      shown += beside.got.data.length;
    }
  }
  expect(shown, 'not vacuous').toBeGreaterThan(0);
  expect(besides, 'recalls that asked beside their words').toBeGreaterThan(ASKED.length);
};

describe.each([
  ['a table small enough to compare every vector', false],
  ['a big one, where a walk of the lists finds the nearest', true],
])('a recall beside its words, on %s', (_, big) => {
  beforeAll(async () => {
    const [row] = await fx.admin.execute<{ name: string }>(sql`select current_database() as name`);
    if (big) {
      await fx.admin.execute(
        sql.raw(`create index ${LISTS_INDEX} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) halfvec_ip_ops) with (lists = 20)`),
      );
      await fx.admin.execute(sql`analyze`);
      await fx.admin.execute(
        sql.raw(`alter database ${row?.name} set hnsw.max_scan_tuples = 1000`),
      );
    }
    await db?.$client.end({ timeout: 1 });
    db = createDb(through.url, { max: 10 });
    // All its connections open: a new one would be there only after the words.
    const all = await Promise.all(Array.from({ length: 10 }, () => db.$client.reserve()));
    for (const one of all) one.release();
  }, 120_000);

  it('shows what it shows with one half after the other', same, 120_000);
});

// From here on the table is the big one.
describe('the long walk beside the words', () => {
  /** The words are held until the second transaction is under way. */
  const holdWords = () => {
    const under = moment();
    return {
      under,
      hold: (more?: (text: string) => Promise<void> | undefined) =>
        through.before(async (text) => {
          if (isBeside(text)) under.come();
          if (isWords(text)) await under.at;
          await more?.(text);
        }),
    };
  };

  it('has the words when it asks which it may show: the second transaction walks, once', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      const expected = await recall({}, { beside: false });
      expect(expected.got.data).toHaveLength(1);
      const { hold } = holdWords();
      const words = moment();
      // The walk begins only once the recall has its words.
      hold((text) => (isWalk(text) ? words.at : undefined));
      const steps = Object.defineProperty({}, 'words', { set: words.come, get: () => undefined });
      through.reset();
      const got = await search({ ...fx.ctx, db, embed: async () => found }, fx.asA, {
        query: 'how do I restart the ferry pump',
        mode: 'recall',
        steps,
      });
      expect(got).toEqual(expected.got);
      expect(through.sent().filter(isBeside)).toHaveLength(1);
      expect(through.sent().filter(isWalk)).toHaveLength(1);
      expect(said).not.toHaveBeenCalled();
    } finally {
      said.mockRestore();
    }
  }, 60_000);

  it('has not got them yet: it gives up, and the recall walks with its own after them', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      const expected = await recall({}, { beside: false });
      const { hold } = holdWords();
      const gaveUp = moment();
      // The words come only after the second transaction has ended.
      hold((text) => (isWords(text) ? gaveUp.at : undefined));
      said.mockImplementation(() => gaveUp.come());
      const got = await recall({}, { beside: true });
      expect(got.got).toEqual(expected.got);
      expect(got.sent.filter(isWalk)).toHaveLength(2);
      expect(said.mock.calls).toEqual([
        [
          'A search asked for its meaning in turn',
          expect.objectContaining({
            cause: 'its long walk asked for the words before they were there',
          }),
        ],
      ]);
      expect(db.$client.stats).toMatchObject({ leased: 0, waiting: 0 });
    } finally {
      said.mockRestore();
    }
  }, 60_000);

  it.each([
    ['never comes', () => Promise.reject(new Error('down')), undefined],
    ['is later than recall waits', () => new Promise<typeof found>(() => {}), 50],
  ])(
    'a vector that %s: the recall answers on words, on one connection',
    async (_, embed, wait) => {
      const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
      try {
        const ctx = { embed, env: { ...fx.ctx.env, RECALL_EMBED_WAIT_MS: wait } };
        const got = await recall({}, { beside: true, ctx });
        expect(got.got.vector).toBe(false);
        expect(got.sent.filter(isBeside)).toHaveLength(0);
        expect(got.sent.filter((text) => text === 'begin')).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    },
    60_000,
  );
});

// The second transaction hands over ids and distances alone. So whatever changes between its walk and
// the first transaction's read, that read hides: under the caller's rights and the whole filter.
describe('a change committed right after the walk is not shown', () => {
  let keyed: Caller; // reads big/ and aside/, its key held to big/
  beforeAll(async () => {
    await folder('aside');
    await folder('shut', 'restricted');
    keyed = await reads('keyed', ['big', 'aside'], 'big');
  }, 60_000);

  const set = (what: SQL) => () =>
    fx.admin.execute(sql`update memories set ${what} where id = ${shownId}`);
  /** As a move leaves it: the chunk and its vector follow the memory. */
  const move = async (to: SQL, owner: string | null = null) => {
    await set(sql`folder_node_id = ${to}, owner_principal_id = ${owner}`)();
    await fx.admin.execute(sql`
      update chunks c set node_id = m.folder_node_id, owner_principal_id = m.owner_principal_id
        from memories m where m.id = ${shownId} and c.owner_id = m.id`);
    await fx.admin.execute(sql`
      update chunk_embeddings e set node_id = c.node_id, owner_principal_id = c.owner_principal_id
        from chunks c where c.owner_id = ${shownId} and e.chunk_id = c.id`);
  };
  const access = (to: 'open' | 'restricted') =>
    fx.admin.execute(sql`update nodes set access = ${to} where id = ${node('big')}`);
  afterEach(async () => {
    await move(node('big'));
    await set(sql`status = 'accepted', valid_from = now(), valid_to = null, kind = 'procedure',
                  access_keys = '{}'`)();
    await access('open');
  });

  const person = () => outsider;
  it.each<[string, () => Promise<unknown>, Partial<SearchInput>?, (() => Caller)?]>([
    ['forgotten', set(sql`status = 'retired'`)],
    ['archived', set(sql`status = 'archived'`)],
    ['ended', set(sql`valid_to = now() - interval '1 second'`)],
    ['made another kind than asked for', set(sql`kind = 'decision'`)],
    [
      'made older than the time asked for',
      set(sql`valid_from = now() - interval '40 days'`),
      { query: 'how do I restart the ferry pump today' },
    ],
    ['moved out of the folder asked for', () => move(node('aside')), { folder: 'big' }],
    ["moved out of the key's path prefix", () => move(node('aside')), {}, () => keyed],
    ['moved out of the scope', () => move(node('aside')), { scope: ['big'] }],
    ['put behind an access rule', () => behindRule(sql`id = ${shownId}`)],
    ['made private to another person', () => move(sql`null`, fx.a)],
    ['moved to a folder closed to the caller', () => move(node('shut'))],
    ['in a folder now restricted', () => access('restricted')],
  ])(
    '%s',
    async (_, change, input = {}, who = person) => {
      const before = await recall(input, { beside: false, caller: who() });
      expect(before.got.data.map(({ id }) => id)).toContain(shownId);
      const words = moment();
      let changed = false;
      // The walk begins once the recall has its words, so that the second transaction is the one to walk.
      through.before((text) => (isWalk(text) ? words.at : undefined));
      through.after(async (text) => {
        if (text === 'close nearest_walk' && !changed) {
          changed = true;
          await change();
        }
        return undefined;
      });
      const steps = Object.defineProperty({}, 'words', { set: words.come, get: () => undefined });
      const got = await recall({ ...input, steps }, { beside: true, caller: who() });
      expect(changed).toBe(true);
      expect(got.sent.filter(isBeside)).toHaveLength(1);
      expect(got.sent.filter(isWalk)).toHaveLength(1);
      expect(got.got.data.map(({ id }) => id)).not.toContain(shownId);
    },
    60_000,
  );
});

// The walk asks which memories recall may show once the caller has LOOKED_FAR (2,000) near chunks, and in
// the second transaction that ask is where it gives up without the words. At just 2,000 the cursor has or
// has not ended by then, as chunks the caller may not read lie beyond or do not: the ask must not follow.
describe('a caller who reads just 2,000 chunks near the prompt', () => {
  let exactly: Caller;
  beforeAll(async () => {
    await folder('exact', 'restricted');
    // With the one to show and three it never shows: 2,000.
    await crowd('exact', 1_996, null, 0.8, 0.05, 'exact');
    // Far from the prompt, so that they read too many to compare every vector (RANKED): a walk finds it.
    await crowd('exact-far', 6_000, 'procedure', -0.5, 0.3, 'exact');
    await procedure('Restart the ferry pump by hand, the second one', 0.75, 'exact');
    const not = [];
    for (const similarity of [0.9, 0.905, 0.91]) {
      not.push(await procedure(`Restart it not so ${similarity}`, similarity, 'exact'));
    }
    await fx.admin.execute(
      sql`update memories set verify_state = 'unsupported' where id = any(${`{${not.join(',')}}`}::uuid[])`,
    );
    exactly = await reads('exactly', ['exact'], null);
  }, 60_000);

  /** A recall whose words come only once the second transaction is over: did that one give up? */
  const asked = async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const over = moment();
    let second = false;
    through.before((text) => {
      second ||= isBeside(text);
      if (second && (text === 'commit' || text === 'rollback')) over.come();
      return isWords(text) ? over.at : undefined;
    });
    try {
      const { got, sent } = await recall({}, { beside: true, caller: exactly });
      expect(sent.filter(isBeside)).toHaveLength(1);
      return { shown: got.data.map(({ id }) => id), givesUp: said.mock.calls.length > 0 };
    } finally {
      through.before();
      said.mockRestore();
    }
  };

  /** Near chunks in the folder: all of them, which the walk's cursor meets, and those the caller reads. */
  const near = async () => {
    const [row] = await fx.admin.execute<{ met: number; read: number }>(sql`
      select count(*)::int as met, count(*) filter (where coalesce(cardinality(c.access_keys), 0) = 0)::int as read
        from chunk_embeddings e join chunks c on c.id = e.chunk_id
       where e.node_id = ${node('exact')}
         and e.embedding <=> ${`[${basis(0).join(',')}]`}::halfvec(1024) <= 0.4`);
    return row;
  };

  it('gives up whether or not a rule hides memories farther than all it reads', async () => {
    expect(await near()).toEqual({ met: 2_000, read: 2_000 });
    const none = await asked();
    // Past what the walk's four fetches take (2,720): its cursor has not ended when it has read all 2,000.
    await crowd('beyond', 800, 'procedure', 0.62, 0.1, 'exact');
    await behindRule(sql`starts_with(dedupe_key, 'beyond-')`);
    expect(await near()).toEqual({ met: 2_800, read: 2_000 });
    const beyond = await asked();
    expect(none).toEqual({ shown: expect.any(Array), givesUp: true });
    expect(none.shown.length).toBeGreaterThan(0);
    expect(beyond).toEqual(none);
  }, 120_000);
});
