import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { withWorkspaceWorker } from '@onebrain/db';
import {
  MASK_RULES_HEADER,
  type MaskParts,
  type PostSource,
  uploadSession,
} from '@useonebrain/sdk';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { DomainError } from '../../src/errors.ts';
import { redact, redactInParts, rulesFingerprint, sourceMask } from '../../src/redaction/index.ts';
import { createSource } from '../../src/sources/create.ts';
import {
  countCutCandidates,
  edgesOf,
  readBriefly,
  seamKeepsSecret,
  seamsOf,
} from '../../src/sources/cut-candidates.ts';
import type { Ctx } from '../../src/types.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';

// DEV-37367. A session over the cap arrives in parts, each its own source, and createSource masks
// each part by itself. A client that masks the whole session before it cuts it sends parts that
// hold no secret the whole text gives away. Here against createSource itself: what is stored of a
// session, that the same session captured again adds no row, also after a capture that stopped in
// its middle, and what a session an older client stored comes to when it is captured again.

const MAX = 2_000;
const RULES = { toolOutput: true };
const mask: MaskParts = (text, cuts) => redactInParts(text, cuts, RULES).parts;
// Longer than its mask, so no part grows when it is masked (packages/sdk/test/mask-parts.test.ts
// has a part that does).
const password = ['Zx9q', 'Lm27', 'vTrb', 'Qm4w', 'Nb81', 'kLop'].join('');
const notes = (from: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `Line ${from + i}: we looked at how the tunnel reaches the API.\n`,
  ).join('');

/** A session of five parts or so, with single-line secrets in each part. */
const plain = (seed: string) =>
  Array.from({ length: 10 }, (_, i) =>
    [
      notes(i * 20, 12).replaceAll('Line', `Line ${seed}`),
      `export DB_PASSWORD="${password}${seed}${i}"\n`,
      `Mail owner${i}@example.com.\n`,
    ].join(''),
  ).join('');

/** `head`, then a table of logins whose header ends where the first part does, then `tail`. */
function cutUnderHeader(seed: string) {
  // Lines of its own, or its parts without the table would be those of another test's session.
  const own = (from: number, count: number) =>
    notes(from, count).replaceAll('Line', `Line ${seed}`);
  const header = '| Host | User | Password |\n|---|---|---|\n';
  const first = `${own(0, Math.floor((MAX - header.length) / own(0, 1).length))}${header}`;
  const rows = `| web-1 | deploy | ${password}${seed} |\n| web-2 | deploy | ${password}${seed}2 |\n\n`;
  return { first, session: `${first}${rows}${own(500, 40)}` };
}

describe('a session stored in parts', () => {
  let fx: Fixture;
  let ctx: Ctx;
  beforeAll(async () => {
    fx = await setup();
    ctx = { ...fx.ctx, env: { ...fx.ctx.env, SOURCE_MAX_BYTES: MAX } };
  });
  afterAll(() => fx?.close());

  /**
   * POST sources as the route answers it, its rules named with every answer, and the parts it
   * stored, in order.
   */
  const server = (ref: string, options: { dropAt?: number } = {}) => {
    const stored: { id: string; duplicate: boolean; ref: string }[] = [];
    const post: PostSource = async (content, part) => {
      if (part && part.n === options.dropAt) throw new TypeError('fetch failed');
      const headers = { [MASK_RULES_HEADER]: await rulesFingerprint() };
      try {
        const externalRef = part ? `${ref}#part-${part.n}` : ref;
        const source = await createSource(ctx, fx.asA, {
          kind: 'session',
          externalRef,
          content: new TextDecoder().decode(content),
        });
        if (part) stored.push({ id: source.id, duplicate: source.duplicate, ref: externalRef });
        return { data: source as never, response: new Response(null, { status: 201, headers }) };
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        const body = { error: { code: error.code, message: error.message, ...error.extra } };
        const status = error.code === 'source_too_large' ? 413 : 400;
        return { error: body, response: new Response(null, { status, headers }) };
      }
    };
    return { post, stored };
  };
  const capture = async (session: string, ref: string, masks?: MaskParts, dropAt?: number) => {
    const fake = server(ref, dropAt === undefined ? {} : { dropAt });
    const outcome = await uploadSession({
      bytes: new TextEncoder().encode(session),
      post: fake.post,
      ...(masks ? { mask: async () => ({ rules: await rulesFingerprint(), parts: masks }) } : {}),
    });
    if ('whole' in outcome) throw new Error('not sent in parts');
    expect(outcome.refused).toEqual([]);
    return fake.stored;
  };
  /** The stored text of each source, in the order given. */
  const textsOf = async (ids: string[]) => {
    const texts: string[] = [];
    for (const id of ids) {
      const [row] = await fx.admin.execute<{ content_enc: Buffer }>(
        sql`select content_enc from source_items where id = ${id}`,
      );
      texts.push(
        await fx.admin.transaction((tx) =>
          decryptField(
            tx,
            ctx,
            fx.kenso,
            'source_items.content_enc',
            id,
            row?.content_enc as Buffer,
          ),
        ),
      );
    }
    return texts;
  };
  const rows = async () =>
    Number(
      (await fx.admin.execute<{ n: string }>(sql`select count(*) as n from source_items`))[0]?.n,
    );

  it('masks a source as sourceMask does: what a client that names the same rules masks by', async () => {
    // A client masks a long session itself only for a server that names its own rules
    // (rulesFingerprint), so a source must be masked by the redactor those are of, and as
    // sourceMask asks it to: a tool's output, a person's address, a hash that says it is one.
    const text = [
      notes(0, 3),
      `Ran valkey-cli -h cache-1 -a ${password} ping\n`,
      'The password rotation is due on Friday. Mail ada@northwind.example about it.\n',
      `export DB_PASSWORD="${password}9"\n`,
      `sha256:${'0123456789abcdef'.repeat(4)}\n`,
      `| Host | User | Password |\n|---|---|---|\n| web-1 | deploy | ${password}7 |\n`,
      `token ${'9f8e7d6c5b4a39281706f5e4d3c2b1a0'.repeat(2)}\n`,
    ].join('');
    const { id } = await createSource(ctx, fx.asA, { kind: 'session', content: text });
    const [stored] = await textsOf([id]);
    const own = await sourceMask();
    expect(stored).toBe(own.parts(text, [])[0]);
    expect(stored).not.toBe(text);
    expect(stored).not.toContain(password);
    expect(own.rules).toBe(await rulesFingerprint());
  }, 120_000);

  it('is stored masked as the whole session is, where a table is cut right under its header', async () => {
    const { first, session } = cutUnderHeader('a');
    const whole = redact(session, RULES).text;
    expect(whole).not.toContain(password);

    const stored = await capture(session, 'table-a', mask);
    expect(stored.length).toBeGreaterThan(1);
    const texts = await textsOf(stored.map((one) => one.id));
    expect(texts[0]).toBe(first);
    expect(texts.join('')).toBe(whole);
    expect(stored.map((one) => one.ref)).toEqual(stored.map((_, i) => `table-a#part-${i + 1}`));
  }, 120_000);

  it('keeps the password of such a table when the client cut first: the server alone cannot know', async () => {
    const { session } = cutUnderHeader('b');
    const stored = await capture(session, 'table-b');
    const texts = await textsOf(stored.map((one) => one.id));
    expect(texts.join('')).toContain(`${password}b`);
    expect(texts.join('')).not.toBe(redact(session, RULES).text);
  }, 120_000);

  it('gives one copy of each part when the same session is captured again', async () => {
    const { session } = cutUnderHeader('c');
    const first = await capture(session, 'table-c', mask);
    expect(first.every((one) => !one.duplicate)).toBe(true);
    const before = await rows();
    const again = await capture(session, 'table-c', mask);
    expect(again.map((one) => one.id)).toEqual(first.map((one) => one.id));
    expect(again.every((one) => one.duplicate)).toBe(true);
    expect(again.map((one) => one.ref)).toEqual(first.map((one) => one.ref));
    expect(await rows()).toBe(before);
  }, 120_000);

  it('gives one copy of each part when a capture that was cut off is run again', async () => {
    const session = plain('d');
    const before = await rows();
    const fake = server('plain-d', { dropAt: 3 });
    await expect(
      uploadSession({
        bytes: new TextEncoder().encode(session),
        post: fake.post,
        mask: sourceMask,
      }),
    ).rejects.toThrow('fetch failed');
    expect(fake.stored).toHaveLength(2);

    const again = await capture(session, 'plain-d', mask);
    expect(again.length).toBeGreaterThan(3);
    expect(again.map((one) => one.duplicate)).toEqual(again.map((_, index) => index < 2));
    expect(again.slice(0, 2).map((one) => one.id)).toEqual(fake.stored.map((one) => one.id));
    expect(await rows()).toBe(before + again.length);
    expect((await textsOf(again.map((one) => one.id))).join('')).toBe(redact(session, RULES).text);
  }, 120_000);

  it('knows the parts an older client stored, where no rule reads over a cut', async () => {
    const session = plain('e');
    const old = await capture(session, 'plain-e');
    const before = await rows();
    const now = await capture(session, 'plain-e', mask);
    expect(now.map((one) => one.id)).toEqual(old.map((one) => one.id));
    expect(now.every((one) => one.duplicate)).toBe(true);
    expect(await rows()).toBe(before);
  }, 120_000);

  it('stores anew, masked, only the parts an older client stored with a secret in clear, and leaves those rows as they are', async () => {
    const { session } = cutUnderHeader('f');
    const old = await capture(session, 'table-f');
    const oldTexts = await textsOf(old.map((one) => one.id));
    const leaking = oldTexts.map((text) => text.includes(password));
    expect(leaking.filter(Boolean)).toHaveLength(1);

    const now = await capture(session, 'table-f', mask);
    expect(now).toHaveLength(old.length);
    // The parts that were masked the same are the rows already there; the one with the password
    // in clear is a new row, with the same ref, and the old row is not changed.
    expect(now.map((one) => one.duplicate)).toEqual(leaking.map((leaks) => !leaks));
    expect(now.map((one) => one.ref)).toEqual(old.map((one) => one.ref));
    expect((await textsOf(now.map((one) => one.id))).join('')).toBe(redact(session, RULES).text);
    expect(await textsOf(old.map((one) => one.id))).toEqual(oldTexts);
  }, 120_000);

  it('counts the cuts that look to have gone through a secret, by the parts as stored, and changes nothing', async () => {
    // What the tests above stored: two sessions an older client cut under a table's header
    // (table-b, table-f), the others masked whole first or with nothing over a cut.
    // And one the hook's sender stored: its first part has the bare ref, the second `#part-2`.
    const hook = cutUnderHeader('g');
    for (const [externalRef, content] of [
      ['claude-code:g', hook.first],
      ['claude-code:g#part-2', hook.session.slice(hook.first.length, hook.first.length + 600)],
      // Not a part of it: another session, whose ref only starts the same.
      ['claude-code:gg', plain('h').slice(0, 600)],
    ] as const) {
      await createSource(ctx, fx.asA, { kind: 'session', externalRef, content });
    }
    const before = await fx.admin.execute(
      sql`select id, content_hash, external_ref from source_items order by id`,
    );
    // The command runs as the worker; here the connection that owns the test database.
    const found = await countCutCandidates({ db: fx.admin, keys: ctx.keys }, fx.kenso);
    expect(found.sessions).toBe(7);
    expect(found.seams).toBeGreaterThan(15);
    const refs = async (id: string) =>
      (
        await fx.admin.execute<{ external_ref: string }>(
          sql`select external_ref from source_items where id = ${id}`,
        )
      )[0]?.external_ref;
    const cuts = await Promise.all(
      found.candidates.map(async (one) => `${await refs(one.before)} ${await refs(one.after)}`),
    );
    expect(cuts.sort()).toEqual([
      'claude-code:g claude-code:g#part-2',
      'table-b#part-1 table-b#part-2',
      'table-f#part-1 table-f#part-2',
    ]);
    // Of table-f's two second parts, the one the older client stored, with the password in it.
    const leaking = found.candidates.map((one) => one.after);
    expect(leaking).toHaveLength(3);
    for (const text of await textsOf(leaking)) expect(text).toContain(password);
    expect(
      await fx.admin.execute(
        sql`select id, content_hash, external_ref from source_items order by id`,
      ),
    ).toEqual(before);
  }, 120_000);

  it('looks the part before a part up in the ref index as the worker, under row-level security, and counts the same there', async () => {
    const worker = fx.worker();
    await fx.admin.execute(sql`analyze source_items`);
    const plan = await withWorkspaceWorker(worker, fx.kenso, async (tx) => {
      await tx.execute(
        sql`select set_config('enable_seqscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`,
      );
      const rows = await tx.execute(sql`explain (format json) ${seamsOf(fx.kenso, '', undefined)}`);
      const cell = Object.values(rows[0] as Record<string, unknown>)[0];
      return (typeof cell === 'string' ? JSON.parse(cell) : cell) as {
        Plan: Record<string, unknown>;
      }[];
    });
    // The two lookups of the part before: `#part-<n - 1>`, and the bare ref for a second part.
    const lookups: { index: unknown; cond: string }[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (node['Relation Name'] === 'source_items' && node.Alias !== 'one') {
        lookups.push({ index: node['Index Name'], cond: String(node['Index Cond']) });
      }
      for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
    };
    walk((plan[0] as { Plan: Record<string, unknown> }).Plan);
    expect(lookups).toHaveLength(2);
    for (const lookup of lookups) {
      expect(lookup.index).toBe('source_items_ref_idx');
      expect(lookup.cond).toMatch(/external_ref = parts\.(previous|base)/);
    }
    const pairs = (found: { before: string; after: string }[]) =>
      found.map((one) => `${one.before} ${one.after}`).sort();
    const asOwner = await countCutCandidates({ db: fx.admin, keys: ctx.keys }, fx.kenso);
    const asWorker = await countCutCandidates({ db: worker, keys: ctx.keys }, fx.kenso);
    expect(asWorker.sessions).toBe(asOwner.sessions);
    expect(asWorker.seams).toBe(asOwner.seams);
    expect(pairs(asWorker.candidates)).toEqual(pairs(asOwner.candidates));
    expect(asWorker.candidates).toHaveLength(3);
  }, 120_000);

  it('counts the same cuts read one ref at a time, in read-only batches, and goes on after the source it is told', async () => {
    const deps = { db: fx.admin, keys: ctx.keys };
    const all = await countCutCandidates(deps, fx.kenso);
    const pairs = (found: { before: string; after: string }[]) =>
      found.map((one) => `${one.before} ${one.after}`).sort();
    // Each batch: where the count is after it, and what it found.
    const batches: { last: string | null; found: string[] }[] = [];
    const small = await countCutCandidates(deps, fx.kenso, {
      batch: 1,
      onBatch: (soFar, found) => batches.push({ last: soFar.last, found: pairs(found) }),
    });
    expect(small.sessions).toBe(all.sessions);
    expect(small.seams).toBe(all.seams);
    expect(pairs(small.candidates)).toEqual(pairs(all.candidates));
    expect(batches.length).toBeGreaterThan(20);
    expect(batches.flatMap((one) => one.found).sort()).toEqual(pairs(all.candidates));

    // Stopped after any batch, the count goes on after the source that batch ended at, and finds
    // what the batches after it found: nothing twice, nothing left out.
    for (const at of [3, Math.floor(batches.length / 2), batches.length - 2]) {
      const rest = await countCutCandidates(deps, fx.kenso, {
        batch: 1,
        after: batches[at]?.last as string,
      });
      expect(pairs(rest.candidates)).toEqual(
        batches
          .slice(at + 1)
          .flatMap((one) => one.found)
          .sort(),
      );
    }
    await expect(
      countCutCandidates(deps, fx.kenso, { after: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  }, 120_000);

  it('reads in transactions that can change nothing and end a statement that runs over its time', async () => {
    const code = (error: unknown) =>
      ((error as { cause?: { code?: string } }).cause ?? (error as { code?: string })).code;
    const rows = await readBriefly(fx.admin, fx.kenso, 5_000, (tx) =>
      tx.execute<{ only: string; time: string }>(
        sql`select current_setting('transaction_read_only') as only,
                   current_setting('statement_timeout') as time`,
      ),
    );
    expect(rows[0]).toEqual({ only: 'on', time: '5s' });
    const written = await readBriefly(fx.admin, fx.kenso, 5_000, (tx) =>
      tx.execute(sql`delete from source_items where workspace_id = ${fx.kenso}`),
    ).catch(code);
    expect(written).toBe('25006'); // read_only_sql_transaction
    const slow = await readBriefly(fx.admin, fx.kenso, 50, (tx) =>
      tx.execute(sql`select pg_sleep(2)`),
    ).catch(code);
    expect(slow).toBe('57014'); // query_canceled
    // Neither setting outlives its transaction.
    const [after] = await fx.admin.execute<{ only: string; time: string }>(
      sql`select current_setting('transaction_read_only') as only,
                 current_setting('statement_timeout') as time`,
    );
    expect(after).toEqual({ only: 'off', time: '0' });
  }, 120_000);

  it('stores a line that fits the cap only as it is once, whether an older client or this one sends it first', async () => {
    // Masked, the line is over the cap: the server measures what it is sent, and stores the line
    // an older client sends. This client sends it as it is too, since the server alone masks it
    // as the whole session does, so it is the same part, with the same ref (the second check of
    // pull request #1137).
    const long = (seed: string) =>
      `Logins of ${seed}: ${Array.from({ length: 112 }, (_, i) => `pw: ${['aB3', seed, String(i), 'xY9k'].join('')}`).join(' ; ')}\n`;
    const session = (seed: string) =>
      `${notes(0, 20).replaceAll('Line', `Line ${seed}`)}${long(seed)}${notes(40, 20).replaceAll('Line', `Line ${seed}`)}`;
    expect(Buffer.byteLength(long('i'))).toBeLessThan(MAX);
    expect(Buffer.byteLength(redact(long('i'), RULES).text)).toBeGreaterThan(MAX);

    for (const [seed, first, second] of [
      ['i', undefined, mask],
      ['j', mask, undefined],
    ] as const) {
      const one = await capture(session(seed), `long-${seed}`, first);
      expect(one.every((part) => !part.duplicate)).toBe(true);
      const before = await rows();
      const two = await capture(session(seed), `long-${seed}`, second);
      expect(two.map((part) => part.id)).toEqual(one.map((part) => part.id));
      expect(two.every((part) => part.duplicate)).toBe(true);
      expect(two.map((part) => part.ref)).toEqual(one.map((part) => part.ref));
      expect(await rows()).toBe(before);
      const stored = (await textsOf(one.map((part) => part.id))).join('');
      expect(stored).toBe(redact(session(seed), RULES).text);
      expect(stored).not.toContain('xY9k');
    }
  }, 120_000);
});

describe('a cut read by the parts as stored', () => {
  const header = `${notes(0, 5)}| Host | User | Password |\n|---|---|---|\n`;
  const rows = `| web-1 | deploy | ${password} |\n\n${notes(40, 5)}`;

  it('finds the rows of a table under its header in the part before', () => {
    expect(seamKeepsSecret(header, rows)).toBe(true);
    expect(seamKeepsSecret(notes(0, 5), rows)).toBe(false);
  });

  it('keeps the two sides of a part without the part itself, which a slice would hold in memory whole', () => {
    // The count keeps the sides of the last parts it read (the hosted review of the fix round):
    // 64 of them were 64 whole bodies of up to 8 MB each. Here 20 bodies of 2 MB.
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc') as () => void;
    const body = (i: number) => Buffer.from(`${i} ${notes(0, 40_000)}`).toString();
    expect(body(0).length).toBeGreaterThan(2_000_000);
    collect();
    const before = process.memoryUsage().heapUsed;
    const kept = Array.from({ length: 20 }, (_, i) => edgesOf(body(i)));
    collect();
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(10_000_000);
    expect(kept[19]?.last.endsWith(notes(39_999, 1))).toBe(true);
    expect(kept[19]?.first.startsWith('19 Line 0:')).toBe(true);
  });

  it("reads under the session's head that a later part starts with, also one longer than it reads", () => {
    // Codex: the session_meta line, with the client's instructions. Gemini CLI: the session's ids.
    const codex = `${JSON.stringify({
      type: 'session_meta',
      payload: { id: 'c-1', cwd: '/work/acme', instructions: 'Follow the plan. '.repeat(1_500) },
    })}\n`;
    expect(codex.length).toBeGreaterThan(20_000);
    const gemini = `${JSON.stringify({ sessionId: 's-1', projectHash: 'ab12' })}\n`;
    for (const head of [codex, gemini]) {
      expect(seamKeepsSecret(header, head + rows)).toBe(true);
      expect(seamKeepsSecret(notes(0, 5), head + rows)).toBe(false);
    }
    // A first line that is no head is the part's own text.
    expect(
      seamKeepsSecret(`${notes(0, 5)}| Host | User | Password |\n`, `|---|---|---|\n${rows}`),
    ).toBe(true);
  });
});
