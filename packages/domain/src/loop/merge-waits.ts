import { createHash } from 'node:crypto';
import { assertCanCall } from '../models/call.ts';
import { LoopWait } from '../models/errors.ts';
import type { LoopDeps } from '../types.ts';
import type { Candidate } from './extract.ts';

type Job = { workspaceId: string; extractionId: string };
type Place = { folderNodeId: string | null; ownerPrincipalId: string | null };

// In memory, per worker process, like the chain's failure counts (models/chain.ts): the rows whose
// last try ended at a candidate that waits for a model call, by extraction id, with that
// candidate's hash (never its text) and the place similarity picked for it. A restart forgets them,
// which costs each row one more embedding and search. A row leaves when a try of it ends any other
// way. One that is never tried again (deleted, or its workspace's loop is off) stays until the
// restart: 200 to 300 bytes each.
const waiting = new Map<string, { candidate: string; place: Place | null }>();

const hashOf = ({ text, quote, kind }: Candidate) =>
  createHash('sha256')
    .update(JSON.stringify([text, quote, kind]))
    .digest('base64');

/** This try of the row ended at `candidate`, which waits for the model. `place`: similarity picked it. */
export function waitsForModel(job: Job, candidate: Candidate, place: Place | null): void {
  waiting.set(job.extractionId, { candidate: hashOf(candidate), place });
}

/** This try of the row ended with nothing that waits for the model. */
export function waitsNoMore(job: Job): void {
  waiting.delete(job.extractionId);
}

/**
 * The wait of a candidate that an earlier try found to need a model call, while none may go out
 * yet, or null: then it is labelled as any other. Asked before the candidate is embedded and its
 * neighbours are searched, which would only find the same wait again (DEV-33654: every waiting
 * merge did, all through a rest of the endpoint). assertCanCall is the check the call itself
 * makes, so the wait, its pause and its end are the call's: the endpoint's rest however long, the
 * cap, a second endpoint. Null as well once its text is a repeat in the place similarity picked,
 * which takes no call: `isRepeat` is the merge's own look, for the same readers under the rules of
 * now. The same words for other readers are no repeat, and the candidate waits on. In a row placed
 * as a whole, the caller finds that itself.
 */
export async function stillWaits(
  deps: LoopDeps,
  job: Job,
  candidate: Candidate,
  isRepeat: (place: Place) => Promise<boolean>,
): Promise<LoopWait | null> {
  const waited = waiting.get(job.extractionId);
  if (!waited || waited.candidate !== hashOf(candidate)) return null;
  try {
    await assertCanCall(deps, job.workspaceId);
    return null;
  } catch (error) {
    if (!(error instanceof LoopWait)) throw error;
    return waited.place && (await isRepeat(waited.place)) ? null : error;
  }
}
