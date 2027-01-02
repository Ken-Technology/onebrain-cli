// A read of parts (DEV-35567) is getFile's read of the whole file with less of its body: it is
// refused where that is refused, and writes the same use and audit rows. Here that for every kind
// of caller, a version with parts, and a skill's file, which is instructions and is read whole
// whatever the reference names.
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getFile } from '../../src/files/get.ts';
import { GAP } from '../../src/files/parts.ts';
import { putFile } from '../../src/files/put.ts';
import type { File } from '../../src/types.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

// Ten sections, each a chunk of its own.
const section = (n: number, word: string) =>
  `## Section ${n}\n\n${Array.from({ length: 60 }, () => `${word}${n}`).join(' ')}`;
const text = (word: string) =>
  Array.from({ length: 10 }, (_, i) => section(i + 1, word)).join('\n\n');
const ONE = text('first');
const TWO = text('second');
const second = (word: string) => `${GAP}\n${section(2, word)}\n${GAP}`;

let fx: Fixture;
let narrow: Caller; // a-claude's key limited to notes

type Outcome = { file: File } | { refused: string };
const outcome = async (read: () => Promise<File>): Promise<Outcome> => {
  try {
    return { file: await read() };
  } catch (error) {
    return { refused: String((error as { code?: unknown }).code) };
  }
};

/** The rows a read wrote, without what differs on every row: ids, times, request ids, hashes. */
async function written(): Promise<{ uses: Set<string>; audit: Set<string> }> {
  const uses = await fx.admin.execute<Record<string, unknown>>(sql`
    select id, workspace_id, item_kind, item_id, principal_id, event from usage_events`);
  const audit = await fx.admin.execute<Record<string, unknown>>(sql`
    select id, workspace_id, actor_principal_id, on_behalf_of, action, resource_kind, resource_id,
           outcome, detail, via from audit_events`);
  const keyed = (rows: Record<string, unknown>[]) =>
    new Set(rows.map(({ id, ...rest }) => `${id} ${JSON.stringify(rest)}`));
  return { uses: keyed(uses), audit: keyed(audit) };
}
const added = (before: Set<string>, after: Set<string>) =>
  [...after]
    .filter((row) => !before.has(row))
    .map((row) => row.slice(row.indexOf(' ') + 1))
    .sort();

/**
 * Reads the whole file and then its second part, and holds the two to the same rows written and
 * the same refusal. Returns both answers.
 */
async function both(caller: Caller, input: { path: string; version?: number }) {
  const before = await written();
  const whole = await outcome(() => getFile(fx.ctx, caller, input));
  const between = await written();
  const part = await outcome(() => getFile(fx.ctx, caller, { ...input, parts: '2' }));
  const after = await written();
  expect(added(between.uses, after.uses), `${input.path} uses`).toEqual(
    added(before.uses, between.uses),
  );
  expect(added(between.audit, after.audit), `${input.path} audit`).toEqual(
    added(before.audit, between.audit),
  );
  if ('refused' in whole) expect(part, input.path).toEqual(whole);
  return { whole, part };
}

beforeAll(async () => {
  fx = await setup();
  // confidenceOf weighs age against now: the two reads must see the same now.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  narrow = { ...fx.asAgent, pathPrefix: 'notes' };
  const write = async (path: string, ...bodies: string[]) => {
    for (const [i, body] of bodies.entries()) {
      const done = await putFile(fx.ctx, fx.asA, { path, body, baseVersion: i });
      expect('improvement' in done).toBe(false);
    }
  };
  await write('notes/long.md', ONE, TWO);
  await write('notes/gone.md', ONE);
  await write('clients/acme/plan.md', ONE);
  await write('playbook/guide.md', ONE);
  const q = (query: ReturnType<typeof sql>) => fx.admin.execute(query);
  // clients/acme is restricted, and nobody was given it: only an admin reads it.
  await q(sql`update nodes set access = 'restricted'
               where workspace_id = ${fx.kenso} and path = 'clients/acme'`);
  await q(sql`update nodes set deleted_at = now()
               where workspace_id = ${fx.kenso} and path = 'notes/gone.md'`);
  await q(sql`update nodes set kind = 'skill'
               where workspace_id = ${fx.kenso} and path = 'playbook'`);
}, 120_000);
afterAll(async () => {
  vi.useRealTimers();
  await fx?.close();
});

describe('a read of parts', () => {
  it('is the read of the whole file with less of its body, and writes the same rows', async () => {
    for (const caller of [fx.asA, fx.asAgent, narrow]) {
      const { whole, part } = await both(caller, { path: 'notes/long.md' });
      if (!('file' in whole)) throw new Error(`not read: ${whole.refused}`);
      expect(whole.file).toMatchObject({ version: 2, body: TWO });
      expect(whole.file.parts).toBeUndefined();
      expect(part).toEqual({
        file: { ...whole.file, body: second('second'), parts: { shown: '2', of: 10 } },
      });
    }
  });

  it('of a version is that version, in its own parts', async () => {
    const { whole, part } = await both(fx.asA, { path: 'notes/long.md', version: 1 });
    expect(whole).toMatchObject({ file: { version: 1, body: ONE } });
    expect(part).toMatchObject({
      file: { version: 1, body: second('first'), parts: { shown: '2', of: 10 } },
    });
  });

  it('is refused as the read of the whole file is', async () => {
    const refused = async (caller: Caller, input: { path: string; version?: number }) =>
      (await both(caller, input)).part;
    expect(await refused(fx.asB, { path: 'clients/acme/plan.md' })).toEqual({
      refused: 'not_found',
    });
    expect(await refused(narrow, { path: 'clients/acme/plan.md' })).toEqual({
      refused: 'insufficient_scope',
    });
    expect(await refused(fx.asA, { path: 'notes/gone.md' })).toEqual({ refused: 'not_found' });
    expect(await refused(fx.asA, { path: 'notes/none.md' })).toEqual({ refused: 'not_found' });
    expect(await refused(fx.asA, { path: 'notes/long.md', version: 9 })).toEqual({
      refused: 'not_found',
    });
    expect(await refused(fx.asAInOther, { path: 'notes/long.md' })).toEqual({
      refused: 'not_found',
    });
    const noRead = { ...fx.asAgent, scopes: [] };
    expect(await refused(noRead, { path: 'notes/long.md' })).toEqual({
      refused: 'insufficient_scope',
    });
  });

  it('is the whole file for parts the file does not have, or named last first', async () => {
    for (const parts of ['40+41', '11', '0', '7-3', '1-10']) {
      const file = await getFile(fx.ctx, fx.asA, { path: 'notes/long.md', parts });
      expect(file.body, parts).toBe(TWO);
      expect(file.parts, parts).toBeUndefined();
    }
    // What the file still has of them, when it has some.
    expect(await getFile(fx.ctx, fx.asA, { path: 'notes/long.md', parts: '2+40' })).toMatchObject({
      body: second('second'),
      parts: { shown: '2', of: 10 },
    });
    await expect(
      getFile(fx.ctx, fx.asA, { path: 'notes/long.md', parts: 'two' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it("is the whole file for a skill's file: it is instructions", async () => {
    const { whole, part } = await both(fx.asA, { path: 'playbook/guide.md' });
    expect(whole).toMatchObject({ file: { body: ONE } });
    expect(part).toEqual(whole);
    // With a verdict too, which is recorded once, on the skill.
    const rated = await getFile(fx.ctx, fx.asA, {
      path: 'playbook/guide.md',
      parts: '2',
      feedback: 'useful',
    });
    expect(rated.body).toBe(ONE);
    expect(rated.parts).toBeUndefined();
  });
});
