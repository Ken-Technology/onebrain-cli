// DEV-32571, from the second security review of usage/lost.ts: the four requests that run again (search, a
// memory read by id, a file read, the brief), and the paths that do not (a verdict sent with a search, a
// skill read with a verdict, restore, forget). Each asks: what does a caller get who lost the item between
// the read and the row that says they read it, is it the answer of an item that never existed, and what is
// written.
import { randomUUID } from 'node:crypto';
import { createDb } from '@onebrain/db';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBrief } from '../../src/brief/brief.ts';
import { DomainError, fromDatabaseError } from '../../src/errors.ts';
import { getFile } from '../../src/files/get.ts';
import { putFile } from '../../src/files/put.ts';
import type { Ctx } from '../../src/index.ts';
import { forget } from '../../src/memories/forget.ts';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import { search } from '../../src/search/search.ts';
import { getSkill } from '../../src/skills/get.ts';
import { wire } from '../wire.ts';
import { type Fixture, setup } from './fixture.ts';

const REFUSED = 'new row violates row-level security policy for table "usage_events"';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];
let ctx: Ctx;
let shown = ''; // a memory in clients/acme
let twin = ''; // another one there
let someone = '';
let rule = '';
const row = async <T>(query: SQL) => (await fx.admin.execute(query))[0] as T;
const run = (...statements: SQL[]) =>
  fx.admin.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(statement);
  });
const node = (path: string) =>
  sql`(select id from nodes where workspace_id = ${fx.kenso} and path = ${path})`;

beforeAll(async () => {
  fx = await setup();
  await fx.file('clients/acme/x.md', 'The ferry renewal dates');
  await fx.file('clients/acme/y.md', 'The ferry renewal prices');
  shown = await fx.memory('The ferry renewal is in March', 'clients/acme', 'accepted');
  twin = await fx.memory('The ferry renewal costs more in June', 'clients/acme', 'accepted');
  await run(sql`update memories set source_tier = 1 where id in (${shown}, ${twin})`);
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
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  ctx = { ...fx.ctx, db };
  await getMemory(ctx, fx.asA, { id: shown }); // opens the one connection
}, 240_000);
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

// Every line the server prints, as it prints it: read by the tests of the log line, and kept out of the
// run's output.
let printed: string[] = [];
beforeEach(() => {
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
});

const covers = (id = shown) => [
  sql`update memories set access_keys = array[${rule}::uuid] where id = ${id}`,
];
const open = (id = shown) => run(sql`update memories set access_keys = '{}' where id = ${id}`);
const closes = (path = 'clients/acme') => [
  sql`update nodes set access = 'restricted' where id = ${node(path)}`,
];
const opens = (path = 'clients/acme') =>
  run(sql`update nodes set access = 'open' where id = ${node(path)}`);

/** An error as a caller gets it: the code, the words and the rest of the body. */
const told = (error: unknown) => {
  if (error instanceof DomainError) {
    return { code: error.code, message: error.message, extra: error.extra };
  }
  const refused = fromDatabaseError(error);
  const cause = (error as { cause?: { message?: string } }).cause;
  return {
    code: refused ? `${refused.code} (${refused.message})` : 'internal_error',
    message: cause?.message ?? (error as Error).message,
    extra: {},
  };
};
const answer = <T>(asked: Promise<T>) =>
  asked.then(
    (value) => ({ value, error: undefined as ReturnType<typeof told> | undefined }),
    (error: unknown) => ({ value: undefined, error: told(error) }),
  );
const rowsOf = async (item: string) =>
  row<{ usage: number; audit: number }>(sql`
    select (select count(*) from usage_events where item_id = ${item})::int as usage,
           (select count(*) from audit_events where resource_id = ${item})::int as audit`);
const eventsOf = async (item: string) =>
  (
    await fx.admin.execute<{ event: string }>(
      sql`select event from usage_events where item_id = ${item} order by at, event`,
    )
  ).map((one) => one.event);

/**
 * Runs `asked` once to see what it sends, then again with `change` committed right after the statement
 * that comes before `write` (the first that holds those words, or the last with `which`). Answers what
 * the lost one gave, how many statements each sent, and how often `write` was sent in the lost one.
 */
const lostBefore = async <T>(
  write: string,
  change: SQL[],
  asked: () => Promise<T>,
  which: 'first' | 'last' = 'first',
) => {
  through.reset();
  await asked();
  const plain = through.sent();
  const at =
    which === 'first'
      ? plain.findIndex((text) => text.includes(write))
      : plain.findLastIndex((text) => text.includes(write));
  const before = plain[at - 1];
  expect(before, plain.join('\n')).toBeDefined();
  let made = false;
  through.reset();
  through.after(async (text) => {
    if (made || text !== before) return undefined;
    made = true;
    await run(...change);
    return undefined;
  });
  const lost = await answer(asked()).finally(() => through.after());
  const sent = through.sent();
  expect(made, `the change was made before: ${write}`).toBe(true);
  return {
    lost,
    statements: { plain: plain.length, lost: sent.length },
    writes: sent.filter((text) => text.includes(write)).length,
  };
};

describe('a memory read by its id', () => {
  it('lost before its read is written down: the answer of an id that never was, in every field', async () => {
    const never = await answer(getMemory(ctx, fx.asA, { id: randomUUID() }));
    const had = await rowsOf(shown);
    const got = await lostBefore('insert into usage_events', covers(), () =>
      getMemory(ctx, fx.asA, { id: shown }),
    ).finally(open);
    expect(got.lost.error).toEqual(never.error);
    expect(got.lost.error).toMatchObject({ code: 'not_found', message: 'No such memory' });
    // The rows are those of the read that showed what the request sends, and none of the lost one.
    const now = await rowsOf(shown);
    expect([now.usage - had.usage, now.audit - had.audit]).toEqual([1, 1]);
    expect(got.writes).toBe(1); // refused once, and the second run finds no memory to write about
  }, 120_000);

  it('with a verdict, lost before the verdict is written: no such memory, and no verdict is kept', async () => {
    const had = await eventsOf(shown);
    const got = await lostBefore('insert into usage_events', covers(), () =>
      getMemory(ctx, fx.asA, { id: shown, feedback: 'wrong' }),
    ).finally(open);
    expect(got.lost.error).toMatchObject({ code: 'not_found', message: 'No such memory' });
    // One verdict and one read from the run that showed the statements, none from the lost one.
    expect((await eventsOf(shown)).slice(had.length).sort()).toEqual(['feedback_wrong', 'read']);
  }, 120_000);

  // Not a retry, and not this pull request's lines: the verdict asks whether the caller reads the
  // memory with a statement of its own, and says "No such item" where the read says "No such memory".
  it('with a verdict, lost before the verdict looks the memory up: what the caller is told', async () => {
    const never = await answer(getMemory(ctx, fx.asA, { id: randomUUID(), feedback: 'wrong' }));
    const got = await lostBefore('select n.path as folder from memories m', covers(), () =>
      getMemory(ctx, fx.asA, { id: shown, feedback: 'wrong' }),
    ).finally(open);
    expect(got.lost.error?.code).toBe('not_found');
    expect(never.error).toMatchObject({ code: 'not_found', message: 'No such memory' });
  }, 120_000);
});

describe('a file read', () => {
  const path = 'clients/acme/x.md';
  const fileId = () => row<{ id: string }>(sql`select ${node(path)} as id`);
  /** The 404 of `at` with the typed path taken out: the same for a hidden path and a missing one. */
  const without = (error: ReturnType<typeof told> | undefined, at: string) =>
    JSON.stringify(error).replaceAll(at, '<path>');

  it('the folder closed before its read is written down: the answer of a file that never was there', async () => {
    const { id } = await fileId();
    const had = await rowsOf(id);
    const got = await lostBefore('record_file_read(', closes(), () =>
      getFile(ctx, fx.asA, { path }),
    );
    const never = await answer(getFile(ctx, fx.asA, { path: 'clients/acme/never.md' })).finally(
      () => opens(),
    );
    expect(got.lost.error).toMatchObject({ code: 'not_found', message: 'No such file' });
    expect(without(got.lost.error, path)).toBe(without(never.error, 'clients/acme/never.md'));
    const now = await rowsOf(id);
    expect([now.usage - had.usage, now.audit - had.audit]).toEqual([1, 1]);
    expect(got.writes).toBe(1);
  }, 120_000);

  it('the file deleted before its read is written down: the answer of a missing file', async () => {
    const { id } = await fileId();
    const gone = [sql`update nodes set deleted_at = now() where id = ${id}`];
    const got = await lostBefore('record_file_read(', gone, () => getFile(ctx, fx.asA, { path }));
    const never = await answer(getFile(ctx, fx.asA, { path: 'clients/acme/never.md' }));
    await run(sql`update nodes set deleted_at = null where id = ${id}`);
    expect(got.lost.error).toMatchObject({ code: 'not_found', message: 'No such file' });
    expect(without(got.lost.error, path)).toBe(without(never.error, 'clients/acme/never.md'));
  }, 120_000);

  it('with a verdict, lost before the verdict is written: a missing file, and no verdict is kept', async () => {
    const { id } = await fileId();
    const had = await eventsOf(id);
    const got = await lostBefore('insert into usage_events', closes(), () =>
      getFile(ctx, fx.asA, { path, feedback: 'useful' }),
    ).finally(() => opens());
    expect(got.lost.error).toMatchObject({ code: 'not_found', message: 'No such file' });
    expect((await eventsOf(id)).slice(had.length).sort()).toEqual(['feedback_useful', 'read']);
  }, 120_000);

  it('a read that is no use (use: false) writes no row, so nothing is asked again', async () => {
    through.reset();
    const file = await getFile(ctx, fx.asA, { path, use: false });
    expect(file.path).toBe(path);
    expect(through.sent().filter((text) => text.includes('record_file_read('))).toEqual([]);
  }, 120_000);
});

describe('the brief', () => {
  it('lost before it is written down as shown: the brief comes without it, and so does the kept one', async () => {
    const budget = 2_345;
    const ask = () => getBrief(ctx, fx.asA, { scope: ['clients/acme'], budget });
    await run(sql`delete from usage_events where item_id in (${shown}, ${twin})`);
    // No first run to learn the statements from: it would keep the brief ten minutes. Another budget does.
    through.reset();
    const first = await getBrief(ctx, fx.asA, { scope: ['clients/acme'], budget: budget + 1 });
    expect(first.items.map((item) => item.id)).toContain(shown);
    const plain = through.sent();
    const before = plain[plain.findIndex((text) => text.includes('insert into usage_events')) - 1];
    expect(before).toBeDefined();
    await run(sql`delete from usage_events where item_id in (${shown}, ${twin})`);
    let made = false;
    through.reset();
    through.after(async (text) => {
      if (made || text !== before) return undefined;
      made = true;
      await run(...covers());
      return undefined;
    });
    // Opened again whatever comes of it: a brief that fails here must not fail the tests behind it.
    const lost = await ask()
      .finally(() => through.after())
      .catch(async (error: unknown) => {
        await open();
        throw error;
      });
    try {
      expect(made).toBe(true);
      const ids = lost.items.map((item) => item.id);
      expect(ids).not.toContain(shown);
      expect(ids).toContain(twin);
      expect(lost.cached).toBeFalsy();
      expect(
        through.sent().filter((text) => text.includes('insert into usage_events')),
      ).toHaveLength(2);
      expect([await eventsOf(shown), await eventsOf(twin)]).toEqual([[], ['shown']]);
      // The kept one is the second run's: the lost memory is not in it.
      const again = await ask();
      expect(again.cached).toBe(true);
      expect(again.items.map((item) => item.id)).toEqual(ids);
      expect(await eventsOf(twin)).toEqual(['shown']);
    } finally {
      await open();
    }
  }, 120_000);
});

describe('a search', () => {
  const isRanking = (text: string) => text.includes('from memories m left join item_usage');
  /** `asked` with `change` committed right after its first ranking. */
  const overtaken = async <T>(change: SQL[], asked: () => Promise<T>) => {
    let made = false;
    let ranked = 0;
    through.reset();
    through.after(async (text) => {
      if (!isRanking(text)) return undefined;
      ranked += 1;
      if (made) return undefined;
      made = true;
      await run(...change);
      return undefined;
    });
    const got = await answer(asked()).finally(() => through.after());
    expect(made).toBe(true);
    return { ...got, ranked };
  };

  it.each(['words', 'hybrid'] as const)(
    '%s, with a verdict on another hit: the verdict is written once, whatever runs again',
    async (mode) => {
      const find = (more: object = {}) =>
        search(ctx, fx.asA, { query: 'ferry renewal', mode, folder: 'clients/acme', ...more });
      const ids = (await find()).data.map((hit) => hit.id);
      expect(ids).toContain(shown);
      expect(ids).toContain(twin);
      await run(sql`delete from usage_events where item_id in (${sql.join(ids, sql`, `)})`);
      const feedback = { kind: 'memory' as const, id: twin, verdict: 'useful' as const };
      const got = await overtaken(covers(), () => find({ feedback })).finally(open);
      expect(got.error).toBeUndefined();
      expect(got.ranked).toBe(2);
      expect(got.value?.data.map((hit) => hit.id)).toEqual(ids.filter((id) => id !== shown));
      expect(await eventsOf(shown)).toEqual([]);
      expect((await eventsOf(twin)).sort()).toEqual(['feedback_useful', 'shown']);
    },
    120_000,
  );
});

describe('the log line of a request that ran again', () => {
  const file = 'clients/acme/x.md';
  const cases = [
    {
      route: 'memory',
      after: 'from memories m left join nodes n',
      change: () => covers(),
      asked: () => getMemory(ctx, fx.asA, { id: shown }),
    },
    {
      route: 'file',
      after: 'file_version_at(',
      change: () => closes(),
      asked: () => getFile(ctx, fx.asA, { path: file }),
    },
    {
      route: 'brief',
      after: 'as skill_path', // the files overdue, read once the memories are
      change: () => covers(),
      asked: () => getBrief(ctx, fx.asA, { scope: ['clients/acme'], budget: 2_777 }),
    },
    {
      route: 'search',
      after: 'from memories m left join item_usage',
      change: () => covers(),
      asked: () =>
        search(ctx, fx.asA, { query: 'ferry renewal', mode: 'words', folder: 'clients' }),
    },
  ];

  // Whole and as printed, so that nothing else is in it: no id of the memory or the file, no word of it
  // or of the query, no path, no key, and not who asked.
  it.each(cases)(
    '$route: one line with the route and the number of runs, and nothing else',
    async ({ route, after, change, asked }) => {
      await run(sql`delete from usage_events where item_id in (${shown}, ${twin})`);
      let made = false;
      through.after(async (text) => {
        if (made || !text.includes(after)) return undefined;
        made = true;
        await run(...change());
        return undefined;
      });
      try {
        await answer<unknown>(asked());
      } finally {
        through.after();
        await open();
        await opens();
      }
      expect(made).toBe(true);
      expect(printed.map((line) => JSON.parse(line))).toEqual([
        {
          level: 'info',
          time: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
          message: 'A request ran again',
          route,
          runs: 2,
        },
      ]);
    },
    120_000,
  );

  it('a request that ran once prints none', async () => {
    await run(sql`delete from usage_events where item_id in (${shown}, ${twin})`);
    expect((await getMemory(ctx, fx.asA, { id: shown })).id).toBe(shown);
    expect((await answer(getMemory(ctx, fx.asA, { id: randomUUID() }))).error?.code).toBe(
      'not_found',
    );
    expect(printed).toEqual([]);
  }, 120_000);
});

describe('the paths the change left out', () => {
  // A save of its own, before the search: a refusal there is the caller's to hear, once, and nothing ran.
  it('a verdict sent with a search, lost before it is written: refused once, and the search does not run', async () => {
    const feedback = { kind: 'memory' as const, id: shown, verdict: 'wrong' as const };
    const had = await eventsOf(shown);
    const searches = async () =>
      (
        await row<{ n: number }>(
          sql`select count(*)::int as n from audit_events where action = 'search'`,
        )
      ).n;
    const before = await searches();
    const got = await lostBefore('insert into usage_events', covers(), () =>
      search(ctx, fx.asA, {
        query: 'ferry renewal',
        mode: 'words',
        folder: 'clients/acme',
        feedback,
      }),
    ).finally(open);
    expect(got.lost.error?.message).toBe(REFUSED);
    expect(got.lost.error?.code).toBe('forbidden (You may not change this)');
    expect(got.writes).toBe(1);
    expect((await eventsOf(shown)).length - had.length).toBe(1 + 1); // the plain run's verdict and shown
    expect((await searches()) - before).toBe(1); // the plain run's alone
  }, 120_000);

  it('a skill read with a verdict, lost before the verdict is written: what the function gives', async () => {
    await putFile(fx.ctx, fx.asA, {
      path: 'ops/ship/SKILL.md',
      body: '---\nname: ship\ndescription: Ship on Fridays.\n---\nShip on Fridays.\n',
      baseVersion: 0,
    });
    const got = await lostBefore('insert into usage_events', closes('ops'), () =>
      getSkill(ctx, fx.asA, { name: 'ship', path: 'ops/ship', feedback: 'useful' }),
    ).finally(() => opens('ops'));
    expect(got.writes).toBe(1);
    expect(got.lost.error).toBeDefined();
  }, 120_000);

  it('a restore, the folder closed before its read is written: what the caller gets, and nothing is kept', async () => {
    const { memory } = await remember(fx.ctx, fx.asA, {
      text: 'The harbour office closes at four on Fridays',
      folder: 'clients/acme',
    });
    const status = async () =>
      (await row<{ status: string }>(sql`select status from memories where id = ${memory.id}`))
        .status;
    const got = await lostBefore(
      'insert into usage_events',
      closes(),
      async () => {
        await forget(fx.ctx, fx.asA, { id: memory.id, reason: 'not so' });
        return restoreMemory(ctx, fx.asA, memory.id);
      },
      'last',
    ).finally(() => opens());
    expect(got.writes).toBe(1);
    expect(got.lost.error).toBeDefined();
    expect(await status()).toBe('retired'); // undone whole
  }, 120_000);

  it('a forget with a correction, the folder closed before the wrong vote is written', async () => {
    let id = '';
    const fresh = async (text: string) =>
      (await remember(fx.ctx, fx.asA, { text, folder: 'clients/acme' })).memory.id;
    const status = async () =>
      (await row<{ status: string }>(sql`select status from memories where id = ${id}`)).status;
    let n = 0;
    const got = await lostBefore(
      'insert into usage_events',
      closes(),
      async () => {
        n += 1;
        id = await fresh(`The pier ${n} gate opens at six in the morning`);
        return forget(ctx, fx.asA, {
          id,
          reason: 'it changed',
          correction: `The pier ${n} gate opens at seven in the morning`,
        });
      },
      'last',
    ).finally(() => opens());
    expect(got.writes).toBe(1);
    expect(got.lost.error).toBeDefined();
    expect(await status()).not.toBe('retired'); // undone whole: the memory is as it was
  }, 120_000);
});
