import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { pgErrorCode } from '../../src/errors.ts';
import { getLoopStatus } from '../../src/loop/status.ts';
import { type LoopFixture, loopFixture } from './helpers.ts';

let fx: LoopFixture;
afterEach(async () => {
  await fx?.close();
});

const DAY = 24 * 60;
const counts = async () => (await getLoopStatus(fx.ctx, fx.asAdmin)).transcripts;
async function session(days: number, storedDays = days, kind = 'session') {
  const id = await fx.addSource(`user: session ${randomUUID()}\n`, {
    kind,
    ageMinutes: storedDays * DAY,
  });
  await fx.admin.execute(
    sql`update source_items set occurred_at = now() - make_interval(days => ${days}) where id = ${id}`,
  );
  return id;
}

it('counts what goes in 30 days, what waits for a summary, and what goes that was never read', async () => {
  fx = await loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
  // The expire job first ran 40 days ago: its hold is over. The keep time is the default, 180 days.
  await fx.admin.execute(sql`
    update workspaces set transcript_expire_started_at = now() - interval '40 days' where id = ${fx.kenso}`);
  await session(175); // A: goes in 5 days, no summary, never read
  const b = await session(160); // B: goes in 20 days, summarized, never read
  const c = await session(400, 10); // C: goes in 20 days (30 after it was stored), no summary, read
  await session(100); // D: goes in 80 days, no summary
  const e = await session(300); // E: its body is gone already
  await session(175, 175, 'upload'); // not a transcript
  await fx.admin.execute(sql`update source_items set summary_at = now() where id = ${b}`);
  await fx.admin.execute(sql`update source_items set content_removed_at = now() where id = ${e}`);
  await fx.admin.execute(sql`
    insert into extractions (workspace_id, source_item_id, ordinal, state)
    values (${fx.kenso}, ${c}, 0, 'queued')`);

  expect(await counts()).toEqual({ dueIn30Days: 3, waitingForSummary: 3, neverRead: 2 });

  // Kept until someone deletes them: nothing is due.
  await fx.admin.execute(
    sql`update workspaces set transcript_retention_days = null where id = ${fx.kenso}`,
  );
  expect(await counts()).toEqual({ dueIn30Days: 0, waitingForSummary: 3, neverRead: 0 });
});

it('counts what is due when the switch first goes on, and no summary waits in a deleted folder', async () => {
  fx = await loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
  // The expire job has not run yet (its stamp is null): the hold starts now and ends in exactly 30 days.
  await session(175); // goes in 5 days by its own dates, so at the hold's end
  expect(await counts()).toEqual({ dueIn30Days: 1, waitingForSummary: 1, neverRead: 1 });

  // Every source here is in this folder.
  await fx.admin.execute(sql`update nodes set deleted_at = now() where id = ${fx.folderId}`);
  expect(await counts()).toEqual({ dueIn30Days: 1, waitingForSummary: 0, neverRead: 1 });
});

it('answers zeros where the server switch is off', async () => {
  fx = await loopFixture();
  await session(175);
  expect(await counts()).toEqual({ dueIn30Days: 0, waitingForSummary: 0, neverRead: 0 });
});

it('answers a workspace admin only, through a definer function only the API role may call', async () => {
  fx = await loopFixture({ env: { TRANSCRIPT_RETENTION: 'on' } });
  const code = await withPrincipal(fx.ctx.db, fx.asA, (tx) =>
    tx.execute(sql`select * from loop_transcript_counts()`),
  ).then(
    () => null,
    (error: unknown) => pgErrorCode(error),
  );
  expect(code).toBe('OB403');
  const [fn] = await fx.admin.execute(sql`
    select p.prosecdef, p.proconfig,
           has_function_privilege('public', p.oid, 'execute') as open,
           has_function_privilege('onebrain_app', p.oid, 'execute') as app,
           has_function_privilege('onebrain_worker', p.oid, 'execute') as worker,
           has_function_privilege('onebrain_loop', p.oid, 'execute') as loop
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proname = 'loop_transcript_counts'`);
  expect({ ...fn }).toEqual({
    prosecdef: true,
    proconfig: ['search_path=public, pg_temp'],
    open: false,
    app: true,
    worker: false,
    loop: false,
  });
});
