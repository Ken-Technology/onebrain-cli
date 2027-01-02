import { expect, it } from 'vitest';
import { DomainError } from '../src/errors.ts';
import { LONG_JOB_RETRY_SECONDS, MAX_LONG_JOBS, startLongJob } from '../src/long-jobs.ts';

// DEV-17150: export, audit verify and workspace delete take one of MAX_LONG_JOBS turns, one per
// connection of the API's pool for them, so none waits for a connection; a fourth answers busy.

const refusal = () => {
  try {
    startLongJob();
  } catch (error) {
    return error;
  }
  throw new Error('A turn was given');
};

it('gives 3 turns, refuses a fourth with busy and Retry-After seconds, and ends a turn once', () => {
  expect(MAX_LONG_JOBS).toBe(3);
  const turns = [startLongJob(), startLongJob(), startLongJob()];
  const refused = refusal();
  expect(refused).toBeInstanceOf(DomainError);
  expect(refused).toMatchObject({
    code: 'busy',
    extra: { retryAfterSeconds: LONG_JOB_RETRY_SECONDS },
  });

  // Ending a turn twice frees one turn, not two.
  turns[0]?.();
  turns[0]?.();
  const fourth = startLongJob();
  expect(refusal()).toMatchObject({ code: 'busy' });

  for (const end of [fourth, turns[1], turns[2]]) end?.();
  const again = [startLongJob(), startLongJob(), startLongJob()];
  for (const end of again) end();
});
