// DEV-32619: a change of the access rules waits for whoever is writing a memory, and nobody who saves
// one waits behind it for long (access-rules/lock.ts).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Caller, withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { removeRule, startPreview } from '../../src/access-rules/index.ts';
import { remember } from '../../src/memories/remember.ts';
import { type ApplyFixture, applyFixture } from './apply-fixture.ts';

const PAY = 'Only Ana may know what people earn, their salary';

let fx: ApplyFixture;
beforeAll(async () => {
  fx = await applyFixture();
}, 120_000);
afterAll(() => fx?.close());
afterEach(() => fx.reset());

/** Somebody who writes memories by the rules (holdRules) and does not end until told to. */
const openWriter = async () => {
  const held = await fx.sql.reserve();
  await held`begin`;
  await held`select pg_advisory_xact_lock_shared(
    hashtextextended(${`access-rules:${fx.kenso}`}, 0))`;
  return async () => {
    await held`commit`;
    held.release();
  };
};
let saved = 0;
const save = async () => {
  saved += 1;
  await remember(fx.ctx, fx.asB, { text: `Lunch is at noon, ${saved}`, folder: 'clients/acme' });
};
/** Three saves, one after the other, while `change` waits for the writer that is open. */
const goesOnBeside = async (change: Promise<unknown>) => {
  let ended = false;
  const watched = change.finally(() => {
    ended = true;
  });
  watched.catch(() => {}); // awaited by the caller
  await new Promise((resolve) => setTimeout(resolve, 100)); // it is in line for the lock now
  for (let i = 0; i < 3; i += 1) await save();
  expect(ended).toBe(false);
};

it('lets saves go on while one writer stays open, and succeeds once that one ends', async () => {
  const covered = await fx.seed(['The salary of Bo']);
  const rule = await fx.draft(PAY);
  await fx.preview(rule.id);

  let end = await openWriter();
  const on = fx.activate(rule.id);
  await goesOnBeside(on);
  expect((await fx.ruleRow(rule.id)).state).toBe('draft');
  await end();
  expect(await on).toMatchObject({ state: 'active' });

  // The job that says the rule is applied, too. It hid what is covered before that.
  end = await openWriter();
  const job = fx.run(rule.id);
  await goesOnBeside(job);
  expect((await fx.ruleRow(rule.id)).applied).toBe(false);
  await end();
  expect((await job).outcome).toBe('done');
  expect((await fx.ruleRow(rule.id)).applied).toBe(true);
  expect(await fx.sees(fx.asB, covered)).toEqual([]);

  end = await openWriter();
  const removed = removeRule(fx.ctx, fx.asAdmin, rule.id);
  await goesOnBeside(removed);
  await end();
  expect(await removed).toEqual({ opened: 1 });
}, 60_000);

it('goes through while writers hold the lock in turns, each for less than two seconds', async () => {
  const rule = await fx.draft(PAY);
  await fx.preview(rule.id);
  // Three writers, each in its transaction for windows of 900 ms that start a third apart, and to the
  // end of its window however late it got the lock: at any moment somebody holds it for 600 ms more,
  // as in a busy workspace whose rule's job hides a batch now and then. A wait of 250 ms each time
  // never gets it.
  let stop = false;
  let rounds = 0;
  const from = Date.now();
  const writer = async (offset: number) => {
    await sleep(offset);
    while (!stop) {
      const end = await openWriter();
      const into = Date.now() - from - offset;
      await sleep(900 - (into % 900));
      await end();
      rounds += 1;
    }
  };
  // And two people who save, one memory after the other.
  let saves = 0;
  const saver = async () => {
    while (!stop) {
      await save();
      saves += 1;
    }
  };
  const busy = [...[0, 300, 600].map(writer), saver(), saver()];
  try {
    await sleep(1_000);
    const before = { rounds, saves };
    expect(await fx.activate(rule.id)).toMatchObject({ state: 'active' });
    expect(rounds).toBeGreaterThan(before.rounds);
    expect(saves).toBeGreaterThan(before.saves);
  } finally {
    stop = true;
    await Promise.all(busy);
  }
}, 60_000);

it('gives up after ten seconds with nothing changed, and a preview does not wait at all', async () => {
  const [draft, other] = [await fx.draft(PAY), await fx.draft('Only Ana knows the project Falcon')];
  await fx.preview(draft.id);
  const end = await openWriter();
  const busy = { code: 'busy', message: expect.stringContaining('Nothing was changed') };
  await Promise.all([
    expect(fx.activate(draft.id)).rejects.toMatchObject(busy),
    expect(removeRule(fx.ctx, fx.asAdmin, other.id)).rejects.toMatchObject(busy),
    startPreview(fx.ctx, fx.asAdmin, other.id).then(async () => {
      expect(await fx.events('access_rule.preview_start', other.id)).toHaveLength(1);
      await save();
    }),
  ]);
  expect([(await fx.ruleRow(draft.id)).state, (await fx.ruleRow(other.id)).state]).toEqual([
    'draft',
    'draft',
  ]);
  expect(await fx.events('access_rule.activate', draft.id)).toEqual([]);
  await end();
  expect(await fx.activate(draft.id)).toMatchObject({ state: 'active' });
}, 60_000);

it('does nothing for a workspace that is not theirs, and says the same as of one that does not exist', async () => {
  const { id: other } = await fx.one<{ id: string }>(
    sql`select id from workspaces where slug = 'other'`,
  );
  const { id } = await fx.one<{ id: string }>(sql`
    insert into principals (kind, display_name, email) values ('user', 'x', 'x@other') returning id`);
  await fx.sql`
    insert into workspace_members (workspace_id, principal_id, role) values (${other}, ${id}, 'admin')`;
  const from = { ...fx.asAdmin, principalId: id, actsAs: id };
  const theirs = { ...from, workspaceId: other };
  /** What each of `ids` answers in one transaction of `caller`, which stays open for `during`. */
  const lock = (caller: Caller, ids: string[], during = async () => {}) =>
    withPrincipal(fx.ctx.db, caller, async (tx) => {
      const held: boolean[] = [];
      for (const id of ids) {
        const [row] = await tx.execute<{ held: boolean }>(
          sql`select access_rules_lock(${id}::uuid, 250) as held`,
        );
        held.push(row?.held === true);
      }
      await during();
      return held;
    });
  /** A save here goes through while the other transaction is open. */
  const saves = async () => {
    const late = sleep(5_000).then(() => 'waits');
    expect(await Promise.race([save().then(() => 'saved'), late])).toBe('saved');
  };
  // An admin elsewhere, and one who says they are here.
  const nowhere = randomUUID();
  expect(await lock(theirs, [fx.kenso, nowhere], saves)).toEqual([false, false]);
  expect(await lock({ ...from, workspaceId: fx.kenso }, [fx.kenso, nowhere], saves)).toEqual([
    false,
    false,
  ]);
  // Each admin gets their own.
  expect(await lock(theirs, [other])).toEqual([true]);
  expect(await lock(fx.asAdmin, [fx.kenso])).toEqual([true]);
}, 60_000);
