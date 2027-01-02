/**
 * Queues a search-index rebuild for every workspace. Backups leave out chunks and embeddings,
 * so run this after a restore:  node deploy/rebuild-index.ts   (DATABASE_URL: admin connection)
 * It spans workspaces, so it runs as onebrain_owner like the migrate step and the bootstrap.
 */
import { fileURLToPath } from 'node:url';
import { createQueue, QUEUES, sendJob } from '../packages/core/src/index.ts';
import { closeDb, createDb } from '../packages/db/src/index.ts';

export async function queueRebuilds(databaseUrl: string): Promise<string[]> {
  const db = createDb(databaseUrl, { max: 1 });
  let ids: string[];
  try {
    ids = await db.transaction(async (tx) => {
      await tx.execute('set local role onebrain_owner');
      const rows = await tx.execute<{ id: string }>(
        'select id from workspaces order by created_at',
      );
      return rows.map((row) => row.id);
    });
  } finally {
    await closeDb(db);
  }
  const boss = createQueue(databaseUrl);
  await boss.start();
  try {
    for (const workspaceId of ids) {
      await sendJob(boss, QUEUES.rebuildIndex, { workspaceId });
    }
  } finally {
    await boss.stop({ graceful: true });
  }
  return ids;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set');
  }
  const ids = await queueRebuilds(databaseUrl);
  console.log(`Queued a rebuild for ${ids.length} workspaces`);
}
