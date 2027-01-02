// DEV-38814: a search looks for its words and for its meaning at the same time, the meaning in a second
// transaction (nearestBeside in search.ts). It finds what it found one after the other, and never more.
// It is the one place of the server that holds a connection of the pool and waits for another, so half of
// this file holds the two guards that keep such a pool moving, and what ends each half when the other
// cannot.
// Who may see what is in recall-lost-at-write.test.ts, with the ways to lose a memory.
import { log } from '@onebrain/core';
import { type Caller, createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import type { Ctx } from '../../src/index.ts';
import { FILE_LISTS_INDEX, LISTS_INDEX, MEMORY_LISTS_INDEX } from '../../src/search/query.ts';
import { search } from '../../src/search/search.ts';
import type { SearchInput } from '../../src/types.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db']; // a pool of 10, as the API's
let agent: Caller; // reads clients/ alone, by a grant and by its key's prefix
const pools: Ctx['db'][] = [];
const pool = (max: number, url = through.url) => {
  const made = createDb(url, { max });
  pools.push(made);
  return made;
};

/** Opens all its connections: on this little data the words are back before a new one is there. */
const warm = async (of: Ctx['db']) => {
  const { max } = of.$client.options;
  const all = await Promise.all(Array.from({ length: max }, () => of.$client.reserve()));
  for (const one of all) one.release();
};

const unhandled: unknown[] = [];
const noted = (error: unknown) => unhandled.push(error);

/** A vector this near to basis(0), on an axis of its own. */
const near = (similarity: number, axis: number) =>
  basis(axis).map((v, i) => (i === 0 ? similarity : v * Math.sqrt(1 - similarity ** 2)));

beforeAll(async () => {
  process.on('unhandledRejection', noted);
  fx = await setup();
  const folders = ['clients/acme', 'clients/globex', 'notes'];
  for (let i = 0; i < 30; i += 1) {
    const folder = folders[i % 3] as string;
    const words = i % 2 ? `Acme renewal number ${i}` : `Ferry timetable ${i}`;
    await fx.file(`${folder}/file-${i}.md`, words, { embedding: near(0.35 + i / 60, i + 1) });
  }
  for (let i = 0; i < 30; i += 1) {
    const words = i % 2 ? `The renewal of client ${i} is in March` : `Lunch number ${i} at noon`;
    const id = await fx.memory(words, folders[i % 3] as string, 'accepted');
    await fx.admin.execute(sql`
      update memories set source_tier = 1, kind = ${i % 5 ? 'fact' : 'decision'},
                          created_at = now() - make_interval(days => ${i}) where id = ${id}`);
    await fx.admin.execute(sql`
      insert into chunk_embeddings (workspace_id, chunk_id, node_id, model_id, embedding)
      select workspace_id, id, node_id, 'fake', ${`[${near(0.36 + i / 60, i + 40).join(',')}]`}::halfvec(1024)
        from chunks where owner_id = ${id}`);
  }
  const [bot] = await fx.admin.execute<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind)
    values ('agent', 'bot', ${fx.kenso}, 'workspace') returning id`);
  const id = (bot as { id: string }).id;
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    select ${fx.kenso}, id, 'principal', ${id}, 'view' from nodes
     where workspace_id = ${fx.kenso} and path = 'clients'`);
  agent = {
    ...{ ...fx.asA, principalId: id, actsAs: id, kind: 'agent', email: null, role: null },
    ...{ scopes: ['read'], pathPrefix: 'clients' },
  };
  through = await wire(fx.database.appUrl);
  db = pool(10);
  await find({}); // a first connection, and the driver reads the types of the database, once
  await warm(db);
}, 120_000);
afterEach(() => {
  through.after();
  through.before();
});
afterAll(async () => {
  await Promise.all(pools.map((one) => one.$client.end({ timeout: 1 })));
  through?.close();
  await fx?.close();
  process.off('unhandledRejection', noted);
});

const vector = { embedding: basis(0), modelId: 'fake' };
type More = {
  ctx?: Partial<Ctx>;
  caller?: Caller;
  /** One half after the other, by the setting. */
  inTurn?: true;
};
const find = (input: Partial<SearchInput>, { ctx, caller, inTurn }: More = {}) =>
  search(
    {
      ...{ ...fx.ctx, db, embed: async () => vector },
      ...{ env: { ...fx.ctx.env, SEARCH_SIDE_BY_SIDE: !inTurn }, ...ctx },
    },
    caller ?? fx.asA,
    { query: 'acme renewal', ...input },
  );

const isWords = (text: string) => text.includes('chunks_telling(') || text.includes('c.search @@');
/** The statement that readies the second transaction, which nothing else sends. */
const isBeside = (text: string) => text.includes("set_config('lock_timeout'");
/** One that reads vectors: the count, or the ranking. */
const isMeaning = (text: string) => text.includes('chunk_embeddings') && !isWords(text);
/** How many second transactions were begun since the last reset. */
const besides = () => through.sent().filter(isBeside).length;
/** A moment that a test waits for. */
const moment = () => {
  let come = () => {};
  const at = new Promise<void>((resolve) => {
    come = resolve;
  });
  return { at, come };
};
/** When the second transaction was asked for: the words' answer waits for it where a test needs both. */
const askedBeside = () => {
  const { at, come } = moment();
  through.before((text) => {
    if (isBeside(text)) come();
    return undefined;
  });
  return at;
};
/** Every connection of the pool is given back, and nothing failed that nobody waited for. */
const settled = async (of = db) => {
  await vi.waitFor(() => expect(of.$client.stats).toMatchObject({ leased: 0, waiting: 0 }), 10_000);
  await new Promise((resolve) => setImmediate(resolve));
  expect(unhandled).toEqual([]);
};
const failure = (asked: Promise<unknown>) =>
  asked.then(
    () => 'nothing',
    (error: Error) => pgErrorCode(error) ?? error.name,
  );
const events = async () =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(*)::int as n from audit_events where action = 'search'`)
  )[0]?.n as number;

describe('side by side a search finds what it finds in turn', () => {
  const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
  const asked: [string, Partial<SearchInput>][] = [
    ['everything', {}],
    ['a long list', { limit: 50 }],
    ['files', { kinds: ['file'] }],
    ['memories', { kinds: ['memory'], limit: 50 }],
    ['a folder', { folder: 'clients/acme' }],
    ['a scope', { scope: ['clients/globex', 'notes'] }],
    ['a time phrase', { query: 'renewal last week', limit: 50 }],
    ['a day', { query: `renewal since ${day(12)}`, limit: 50 }],
    ['a memory kind', { query: 'what did we decide about the renewal', limit: 50 }],
    ['a sensitivity no file has', { sensitivity: ['confidential'] }],
    ['a floor', { minConfidence: 0.7 }],
    ['who knows', { query: 'who knows about the acme renewal' }],
    ['words nothing holds', { query: 'zebra crossing' }],
  ];
  /** Both ways for each question and caller: the same answer in every field, and by both ways taken. */
  const same = async (of: Ctx['db']) => {
    for (const [what, input] of asked) {
      for (const [who, caller] of [
        ['a person', fx.asA],
        ['an agent key', agent],
      ] as const) {
        if (caller === agent && input.scope) continue; // its prefix is its scope
        const by = { caller, ctx: { db: of } };
        through.reset();
        const inTurn = await find(input, { ...by, inTurn: true });
        expect(besides(), `${what}, ${who}: in turn`).toBe(0);
        const beside = await find(input, by);
        expect(besides(), `${what}, ${who}: side by side`).toBe(1);
        expect(beside, `${what}, ${who}`).toEqual(inTurn);
        expect(beside.vector).toBe(true);
        if (['everything', 'a folder', 'a scope', 'memories'].includes(what)) {
          expect(beside.data.length, `${what}, ${who}`).toBeGreaterThan(0);
        }
      }
    }
    await settled(of);
  };

  it('on a small table, where every vector is compared', () => same(db), 120_000);

  const everything = [[LISTS_INDEX, 'halfvec_ip_ops', 'true']] as const;
  const parts = [
    [MEMORY_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is not true'],
    [FILE_LISTS_INDEX, 'halfvec_cosine_ops', 'file_chunk is true'],
  ] as const;
  it.each([
    ['the lists', everything, false],
    ['the lists of memories and those of files', [...everything, ...parts], true],
  ])(
    'on a big one, where a walk of %s finds the nearest',
    async (_, indexes, apart) => {
      for (const [name, operators, held] of indexes) {
        await fx.admin.execute(
          sql.raw(`create index ${name} on chunk_embeddings
          using ivfflat ((l2_normalize(embedding)::halfvec(1024)) ${operators}) with (lists = 3) where ${held}`),
        );
      }
      await fx.admin.execute(sql`analyze`);
      const [row] = await fx.admin.execute<{ name: string }>(
        sql`select current_database() as name`,
      );
      const scan = (to: string) =>
        fx.admin.execute(sql.raw(`alter database ${row?.name} ${to}`)).then(() => {});
      // As on a table of over twice what a walk of the graph visits. For the connections made from now on.
      await scan('set hnsw.max_scan_tuples = 20');
      try {
        const of = pool(10);
        await warm(of);
        await same(of);
        // The second transaction reads as many lists as the first would: more of a part's own.
        through.reset();
        await find({}, { ctx: { db: of } });
        expect(through.sent().filter(isBeside)).toEqual([
          expect.stringContaining(`select ${apart} as apart`),
        ]);
      } finally {
        await scan('reset hnsw.max_scan_tuples');
        for (const [name] of indexes) await fx.admin.execute(sql.raw(`drop index ${name}`));
      }
    },
    120_000,
  );
});

describe('a pool that never stands still', () => {
  /** Whether all of these ended within 20 s: Postgres ends a transaction that hangs after 60. */
  const inTime = async (asked: Promise<unknown>[]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(resolve, 20_000, 'the pool hangs');
    });
    for (const one of asked) one.catch(() => {});
    return Promise.race([Promise.all(asked), late]).finally(() => clearTimeout(timer));
  };

  // With neither the rule nor an end to the wait for a second connection, all 16 pass, 10 of them hold a
  // connection each, and all 10 wait for an eleventh. Either guard alone keeps the pool moving: the rule
  // is held to the number below, and the end of the wait in "when a half fails".
  it.each(['cold', 'warm'])(
    '16 searches at once on a %s pool of 10 all answer',
    async (state) => {
      // Not through the wire, which would have them all in this process's one thread.
      const of = pool(10, fx.database.appUrl);
      if (state === 'warm') await warm(of);
      for (let round = 0; round < 3; round += 1) {
        const asked = Array.from({ length: 16 }, () => find({}, { ctx: { db: of } }));
        const got = await inTime(asked);
        expect(got, `round ${round}`).toHaveLength(16);
        const [first, ...rest] = (got as { data: { id: string }[] }[]).map(({ data }) =>
          data.map(({ id }) => id),
        );
        expect(first).toHaveLength(10);
        for (const one of rest) expect(one).toEqual(first);
      }
      await settled(of);
    },
    90_000,
  );

  // The rule to the number, its own connection counted: at most 4 in use, and at most half of the pool.
  // One more allowed, or its own left out, and a line here fails.
  it.each([
    [10, 0, true],
    [10, 3, true],
    [10, 4, false],
    [10, 9, false],
    [6, 2, true],
    [6, 3, false],
    [3, 0, true],
    [3, 1, false],
    [2, 0, true],
    [2, 1, false],
    [1, 0, false],
  ])(
    'on a pool of %i with %i others in use it takes a second one: %s',
    async (max, others, takes) => {
      const of = pool(max);
      const held = await Promise.all(Array.from({ length: others }, () => of.$client.reserve()));
      try {
        through.reset();
        const beside = askedBeside();
        through.after(async (text) => {
          if (takes && isWords(text)) await beside; // time for a second connection to open
          return undefined;
        });
        expect(await inTime([find({}, { ctx: { db: of } })])).toHaveLength(1);
        expect(besides()).toBe(takes ? 1 : 0);
        expect(of.$client.stats.leased).toBe(others);
      } finally {
        for (const one of held) one.release();
      }
      await settled(of);
    },
    60_000,
  );

  it('a search by words and one switched off never take a second one, a recall does', async () => {
    const begun = async (asked: Promise<unknown>) => {
      await asked;
      const sent = through.sent().filter((text) => text === 'begin').length;
      through.reset();
      return sent;
    };
    through.reset();
    expect(await begun(find({ mode: 'recall' }))).toBe(2); // recall-beside.test.ts
    expect(await begun(find({ mode: 'recall' }, { inTurn: true }))).toBe(1);
    expect(await begun(find({ mode: 'words' }))).toBe(1);
    expect(await begun(find({}, { inTurn: true }))).toBe(1);
    expect(await begun(find({}))).toBe(2);
  });

  // Drizzle sends a statement once it is awaited, not when it is made. The settings behind the meaning
  // would leave it without its limit on a lock, and without the readable set that a search keeps.
  it('the second transaction is the same caller, sets itself up, and then asks for the meaning', async () => {
    // The words' answer waits until the meaning was asked for, so all between is the second transaction's.
    const { at, come } = moment();
    let ours = 0;
    through.before(async (text) => {
      if (isWords(text)) await at;
    });
    through.after(async (text) => {
      if (isMeaning(text)) come();
      if (text.includes("set_config('app.workspace_id'")) ours += 1;
      return undefined;
    });
    through.reset();
    await find({});
    const sent = through.sent();
    const second = sent.slice(sent.lastIndexOf('begin'), sent.findLastIndex(isMeaning) + 1);
    expect(ours).toBe(2);
    expect(second[1]).toContain("set_config('app.principal_id'");
    expect(second[2]).toContain("set_config('app.readable_per_request', 'on', true)");
    expect(second[2]).toSatisfy(isBeside);
    expect(second.slice(3).length).toBeGreaterThan(0);
    expect(second.slice(3)).toSatisfy((all: string[]) => all.every(isMeaning));
    await settled();
  });

  // The words are there already: beside nothing, a second connection would be one more for no time won.
  it('a search whose vector comes after its words asks on its own connection', async () => {
    const steps: Record<string, number> = {}; // it notes its words once it has them
    const embed = async () => {
      await vi.waitFor(() => expect(steps).toHaveProperty('words'), 10_000);
      return vector;
    };
    through.reset();
    const got = await find({ steps }, { ctx: { embed } });
    expect(got.vector).toBe(true);
    expect(besides()).toBe(0);
    expect(got).toEqual(await find({}, { inTurn: true }));
    await settled();
  });
});

describe('beside a migration', () => {
  // The search has read chunks, so the migration waits for it. The second transaction asks for chunks
  // too, and waits behind the migration, while the search waits for that one here: Postgres sees no
  // ring, and without a limit of its own the second would wait until its statement's 60 s are over.
  it('the search answers, and the migration gets its lock', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const expected = await find({}, { inTurn: true });
    const vectorCame = moment();
    const beside = askedBeside();
    let migration: Promise<string> | undefined;
    through.after(async (text) => {
      if (!isWords(text) || migration) return undefined;
      migration = failure(
        fx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local lock_timeout = '10s'`);
          await tx.execute(sql`lock table chunks in access exclusive mode`);
        }),
      );
      await vi.waitFor(async () => {
        const waiting = await fx.admin.execute(sql`
          select 1 from pg_locks where relation = 'chunks'::regclass and not granted`);
        expect(waiting).toHaveLength(1);
      }, 10_000);
      vectorCame.come();
      await beside; // the words' answer waits, so the meaning is asked beside them
      return undefined;
    });
    try {
      through.reset();
      const got = await find({}, { ctx: { embed: () => vectorCame.at.then(() => vector) } });
      expect(got).toEqual(expected);
      expect(besides()).toBe(1);
      expect(await migration, 'the migration').toBe('nothing');
      // The first transaction asked once more: what the second was refused is not left out.
      expect(said.mock.calls).toEqual([
        ['A search asked for its meaning in turn', expect.objectContaining({ cause: '55P03' })],
      ]);
    } finally {
      said.mockRestore();
    }
    await settled();
  }, 60_000);
});

describe('when a half fails', () => {
  it('the second fails for any other reason: so does the search, as in turn, and it is not asked again', async () => {
    const before = await events();
    // A vector of 3 numbers: Postgres refuses the statement, whichever transaction asks.
    const short = { ctx: { embed: async () => ({ ...vector, embedding: [1, 2, 3] }) } };
    through.reset();
    const inTurn = await failure(find({}, { ...short, inTurn: true }));
    const asked = through.sent().filter(isMeaning).length;
    expect(besides()).toBe(0);
    through.reset();
    expect(await failure(find({}, short))).toBe(inTurn);
    expect(inTurn).toMatch(/^[0-9A-Z]{5}$/);
    expect(inTurn).not.toBe('55P03');
    expect(besides()).toBe(1);
    expect(through.sent().filter(isMeaning)).toHaveLength(asked);
    expect(await events()).toBe(before);
    await settled();
  });

  // Refused, the driver says so at once. With Postgres full it tries again for 30 s before it does, so
  // the words' answer is what ends the wait there: this test is over before those 30 s.
  it.each([
    ['Postgres is full', 'no connection before its words were there'],
    ['Postgres takes no new one', 'ECONNREFUSED'],
  ])(
    'no second connection, as %s: the search asks for its meaning on the one it has',
    async (what, cause) => {
      const said = vi.spyOn(log, 'info').mockImplementation(() => {});
      const own = await wire(fx.database.appUrl);
      const one = pool(10, own.url);
      const limit = (most: number) =>
        fx.admin.execute(
          sql`alter database ${sql.identifier(new URL(own.url).pathname.slice(1))}
              connection limit ${sql.raw(String(most))}`,
        );
      try {
        const expected = await find({}, { ctx: { db: one }, inTurn: true });
        expect(one.$client.stats.connections).toBe(1);
        if (what === 'Postgres is full') await limit(0);
        else own.close();
        let waited = false;
        own.after(async (text) => {
          if (!isWords(text)) return undefined;
          // The words' answer waits until the second connection was asked for, or refused.
          await vi.waitFor(() => {
            if (cause === 'ECONNREFUSED') expect(said).toHaveBeenCalled();
            else expect(one.$client.stats).toMatchObject({ leased: 1, waiting: 1 });
          }, 10_000);
          waited = true;
          return undefined;
        });
        own.reset();
        expect(await find({}, { ctx: { db: one } })).toEqual(expected);
        expect(waited).toBe(true);
        expect(own.sent().filter(isBeside)).toEqual([]);
        expect(said.mock.calls).toEqual([
          ['A search asked for its meaning in turn', expect.objectContaining({ cause })],
        ]);
        await settled(one); // its place in the line is given up too
      } finally {
        await limit(-1);
        said.mockRestore();
        own.close();
      }
    },
    20_000,
  );

  it('the second connection comes in the moment the words are there: it goes straight back', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const expected = await find({}, { inTurn: true });
    const first = await db.$client.reserve();
    const second = await db.$client.reserve();
    const { at, come } = moment();
    const reserve = vi
      .spyOn(db.$client, 'reserve')
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => at.then(() => second));
    try {
      through.reset();
      // The search notes its words as soon as it has them.
      const steps = Object.defineProperty({}, 'words', { set: come, get: () => undefined });
      expect(await find({ steps })).toEqual(expected);
      expect(reserve).toHaveBeenCalledTimes(2);
      expect(besides()).toBe(0);
      expect(said.mock.calls.map(([, more]) => more?.cause)).toEqual([
        'no connection before its words were there',
      ]);
    } finally {
      reserve.mockRestore();
      said.mockRestore();
    }
    await settled();
  });

  it('its caller leaves before the second connection comes: nothing says it asked in turn', async () => {
    const said = vi.spyOn(log, 'info').mockImplementation(() => {});
    const caller = new AbortController();
    const first = await db.$client.reserve();
    const { at, come } = moment();
    const full = Object.assign(new Error('full'), { code: '53300' });
    const reserve = vi
      .spyOn(db.$client, 'reserve')
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => at.then(() => Promise.reject(full)));
    try {
      through.after((text) => {
        if (isWords(text)) caller.abort();
        return undefined;
      });
      through.reset();
      expect(await failure(find({ signal: caller.signal }))).toBe('AbortError');
      expect(reserve).toHaveBeenCalledTimes(2);
      come();
      await settled();
      expect(besides()).toBe(0);
      expect(said).not.toHaveBeenCalled();
    } finally {
      reserve.mockRestore();
      said.mockRestore();
    }
  });

  it.each([
    ['the words', isWords],
    ['the meaning', isMeaning],
  ])(
    'the connection of %s is cut: the search fails, and no connection is left in use',
    async (_, which) => {
      const before = await events();
      through.reset();
      const beside = askedBeside();
      let cut = false;
      through.after(async (text) => {
        if (isWords(text)) await beside;
        if (cut || !which(text)) return undefined;
        cut = true;
        return 'lost';
      });
      expect(await failure(find({}))).toBe('CONNECTION_CLOSED');
      expect([cut, besides()]).toEqual([true, 1]);
      expect(await events()).toBe(before);
      await settled();
      expect((await find({})).data).toHaveLength(10);
    },
  );

  it('the words fail while the meaning is looked for: the search says so at once, and drops the meaning', async () => {
    const { at, come } = moment();
    const meant = moment();
    through.reset();
    through.before(async (text) => {
      if (isWords(text)) await meant.at;
    });
    through.after(async (text) => {
      if (!isMeaning(text)) return undefined;
      meant.come();
      await at; // the meaning's answer comes only after the search has failed
      return undefined;
    });
    // A byte that no text in Postgres may hold.
    expect(await failure(find({ query: 'acme \u0000' }))).toBe('22021');
    expect(besides()).toBe(1);
    come();
    await settled();
  });

  it('the words fail before the vector comes: the meaning is never asked for', async () => {
    const { at, come } = moment();
    const embed = () => at.then(() => vector);
    through.reset();
    expect(await failure(find({ query: 'acme \u0000' }, { ctx: { embed } }))).toBe('22021');
    come();
    await new Promise((resolve) => setImmediate(resolve)); // a second transaction would have its connection now
    expect(db.$client.stats.leased).toBe(0);
    await settled();
    expect(besides()).toBe(0);
  });

  it('the embedder fails: the search answers on words, with one connection', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const embed = async () => {
        throw new Error('down');
      };
      through.reset();
      const got = await find({}, { ctx: { embed } });
      expect([got.vector, got.data.length, besides()]).toEqual([false, 10, 0]);
    } finally {
      warn.mockRestore();
    }
    await settled();
  });

  it.each([
    ['its words are looked for', isWords],
    ['its meaning is looked for', isMeaning],
    ['its second transaction begins', isBeside],
  ])(
    'its caller leaves while %s: nothing is kept, and both connections come back',
    async (_, which) => {
      const before = await events();
      const caller = new AbortController();
      const beside = askedBeside();
      through.reset();
      through.after(async (text) => {
        if (isWords(text)) await beside;
        if (which(text)) caller.abort();
        return undefined;
      });
      expect(await failure(find({ signal: caller.signal }))).toBe('AbortError');
      expect(besides()).toBe(1);
      await settled();
      expect(await events()).toBe(before);
    },
  );
});
