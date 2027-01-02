// DEV-32904: the 15-minute sweep reads from its last clean pass minus 30 minutes, at most a day
// back, and about once an hour the whole day of owners. What a pass leaves behind holds the mark, so
// it is tried on every pass for a day.
import type { PgBoss } from '@onebrain/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type IndexDeps, indexOwner } from '../../src/chunks/index-owner.ts';
import { type SweepMarks, sweepIndex } from '../../src/chunks/sweep.ts';
import { EndpointError } from '../../src/embeddings/remote.ts';
import { putFile } from '../../src/files/put.ts';
import { forget } from '../../src/memories/forget.ts';
import { restoreMemory } from '../../src/memories/restore.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from './fixture.ts';

let fx: Fixture;
let worker: PgBoss;
let marks: SweepMarks;
beforeAll(async () => {
  fx = await setup();
  worker = await fx.queue('worker');
});
afterAll(() => fx?.close());
beforeEach(async () => {
  await fx.admin.execute(sql`delete from chunks`);
  await fx.admin.execute(sql`delete from memories`);
  await fx.admin.execute(sql`delete from nodes`);
  await fx.admin.execute(sql`delete from pgboss.job`);
  marks = {};
  await sweep(); // nothing to do: a clean pass
});

type Options = NonNullable<Parameters<typeof sweepIndex>[2]>;
const sweep = (options: Options = {}, deps: IndexDeps = fx.deps) =>
  sweepIndex({ ...deps, queue: worker }, undefined, { marks, ...options });
/** `by` passes: every row, and the marks, are that much older. */
const later = async (by: string) => {
  for (const table of ['memories', 'file_versions', 'chunks']) {
    await fx.admin.execute(
      sql`update ${sql.identifier(table)} set created_at = created_at - ${by}::interval`,
    );
  }
  for (const key of ['owners', 'day', 'fills'] as const) {
    if (!marks[key]) continue;
    const [row] = await fx.admin.execute<{ at: string }>(
      sql`select (${marks[key]}::timestamptz - ${by}::interval)::text as at`,
    );
    marks[key] = row?.at;
  }
};
/** The owners whose jobs wait; the jobs are then gone, as when each has failed its three tries. */
const queuedThenFailed = async () => {
  const owners = (await fx.waiting()).map((job) => job.data.ownerId);
  await fx.admin.execute(sql`delete from pgboss.job`);
  return owners;
};
/** A memory chunked by a bulk job: no vector yet. */
const chunked = async (text: string) => {
  const ownerId = await fx.addMemory(text, null, 'accepted');
  await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId, bulk: true });
  return ownerId;
};
const vectors = async (ownerId: string) =>
  (
    await fx.admin.execute<{ n: number }>(sql`
      select count(e.id)::int as n from chunks c join chunk_embeddings e on e.chunk_id = c.id
      where c.owner_id = ${ownerId}`)
  )[0]?.n;
/** The fixture's embedder, which answers 429 for a text with `word` in it. */
const refusing = (word: string): IndexDeps => ({
  ...fx.deps,
  embed: async (text, kind) => {
    if (text.includes(word)) throw new EndpointError('The embeddings endpoint answered 429');
    return fx.deps.embed(text, kind);
  },
});

describe('after a clean pass', () => {
  it('looks 30 minutes before it, for owners and for chunks; without marks, at the day', async () => {
    const old = await fx.addMemory('A renewal fact from before the mark', null, 'accepted');
    const oldChunk = await chunked('A puffin fact from before the mark');
    await later('40 minutes');
    const recent = await fx.addMemory('A renewal fact from after it', null, 'accepted');
    const recentChunk = await chunked('A puffin fact from after it');
    await later('20 minutes');
    // The clean pass was 30 minutes ago, then: the older two were written an hour ago.
    const [row] = await fx.admin.execute<{ at: string }>(
      sql`select (now() - interval '30 minutes')::text as at`,
    );
    marks = { owners: row?.at, day: row?.at, fills: row?.at };
    const before = { ...marks };

    // The older owner is before the bound (60 minutes ago) by a hair, the recent one after it.
    expect(await sweep()).toEqual({ owners: 1 });
    expect(await queuedThenFailed()).toEqual([recent]);
    expect([await vectors(recentChunk), await vectors(oldChunk)]).toEqual([1, 0]);
    // It listed an owner, so that mark stays; its fills left nothing, so theirs moves.
    expect(marks.owners).toBe(before.owners);
    expect(marks.fills).not.toBe(before.fills);

    expect(await sweep({ marks: undefined })).toEqual({ owners: 2 });
    expect((await queuedThenFailed()).sort()).toEqual([old, recent].sort());
    expect(await vectors(oldChunk)).toBe(1);
  });

  it('finds an owner that was still too young for it: 5 minutes old', async () => {
    const young = await fx.addMemory('A renewal fact whose job was lost', null, 'accepted');
    await later('5 minutes');
    const { owners: before } = marks;
    expect(await sweep()).toEqual({ owners: 0 });
    expect(marks.owners).not.toBe(before);
    await later('15 minutes');
    expect(await sweep()).toEqual({ owners: 1 });
    expect(await queuedThenFailed()).toEqual([young]);
  });
});

describe('an owner that comes back 5 hours after it was written, with no job', () => {
  /** It came back right after a pass that looked at the whole day: the longest wait there is. */
  const foundWithinTheHour = async (ownerId: string) => {
    for (const at of ['15', '30', '45']) {
      await later('15 minutes');
      expect(await sweep(), `${at} minutes on`).toEqual({ owners: 0 });
    }
    // Then on every pass, until its job has run.
    for (const at of ['60', '75']) {
      await later('15 minutes');
      expect(await sweep(), `${at} minutes on`).toEqual({ owners: 1 });
      expect(await queuedThenFailed(), `${at} minutes on`).toEqual([ownerId]);
    }
    await later('15 minutes');
    await sweep();
    await fx.drain(worker);
    expect(await sweep()).toEqual({ owners: 0 });
  };

  it('a restored memory whose job was never queued is found within the hour', async () => {
    const id = await fx.addMemory('The renewal moved to March', null, 'accepted');
    const job = { workspaceId: fx.kenso, ownerKind: 'memory' as const, ownerId: id };
    await indexOwner(fx.deps, job);
    await later('5 hours');
    await forget(fx.ctx, fx.asA, { id, reason: 'Not true' });
    await indexOwner(fx.deps, job); // the forget's job takes its chunks
    expect(await sweep()).toEqual({ owners: 0 });
    const down = async () => {
      throw new Error('The queue is down');
    };
    const queue = { send: down, insert: down } as unknown as Ctx['queue'];
    await restoreMemory({ ...fx.ctx, queue }, fx.asA, id);
    await foundWithinTheHour(id);
  });

  it('a file that a failed erasure left without chunks is found within the hour', async () => {
    await putFile(fx.ctx, fx.asA, { path: 'notes/b.md', body: 'A renewal note', baseVersion: 0 });
    const id = await fx.versionId('notes/b.md');
    await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'file_version', ownerId: id });
    await later('5 hours');
    expect(await sweep()).toEqual({ owners: 0 });
    // What eraseFromFiles commits before a later step fails for the last time: no full sweep.
    await fx.admin.execute(sql`delete from chunks where owner_id = ${id}`);
    await foundWithinTheHour(id);
  });

  it('is found by the next pass after a gap, or after a clock set back', async () => {
    for (const by of ['50 minutes', '-5 hours']) {
      marks = {};
      await sweep();
      const id = await fx.addMemory(`A renewal fact, ${by}`, null, 'accepted');
      await later(by);
      await fx.admin.execute(
        sql`update memories set created_at = now() - interval '6 hours' where id = ${id}`,
      );
      expect(await sweep(), by).toEqual({ owners: 1 });
      await fx.drain(worker);
    }
  });
});

describe('an owner whose job keeps failing', () => {
  it('is queued again on every pass for a day, and the mark moves once it is indexed', async () => {
    const lost = await fx.addMemory('A renewal fact whose job fails', null, 'accepted');
    const { owners: mark } = marks;
    expect(mark).toBeDefined();
    await later('15 minutes');
    for (let hour = 0; hour < 24; hour++) {
      expect(await sweep(), `${hour} hours on`).toEqual({ owners: 1 });
      expect(await queuedThenFailed(), `${hour} hours on`).toEqual([lost]);
      await later('1 hour');
    }
    // Over a day old, it waits for the nightly full pass, as before there were marks.
    expect(await sweep()).toEqual({ owners: 0 });
    expect(await sweep({ full: true })).toEqual({ owners: 1 });
    await fx.drain(worker);
    expect(await sweep()).toEqual({ owners: 0 });
    expect(marks.owners).toBeDefined();
  });
});

describe('a chunk a fill leaves without a vector', () => {
  /** The pass left `ownerId`'s chunk behind: hours later the next pass still takes it. */
  const heldFor = async (ownerId: string, before: SweepMarks) => {
    expect(await vectors(ownerId)).toBe(0);
    expect(marks.fills).toBe(before.fills);
    // The fills never hold the owners' mark: it moved.
    expect(marks.owners).toBeDefined();
    expect(marks.owners).not.toBe(before.owners);
    await later('5 hours');
    const held = marks.fills;
    await sweep();
    expect(await vectors(ownerId)).toBe(1);
    expect(marks.fills).not.toBe(held);
  };

  it('holds the mark when the fill skipped it: its context version changed meanwhile', async () => {
    const id = await chunked('A puffin fact that changes while it is embedded');
    await later('15 minutes');
    const before = { ...marks };
    await sweep(
      {},
      {
        ...fx.deps,
        embed: async (text, kind) => {
          await fx.admin.execute(
            sql`update chunks set context_version = null where owner_id = ${id}`,
          );
          return fx.deps.embed(text, kind);
        },
      },
    );
    await heldFor(id, before);
  });

  it("holds the mark at a 429, and not the owners' mark: one workspace's endpoint is dead", async () => {
    const dead = await chunked('A quokka fact');
    const other = { ...fx.asA, workspaceId: fx.other, workspaceSlug: 'other' };
    await putFile(fx.ctx, other, { path: 'notes/a.md', body: 'A gannet note', baseVersion: 0 });
    const file = await fx.versionId('notes/a.md', fx.other);
    await indexOwner(fx.deps, {
      workspaceId: fx.other,
      ownerKind: 'file_version',
      ownerId: file,
      bulk: true,
    });
    await later('15 minutes');
    const before = { ...marks };
    await sweep({}, refusing('quokka'));
    expect(await vectors(file)).toBe(1);
    await heldFor(dead, before);
  });

  it('holds the mark when the pass ran out of time', async () => {
    const left = await chunked('A gannet fact, the older');
    await later('1 minute');
    await chunked('A gannet fact, the newer');
    await later('15 minutes');
    const before = { ...marks };
    let clock = 0;
    const slow: IndexDeps = {
      ...fx.deps,
      embed: async (text, kind) => {
        clock += 1_000;
        return fx.deps.embed(text, kind);
      },
    };
    await sweep({ passMs: 1_000, now: () => clock }, slow);
    await heldFor(left, before);
  });
});

describe('a full pass', () => {
  it('that leaves something behind takes the marks away: the next pass looks at the day', async () => {
    // As after an erasure or a context backfill: the chunks and the vector of owners from before
    // the marks are gone, and a full pass is queued.
    const owner = await fx.addMemory('A renewal fact that lost its chunks', null, 'accepted');
    const chunk = await chunked('A quokka fact that lost its vector');
    await later('5 hours');
    const [row] = await fx.admin.execute<{ at: string }>(sql`select now()::text as at`);
    marks = { owners: row?.at, fills: row?.at };

    expect(await sweep({ full: true }, refusing('quokka'))).toEqual({ owners: 1 });
    expect(await queuedThenFailed()).toEqual([owner]);
    expect(marks).toEqual({});

    expect(await sweep()).toEqual({ owners: 1 });
    expect(await queuedThenFailed()).toEqual([owner]);
    expect(await vectors(chunk)).toBe(1);
  });

  it('looks at every owner and chunk, whatever the marks, and sets them when it ends clean', async () => {
    const owner = await fx.addMemory('A renewal fact from last week', null, 'accepted');
    const chunk = await chunked('A puffin fact from last week');
    await later('7 days');
    const [row] = await fx.admin.execute<{ at: string }>(sql`select now()::text as at`);
    marks = { owners: row?.at, fills: row?.at };
    const before = { ...marks };

    expect(await sweep({ full: true })).toEqual({ owners: 1 });
    expect(await vectors(chunk)).toBe(1);
    expect(marks.fills).toBeDefined();
    expect(marks.fills).not.toBe(before.fills);
    expect(await queuedThenFailed()).toEqual([owner]);
    await indexOwner(fx.deps, { workspaceId: fx.kenso, ownerKind: 'memory', ownerId: owner });
    await sweep({ full: true });
    expect(marks.owners).toBeDefined();
  });
});
