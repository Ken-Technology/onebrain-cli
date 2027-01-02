import { describe, expect, it } from 'vitest';
import { factTokens, sameFacts, statedIn } from '../../src/salience/facts.ts';

describe('factTokens', () => {
  it('takes every date, money amount, percentage and number, normalized, in order', () => {
    expect(
      factTokens(
        'On 2026-03-01 Acme paid $1,200 (15% off) for 3 seats in March 2026, due Friday 4th of July',
      ),
    ).toEqual([
      'date:2026-03-01',
      'money:usd:1200',
      'pct:15',
      'num:3',
      'month:2026-03',
      'day:fri',
      'date:-07-04',
    ]);
  });

  it('finds none in a text without facts', () => {
    expect(factTokens('Acme pays by card')).toEqual([]);
  });
});

describe('sameFacts', () => {
  it.each([
    ['Pricing is $25 monthly', 'Pricing is $30 monthly', false],
    ['Pricing is $30 a month', 'We charge $30 monthly', true],
    ['Churn fell to 30%', 'Churn fell to 30 percent', true],
    ['The renewal is on 1 Jan 2026', 'The renewal is on 2 Jan 2026', false],
    ['The renewal is on 1 January 2026', 'The renewal is on Jan 1, 2026', true],
    ['Acme has 1,200 seats and pays $30 a month', 'Acme pays $30 monthly for 1200 seats', true],
    ['Acme pays by card', 'Acme settles its invoices by card', true],
    ['The plan costs $25', 'The plan costs 25 USD', true],
    ['The plan costs EUR 30', 'The plan costs 30 euros', true],
    ['Launch is in March 2026', 'Launch is in April 2026', false],
    ['Standup moved to Monday', 'Standup moved to Tuesday', false],
    ['Acme has 3 seats', 'Acme has 3 seats and 2 admins', false],
    ['The deal is $25k', 'The deal is $25,000', true],
    ['ARR is $8.2m', 'ARR is $8,200,000', true],
    ['ARR is $8.2m', 'ARR is $8.3m', false],
    ['3 marketing leads joined', '3 marketing leads joined', true],
    ['Acme has 1999 seats', 'Acme has 1,999 seats', true],
  ] as const)('%s / %s: %s', (a, b, same) => {
    expect(sameFacts(a, b)).toBe(same);
    expect(sameFacts(b, a)).toBe(same);
  });

  // Task 82 (C1): corrections with no number in them, from scripts/eval/sets/same-fact.jsonl.
  it.each([
    // Rewordings stay one statement.
    ['Acme pays net 90.', "Acme's payment terms are 90 days.", true],
    ['Pricing is $30 monthly.', 'We charge $30 a month.', true],
    ['Acme rotates its API keys monthly.', 'Acme rotates its API keys every month.', true],
    ['Bob Smith owns the Acme account.', 'The Acme account is owned by Bob Smith.', true],
    ["Acme's CFO is Dana Lee.", 'Dana Lee is the CFO at Acme.', true],
    ['Acme does not pay by card.', "Acme doesn't pay by card.", true],
    ['Acme renews in May.', 'Renewal for Acme comes up every May.', true],
    ['Acme may renew early.', 'Acme might renew early.', true],
    ['The team syncs on Tuesdays.', 'The team sync is every Tuesday.', true],
    ['Acme is on an annual plan.', 'Acme is on a yearly plan.', true],
    ['Acme signed a year ago.', 'Acme signed twelve months back.', true],
    // A frequency on one side only is detail the other leaves out.
    ['Tyrell pays yearly in advance.', 'Tyrell pays a year in advance.', true],
    ['Pricing is $30.', 'Pricing is $30 a month.', true],
    // A different name.
    ['Bob Smith owns Acme.', 'Dana Lee owns Acme.', false],
    ['The Acme account is run by Bob.', 'The Acme account is run by Dana.', false],
    ['Acme hosts on AWS.', 'Acme hosts on Azure.', false],
    // A different frequency word.
    ['Acme rotates its API keys monthly.', 'Acme rotates its API keys weekly.', false],
    ['Invoices go out quarterly.', 'Invoices go out annually.', false],
    ['Pricing is $30 a month.', 'Pricing is $30 a year.', false],
    ['The report runs daily.', 'The report runs every two weeks.', false],
    ['Backups run every day.', 'Backups run every week.', false],
    // A different weekday or month word.
    ['Acme renews in April.', 'Acme renews in May.', false],
    ['The team syncs on Tuesdays.', 'The team syncs on Thursdays.', false],
    // An abbreviated month, written with its capital, is a month too.
    ['Acme renews in Jan.', 'Acme renews in Feb.', false],
    ['Acme renews in Sept.', 'Acme renews in Oct.', false],
    ['Acme renews in Jan.', 'Acme renews in January.', true],
    ['Acme renews in Sept.', 'Acme renews in September.', true],
    // A negation on one side only.
    ['Acme pays by card.', 'Acme does not pay by card.', false],
    ['Acme uses SSO.', 'Acme no longer uses SSO.', false],
    ['Acme pays late.', 'Acme never pays late.', false],
    ['Acme can sign in March.', "Acme can't sign in March.", false],
  ] as const)('%s / %s: %s', (a, b, same) => {
    expect(sameFacts(a, b)).toBe(same);
    expect(sameFacts(b, a)).toBe(same);
  });

  // Task 115: a name that starts a sentence is capitalised like any first word, so it is no name of
  // the rule above. Each text starting a sentence with a word the other never uses is two subjects.
  it.each([
    ['Lee owns the Acme account.', 'Dana owns the Acme account.', false],
    ['Acme pays by card.', 'Globex pays by card.', false],
    ['Three people buy at Acme.', 'Four people buy at Acme.', false],
    [
      'Dana runs support. Lee owns the Acme account.',
      'Dana runs support. Bob owns the Acme account.',
      false,
    ],
    // One side only: a rewording that starts with another word.
    ['Lee owns the Acme account.', 'The Acme account is owned by Lee.', true],
    ['Lee owns the Acme account.', 'Lee is the owner of the Acme account.', true],
    ['Pricing is $30 monthly.', 'We charge $30 a month.', true],
    ['Renewals get a 10 percent discount.', 'The renewal discount is 10%.', true],
    ['Three people buy at Acme.', 'Acme has three buyers.', true],
  ] as const)('%s / %s: %s', (a, b, same) => {
    expect(sameFacts(a, b)).toBe(same);
    expect(sameFacts(b, a)).toBe(same);
  });

  // A lead is compared by its stem, so another form of the same word is one subject, and a first
  // word like "Anything" is no lead: each of these is one fact in other words.
  it.each([
    ['Deploys happen on Fridays.', 'Deployments happen on Fridays.'],
    ['Pricing is $30 monthly.', 'Prices are $30 a month.'],
    ['Never deploy on Fridays.', 'Deploys on Fridays are not allowed.'],
    ['Backups run nightly at 2am.', 'Backup jobs run nightly at 2am.'],
    ['Invoices go out on the 1st.', 'Invoicing happens on the 1st.'],
    ['Contracts over $50k need CEO sign-off.', 'Anything above $50k must be signed by the CEO.'],
  ] as const)('%s / %s: one subject', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });
});

describe('sameFacts reads a word and its opposite (task 151)', () => {
  // Each correction of one word in scripts/eval/sets/same-fact.jsonl (diff-42, diff-51 to diff-66).
  it.each([
    ['Vandelay imports latex only.', 'Vandelay exports latex only.'],
    ['The Initech deal is won.', 'The Initech deal is lost.'],
    ["Acme's discount request was approved.", "Acme's discount request was rejected."],
    ['SSO is on for the Globex workspace.', 'SSO is off for the Globex workspace.'],
    ['Two-factor login is enabled for Hooli.', 'Two-factor login is disabled for Hooli.'],
    ['Acme wants the invoice before delivery.', 'Acme wants the invoice after delivery.'],
    [
      'Umbrella asked us to increase their seat count.',
      'Umbrella asked us to decrease their seat count.',
    ],
    ['Personal devices are allowed at Stark.', 'Personal devices are forbidden at Stark.'],
    ['The Soylent support ticket is open.', 'The Soylent support ticket is closed.'],
    ['Wayne accepted our renewal offer.', 'Wayne declined our renewal offer.'],
    ['The Tyrell security review is internal.', 'The Tyrell security review is external.'],
    ['The Hooli invoice is paid.', 'The Hooli invoice is unpaid.'],
    ['Vandelay wants to upgrade its plan.', 'Vandelay wants to downgrade its plan.'],
    ['Data exports are required for Cyberdyne.', 'Data exports are optional for Cyberdyne.'],
    ['The Massive Dynamic case study is public.', 'The Massive Dynamic case study is private.'],
    ["Pied Piper's account is active.", "Pied Piper's account is inactive."],
    ['The Globex pilot succeeded.', 'The Globex pilot failed.'],
    // Another form of the word, a negating prefix, and the rest of the list.
    ['The plan includes SSO.', 'The plan excludes SSO.'],
    ['Vandelay upgraded its plan.', 'Vandelay downgraded its plan.'],
    ['The Acme work is billable.', 'The Acme work is non-billable.'],
    ['A refund is possible for Acme.', 'A refund is impossible for Acme.'],
    ['The Hooli calendar is connected.', 'The Hooli calendar is disconnected.'],
    ['Acme said yes to the pilot.', 'Acme said no to the pilot.'],
    ['Globex started the pilot.', 'Globex stopped the pilot.'],
    ['Stark allows personal devices.', 'Stark denies personal devices.'],
    ['Turn the Acme alerts off on Fridays.', 'Turn the Acme alerts on on Fridays.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });

  // Rewordings in the set that hold a word of the list (same-10, 35, 37, 41, 43, 44), and ones with
  // a word of the list on one side only, or on both: no opposite in its place, so one statement.
  it.each([
    ['The team syncs on Tuesdays.', 'The team sync is every Tuesday.'],
    ['Deploys happen on Fridays.', 'Deployments happen on Fridays.'],
    ['Never deploy on Fridays.', 'Deploys on Fridays are not allowed.'],
    ['Payments are due within 30 days.', 'Payment is due within 30 days.'],
    ['Meetings with Initech start at 9am.', 'Meeting times with Initech start at 9am.'],
    ['Upgrades need admin approval.', 'Upgrading needs admin approval.'],
    ['Deploys run on Fridays.', 'Deployments run on Fridays.'],
    ['The Initech deal is won.', 'The Initech deal closed as won.'],
    ['The Hooli invoice is paid.', 'The Hooli invoice is paid in full.'],
    ['Most income comes from Acme.', 'Most revenue comes from Acme.'],
    ['Acme moved its data to Frankfurt.', 'Acme moved its data into Frankfurt.'],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });

  it('a file that states the opposite does not state the text', () => {
    const chunk = 'Initech\n\nThe Initech deal is won. Lost deals get a review.';
    expect(statedIn('The Initech deal is won.', chunk)).toBe(true);
    expect(statedIn('The Initech deal is lost.', chunk)).toBe(false);
  });
});

describe('sameFacts reads where an opposite sits (task 165)', () => {
  // "after" with the words on its two sides swapped is "before", and "not" right before a word with
  // nothing between it and its opposite is that opposite: one statement in other words.
  it.each([
    ['Deploy after the migration runs.', 'Run the migration before you deploy.'],
    ['Acme wants the invoice before delivery.', 'Delivery comes after the invoice for Acme.'],
    ['Acme pays before Globex.', 'Globex pays after Acme.'],
    ['Staging is closed to outside contractors.', 'Outside contractors cannot open staging.'],
    ['The Hooli invoice is unpaid.', 'The Hooli invoice is not paid.'],
    ['The Soylent support ticket is closed.', "The Soylent support ticket isn't open."],
    ['SSO is off for the Globex workspace.', 'SSO is not on for the Globex workspace.'],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });

  // Still corrections: "before" and "after" in one place, another opposite whose words moved around
  // it (a passive moves them as a swap does), and "not" before a word that has a third state or no
  // opposite in "not" (a deal not won may be open; not importing is not exporting).
  it.each([
    ['Deploy after the migration runs.', 'Deploy before the migration runs.'],
    ['Deploy after the migration runs.', 'Before the migration runs, deploy.'],
    ['Acme signs before Globex renews.', 'Globex signs after Acme renews.'],
    ['Staging is closed to outside contractors.', 'Outside contractors can open staging.'],
    ['SSO is enabled for Globex.', 'Globex has SSO disabled.'],
    ['The Initech deal is lost.', 'The Initech deal is not won.'],
    ['Vandelay exports latex.', 'Vandelay does not import latex.'],
    ['The Hooli invoice is unpaid.', 'The Hooli invoice is not unpaid.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });
});

describe('sameFacts reads who does what to whom (task 174)', () => {
  // The same words in an order that reverses who does what: a correction, so forgetting one no
  // longer blocks saving the other.
  it.each([
    // Item 1: the same "before" or "after" with the words around it swapped, or a fronted clause
    // that reads as the swap.
    ['Deploy after the migration runs.', 'Run the migration after you deploy.'],
    ['Acme pays before Globex.', 'Globex pays before Acme.'],
    ['Deploy after the migration runs.', 'After you deploy, run the migration.'],
    // Item 2: two names swapped around a one-way relation.
    ['Jane reports to Bob.', 'Bob reports to Jane.'],
    ['Acme pays more than Globex.', 'Globex pays more than Acme.'],
    ['Globex replaced Acme as our vendor.', 'Acme replaced Globex as our vendor.'],
    // diff-41 in scripts/eval/sets/same-fact.jsonl, and "than" as "over".
    ['Initech prefers email over phone calls.', 'Initech prefers phone calls over email.'],
    ['Initech values email more than calls.', 'Initech values calls more than email.'],
    // A passive on one side only keeps the order of an active that says the reverse.
    ['Bob manages Jane.', 'Bob is managed by Jane.'],
    // A third name may keep its side, and "over" compares after a word both keep ("chose").
    ['Dana sends the Hooli invoices to Lee.', 'Lee sends the Hooli invoices to Dana.'],
    ['Globex chose Okta over Auth0.', 'Globex chose Auth0 over Okta.'],
    ['Acme is bigger than Globex.', 'Globex is bigger than Acme.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });

  // Rewordings: a fronted clause in its plain order, a passive with "by", names joined by "and" or
  // a comma, an order that does not reverse, a relation with "with", a word that names a thing (in
  // the subject of "is", after "the", a noun phrase turned round), an owner after what it owns,
  // "over" as part of a verb, and two sentences in another order.
  it.each([
    ['After the migration runs, deploy.', 'Deploy after the migration runs.'],
    ['After you deploy, run the migration.', 'Run the migration after you deploy.'],
    ['Bob manages Jane.', 'Jane is managed by Bob.'],
    ['Globex replaced Acme as our vendor.', 'Acme was replaced by Globex as our vendor.'],
    ['Bob introduced Jane to Acme.', 'Jane was introduced to Acme by Bob.'],
    ['Jane and Bob own billing.', 'Bob and Jane own billing.'],
    ['Jane, Bob and Dana own billing.', 'Bob, Jane and Dana own billing.'],
    ['Jane reports to Bob.', "Jane's manager is Bob."],
    ['Acme partners with Globex.', 'Globex partners with Acme.'],
    ["Wayne's main contact is Lucius Fox.", 'Lucius Fox is the main contact at Wayne.'],
    ['Dana manages the Acme account.', 'The Acme account manager is Dana.'],
    ['Dana owns billing at Acme.', 'At Acme, billing is owned by Dana.'],
    ['Initech uses Jira for project tracking.', 'Initech tracks its projects in Jira.'],
    ["Hooli's invoices go to Dana.", 'Dana receives the invoices for Hooli.'],
    ['Dana took over the Acme account from Lee.', 'Lee handed the Acme account over to Dana.'],
    ['Lee handles Acme. Dana handles Globex.', 'Dana handles Globex. Lee handles Acme.'],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });

  it('a file that states the reverse does not state the text', () => {
    expect(statedIn('Jane reports to Bob.', 'Team\n\nBob reports to Jane.')).toBe(false);
    expect(statedIn('Jane reports to Bob.', 'Team\n\nJane reports to Bob.')).toBe(true);
  });
});

describe('sameFacts reads comparatives, "from" and "to", owners and names moved (task 179)', () => {
  it.each([
    // Item 1: the same comparative with the two swapped, or its opposite in the same place.
    ['Globex pays less than Acme.', 'Acme pays less than Globex.'],
    ['Acme closed earlier than Globex.', 'Globex closed earlier than Acme.'],
    ['Acme pays more than Globex.', 'Acme pays less than Globex.'],
    ['Acme closed earlier than Globex.', 'Acme closed later than Globex.'],
    // A word on both sides of "before" moves nowhere, so the names around it still swap.
    [
      'The Acme renewal is before the Globex renewal.',
      'The Globex renewal is before the Acme renewal.',
    ],
    // Item 2: what comes after "from" and after "to" swapped.
    ['We moved from AWS to Azure.', 'We moved from Azure to AWS.'],
    ['Jane moved from sales to support.', 'Jane moved from support to sales.'],
    // Item 3: the owner of one word swapped.
    ["Jane's manager is Bob.", "Bob's manager is Jane."],
    ["Jane's manager is Bob.", "Jane is Bob's manager."],
    // Item 4: one fact reassigned across two sentences.
    ['Jane owns billing. Bob owns support.', 'Bob owns billing. Jane owns support.'],
    ['Lee owns Acme. Dana owns Globex.', 'Lee owns Globex. Dana owns Acme.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });

  it.each([
    // Item 1: a comparative and its opposite with the two swapped, as "before" and "after".
    ['Acme pays more than Globex.', 'Globex pays less than Acme.'],
    ['Acme closed earlier than Globex.', 'Globex closed later than Acme.'],
    ['Acme is bigger than Globex.', 'Globex is smaller than Acme.'],
    ['Acme is more expensive than Globex.', 'Globex is less expensive than Acme.'],
    // A word on both sides ("deal", "renewal") moves nowhere.
    [
      'The Acme deal is bigger than the Globex deal.',
      'The Globex deal is smaller than the Acme deal.',
    ],
    [
      'The Acme renewal is before the Globex renewal.',
      'The Globex renewal is after the Acme renewal.',
    ],
    // A word of a pair with no "than" after it compares nothing.
    ['Acme needs 10 seats or more.', 'Acme needs no less than 10 seats.'],
    // Item 2: "to" before "from".
    ['We moved from AWS to Azure.', 'We moved to Azure from AWS.'],
    // Item 3: the same owner, and a thing two own "with" each other.
    ["Jane's manager is Bob.", "Bob is Jane's manager."],
    ["Acme's contract with Globex renews in May.", "Globex's contract with Acme renews in May."],
    // Item 4: the same sentences in another order, or one held inside the other.
    ['Jane owns billing. Bob owns support.', 'Bob owns support. Jane owns billing.'],
    ['Jane owns billing. Bob also owns billing.', 'Bob owns billing. Jane also owns billing.'],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });

  // A sentence that repeats another's verb by "does too" holds no name the rule can read.
  it.todo(
    '"Jane owns billing. Bob does too." and "Bob owns billing. Jane does too.": one statement',
  );
});

describe('sameFacts reads ends, extremes, "A, not B" and roles in a conjunction (task 190)', () => {
  it.each([
    // The five corrections the round 2 review of main proved read as one statement.
    [
      'The API key goes in the header, not the URL.',
      'The API key goes in the URL, not the header.',
    ],
    ['Invoices are sent at the start of the month.', 'Invoices are sent at the end of the month.'],
    ['The limit is at least 10 seats.', 'The limit is at most 10 seats.'],
    ['Acme is our largest customer.', 'Acme is our smallest customer.'],
    ['Jane is the owner and Bob is the reviewer.', 'Bob is the owner and Jane is the reviewer.'],
    // The rest of the new pairs, and a role swap in a conjunction with another verb.
    ['The Acme pilot runs from the beginning of May.', 'The Acme pilot runs from the end of May.'],
    ['Acme was the first customer to sign.', 'Acme was the last customer to sign.'],
    ['Acme is our highest priority.', 'Acme is our lowest priority.'],
    ['The maximum discount is 20%.', 'The minimum discount is 20%.'],
    ['Acme is our best reference.', 'Acme is our worst reference.'],
    ['Acme has the most seats.', 'Acme has the least seats.'],
    ['We ship on Fridays, not Mondays.', 'We ship on Mondays, not Fridays.'],
    ['Jane owns billing and Bob owns support.', 'Bob owns billing and Jane owns support.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });

  it.each([
    // A rewording of each of the five.
    [
      'The API key goes in the header, not the URL.',
      'The API key goes in the header, not in the URL.',
    ],
    ['Invoices are sent at the start of the month.', 'Invoices go out at the start of each month.'],
    ['The limit is at least 10 seats.', 'The limit is a minimum of 10 seats.'],
    ['Acme is our largest customer.', 'Our largest customer is Acme.'],
    ['Jane is the owner and Bob is the reviewer.', 'Bob is the reviewer and Jane is the owner.'],
    // "Not" on one side only before what each sets against, clauses with no name moved, names
    // joined by "and", and "end" next to "stop", which says the same.
    ['Jane, not Bob, owns billing.', 'Billing is owned by Jane, not Bob.'],
    ['Jane is the owner and Bob is the reviewer.', 'The owner is Jane and the reviewer is Bob.'],
    ['Acme and Globex pay monthly.', 'Globex and Acme pay monthly.'],
    ['The Acme trial ends in May.', 'The Acme trial stops in May.'],
    // "min" after a number is minutes, so "max" has no opposite here.
    ['Standups are 15 min max.', 'Standups take at most 15 min.'],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });
});

describe('sameFacts reads clauses in another order (task 200)', () => {
  it.each([
    // Each clause keeps its subject, verb and value; only their order changed.
    ['Work starts at 9am and ends at 5pm.', 'Work ends at 5pm and starts at 9am.'],
    ['Acme imports steel and exports cars.', 'Acme exports cars and imports steel.'],
    [
      'SSO is enabled for Globex; SCIM is disabled.',
      'SCIM is disabled; SSO is enabled for Globex.',
    ],
    [
      'The trial starts on 1 March. It ends on 31 March.',
      'The trial ends on 31 March. It starts on 1 March.',
    ],
  ] as const)('%s / %s: one statement', (a, b) => {
    expect(sameFacts(a, b)).toBe(true);
    expect(sameFacts(b, a)).toBe(true);
  });

  it.each([
    // A real flip: the values, the verbs or the subjects changed clause.
    ['Work starts at 9am and ends at 5pm.', 'Work starts at 5pm and ends at 9am.'],
    ['Work ends at 5pm and starts at 9am.', 'Work starts at 5pm and ends at 9am.'],
    ['Acme imports steel and exports cars.', 'Acme exports steel and imports cars.'],
    [
      'SSO is enabled for Globex; SCIM is disabled.',
      'SCIM is enabled; SSO is disabled for Globex.',
    ],
    [
      'The trial starts on 1 March. It ends on 31 March.',
      'The trial starts on 31 March. It ends on 1 March.',
    ],
    ['Jane starts at 9am and Bob ends at 5pm.', 'Jane ends at 5pm and Bob starts at 9am.'],
  ] as const)('%s / %s: different', (a, b) => {
    expect(sameFacts(a, b)).toBe(false);
    expect(sameFacts(b, a)).toBe(false);
  });
});

describe('statedIn (task 115)', () => {
  it('finds the text in one sentence of a chunk whose other sentences hold other facts', () => {
    const chunk = 'Acme has 40 seats. Acme pays $30 a month. Renewal is in March.';
    expect(statedIn('Acme is billed $30 monthly.', chunk)).toBe(true);
    // The whole chunk holds two numbers and a month the text does not.
    expect(sameFacts('Acme is billed $30 monthly.', chunk)).toBe(false);
  });

  it('does not count a chunk whose only matching sentence has another number', () => {
    const chunk = 'Acme has 40 seats. Acme pays $25 a month. Renewal is in March.';
    expect(statedIn('Acme is billed $30 monthly.', chunk)).toBe(false);
  });

  it('reads a list line by line, with the heading path as words of each line', () => {
    expect(statedIn('The Acme renewal happens in March.', 'Acme\n\nRenewal is in March.')).toBe(
      true,
    );
    const terms = 'Acme > Terms\n\n- Renewal is in March\n- 40 seats';
    expect(statedIn('Acme renews in March.', terms)).toBe(true);
    expect(statedIn('Acme has 40 seats.', terms)).toBe(true);
    expect(statedIn('Acme renews in April.', terms)).toBe(false);
    // The heading is no statement: a text with no facts is not stated by it.
    expect(statedIn('The plan is flexible.', 'Plans\n\nThe plan costs $30.')).toBe(false);
  });

  it('never counts a correction: another owner, another subject, a "not"', () => {
    const team = 'Team\n\nDana owns the Acme account. The Acme account is large.';
    expect(statedIn('Lee owns the Acme account.', team)).toBe(false);
    expect(statedIn('Dana owns the Acme account.', team)).toBe(true);
    expect(statedIn('Globex is large.', 'Acme is large.')).toBe(false);
    expect(statedIn('Acme does not pay by card.', 'Acme pays by card. Acme is large.')).toBe(false);
  });

  it('needs a sentence that says something of the text, not one that only names who it is about', () => {
    // The team bench's overview: the second sentence names Visser, the third the review.
    const overview =
      'Acme\n\nAcme is a logistics client since 2019. The main contact is Dirk Visser, head of operations. Acme requires a security review before each release.';
    expect(statedIn('Acme requires a security review before each release.', overview)).toBe(true);
    expect(
      statedIn(
        'Acme requires a security review before each release, signed off by Visser.',
        overview,
      ),
    ).toBe(false);
    expect(statedIn('Acme requires a security review 5 days before each release.', overview)).toBe(
      false,
    );
    expect(
      statedIn('Acme pays by card.', 'Acme\n\nAcme has 40 seats. Acme support is by email.'),
    ).toBe(false);
    expect(statedIn('Acme is large.', 'Acme support is by email.')).toBe(false);
  });

  it('does not end a sentence after a short capitalised abbreviation: "Dr.", "U.S."', () => {
    const team =
      'Team\n\nDana runs support. Dr. Lee owns the Acme account. U.S. invoices go out monthly.';
    expect(statedIn('Dr. Lee owns the Acme account.', team)).toBe(true);
    expect(statedIn('Dr. Bob owns the Acme account.', team)).toBe(false);
    expect(statedIn('U.S. invoices go out monthly.', team)).toBe(true);
  });

  it('compares a lead of the text by its stem', () => {
    expect(statedIn('Deploys happen on Fridays.', 'Deployments happen on Fridays.')).toBe(true);
    expect(statedIn('Deploys happen on Fridays.', 'Deployments happen on Mondays.')).toBe(false);
  });

  it('reads a first line with no full stop as a sentence too, unless it is a path of headings', () => {
    const chunk = 'Acme pays by card\n\nDana owns the account.';
    expect(statedIn('Acme pays by card.', chunk)).toBe(true);
    expect(statedIn('Globex pays by card.', chunk)).toBe(false);
    expect(statedIn('Acme pays by card.', 'Clients > Acme pays by card\n\nDana owns it.')).toBe(
      false,
    );
  });
});

describe('factTokens, task 82', () => {
  it('takes a bare month, a weekday in the plural and a frequency, and "may" only as a name', () => {
    expect(factTokens('In April the team meets on Tuesdays and pays $30 a month')).toEqual([
      'month:-04',
      'day:tue',
      'money:usd:30',
      'every:month',
    ]);
    expect(factTokens('Acme may sign in May')).toEqual(['month:-05']);
    expect(factTokens('Acme renews in Sept. or Oct')).toEqual(['month:-09', 'month:-10']);
    // Lower case it is a word ("jan", "mar"), as "may" is.
    expect(factTokens('a mar on the record')).toEqual([]);
  });
});
