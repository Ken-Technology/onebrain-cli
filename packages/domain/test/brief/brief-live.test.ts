// DEV-15055: the brief's who line and live filter, against the database.
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { getBrief } from '../../src/brief/brief.ts';
import { clearBriefCache } from '../../src/brief/cache.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

let fx: Fixture;
let ctx: Ctx;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
  // Every memory passes the confidence floor: these tests are about what is live, not how sure.
  ctx = { ...fx.ctx, env: { ...fx.ctx.env, RECALL_MIN_CONFIDENCE: 0 } };
});
afterAll(() => fx?.close());
beforeEach(() => clearBriefCache());

const save = async (text: string) =>
  (await remember(ctx, fx.asA, { text, folder: 'clients/acme' })).memory.id;
const expire = (id: string) =>
  fx.admin.execute(sql`update memories set valid_to = now() - interval '1 hour' where id = ${id}`);

it('cuts the scope in the who line to 200 characters', async () => {
  const scope = Array.from({ length: 20 }, (_, i) => `clients/${'x'.repeat(60)}${i}`);
  const brief = await getBrief(ctx, fx.asA, { scope });
  const who = brief.text.split('\n')[1] ?? '';
  const listed = who.slice(who.indexOf(' Scope: ') + ' Scope: '.length, -1);
  expect(listed.length).toBeLessThanOrEqual(200);
  expect(listed.endsWith('...')).toBe(true);
  expect(listed.startsWith(scope[0] as string)).toBe(true);
});

it('leaves out a memory past its valid_to, as search does', async () => {
  await save('Acme invoices on the first');
  const past = await save('Acme invoiced on the fifteenth');
  await expire(past);
  const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
  expect(brief.text).toContain('Acme invoices on the first');
  expect(brief.text).not.toContain('Acme invoiced on the fifteenth');
  expect(brief.items.map((item) => item.id)).not.toContain(past);
});

it('builds a kept brief again once a memory in it passes its valid_to', async () => {
  const soon = await save('Acme renews in June');
  const first = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
  expect(first.items.map((item) => item.id)).toContain(soon);
  await expire(soon);
  const again = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
  expect(again.cached).toBe(false);
  expect(again.text).not.toContain('Acme renews in June');
});

it('names each memory and decision by id in its line (D41)', async () => {
  const known = await save('Acme pays by wire transfer');
  const decided = await save('Acme moves to annual billing (from 2027)');
  await fx.admin.execute(sql`update memories set kind = 'decision' where id = ${decided}`);
  const brief = await getBrief(ctx, fx.asA, { scope: ['clients/acme'] });
  const lines = brief.text.split('\n');
  const confidence = (id: string) =>
    brief.items.find((item) => item.id === id)?.confidence?.toFixed(2);
  const [{ day } = { day: '' }] = await fx.admin.execute<{ day: string }>(sql`
    select to_char(created_at at time zone 'utc', 'YYYY-MM-DD') as day from memories
     where id = ${decided}`);
  expect(lines).toContain(
    `- Acme moves to annual billing (from 2027) (memory ${decided}, clients/acme, ${day}, confidence ${confidence(decided)})`,
  );
  expect(lines).toContain(
    `- Acme pays by wire transfer (memory ${known}, clients/acme, confidence ${confidence(known)})`,
  );
});
