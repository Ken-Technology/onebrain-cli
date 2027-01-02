// DEV-39687: an erasure never changes where a memory is filed. The router files by the repository
// on a folder map line and on the source, so both keep their names; who may read what is decided
// by the folder, and a name taken off would send a restricted folder's memories to the landing one.
import { randomUUID } from 'node:crypto';
import { withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptField } from '../../src/crypto/index.ts';
import { runErasure } from '../../src/erasure/run.ts';
import { putFolderMap } from '../../src/folder-map/index.ts';
import { routeLoopSave } from '../../src/folder-map/route.ts';
import { putSession } from '../../src/messages/sessions.ts';
import { createSource } from '../../src/sources/create.ts';
import { type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { type MapFolders, mapFolders } from './helpers.ts';

let fx: LoopFixture;
let folders: MapFolders;
beforeAll(async () => {
  fx = await loopFixture();
  folders = await mapFolders(fx);
  await putFolderMap(fx.ctx, fx.asAdmin, {
    landing: 'inbox',
    entries: [
      {
        folder: 'finance',
        description: 'investors',
        repos: ['mia-tern-legal', 'billing'],
        similarity: false,
      },
    ],
  });
});
afterAll(() => fx?.close());

/** Where the loop files what the stored source yields: the columns loop/merge.ts reads. */
async function filed(sourceId: string) {
  const [row] = await fx.sql`
    select folder_node_id, repo, captured_by, captured_prefix from source_items
     where id = ${sourceId}`;
  return withLoop(fx.deps.db, fx.kenso, (tx) =>
    routeLoopSave(tx, {
      sourceFolderId: row?.folder_node_id,
      repo: row?.repo,
      saver: row?.captured_by,
      prefix: row?.captured_prefix,
      vector: null,
    }),
  );
}

async function erase(name: string) {
  const id = randomUUID();
  const term = await fx.admin.transaction(async (tx) =>
    Buffer.from(await encryptField(tx, fx.ctx, fx.kenso, 'erasures.term_enc', id, name)),
  );
  await fx.admin.execute(sql`
    insert into erasures (id, workspace_id, requested_by, term_kind, term_enc)
    values (${id}, ${fx.kenso}, ${fx.adminId}, 'name', ${term})`);
  await runErasure(
    { db: fx.worker, keys: fx.keys, env: fx.deps.env },
    { workspaceId: fx.kenso, erasureId: id },
  );
  const [done] = await fx.sql`select state from erasures where id = ${id}`;
  expect(done?.state).toBe('done');
}

describe('where a memory is filed after an erasure', () => {
  it.each([
    ['a name the repository holds', 'Mia Tern', 'mia-tern-legal'],
    ['a name that only reads like part of a word in it', 'Li Ng', 'billing'],
  ])('is where it was before, for %s', async (_, name, repo) => {
    const source = await createSource(fx.ctx, fx.asAdmin, {
      kind: 'session',
      folder: 'sessions',
      content: `user: work in ${repo}`,
      repo,
    });
    // An agent's session in the same repository: its repository is masked, and files nothing.
    await putSession(
      fx.ctx,
      { ...fx.asAdmin, agentMessages: true },
      { harness: 'claude-code', session: randomUUID(), repo, state: 'working' },
    );
    const finance = { folderId: folders.finance, path: 'finance', route: 'repo' };
    expect(await filed(source.id)).toEqual(finance);

    await erase(name);

    expect(await filed(source.id)).toEqual(finance);
    const [session] = await fx.sql`
      select repo from agent_sessions where workspace_id = ${fx.kenso} order by started_at desc limit 1`;
    expect(session?.repo).toContain('[erased]');
  });
});
