import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { linkDuplicates } from '../../src/dream/steps/links.ts';
import type { DreamRun } from '../../src/dream/steps.ts';
import { LoopWait } from '../../src/models/errors.ts';
import { createFolder } from '../../src/tree/folders.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { memoryAt } from '../loop/vectors.ts';

let fx: LoopFixture;
let globex = '';
beforeAll(async () => {
  fx = await loopFixture();
  globex = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/globex' })).id;
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.provider.calls.length = 0;
});

type Place = { folderNodeId: string | null; ownerPrincipalId: string | null };
const acme = (): Place => ({ folderNodeId: fx.folderId, ownerPrincipalId: null });
const inGlobex = (): Place => ({ folderNodeId: globex, ownerPrincipalId: null });

/** A dream_runs row for `place`, as task 37 makes one: `running`, started now. */
async function runIn(place: Place): Promise<DreamRun> {
  const [row] = await fx.sql`
    insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at)
    values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId}, 'running', now())
    returning id`;
  return { id: String(row?.id), workspaceId: fx.kenso, ...place };
}

/** A finished pass of `place` that started now: what each test saves after it is new. */
const passDone = (place: Place) => fx.sql`
  insert into dream_runs (workspace_id, folder_node_id, owner_principal_id, state, started_at, finished_at)
  values (${fx.kenso}, ${place.folderNodeId}, ${place.ownerPrincipalId}, 'done', now(), now())`;

const at = (place: Place, text: string, vector: number[]) =>
  memoryAt(
    fx,
    {
      folderNodeId: place.folderNodeId,
      ...(place.ownerPrincipalId ? { ownerPrincipalId: place.ownerPrincipalId } : {}),
    },
    text,
    vector,
  );
const ordered = (x: string, y: string) => (x < y ? [x, y] : [y, x]);
const linksOf = (id: string) => fx.sql`
  select memory_id, other_id, type, created_by from memory_links where memory_id = ${id} or other_id = ${id}`;
const statusOf = async (id: string) =>
  (await fx.sql`select status, valid_to from memories where id = ${id}`)[0];
/** Where the run's links step stopped: the memory, or `atStart` when it stored the run's start. */
const pointOf = async (runId: string) =>
  (
    await fx.sql`select links_after_id as id, links_after_at = started_at as "atStart",
                        links_after_at is null as "none"
                 from dream_runs where id = ${runId}`
  )[0];
const endAs = (run: DreamRun, state: 'done' | 'failed') =>
  fx.sql`update dream_runs set state = ${state}, finished_at = now() where id = ${run.id}`;
/** A memory of clients/acme and its twin in clients/globex, saved now; answers the acme one. */
async function twins(axis: number, name: string): Promise<string> {
  await at(inGlobex(), `${name} pays yearly in advance.`, axisVector(axis, 0.2));
  return at(acme(), `${name} pays a year in advance.`, axisVector(axis));
}

/**
 * The loop deps, with `change` run on another connection just before the step opens its `n`th
 * transaction: a person's change between two of the step's transactions.
 */
function raceAt(n: number, change: () => Promise<unknown>): LoopDeps {
  let opened = 0;
  const db = new Proxy(fx.deps.db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
      return async (...args: Parameters<typeof target.transaction>) => {
        opened += 1;
        if (opened === n) await change();
        return target.transaction(...args);
      };
    },
  });
  return { ...fx.deps, db };
}

describe('linkDuplicates', () => {
  it('links a new memory to its twin in another folder, changes neither, and calls no model', async () => {
    await passDone(acme());
    const twin = await at(
      inGlobex(),
      'Globex and Acme share one billing contact.',
      axisVector(300, 0.2),
    );
    const mine = await at(acme(), 'Acme and Globex share a billing contact.', axisVector(300));
    const run = await runIn(acme());

    expect(await linkDuplicates(fx.deps, run)).toBe(1);

    const [first, second] = ordered(mine, twin);
    expect(await linksOf(mine)).toEqual([
      { memory_id: first, other_id: second, type: 'duplicate', created_by: await fx.agentId() },
    ]);
    for (const id of [mine, twin]) {
      expect(await statusOf(id)).toEqual({ status: 'unreviewed', valid_to: null });
    }
    const events = await fx.sql`
      select resource_id, detail::text as raw from audit_events
      where workspace_id = ${fx.kenso} and action = 'memory.link' and resource_id = ${mine}`;
    expect(events.map((event) => JSON.parse(event.raw))).toEqual([
      { otherId: twin, type: 'duplicate' },
    ]);
    expect(fx.provider.calls).toHaveLength(0);

    // The other folder's pass finds the same pair already linked: nothing new, no event.
    expect(await linkDuplicates(fx.deps, await runIn(inGlobex()))).toBe(0);
    expect(await linksOf(mine)).toHaveLength(1);
  });

  it('links nothing under 0.92, across different numbers, inside one folder, to a private memory, a deleted folder or a retired memory', async () => {
    const trash = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/old' })).id;
    await passDone(acme());
    await at(inGlobex(), 'Initech renews every spring.', axisVector(310, 0.5)); // 0.894
    const low = await at(acme(), 'Initech renews in May.', axisVector(310));
    await at(inGlobex(), 'Globex pays $25 a seat.', axisVector(315, 0.2)); // 0.981, other amount
    const otherAmount = await at(acme(), 'Globex pays $30 a seat.', axisVector(315));
    await at(acme(), 'Hooli pays by card in euros.', axisVector(320, 0.2)); // same folder: task 38's
    const same = await at(acme(), 'Hooli pays by card.', axisVector(320));
    await at(
      { folderNodeId: null, ownerPrincipalId: fx.a },
      'Umbrella is in Berlin, I think.',
      axisVector(330, 0.2),
    );
    const privateTwin = await at(acme(), 'Umbrella is in Berlin.', axisVector(330));
    const inTrash = await at(
      { folderNodeId: trash, ownerPrincipalId: null },
      'Stark renews each June.',
      axisVector(340, 0.2),
    );
    await fx.sql`update nodes set deleted_at = now() where id = ${trash}`;
    const deletedTwin = await at(acme(), 'Stark renews in June.', axisVector(340));
    const retired = await at(inGlobex(), 'Wayne has 12 seats in all.', axisVector(350, 0.2));
    await fx.sql`update memories set status = 'retired', valid_to = now() where id = ${retired}`;
    const retiredTwin = await at(acme(), 'Wayne has 12 seats.', axisVector(350));

    expect(await linkDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    // A pass over the deleted folder links nothing either.
    expect(
      await linkDuplicates(fx.deps, await runIn({ folderNodeId: trash, ownerPrincipalId: null })),
    ).toBe(0);
    for (const id of [low, otherAmount, same, privateTwin, inTrash, deletedTwin, retiredTwin]) {
      expect(await linksOf(id)).toEqual([]);
    }
  });

  it("looks only at memories saved since the folder's last finished pass", async () => {
    const old = await at(acme(), 'Soylent ships on Mondays.', axisVector(360));
    await at(inGlobex(), 'Soylent ships each week on Mondays.', axisVector(360, 0.2));
    await passDone(acme());
    expect(await linkDuplicates(fx.deps, await runIn(acme()))).toBe(0);
    expect(await linksOf(old)).toEqual([]);
  });

  it('answers 0 for a private place', async () => {
    const mine: Place = { folderNodeId: null, ownerPrincipalId: fx.a };
    await at(mine, 'Lee prefers calls on Tuesdays.', axisVector(370));
    await at(acme(), 'Lee likes calls on Tuesdays.', axisVector(370, 0.2));
    expect(await linkDuplicates(fx.deps, await runIn(mine))).toBe(0);
  });

  it("links nothing when the twin's folder is deleted, or the twin moved into the same folder, after it was found", async () => {
    const trash = (await createFolder(fx.ctx, fx.asAdmin, { path: 'clients/gone' })).id;
    await passDone(acme());
    const inTrash = await at(
      { folderNodeId: trash, ownerPrincipalId: null },
      'Cyberdyne renews each April.',
      axisVector(390, 0.2),
    );
    const mine = await at(acme(), 'Cyberdyne renews in April.', axisVector(390));
    // The step's third transaction is the link's: the folder goes between the find and the insert.
    const deleted = raceAt(
      3,
      () => fx.sql`update nodes set deleted_at = now() where id = ${trash}`,
    );
    expect(await linkDuplicates(deleted, await runIn(acme()))).toBe(0);
    expect(await linksOf(mine)).toEqual([]);
    expect(await linksOf(inTrash)).toEqual([]);

    await passDone(acme());
    const moved = await at(inGlobex(), 'Oscorp pays each quarter.', axisVector(395, 0.2));
    const own = await at(acme(), 'Oscorp pays quarterly.', axisVector(395));
    const joined = raceAt(
      3,
      () => fx.sql`update memories set folder_node_id = ${fx.folderId} where id = ${moved}`,
    );
    expect(await linkDuplicates(joined, await runIn(acme()))).toBe(0);
    expect(await linksOf(own)).toEqual([]);
  });

  it('stops between memories when the job is cancelled', async () => {
    await passDone(acme());
    await at(inGlobex(), 'Vandelay pays yearly in advance.', axisVector(400, 0.2));
    const first = await at(acme(), 'Vandelay pays a year in advance.', axisVector(400));
    await at(inGlobex(), 'Kramerica pays yearly in advance.', axisVector(405, 0.2));
    const second = await at(acme(), 'Kramerica pays a year in advance.', axisVector(405));
    const cancel = new AbortController();
    // The third transaction links the first memory: the job is cancelled while it runs.
    const deps = raceAt(3, async () => cancel.abort());
    expect(await linkDuplicates(deps, await runIn(acme()), cancel.signal)).toBe(1);
    expect(await linksOf(first)).toHaveLength(1);
    expect(await linksOf(second)).toEqual([]);
  });

  it('waits for an embedder that fails, so the pass does not end done, and the next pass links', async () => {
    await passDone(acme());
    await at(inGlobex(), 'Initrode pays yearly in advance.', axisVector(410, 0.2));
    const mine = await at(acme(), 'Initrode pays a year in advance.', axisVector(410));
    const down: LoopDeps = {
      ...fx.deps,
      embedder: async () => {
        throw new Error('embedder down');
      },
    };
    const waited = await runIn(acme());
    await expect(linkDuplicates(down, waited)).rejects.toBeInstanceOf(LoopWait);
    expect(await linksOf(mine)).toEqual([]);
    // It read nothing, so it stores no point: the next pass starts where this one did.
    expect(await pointOf(waited.id)).toMatchObject({ id: null, none: true });
    expect(await linkDuplicates(fx.deps, await runIn(acme()))).toBe(1);
  });

  // S-tier task 124: a bounded number of memories per pass, and the next pass goes on after them.
  it('stops at its budget, the next pass goes on after the last memory it read, and back to the normal window at the newest', async () => {
    await passDone(acme());
    const mine = [
      await twins(600, 'Aviato'),
      await twins(605, 'Bachmanity'),
      await twins(610, 'Coleman'),
    ];
    const first = await runIn(acme());
    expect(await linkDuplicates(fx.deps, first, undefined, 2)).toBe(2);
    expect(await linksOf(mine[2] as string)).toEqual([]);
    expect(await pointOf(first.id)).toMatchObject({ id: mine[1] });
    // Done, as a run that stops at its budget ends: from its start alone the third would be missed.
    await endAs(first, 'done');

    const second = await runIn(acme());
    expect(await linkDuplicates(fx.deps, second, undefined, 2)).toBe(1);
    for (const id of mine) expect(await linksOf(id)).toHaveLength(1);
    // It read to the newest memory: it stores its own start, so the next pass reads from there.
    expect(await pointOf(second.id)).toMatchObject({ id: null, atStart: true });
    await endAs(second, 'done');

    const later = await twins(615, 'Dinesh Co');
    expect(await linkDuplicates(fx.deps, await runIn(acme()), undefined, 2)).toBe(1);
    expect(await linksOf(later)).toHaveLength(1);
  });

  it('stores where a cancelled pass stopped, and the next pass goes on after it', async () => {
    await passDone(acme());
    const first = await twins(620, 'Endframe');
    const second = await twins(625, 'Faraday');
    const cancel = new AbortController();
    const cancelled = await runIn(acme());
    // The third transaction links the first memory: the job is cancelled while it runs.
    expect(
      await linkDuplicates(
        raceAt(3, async () => cancel.abort()),
        cancelled,
        cancel.signal,
      ),
    ).toBe(1);
    expect(await pointOf(cancelled.id)).toMatchObject({ id: first });
    await endAs(cancelled, 'failed');
    // A new twin of the first memory: a pass that read the first again would link it.
    const late = await at(inGlobex(), 'Endframe pays yearly, in advance.', axisVector(620, 0.3));

    expect(await linkDuplicates(fx.deps, await runIn(acme()))).toBe(1);
    expect(await linksOf(second)).toHaveLength(1);
    expect(await linksOf(late)).toEqual([]);
  });

  it('an embedder that fails after a budget stop stores nothing: the next pass reads what it would have', async () => {
    await passDone(acme());
    const a = await twins(630, 'Gavin Labs');
    const b = await twins(635, 'Hanneman');
    const first = await runIn(acme());
    expect(await linkDuplicates(fx.deps, first, undefined, 1)).toBe(1);
    await endAs(first, 'done');
    const down: LoopDeps = {
      ...fx.deps,
      embedder: async () => {
        throw new Error('embedder down');
      },
    };
    const waited = await runIn(acme());
    await expect(linkDuplicates(down, waited, undefined, 1)).rejects.toBeInstanceOf(LoopWait);
    await endAs(waited, 'failed');
    expect(await linkDuplicates(fx.deps, await runIn(acme()), undefined, 1)).toBe(1);
    expect(await linksOf(a)).toHaveLength(1);
    expect(await linksOf(b)).toHaveLength(1);
  });

  it('links with the loop switched off', async () => {
    await passDone(acme());
    await at(inGlobex(), 'Tyrell pays yearly in advance.', axisVector(380, 0.2));
    const mine = await at(acme(), 'Tyrell pays a year in advance.', axisVector(380));
    await fx.sql`update loop_settings set enabled = false where workspace_id = ${fx.kenso}`;
    try {
      expect(await linkDuplicates(fx.deps, await runIn(acme()))).toBe(1);
    } finally {
      await fx.sql`update loop_settings set enabled = true where workspace_id = ${fx.kenso}`;
    }
    expect(await linksOf(mine)).toHaveLength(1);
  });
});
