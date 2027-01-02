import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/errors.ts';
import { screenSave } from '../../src/memories/precision.ts';

/** The reason screenSave refuses `text` at `tier` with, or 'ok'. */
function reasonOf(text: string, tier: 1 | 2 | 3 | 4 | 5 | 6): string {
  try {
    screenSave(text, tier);
    return 'ok';
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== 'invalid_request') throw error;
    return String(error.extra.reason);
  }
}

describe('screenSave: the phrasing rules of D14', () => {
  it.each([
    'I am now running the migration on staging.',
    "I'm currently looking into the failing deploy.",
    'We are still waiting for the Acme contract.',
    'I am checking the invoice totals.',
    'Let me check the pricing page first.',
    'Next, I will update the onboarding doc.',
    'TODO: confirm the renewal date with Acme.',
    'In progress: rewriting the cold email sequence.',
    'I’m now running the tests.', // a typographic apostrophe
  ])('refuses task state from an agent: %s', (text) => {
    expect(reasonOf(text, 4)).toBe('task_state');
  });

  it.each([
    'Maybe Acme renews in March.',
    'Acme probably renews in March.',
    'Perhaps the CFO signs the contract.',
    'Acme will possibly churn this quarter.',
    'I think Acme renews in March.',
    'We believe the CFO prefers email.',
    'I guess pricing is $30 a month.',
    'Not sure, but Acme pays net 30.',
    'Acme pays net 30, I suspect.',
  ])('refuses tentative phrasing from an agent: %s', (text) => {
    expect(reasonOf(text, 4)).toBe('tentative');
  });

  it.each([
    'Acme renews in March.',
    'The deploy runs every Monday at 9:00.',
    'Acme is currently on the Pro plan.',
    'The cache might be stale for an hour after a deploy.',
    'Mayberry Ltd is a client in Leeds.',
    'Running the migration takes about ten minutes.',
    'The team thinks in quarters: Q1 starts in February.',
    'Next quarter Acme moves to annual billing.',
    // Company facts that read like task state or a guess at a glance
    'We are currently on HubSpot as our CRM.',
    "We're still on the Starter plan with Acme.",
    'We are now a team of 12.',
    "Let's Encrypt certificates renew every 90 days.",
    'In progress deals live in the HubSpot pipeline.',
    'We are testing subject lines weekly with A/B splits.',
    'Prospects unsure about pricing get the ROI calculator.',
    'We believe in plain-text cold emails.',
  ])('lets knowledge through: %s', (text) => {
    expect(reasonOf(text, 4)).toBe('ok');
  });

  it("never refuses a person's own save (tier 1)", () => {
    expect(reasonOf('I am now running the migration.', 1)).toBe('ok');
    expect(reasonOf('I think Acme renews in March.', 1)).toBe('ok');
  });

  it('holds the bar for every other tier', () => {
    for (const tier of [2, 3, 4, 5, 6] as const) {
      expect(reasonOf('Maybe Acme renews in March.', tier), String(tier)).toBe('tentative');
    }
  });

  it('task state wins when a text is both', () => {
    expect(reasonOf('I am now running the import, maybe twice.', 4)).toBe('task_state');
  });
});
