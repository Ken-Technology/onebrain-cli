// A message that waits for its check against the access rules, and what happens to its text while the
// model is asked: an erasure takes a name out of it, or the workspace's key is revoked (DEV-37742). It is
// found by the words that are written when it is delivered, readable ones: they are those of its text as it
// stands then, and there are none once the key is revoked.
import { randomUUID } from 'node:crypto';
import type { Caller } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { deleteSearchData, revokeWorkspaceKey } from '../../src/lifecycle/revoke.ts';
import { checkMessages, putSession, sendMessage } from '../../src/messages/index.ts';
import type { LoopDeps, WorkerDeps } from '../../src/types.ts';
import { answer, type CheckFixture, checkFixture, entry } from '../access-rules/check-fixture.ts';

let fx: CheckFixture;
let deps: WorkerDeps & { queue: LoopDeps['queue'] };
beforeAll(async () => {
  fx = await checkFixture();
  deps = { db: fx.worker, keys: fx.keys, env: fx.deps.env, queue: fx.deps.queue };
  await fx.sql`update workspaces set agent_messages = true`;
  await fx.rule('Salaries');
}, 120_000);
afterAll(() => fx?.close());

const session = (by: Caller, name: string) =>
  putSession(fx.ctx, by, { harness: 'claude-code', session: name, state: 'working' });

/**
 * Asks a teammate's agent `text` and checks it: `meanwhile` runs while the model is asked. A question,
 * as its delivery hashes nothing: only its text has the key read.
 */
async function checked(text: string, meanwhile: () => Promise<unknown>) {
  const from = await session(fx.asA, `from-${randomUUID()}`);
  const to = await session(fx.asB, `to-${randomUUID()}`);
  const [sent] = await sendMessage(fx.ctx, fx.asA, {
    from: from.address,
    to: to.address,
    text,
    needsReply: true,
  });
  expect(sent?.state).toBe('checking');
  fx.provider.script([answer(entry(1, []))]);
  fx.whileAsked(meanwhile);
  await checkMessages(deps, fx.deps, fx.kenso);
  fx.deps.provider = () => fx.provider;
  return fx.one<{ state: string; words: string | null }>(sql`
    select m.state, w.stems::text as words
      from agent_messages m left join agent_message_words w on w.id = m.id
     where m.id = ${sent?.id}`);
}

it('is found by nothing an erasure took out of it while the model was asked', async () => {
  const id = randomUUID();
  const { state, words } = await checked('Uma Reyes signs the renewal in May.', async () => {
    const term = await fx.admin.transaction((tx) =>
      encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, 'Uma Reyes'),
    );
    await fx.admin.execute(sql`
      insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
      values (${id}, ${fx.kenso}, ${fx.adminId}, 'name', ${Buffer.from(term)})`);
    await runErasure(deps, { workspaceId: fx.kenso, erasureId: id });
  });
  expect(await fx.one(sql`select state from erasures where id = ${id}`)).toEqual({ state: 'done' });
  expect(state).toBe('ready');
  expect(words).toContain('renew');
  expect(words).not.toMatch(/uma|rey/);
});

// Last in the file: it revokes the key.
it('leaves no words when the key was revoked while the model was asked', async () => {
  const { state, words } = await checked('The renewal is signed.', async () => {
    await revokeWorkspaceKey(fx.ctx, fx.asAdmin);
    await deleteSearchData(fx.worker, fx.kenso);
  });
  expect(state).toBe('checking');
  expect(words).toBeNull();
});
