import { withPrincipal } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { getMemory } from '../../src/memories/get.ts';
import { remember } from '../../src/memories/remember.ts';
import { ensureFolder } from '../../src/tree/nodes.ts';
import { type Fixture, setup } from './fixture.ts';

vi.mock('../../src/redaction/index.ts', () => ({
  redact: (text: string) => {
    const hits = text.match(/sk_live_\w+/g) ?? [];
    return {
      text: text.replace(/sk_live_\w+/g, '[redacted:secret]'),
      found: hits.length > 0 ? { secret: hits.length } : {},
    };
  },
}));

let fx: Fixture;
beforeAll(async () => {
  fx = await setup();
  await withPrincipal(fx.ctx.db, fx.asA, (tx) => ensureFolder(tx, fx.asA, 'clients/acme'));
});
afterAll(() => fx?.close());

it('stores only the redacted text and puts kinds and counts in the audit event', async () => {
  // Built at run time: a secret-shaped literal cannot be committed.
  const key = `${'sk_live_'}${'51Habc123def456ghi789jkl'}`;
  const { memory } = await remember(fx.ctx, fx.asAgent, {
    text: `Deploy key is ${key}`,
    folder: 'clients/acme',
  });
  expect(memory.text).toBe('Deploy key is [redacted:secret]');
  expect((await getMemory(fx.ctx, fx.asA, { id: memory.id })).text).toBe(
    'Deploy key is [redacted:secret]',
  );
  const [audit] = await fx.admin.execute<{ detail: Record<string, unknown> }>(
    sql`select detail from audit_events where resource_id = ${memory.id} and action = 'memory.create'`,
  );
  expect(audit?.detail).toMatchObject({ redacted: { secret: 1 } });
  expect(JSON.stringify(audit?.detail)).not.toContain('sk_live');
});
