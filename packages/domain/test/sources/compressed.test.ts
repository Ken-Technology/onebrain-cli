// A captured session is compressed, then encrypted (format v2, DEV-16285): POST sources stores it
// several times smaller, every read gives back the text as sent, and who may read it does not
// change. On the memories fixture: a@test and b@test are editors of kenso.
import { randomUUID } from 'node:crypto';
import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptField } from '../../src/crypto/index.ts';
import { DomainError } from '../../src/errors.ts';
import { redact } from '../../src/redaction/index.ts';
import { createSource } from '../../src/sources/create.ts';
import { EXCERPT_LENGTH, getSource } from '../../src/sources/get.ts';
import { listSources } from '../../src/sources/list.ts';
import { type Fixture, setup } from '../memories/fixture.ts';

/** A session as the session-end hook sends it: one JSON record per line. */
const SESSION = `${Array.from({ length: 600 }, (_, i) =>
  JSON.stringify({
    type: i % 2 === 0 ? 'user' : 'assistant',
    timestamp: new Date(Date.UTC(2026, 10, 24, 9, 0, i)).toISOString(),
    cwd: '/home/dev/projects/acme-app',
    message: {
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Step ${i}: the renewal email for Acme went out twice; reading the job that sends it.`,
    },
  }),
).join('\n')}\n`;

let fx: Fixture;
let id = '';

beforeAll(async () => {
  fx = await setup();
  id = (
    await createSource(fx.ctx, fx.asA, { kind: 'session', visibility: 'private', content: SESSION })
  ).id;
}, 60_000);
afterAll(() => fx?.close());

const stored = async (sourceId: string) =>
  (
    await fx.admin.execute<{ content_enc: Buffer }>(
      sql`select content_enc from source_items where id = ${sourceId}`,
    )
  )[0]?.content_enc as Buffer;

/** What the call fails with, the id replaced: a hidden source must answer as a missing one. */
const refusal = (promise: Promise<unknown>, typed: string) =>
  promise.then(
    () => {
      throw new Error('Expected the call to fail');
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(DomainError);
      const { code, message } = error as DomainError;
      return JSON.parse(JSON.stringify({ code, message }).replaceAll(typed, '<typed>'));
    },
  );

describe('a session posted to sources', () => {
  it('is stored compressed, then encrypted: format v2, several times smaller than the text', async () => {
    const bytes = await stored(id);
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0x02, 0x00, 0x01]);
    expect(bytes.length).toBeLessThan(Buffer.byteLength(SESSION) / 4);
    expect(bytes.includes('renewal')).toBe(false);
  });

  it('reads back as it was sent, redacted: whole through decryptField, and its excerpt through GET sources/{id}', async () => {
    const text = await withPrincipal(fx.ctx.db, fx.asA, async (tx) =>
      decryptField(tx, fx.ctx, fx.kenso, 'source_items.content_enc', id, await stored(id)),
    );
    expect(text).toBe(redact(SESSION).text);
    expect(await getSource(fx.ctx, fx.asA, { id })).toMatchObject({
      id,
      visibility: 'private',
      excerpt: text.slice(0, EXCERPT_LENGTH),
      truncated: true,
    });
  });

  it('is found again by its keyed hash: the same session posted again is a duplicate', async () => {
    const again = await createSource(fx.ctx, fx.asA, {
      kind: 'session',
      visibility: 'private',
      content: SESSION,
    });
    expect([again.id, again.duplicate]).toEqual([id, true]);
  });

  it('stays private to its person: anyone else gets what a missing source gets, and never lists it', async () => {
    const random = randomUUID();
    const missing = await refusal(getSource(fx.ctx, fx.asB, { id: random }), random);
    expect(missing).toMatchObject({ code: 'not_found' });
    for (const caller of [fx.asB, fx.asAInOther]) {
      expect(await refusal(getSource(fx.ctx, caller, { id }), id)).toEqual(missing);
    }
    const listed = await listSources(fx.ctx, fx.asB, {});
    expect(listed.data.map((source) => source.id)).not.toContain(id);
  });
});
