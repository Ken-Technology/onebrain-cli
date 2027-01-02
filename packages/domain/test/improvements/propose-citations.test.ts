// A citation ref that is an id our own code made is stored as given, so no rule can break it; any
// other ref is still redacted.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import { redact } from '../../src/redaction/index.ts';
import { type Fixture, setup, storeProposal } from './fixture.ts';

let fx: Fixture;

beforeAll(async () => {
  fx = await setup();
  // docs exists and is a review folder before the agent writes into it.
  await putFile(fx.ctx, fx.asA, { path: 'docs/readme.md', body: 'Docs', baseVersion: 0 });
  await fx.setPolicy('docs', 'review');
});
afterAll(async () => {
  await fx.close();
});

// A UUID ending in a Luhn-valid digit run (42-424242424242), which the card rule masked until a
// card had to stand alone.
const uuidWithACardRun = () => `${randomUUID().slice(0, 19)}8c42-424242424242`;

const citationsOf = async (written: { improvement: { id: string } }) => {
  const [row] = await fx.admin.execute<{ citations: unknown }>(
    sql`select citations from improvements where id = ${written.improvement.id}`,
  );
  return row?.citations;
};

describe('citation refs', () => {
  it('keeps a UUID with a card-like digit run, and still redacts other refs', async () => {
    const id = uuidWithACardRun();
    const secret = `${'sk_live_'}${'51Habc123def456ghi789jkl'}`;
    const written = await storeProposal(fx.ctx, fx.asAgent, {
      path: 'docs/uuid-cited.md',
      body: 'cited',
      baseVersion: 0,
      citations: [
        { kind: 'memory', ref: id },
        { kind: 'file', ref: `docs/a.md ${secret}` },
      ],
    });
    expect(await citationsOf(written)).toEqual([
      { kind: 'memory', ref: id },
      { kind: 'file', ref: 'docs/a.md [redacted:secret]' },
    ]);
    // The UUID is not counted as a redaction.
    const [audit] = await fx.admin.execute<{ detail: { redacted?: Record<string, number> } }>(sql`
      select detail from audit_events where action = 'improvement.create' and resource_id = ${written.improvement.id}`);
    expect(audit?.detail.redacted).toEqual({ secret: 1 });
  });

  it('counts what it masks in the title and the reason in the audit detail (hardening 17)', async () => {
    const written = await storeProposal(fx.ctx, fx.asAgent, {
      path: 'docs/titled.md',
      body: 'plain body',
      baseVersion: 0,
      title: 'Ask jane.doe@example.com',
      why: 'Both jane.doe@example.com and john.roe@example.com said so',
    });
    const [audit] = await fx.admin.execute<{ detail: { redacted?: Record<string, number> } }>(sql`
      select detail from audit_events where action = 'improvement.create' and resource_id = ${written.improvement.id}`);
    expect(audit?.detail.redacted).toEqual({ email: 3 });
  });

  it('redacts a ref that only contains a UUID', async () => {
    const id = uuidWithACardRun();
    const ref = `see ${id}, card 4242 4242 4242 4242`;
    expect(redact(ref).text).toBe(`see ${id}, card [redacted:card]`);
    const written = await storeProposal(fx.ctx, fx.asAgent, {
      path: 'docs/uuid-in-text.md',
      body: 'cited',
      baseVersion: 0,
      citations: [{ kind: 'memory', ref }],
    });
    expect(await citationsOf(written)).toEqual([{ kind: 'memory', ref: redact(ref).text }]);
  });
});
