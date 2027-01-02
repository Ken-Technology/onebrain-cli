// Task 44 (S-tier D36): GET analytics/quality adds up quality_daily over the window, under the
// caller's row-level security. Rows are planted as the owner role, by day offset from today (UTC,
// by the database's clock).
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getQuality } from '../../src/quality/metrics.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';

let fx: LoopFixture;
let ledger = ''; // restricted: only a@test may read it

const daily = (
  daysAgo: number,
  metric: string,
  numerator: number,
  denominator: number,
  group: { folder?: string | null; writer?: string; source?: string | null } = {},
) =>
  fx.admin.execute(sql`
    insert into quality_daily (workspace_id, day, metric, folder_node_id, writer_kind, source_kind,
                               numerator, denominator)
    values (${fx.kenso}, (now() at time zone 'UTC')::date - ${daysAgo}::int, ${metric},
            ${group.folder ?? null}, ${group.writer ?? null}, ${group.source ?? null},
            ${numerator}, ${denominator})`);

beforeAll(async () => {
  fx = await loopFixture({ on: false });
  const [folder] = await fx.admin.execute<{ id: string }>(sql`
    insert into nodes (workspace_id, parent_id, kind, name, path, ancestors, owner_principal_id, visibility, access, write_policy)
    values (${fx.kenso}, null, 'folder', 'ledger', 'ledger', '{}'::uuid[], ${fx.adminId}, 'workspace', 'restricted', 'inherit')
    returning id`);
  ledger = folder?.id as string;
  await fx.admin.execute(sql`
    insert into grants (workspace_id, node_id, grantee_kind, grantee_id, role)
    values (${fx.kenso}, ${ledger}, 'principal', ${fx.a}, 'view')`);
  await daily(1, 'hit', 3, 4);
  await daily(2, 'used_after_recall', 2, 4);
  await daily(1, 'correction', 1, 5);
  await daily(1, 'stale_use', 1, 4);
  await daily(1, 'accuracy', 2, 3, { folder: fx.folderId });
  await daily(1, 'accuracy', 1, 2, { folder: ledger });
  await daily(1, 'accuracy', 1, 1); // private items
  await daily(1, 'junk', 1, 3, { writer: 'agent', source: 'agent_save' });
  await daily(3, 'junk', 1, 1, { writer: 'agent', source: 'agent_save' });
  await daily(1, 'junk', 0, 2, { writer: 'loop', source: 'session' });
  await daily(40, 'hit', 9, 9); // outside the default 30 days
  await daily(0, 'hit', 5, 5); // today: never in the window
});
afterAll(() => fx?.close());

describe('getQuality', () => {
  it('adds up the last 30 complete days of what the caller may read', async () => {
    expect(await getQuality(fx.ctx, fx.asA, {})).toEqual({
      days: 30,
      rates: {
        hit: { numerator: 3, denominator: 4 },
        usedAfterRecall: { numerator: 2, denominator: 4 },
        correction: { numerator: 1, denominator: 5 },
        staleUse: { numerator: 1, denominator: 4 },
        revert: { numerator: 0, denominator: 0 },
        accuracy: { numerator: 4, denominator: 6 },
      },
      junk: [
        { writerKind: 'agent', sourceKind: 'agent_save', numerator: 2, denominator: 4 },
        { writerKind: 'loop', sourceKind: 'session', numerator: 0, denominator: 2 },
      ],
      byFolder: [
        { path: 'clients/acme', accuracy: { numerator: 2, denominator: 3 } },
        { path: 'ledger', accuracy: { numerator: 1, denominator: 2 } },
      ],
      // Read from the judge's labels, not from quality_daily: none here (quality/bands.test.ts).
      byConfidence: [
        { from: 0, to: 0.3, accuracy: { numerator: 0, denominator: 0 } },
        { from: 0.3, to: 0.6, accuracy: { numerator: 0, denominator: 0 } },
        { from: 0.6, to: 0.75, accuracy: { numerator: 0, denominator: 0 } },
        { from: 0.75, to: 1, accuracy: { numerator: 0, denominator: 0 } },
      ],
    });
  });

  it('shows a member no folder they cannot read, and the rows with no folder', async () => {
    const quality = await getQuality(fx.ctx, fx.asB, {});
    expect(quality.byFolder).toEqual([
      { path: 'clients/acme', accuracy: { numerator: 2, denominator: 3 } },
    ]);
    expect(quality.rates.accuracy).toEqual({ numerator: 3, denominator: 4 });
    expect(quality.rates.hit).toEqual({ numerator: 3, denominator: 4 });
  });

  it('takes a window of 1 to 90 days and refuses any other', async () => {
    expect((await getQuality(fx.ctx, fx.asA, { days: 60 })).rates.hit).toEqual({
      numerator: 12,
      denominator: 13,
    });
    expect((await getQuality(fx.ctx, fx.asA, { days: 1 })).rates.usedAfterRecall).toEqual({
      numerator: 0,
      denominator: 0,
    });
    for (const days of [0, 91, 1.5]) {
      await expect(getQuality(fx.ctx, fx.asA, { days })).rejects.toMatchObject({
        code: 'invalid_request',
      });
    }
  });

  it('refuses a key limited to a folder, and a caller without the read scope', async () => {
    const limited: Caller = { ...fx.asA, pathPrefix: 'clients' };
    await expect(getQuality(fx.ctx, limited, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
    const noRead: Caller = { ...fx.asA, scopes: ['remember'] };
    await expect(getQuality(fx.ctx, noRead, {})).rejects.toMatchObject({
      code: 'insufficient_scope',
    });
  });

  it('records analytics.quality.read with the window only', async () => {
    await getQuality(fx.ctx, fx.asB, { days: 7 });
    const [last] = await fx.admin.execute<{ action: string; detail: unknown }>(sql`
      select action, detail from audit_events where workspace_id = ${fx.kenso}
       order by seq desc limit 1`);
    expect(last).toEqual({ action: 'analytics.quality.read', detail: { days: 7 } });
  });
});
