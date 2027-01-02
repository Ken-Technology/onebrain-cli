// The names the API's side of the S-tier contract declared. An export is filled in, never
// renamed.
import { describe, expect, it } from 'vitest';
import { ERROR_STATUS } from '../src/errors.ts';
import * as domain from '../src/index.ts';

describe('S-tier contract, API side', () => {
  it('declares the three new refusals as 409', () => {
    expect(ERROR_STATUS).toMatchObject({ forgotten: 409, large_deletion: 409, already_known: 409 });
  });

  it('exports every shared function and constant', () => {
    const missing = NAMES.filter((name) => !(name in domain));
    expect(missing).toEqual([]);
  });
});

// Cycle 2 adds the names of the stubs behind the new routes. Task 72 adds the domain side's.
const NAMES: string[] = [
  'getBrief',
  'getDigest',
  'findExperts',
  'giveFeedback',
  'applyFeedback',
  'requestErasure',
  'getErasure',
  'getQuality',
  'restoreMemory',
  'deleteSourceBatch',
  // Task 72: the hooks search, remember and the reads call (assertFilters is not in a barrel).
  'tierFor',
  'tierOf',
  'savedKind',
  'WEIGHTS',
  'RECALL_FLOOR_DEFAULT',
  'DEDUPE_SIMILARITY',
  'confidenceOf',
  'loadFactors',
  'ladderWinner',
  'rankOptions',
  'rankResults',
  'attachConfidence',
  'detectInstructions',
  'recordUse',
  'markVerifyOnUse',
  'resolveScope',
  'parseQuery',
  'expertResults',
  'memoryWhy',
  'fileWhy',
  'KNOWN_IN_FILE_ON',
  'screenSave',
  'knownInFile',
  'DEDUPE_ON',
  'findDuplicate',
  'mergeDuplicate',
  'linkDuplicate',
  'FORGOTTEN_CHECK_ON',
  'checkForgotten',
  'queueVerify',
  'vectorNeeded',
  'embedForSave',
];
