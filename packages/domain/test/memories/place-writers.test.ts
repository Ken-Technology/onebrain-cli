// Only a move changes a memory's place. Its chunks carry the same two columns, and who may read a chunk
// (its policy, word search, stems_over) goes by the chunk's own: a writer that leaves the chunks as they were
// shows a memory's words to those it was moved away from. moveMemories tells them (memories_moved).
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = new URL('../../../../', import.meta.url).pathname;
/** An update of memories, by SQL (also after a conflict) or by Drizzle, that sets one of the two. */
const SETS = [
  /\b(update|insert\s+into)\s+(only\s+)?(public\.)?"?memories"?\s[^;]*?(\bset|,)\s*"?(folder_node_id|owner_principal_id)"?\s*=/i,
  /\bupdate\((\w+\.)?memories\)[^;]*?(?<!\.)\b(folderNodeId|ownerPrincipalId)\b/,
];

it('nothing but a move updates the folder or the owner of a memory', () => {
  const writers = globSync(
    ['{packages,apps}/*/{src,sql,drizzle}/**/*.{ts,sql}', 'scripts/**/*.ts'],
    {
      cwd: root,
    },
  ).filter((file) => SETS.some((set) => set.test(readFileSync(join(root, file), 'utf8'))));
  expect(writers).toEqual(['packages/domain/src/memories/move.ts']);
});
