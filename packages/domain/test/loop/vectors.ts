import { type Caller, withLoop } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { putFile } from '../../src/files/put.ts';
import type { Candidate } from '../../src/loop/extract.ts';
import { saveLoopMemory } from '../../src/loop/save.ts';
import { type LoopFixture, setEmbedding } from './helpers.ts';

/**
 * Places memories and files near or far from each other for the loop's tests. The fake embedder
 * makes a vector from a hash of the text, so two texts about the same thing get unrelated vectors.
 * These helpers run the real chunk job and then give the chunks a vector the test chose
 * (axisVector in helpers.ts). Everything happens in the fixture's workspace, kenso.
 */

type Owner = { kind: 'memory' | 'file_version'; id: string };

/**
 * Runs the chunk job for a memory or a file version with `vector` as its embedder's answer, so each
 * chunk gets its vector once, as the worker writes it, then gives every chunk `vector` under the
 * workspace's own model (a no-op while that model is the fake's).
 */
export async function embedAt(fx: LoopFixture, owner: Owner, vector: number[]): Promise<void> {
  await fx.index(owner, vector);
  await setEmbedding(fx.sql, fx.kenso, owner, vector);
}

/**
 * Writes a new file through core's putFile as `caller` (the admin unless given; a path under me/
 * is that caller's own), and places its first version at `vector`. Throws when the write became a
 * proposal instead of a version.
 */
export async function fileAt(
  fx: LoopFixture,
  path: string,
  vector: number[],
  options: { body?: string; caller?: Caller } = {},
): Promise<{ nodeId: string; version: number; versionId: string }> {
  const written = await putFile(fx.ctx, options.caller ?? fx.asAdmin, {
    path,
    body: options.body ?? `# ${path}\n\nNotes on ${path}.`,
    baseVersion: 0,
  });
  if (!('version' in written)) throw new Error(`fileAt: ${path} became a proposal, not a version`);
  const { id: versionId } = await fx.one<{ id: string }>(
    sql`select id from file_versions where node_id = ${written.id} and version = ${written.version}`,
  );
  await embedAt(fx, { kind: 'file_version', id: versionId }, vector);
  return { nodeId: written.id, version: written.version, versionId };
}

/**
 * A memory saved by the loop as one-brain, the way merge saves an extracted one: from a new session
 * source in `folderNodeId`, or private to `ownerPrincipalId` (a@test unless given) when the folder
 * is null, and placed at `vector`. Answers its id. The text must be new in that place: the same
 * text twice is one memory.
 */
export async function memoryAt(
  fx: LoopFixture,
  place: { folderNodeId: string | null; ownerPrincipalId?: string },
  text: string,
  vector: number[],
  kind: Candidate['kind'] = 'fact',
): Promise<string> {
  const ownerPrincipalId = place.folderNodeId ? null : (place.ownerPrincipalId ?? fx.a);
  const sourceItemId = await fx.addSource(`assistant: ${text}`, {
    folderId: place.folderNodeId,
    ...(ownerPrincipalId ? { owner: ownerPrincipalId } : {}),
  });
  const { memoryId } = await withLoop(fx.deps.db, fx.kenso, (tx, agentId) =>
    saveLoopMemory(tx, fx.deps, agentId, {
      text,
      kind,
      folderNodeId: place.folderNodeId,
      ownerPrincipalId,
      sourceItemId,
      quote: text,
    }),
  );
  await embedAt(fx, { kind: 'memory', id: memoryId }, vector);
  return memoryId;
}
