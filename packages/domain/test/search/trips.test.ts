// DEV-33894: how often a search waits for Postgres. Each wait is a turn on the API process's thread, which
// other requests keep busy, so beside many messages it is most of what a search takes.
import { createDb } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import type { Ctx } from '../../src/index.ts';
import { search } from '../../src/search/search.ts';
import { wire } from '../wire.ts';
import { basis, type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let through: Awaited<ReturnType<typeof wire>>;
let db: Ctx['db'];

beforeAll(async () => {
  fx = await setup();
  for (let i = 0; i < 8; i += 1) {
    await fx.file(`notes/renewal-${i}.md`, `Acme renewal number ${i}`, { embedding: basis(i) });
  }
  const id = await fx.memory('Acme pays for the renewal in March', null, 'accepted');
  await fx.admin.execute(sql`update memories set source_tier = 1 where id = ${id}`); // as sure as a file
  through = await wire(fx.database.appUrl);
  db = createDb(through.url, { max: 1 });
  // Opens the one connection, and the driver reads the types of the database, once.
  await search({ ...fx.ctx, db, embed }, fx.asA, { query: 'Acme renewal' });
});
afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  through?.close();
  await fx?.close();
});

const embed = async () => ({ embedding: basis(3), modelId: 'fake' });
const events = async () => {
  const [row] = await fx.admin.execute<{ searches: number; shown: number }>(sql`
    select (select count(*)::int from audit_events where action = 'search') as searches,
           (select count(*)::int from usage_events where event = 'shown') as shown`);
  return row as { searches: number; shown: number };
};

it('a search is 8 trips and 15 statements, however many results it has, and reads the key twice', async () => {
  // An item counts as shown to a caller once a day (DEV-33897): as on a day nobody searched yet.
  await fx.admin.execute(sql`delete from usage_events`);
  const before = await events();
  through.reset();
  const { data, vector } = await search({ ...fx.ctx, db, embed }, fx.asA, {
    query: 'Acme renewal',
  });
  expect([data.length, vector]).toEqual([9, true]);
  expect(data.map((hit) => hit.kind)).toContain('memory');
  const sent = through.sent();
  const parts = [
    'begin',
    "set_config('app.workspace_id'",
    'from "workspace_keys"', // first of all: a revoked one answers 423
    'workspace_vectors_estimate', // with the readable set, once for the whole search (DEV-33138)
    'chunks_telling',
    'with there as materialized', // how many vectors the caller may read
    'with scoped as materialized',
    'as hit(id) join chunks c', // what ranking needs of the candidates, by their ids (DEV-34461)
    'from memories m left join item_usage',
    'from unnest(',
    'as owner_id, own.ordinals, own.ranks', // the parts its files' hits name, beside the key (DEV-35567)
    'from "workspace_keys"', // and once more, right before its texts are opened
    'insert into usage_events',
    'insert into "audit_events"',
    'commit',
  ];
  expect(sent, sent.join('\n')).toHaveLength(parts.length);
  for (const part of parts) {
    const at = sent.findIndex((text) => text.includes(part));
    expect(at, `${part}\n${sent.join('\n')}`).toBeGreaterThanOrEqual(0);
    sent.splice(at, 1);
  }
  // The words are read while the query is embedded, so the meaning is a trip of its own (DEV-33138).
  expect([through.trips(), through.commits()]).toEqual([8, 1]);
  // And what it wrote is there: the commit went out with it.
  const after = await events();
  expect(after).toEqual({ searches: before.searches + 1, shown: before.shown + 9 });
});

it('the sources of the memories it shows are one statement more, and no trip more', async () => {
  const sourceItemId = await fx.sourceItem('session', 'call-1');
  const id = await fx.memory('Globex moved its renewal to May', null, 'accepted', { sourceItemId });
  try {
    through.reset();
    const { data } = await search({ ...fx.ctx, db, embed }, fx.asA, { query: 'Globex renewal' });
    expect(data.find((hit) => hit.id === id)?.source).toEqual({ kind: 'session', ref: 'call-1' });
    const sent = through.sent();
    expect(sent, sent.join('\n')).toHaveLength(16);
    expect(sent.filter((text) => text.includes('from source_items'))).toHaveLength(1);
    // Beside the key's row: neither needs the other.
    expect([through.trips(), through.commits()]).toEqual([8, 1]);
  } finally {
    await fx.admin.execute(sql`delete from chunks where owner_id = ${id}`);
  }
});

// DEV-34462: with more candidates than places it first reads what costs little about all of them, and
// then the evidence and citations of those that can still have a place: a statement and a trip more.
const ofMemories = (sent: string[]) =>
  sent.flatMap((text) => {
    const evidence = text.includes('from memory_evidence');
    if (text.startsWith('select m.id, m.status, m.kind, m.source_tier')) {
      return [evidence ? 'all' : 'without evidence'];
    }
    return evidence ? ['evidence'] : [];
  });

it('a search that found more than it shows is one trip and one statement more', async () => {
  through.reset();
  const { data } = await search({ ...fx.ctx, db, embed }, fx.asA, {
    query: 'Acme pays renewal March',
    limit: 3,
  });
  expect(data).toHaveLength(3);
  expect(data.map((hit) => hit.kind)).toContain('memory');
  const sent = through.sent();
  expect(ofMemories(sent), sent.join('\n')).toEqual(['without evidence', 'evidence']);
  // The files' statement is not repeated: it has all there is to know of a file.
  expect(sent.filter((text) => text.includes('left join node_meta nm'))).toHaveLength(1);
  // A search's 15, of them the parts its files' hits name (DEV-35567), and the evidence.
  expect(sent.filter((text) => text.includes('as owner_id, own.ordinals, own.ranks'))).toHaveLength(
    1,
  );
  expect(sent, sent.join('\n')).toHaveLength(16);
  expect([through.trips(), through.commits()]).toEqual([9, 1]);
});

it('a recall that found more than it shows reads the evidence of all at once', async () => {
  const id = await fx.memory('Acme pays its renewal by card in March', null, 'accepted');
  try {
    const recall = (limit: number) =>
      search({ ...fx.ctx, db, embed: async () => null }, fx.asA, {
        query: 'When does Acme pay for the renewal in March?',
        mode: 'recall',
        limit,
      });
    expect((await recall(2)).data).toHaveLength(2);
    through.reset();
    expect((await recall(1)).data).toHaveLength(1);
    const sent = through.sent();
    expect(ofMemories(sent), sent.join('\n')).toEqual(['all']);
  } finally {
    await fx.admin.execute(sql`delete from chunks where owner_id = ${id}`);
  }
});

it('the experts of a search read the evidence of all at once', async () => {
  through.reset();
  await search({ ...fx.ctx, db, embed }, fx.asA, {
    query: 'who knows Acme pays renewal March',
    limit: 3,
  });
  const asked = through.sent();
  // The search's own two, and one for the experts.
  expect(ofMemories(asked), asked.join('\n')).toEqual(['without evidence', 'evidence', 'all']);
});

it('a key that is revoked while a search runs opens none of its texts, and nothing is recorded', async () => {
  const before = await events();
  let ranked = 0;
  through.reset();
  // Behind the first read of the key's row and before the one for the texts: the ranking is done.
  through.after(async (statement) => {
    if (statement.includes('from memories m left join item_usage')) {
      ranked += 1;
      await fx.admin.execute(
        sql`update workspace_keys set state = 'revoked' where workspace_id = ${fx.kenso}`,
      );
    }
    return undefined;
  });
  try {
    await expect(
      search({ ...fx.ctx, db, embed }, fx.asA, { query: 'Acme renewal' }),
    ).rejects.toMatchObject({ code: 'key_revoked' });
    expect(ranked).toBe(1);
    // The second read ran, and refused: the search did not end at its opening check.
    expect(through.sent().filter((text) => text.includes('from "workspace_keys"'))).toHaveLength(2);
    expect(await events()).toEqual(before);
  } finally {
    through.after();
    await fx.admin.execute(
      sql`update workspace_keys set state = 'active' where workspace_id = ${fx.kenso}`,
    );
  }
  // The connection is as it was: the next search on it finds what it did.
  const { data } = await search({ ...fx.ctx, db }, fx.asA, { query: 'Acme renewal' });
  expect(data).toHaveLength(9);
});

// The key's row is read once for each batch of texts, not once for each text as before. A key that is
// revoked right behind that read still opens that one batch: the texts of one search. No statement goes
// out between the read and the last text, so no other request gets a turn in between, and whatever reads
// the row after the revoke, the next search too, opens nothing.
it('a key that is revoked while one batch of texts is opened opens that batch and nothing after it', async () => {
  const by = { ...fx.ctx, db, embed };
  const state = (to: string) =>
    fx.admin.execute(sql`update workspace_keys set state = ${to} where workspace_id = ${fx.kenso}`);
  let reads = 0;
  through.reset();
  // Postgres answered the second read of the row, the one for the texts of the results: revoked now,
  // before the search knows that answer.
  through.after(async (statement) => {
    if (statement.includes('from "workspace_keys"') && ++reads === 2) await state('revoked');
    return undefined;
  });
  try {
    const { data } = await search(by, fx.asA, { query: 'Acme renewal' });
    expect([reads, data.length]).toEqual([2, 9]);
    // Behind that read the search only wrote what it showed, with its commit.
    const sent = through.sent();
    const behind = sent.slice(sent.findLastIndex((text) => text.includes('from "workspace_keys"')));
    expect(behind.slice(1).map((text) => text.split(' ').slice(0, 3).join(' '))).toEqual([
      'insert into usage_events',
      'insert into "audit_events"',
      'commit',
    ]);
    await expect(search(by, fx.asA, { query: 'Acme renewal' })).rejects.toMatchObject({
      code: 'key_revoked',
    });
  } finally {
    through.after();
    await state('active');
  }
  expect((await search(by, fx.asA, { query: 'Acme renewal' })).data).toHaveLength(9);
});

// A search sends statements together. When one of them fails, Postgres answers each one behind it
// 25P02, "the transaction is aborted", whichever comes back first. The search fails with the error
// of the statement that failed itself: its code is the one in the API's log.
const failed = (run: Promise<unknown>) => run.then(() => 'nothing', pgErrorCode);

it('a search that fails says which statement failed, not that those behind it did not run', async () => {
  const by = { ...fx.ctx, db, embed };
  // A byte that no text in Postgres may hold: the words fail, and the meaning behind them is not run.
  expect(await failed(search(by, fx.asA, { query: 'Acme \u0000' }))).toBe('22021');
  // The connection is as it was: the next search on it finds what it did.
  expect((await search(by, fx.asA, { query: 'Acme renewal' })).data).toHaveLength(9);
});

it('a search says so when a statement ran into its time limit', async () => {
  const by = { ...fx.ctx, db, embed };
  // The words wait for a lock that is held longer than this connection lets a statement take.
  await db.execute(sql`set statement_timeout = 300`);
  try {
    await fx.admin.transaction(async (tx) => {
      await tx.execute(sql`lock table chunks in access exclusive mode`);
      expect(await failed(search(by, fx.asA, { query: 'Acme renewal' }))).toBe('57014');
    });
  } finally {
    await db.execute(sql`reset statement_timeout`);
  }
  expect((await search(by, fx.asA, { query: 'Acme renewal' })).data).toHaveLength(9);
});
