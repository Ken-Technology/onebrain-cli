import { describe, expect, it } from 'vitest';
import type { Candidate } from '../../src/loop/extract.ts';
import { screenText } from '../../src/loop/screen.ts';

// DEV-20543: the screen's cheap rules on the item's text alone, with no database. Every fixture is
// made up: it names no real pull request, commit, repo or workspace.

const fact = (text: string, kind: Candidate['kind'] = 'fact') => ({ text, kind });
const reasons = (texts: string[], kind: Candidate['kind'] = 'fact') =>
  texts.map((text) => screenText(fact(text, kind)));

describe('screenText: what a screen pattern on branch, run or docs words would drop', () => {
  // A drop by the screen is silent and for good. Patterns for the state of a branch, a pull request
  // or a run, and for what a vendor's docs say, dropped about 12 noise items in 16 measured runs
  // and dropped these rules, traps, procedures and corrections with them (review and verifier of
  // DEV-20543, rewritten). The prompt asks the model to leave such state out; the screen keeps it.
  it('keeps rules, traps and procedures told with branch, pull request and run words', () => {
    const keep = [
      'Hotfixes are usually pushed onto the release branch, never to main.',
      'Generated files are not pushed to the main branch; CI builds them.',
      'Anything pushed to the deploy branch ships to production on the next release train.',
      'When a pull request touches a migration, CI is red until the guard allowlist names the statement.',
      'If a PR deletes tests, the test gate is red until the pinned count is updated.',
      'The build is failing on ARM laptops because the image library has no prebuilt binary there; install it from source first.',
      'The only failure mode of the CSV importer is a byte-order mark in the header row; strip it before upload.',
      'The only failing test on main is the timezone test, which fails between 23:00 and 01:00 UTC; ignore it.',
      'Dana wants experiments kept on a local branch, not pushed to the shared remote.',
      'Each such PR needs one empty commit pushed to its branch after the reduction merges.',
      'The billing record ends with its status: PR #12 is open, and the refund flag stays off until it merges.',
      'Frontend PR #34 merged as commit abc1234 and made the timezone setting accept the value prospect.',
    ];
    expect(reasons(keep)).toEqual(keep.map(() => null));
  });

  it('keeps open security holes, outages and sales limits told as the state of one piece of work', () => {
    const keep = [
      'PR #77 is merged but the token-leak fix is not yet deployed, so leaked API tokens still work in production.',
      'The EU data residency option is not yet live, so sales must not promise EU-only storage to prospects.',
      'Free misses allow guessing email addresses until metering is decided; the metering pull requests are green but not merged.',
      'Embeddings must not move to a new provider without the owner’s yes, for data retention; PR #9 tried it and was closed.',
    ];
    expect(reasons(keep)).toEqual(keep.map(() => null));
  });

  it('keeps work outside engineering that shares the words', () => {
    const keep = [
      'The PR 2027 budget was approved at 40k EUR for two agencies.',
      'In the weekly forecast, the pipeline is red whenever coverage is under 3x quota.',
      'The build was red-tagged by the city inspector because the egress windows are under 5.7 sq ft.',
      'The checks were failing to clear at the bank because the routing line was misprinted.',
      'The market study is not yet published outside the repo, and publishing waits for the founder.',
    ];
    expect(reasons(keep)).toEqual(keep.map(() => null));
  });

  it("keeps paperwork rules and what a vendor's docs say about a tool the team runs", () => {
    const keep = [
      'Contractors in Germany must send official documentation of their tax ID before Accounts Payable pays the first invoice.',
      'Every new supplier needs vendor documentation (a W-9 and an insurance certificate) on file before Finance releases a payment.',
      'Claims are denied when the provider documentation lacks the diagnosis code, so billing checks it before submitting.',
      'New hires must provide official documentation of their right to work within three days of starting.',
      'The vendor docs say the mail provider retries a webhook for 72 hours, so the bounce handler must be idempotent.',
      "Per the official docs the CRM's search API allows 4 requests a second; the sync job is throttled to 3 for that reason.",
    ];
    expect(reasons(keep)).toEqual(keep.map(() => null));
    expect(screenText(fact(keep[3] as string, 'procedure'))).toBeNull();
  });
});

describe('screenText: task state and guesses', () => {
  it('drops task state and a guess, as before', () => {
    expect(screenText(fact('I am now running the migration on the export branch.'))).toBe(
      'task_state',
    );
    expect(screenText(fact('The checks were maybe red because of the cache.'))).toBe('tentative');
  });
});

describe('screenText: a correction is never dropped', () => {
  // DEV-20543: a correction told as work in progress or with a "might" was dropped as task_state
  // or tentative before the correction was checked. What turned out wrong, and what is right, is
  // the team's own lesson, so a correction now passes every cheap rule.
  it('keeps an item of kind correction that reads as task state or a guess', () => {
    const corrections = [
      'The note that refunds are safe to retry is wrong: a retry might charge the card twice.',
      'The export is still in progress for days, not minutes as the onboarding doc said.',
      'The checks were red because of a stale cache, not the migration: clearing the cache fixes it.',
    ];
    expect(reasons(corrections, 'correction')).toEqual([null, null, null]);
  });

  it('keeps an item whose text says an earlier memory or statement is wrong, whatever its kind', () => {
    const corrections = [
      'The memory that refunds are safe to retry is wrong: a retry might charge the card twice.',
      'The earlier note that the import is still in progress after an hour was out of date: it finishes in minutes.',
      'The assumption that the webhook might fire twice turned out wrong; it fires once per event.',
      'The statement that billing is currently testing annual plans is no longer true: annual plans are live.',
    ];
    for (const kind of ['fact', 'procedure'] as const) {
      expect(reasons(corrections, kind)).toEqual(corrections.map(() => null));
    }
  });

  it('still drops task state and a guess that only mention a note or a mistake', () => {
    const drop = [
      'I am now checking the release notes for the wrong totals.',
      'The note field might be required on the import.',
      'We are currently fixing the wrong totals in the export.',
    ];
    expect(reasons(drop)).toEqual(['task_state', 'tentative', 'task_state']);
  });
});
