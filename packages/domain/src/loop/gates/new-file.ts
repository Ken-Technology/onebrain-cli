import type { GateStep } from '../gate-write.ts';
import { gateLegacy } from './legacy.ts';

/**
 * The gate for a new file (version 0; S-tier D1, the promotion ladder). The loop's deferred new
 * file goes on to the gate's checks and one verifier call, which reads its whole text (the one
 * insert edit applyNewFile stores), and is applied at version 1 or dropped. A pending row (the
 * loop's in a folder set to review, or one from before the gate) and a row the loop did not make
 * (an agent's propose: true that creates a file) are the legacy gate's, by its rules (task 06).
 * A row with no stored edit (one written before task 10) gets that insert here, so the verifier
 * reads its text on either path, not only its title and why.
 */
export const gateNewFile: GateStep = async (deps, workspaceId, loaded) => {
  if (loaded.edits.length === 0) {
    loaded.edits = [
      {
        op: 'insert',
        afterHeading: '',
        text: loaded.newBody,
        memories: loaded.memories.map((memory) => memory.id),
      },
    ];
  }
  if (loaded.byLoop && loaded.status === 'deferred') return 'continue';
  return gateLegacy(deps, workspaceId, loaded);
};
