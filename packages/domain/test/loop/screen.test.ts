import { withLoop } from '@onebrain/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { putFile } from '../../src/files/put.ts';
import type { Candidate } from '../../src/loop/extract.ts';
import { type CandidatePlace, screenCandidates } from '../../src/loop/screen.ts';
import { filesThatSay } from '../../src/memories/precision.ts';
import type { LoopDeps } from '../../src/types.ts';
import { axisVector, type LoopFixture, loopFixture, recordingDb } from './helpers.ts';
import { embedAt, fileAt } from './vectors.ts';

let fx: LoopFixture;
beforeAll(async () => {
  fx = await loopFixture();
});
afterAll(() => fx?.close());
beforeEach(() => fx.vectors.clear());

const item = (text: string, kind: Candidate['kind'] = 'fact'): Candidate => ({
  text,
  quote: text,
  kind,
});
const inAcme = (): CandidatePlace => ({ folderNodeId: fx.folderId, ownerPrincipalId: null });
const screen = (place: CandidatePlace, items: Candidate[], deps: LoopDeps = fx.deps) =>
  withLoop(deps.db, fx.kenso, (tx) => screenCandidates(tx, deps, place, items));

describe('screenCandidates: the cheap rules', () => {
  it('drops task state and tentative phrasing by code, and keeps the rest in order', async () => {
    const keep = [
      item('Acme pays by bank transfer.'),
      item('Acme moved to annual billing.', 'decision'),
    ];
    const { kept, dropped } = await screen(inAcme(), [
      item('The team is currently testing the new pricing page.'),
      keep[0] as Candidate,
      item('We are now running the Acme migration.'),
      item('Acme might move its renewal to May.'),
      item('I think Globex renews in June.'),
      keep[1] as Candidate,
    ]);
    expect(kept).toEqual(keep);
    expect(kept[0]).toBe(keep[0]);
    expect(dropped).toEqual({ task_state: 2, tentative: 2 });
  });

  it('keeps lasting statements that only share a word with the rules', async () => {
    const lasting = [
      item('The Acme API runs on Node 22.'),
      item('The nightly import is running on the new server since March.'),
      item('Initech moved its renewal to May after the review.'),
      item('Dana thinks the onboarding is too long.', 'opinion'),
      item('The Q3 launch is on 14 October 2026.', 'event'),
    ];
    expect(await screen(inAcme(), lasting)).toEqual({ kept: lasting, dropped: {} });
  });

  it('keeps lasting company facts that use a rule word: "we" with no "now", a sure "not sure", a plain "appears to"', async () => {
    const lasting = [
      item('We are currently on HubSpot.'),
      item('We believe in plain-text cold emails.', 'opinion'),
      item('The banner appears to every user.'),
      item('Prospects who are not sure about pricing get the FAQ email.', 'procedure'),
      item('Our SDR team is currently running two sequences per account.'),
      item('We are testing subject lines weekly.', 'procedure'),
      item("We're running Salesforce and HubSpot side by side."),
      item('We are going to launch the EU region on 1 March 2027.', 'event'),
      item('The next step after signup is connecting the inbox.', 'procedure'),
    ];
    expect(await screen(inAcme(), lasting)).toEqual({ kept: lasting, dropped: {} });
  });

  it('still drops first-person work in progress, a to-do line and every guess', async () => {
    const { kept, dropped } = await screen(inAcme(), [
      item('I am checking the logs.'),
      item('We are still waiting for the Acme contract.'),
      item("I'm going to ship the fix tonight."),
      item('Next steps: wire the Acme webhook.'),
      item('The Acme migration is still in progress.'),
      item('The API seems to time out after 30 seconds.'),
      item('Pricing might change in Q1 per the board.'),
      item('The banner appears to be broken for admins.'),
      item("We're not sure Acme renews."),
      item('Not sure the import finished.'),
    ]);
    expect(kept).toEqual([]);
    expect(dropped).toEqual({ task_state: 5, tentative: 5 });
  });

  // DEV-20543: a correction is never dropped, by its kind or by a text that says an earlier memory
  // or statement is wrong, also when it reads as task state or a guess.
  it('keeps a correction that reads as task state or a guess, and drops the rest by code', async () => {
    const corrections = [
      item(
        'The note that Acme refunds are safe to retry is wrong: a retry might charge twice.',
        'correction',
      ),
      item('The memory that the Acme import is still in progress after an hour was out of date.'),
    ];
    const { kept, dropped } = await screen(inAcme(), [
      corrections[0] as Candidate,
      item('Acme might move its renewal to May.'),
      corrections[1] as Candidate,
      item('The Acme migration is still in progress.'),
      item('Acme pays by bank transfer.'),
    ]);
    expect(kept.map((candidate) => candidate.text)).toEqual([
      ...corrections.map((candidate) => candidate.text),
      'Acme pays by bank transfer.',
    ]);
    expect(dropped).toEqual({ task_state: 1, tentative: 1 });
  });

  it('answers an empty list without a statement', async () => {
    expect(await screen(inAcme(), [])).toEqual({ kept: [], dropped: {} });
  });
});

describe('screenCandidates: what a file in the folder already says', () => {
  it('drops a statement at DEDUPE_SIMILARITY or more to a file chunk in the source folder, and keeps one below', async () => {
    await fileAt(fx, 'clients/acme/pricing.md', axisVector(700), {
      body: '# Pricing\n\nAcme pays 30 dollars a seat.\n',
    });
    fx.vectors.set('Acme pays 30 dollars per seat.', axisVector(700, 0.2)); // 0.981
    fx.vectors.set('Acme pays by card.', axisVector(700, 0.5)); // 0.894
    const { kept, dropped } = await screen(inAcme(), [
      item('Acme pays 30 dollars per seat.'),
      item('Acme pays by card.'),
    ]);
    expect(kept.map((candidate) => candidate.text)).toEqual(['Acme pays by card.']);
    expect(dropped).toEqual({ already_known: 1 });
  });

  it('keeps a statement that changes a number the file states: a correction, not known (rule 13)', async () => {
    await fileAt(fx, 'clients/acme/seats.md', axisVector(740), {
      body: '# Seats\n\nAcme has 40 seats.\n',
    });
    fx.vectors.set('Acme has 45 seats.', axisVector(740, 0.2)); // 0.981, other number
    const items = [item('Acme has 45 seats.')];
    expect(await screen(inAcme(), items)).toEqual({ kept: items, dropped: {} });
  });

  it('does not look in a subfolder, at an old version, or at the folder of another source', async () => {
    // The subfolder's file says the same thing: a subfolder may have fewer readers (task 115).
    await fileAt(fx, 'clients/acme/legal/terms.md', axisVector(710), {
      body: '# Terms\n\nAcme signs for two years.\n',
    });
    fx.vectors.set('Acme signs for two years.', axisVector(710));

    const first = await fileAt(fx, 'clients/acme/team.md', axisVector(720), {
      body: '# Team\n\nDana owns Acme.\n',
    });
    const second = await putFile(fx.ctx, fx.asAdmin, {
      path: 'clients/acme/team.md',
      body: '# Team\n\nLee owns Acme.\n',
      baseVersion: first.version,
    });
    if (!('version' in second)) throw new Error('the second version became a proposal');
    const [row] = await fx.sql`
      select id from file_versions where node_id = ${first.nodeId} and version = ${second.version}`;
    await embedAt(fx, { kind: 'file_version', id: String(row?.id) }, axisVector(721));
    fx.vectors.set('Dana owns the Acme account.', axisVector(720));

    const items = [item('Acme signs for two years.'), item('Dana owns the Acme account.')];
    expect(await screen(inAcme(), items)).toEqual({ kept: items, dropped: {} });
  });

  // The loop's role reads deleted nodes too (its policy is the workspace alone), so the statement
  // itself must leave them out (DEV-32888).
  it('does not count a deleted file', async () => {
    const { nodeId } = await fileAt(fx, 'clients/acme/lot.md', axisVector(780), {
      body: '# Lot\n\nLot 9 is sold.\n',
    });
    const items = [item('Lot 9 was sold.')];
    fx.vectors.set('Lot 9 was sold.', axisVector(780, 0.2));
    expect(await screen(inAcme(), items)).toEqual({ kept: [], dropped: { already_known: 1 } });
    await fx.sql`update nodes set deleted_at = now() where id = ${nodeId}`;
    expect(await screen(inAcme(), items)).toEqual({ kept: items, dropped: {} });
  });

  it('compares sentence by sentence: one sentence that says it is enough, another number is not (task 115)', async () => {
    await fileAt(fx, 'clients/acme/billing.md', axisVector(750), {
      body: '# Billing\n\nAcme has 40 seats. Acme pays $30 a month. Renewal is in March.\n',
    });
    await fileAt(fx, 'clients/acme/billing-old.md', axisVector(760), {
      body: '# Billing\n\nAcme had 40 seats. Acme paid $25 a month. Renewal was in March.\n',
    });
    fx.vectors.set('Acme is billed $30 monthly.', axisVector(750, 0.2));
    fx.vectors.set('Acme pays $30 monthly.', axisVector(760, 0.2));
    const { kept, dropped } = await screen(inAcme(), [
      item('Acme is billed $30 monthly.'),
      item('Acme pays $30 monthly.'),
    ]);
    expect(kept.map((candidate) => candidate.text)).toEqual(['Acme pays $30 monthly.']);
    expect(dropped).toEqual({ already_known: 1 });
  });

  it('keeps a correction with no number: another owner (task 115)', async () => {
    await fileAt(fx, 'clients/acme/owner.md', axisVector(770), {
      body: '# Owner\n\nDana owns the Acme account.\n',
    });
    fx.vectors.set('Lee owns the Acme account.', axisVector(770, 0.2));
    fx.vectors.set('Dana is the owner of the Acme account.', axisVector(770, 0.2));
    const { kept, dropped } = await screen(inAcme(), [
      item('Lee owns the Acme account.'),
      item('Dana is the owner of the Acme account.'),
    ]);
    expect(kept.map((candidate) => candidate.text)).toEqual(['Lee owns the Acme account.']);
    expect(dropped).toEqual({ already_known: 1 });
  });

  it('finds each statement of a window its own file, each among its own nearest chunks (DEV-33568)', async () => {
    const at = async (path: string, axis: number, body: string) => {
      const { nodeId } = await fileAt(fx, path, axisVector(axis), { body });
      return { id: nodeId, path };
    };
    // More chunks at one point than a statement reads, and none of them says it.
    const lots = Array.from({ length: 25 }, (_, lot) => `## Lot ${lot}\n\nLot ${lot} is open.\n`);
    await at('clients/acme/lots.md', 800, lots.join('\n'));
    const desks = await at('clients/acme/desks.md', 810, 'Acme has 60 desks.\n');
    const vans = await at('clients/acme/vans.md', 820, 'Acme has 7 vans.\n');
    // Two files that say the same at the same distance: the lower chunk id is the answer.
    const twins = [
      await at('clients/acme/twin-a.md', 830, 'Acme has 3 dogs.\n'),
      await at('clients/acme/twin-b.md', 830, 'Acme has 3 dogs.\n'),
    ];
    const [first] = await fx.sql`
      select node_id from chunks where node_id in ${fx.sql(twins.map((twin) => twin.id))}
      order by id limit 1`;

    const statements = [
      { text: 'Lot 99 was sold.', vector: axisVector(800) },
      { text: 'There are 60 desks at Acme.', vector: axisVector(810, 0.2) },
      { text: 'Acme owns 7 vans.', vector: axisVector(820, 0.2) },
      { text: 'Acme bought 60 desks.', vector: axisVector(810, 0.3) },
      { text: 'Acme bought 80 desks.', vector: axisVector(810, 0.3) },
      { text: 'Acme keeps 3 dogs.', vector: axisVector(830, 0.2) },
    ];
    const where = { workspaceId: fx.kenso, folderNodeId: fx.folderId, modelId: 'fake' };
    expect(
      await withLoop(fx.deps.db, fx.kenso, (tx) => filesThatSay(tx, fx.deps, where, statements)),
    ).toEqual([null, desks, vans, desks, null, twins.find((twin) => twin.id === first?.node_id)]);
  });

  it.each([
    ['none', 4, 1],
    ['the third', 2, 1],
    ['the first', 0, 0],
  ])(
    'looks a window of four up at once, and keeps from the statement whose embedding fails on: %s',
    async (_, embedded, lookups) => {
      const lots = [1, 2, 3, 4].map((lot) => `## Lot ${lot}\n\nLot ${lot} is sold.\n`);
      await fileAt(fx, `clients/acme/sold-${embedded}.md`, axisVector(840), {
        body: lots.join('\n'),
      });
      const items = [1, 2, 3, 4].map((lot) => item(`Lot ${lot} was sold.`));
      const { db, statements } = recordingDb(fx.deps.db);
      const asked: string[] = [];
      const embed = async (text: string) => {
        if (asked.push(text) > embedded) throw new Error('the embedder is down');
        return axisVector(840, 0.2);
      };
      const deps = { ...fx.deps, db, embedder: async () => ({ modelId: 'fake', embed }) };
      expect(await screen(inAcme(), items, deps)).toEqual({
        kept: items.slice(embedded),
        dropped: embedded ? { already_known: embedded } : {},
      });
      expect(statements.filter(({ sql }) => sql.includes('chunk_embeddings'))).toHaveLength(
        lookups,
      );
      // One text a request, each once, and none after the one that failed (DEV-32887).
      expect(asked).toEqual(items.slice(0, embedded + 1).map(({ text }) => text));
    },
  );

  it('compares nothing for a private source with no folder', async () => {
    await fileAt(fx, 'clients/acme/hours.md', axisVector(730));
    fx.vectors.set('Acme answers calls from nine to five.', axisVector(730));
    const items = [item('Acme answers calls from nine to five.')];
    expect(await screen({ folderNodeId: null, ownerPrincipalId: fx.a }, items)).toEqual({
      kept: items,
      dropped: {},
    });
  });

  it('keeps every item when the embedder fails or answers the wrong length, and still applies the cheap rules', async () => {
    const down: LoopDeps = {
      ...fx.deps,
      embedder: async () => {
        throw new Error('the embedder is down');
      },
    };
    const short: LoopDeps = {
      ...fx.deps,
      embedder: async () => ({ modelId: 'fake', embed: async () => [1, 0, 0] }),
    };
    const items = [item('Acme pays 30 dollars per seat.'), item('Maybe Acme pays later.')];
    for (const deps of [down, short]) {
      expect(await screen(inAcme(), items, deps)).toEqual({
        kept: [items[0]],
        dropped: { tentative: 1 },
      });
    }
  });
});
