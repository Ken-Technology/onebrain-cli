// The screen "Access rules", on the real domain, database and jobs with a fake model: each test does
// what an admin does in a browser without scripts. The tests run in order and build on each other.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEASURED } from '../../../../packages/domain/src/access-rules/look.ts';
import { type Rest, rest } from '../acceptance/helpers.ts';
import { type Page, type Screen, startScreen } from './screen.ts';

const PAY = 'What people are paid';
const DEPLOY = 'How and when we deploy';
const LEFT_OUT = 'You will not see what this covers.';
const CHECKED_AGAIN =
  'Memories that nobody decided about yet are looked at again with the rules that are left, and may open to everyone who can read their folder.';
const ITS_PERSON = 'only to the person it came from, or to who looks after the agent that saved it';
/** Who sees one that nothing decided about, who else they let see it, and what an admin can do. */
const UNSETTLED = `shows ${ITS_PERSON}. They say who else may see it on the page To decide . When nobody looks after the agent that saved it, nobody sees it. Pick who looks after it : they see it then, if they can read its folder.`;
const ON_BY_NOW = 'That rule is on by now: open the list again';
const RELOADS = /<meta http-equiv="refresh" content="5;url=([^"]*)">/;

let screen: Screen;
let admin: Rest;
let bob: Rest;
let carol: Rest;
let me: string; // the admin at the page
const ids: Record<string, string> = {}; // of the people by first name, and of the groups by name

/** The rows of the list, each as the text of its cells. */
const rows = ({ html }: Page): string[][] =>
  html
    .slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'))
    .split('<tr>')
    .slice(1)
    .map((row) =>
      row
        .split('<td')
        .slice(1)
        .map((cell) =>
          cell
            .replace(/^[^>]*>/, '')
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
    );
/** Where the link with this text or aria-label leads. */
function href({ html }: Page, name: string): string {
  for (const [, to = '', rest = '', text = ''] of html.matchAll(
    /<a [^>]*?href="([^"]*)"([^>]*)>([^<]*)</g,
  )) {
    if (text === name || rest.includes(`aria-label="${name}"`)) return to.replaceAll('&amp;', '&');
  }
  throw new Error(`No link ${name}`);
}
const listed = (query = '') => screen.get(`/admin/rules?workspace=kenso${query}`);
const follow = async (page: Page, name: string) => screen.get(href(page, name));
const send = (action: string, fields: Record<string, string | string[]> = {}) =>
  screen.post(`/admin/rules/${action}?workspace=kenso`, fields);
/** The hidden fields of the form with this action, as the browser would send them. */
function hidden({ html }: Page, action: string): Record<string, string[]> {
  const form = html.split('<form').find((part) => part.includes(`action="/admin/rules/${action}?`));
  if (!form) throw new Error(`No form ${action}`);
  const fields: Record<string, string[]> = {};
  for (const [, name = '', value = ''] of form
    .split('</form>')[0]
    ?.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g) ?? []) {
    if (name !== 'workspace') fields[name] = [...(fields[name] ?? []), value];
  }
  return fields;
}
const press = (page: Page, action: string, fields: Record<string, string | string[]> = {}) =>
  send(action, { ...hidden(page, action), ...fields });
const ticked = ({ html }: Page) =>
  [...html.matchAll(/<input type="checkbox" name="\w+" value="([^"]*)" checked>/g)].map(
    ([, id]) => id,
  );
const ruleId = async (state: string) => {
  const [row] = await screen.stack.adminSql`
    select id from access_rules where state = ${state} order by created_at desc limit 1`;
  return row?.id as string;
};

/**
 * The quick look before the models that decide: for each text whether it could fall under the rule. They
 * stand behind a sentence of ours, which is number 1.
 */
const quick = (...could: boolean[]) => ({ could });
/**
 * One answer of the model a call: for each text whether the rule covers it, or null: not sure. `down`:
 * it does not answer, so the job ends there.
 */
const answers = (...calls: ((boolean | null)[] | { could: boolean[] } | 'down')[]) =>
  screen.stack.model.script(
    calls.map((call) => {
      if (call === 'down') return { fail: 'server' };
      const answers =
        'could' in call
          ? call.could.map((could, i) => ({ n: i + 2, about: '', could }))
          : call.map((covered, i) => ({
              n: i + 1,
              rules: covered ? [1] : [],
              unsure: covered === null,
            }));
      return { answer: { answers } };
    }),
  );
const save = async (text: string, who = admin) => {
  const made = await who.post('memories', { text, folder: 'team' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
};
const reads = async (who: Rest) => {
  const { body } = await who.get('memories?folder=team');
  return (body.data as { text: string }[]).map((row) => row.text).sort();
};
const carolReads = () => reads(carol);
/** A draft whose preview is done, without the model. */
const readyDraft = async (sentence: string) => {
  const made = await admin.post('access-rules', {
    sentence,
    principalIds: [ids.ana],
    groupIds: [],
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  await screen.stack.adminSql`
    update access_rules set preview_started_at = now(), previewed_at = now()
     where id = ${made.body.id}`;
  return made.body.id as string;
};
const stored = async (id: string) => {
  const [row] = await screen.stack.adminSql`
    select state, activated_at is not null as was_on, principal_ids from access_rules
     where id = ${id}`;
  return row as { state: string; was_on: boolean; principal_ids: string[] };
};
/**
 * The answer to a form that was sent while another transaction had changed the rule and not
 * committed yet: the page still read the draft, and its write waits for that one.
 */
async function meanwhile(
  id: string,
  change: 'active' | 'removed' | { principalIds: string[] },
  send: () => Promise<Page>,
) {
  const held = await screen.stack.adminSql.reserve();
  try {
    await held`begin`;
    await held`select pg_advisory_xact_lock(hashtextextended(
      'access-rules:' || (select workspace_id from access_rules where id = ${id})::text, 0))`;
    if (typeof change === 'string') {
      await held`
        update access_rules set state = ${change},
               activated_at = case when ${change === 'active'} then now() end,
               removed_at = case when ${change === 'removed'} then now() end
         where id = ${id}`;
    } else {
      await held`
        update access_rules set principal_ids = ${change.principalIds}::uuid[] where id = ${id}`;
    }
    let ended = false;
    const answer = send().finally(() => {
      ended = true;
    });
    answer.catch(() => {}); // awaited below
    const waits = async () => {
      const [row] = await held`
        select exists (select 1 from pg_locks where locktype = 'advisory' and not granted
                          and database = (select oid from pg_database
                                           where datname = current_database())) as waits`;
      return row?.waits as boolean;
    };
    while (!ended && !(await waits())) await new Promise((resolve) => setTimeout(resolve, 5));
    await held`commit`;
    return await answer;
  } finally {
    await held`rollback`; // nothing to undo after the commit
    held.release();
  }
}
const learning = (settings: object) => admin.put('loop/settings', settings);

beforeAll(async () => {
  // The nearest memories go first where the embedder was measured, as on a server that uses one.
  Object.assign(MEASURED, { fake: { nearest: 0.6, first: 0.76 } });
  screen = await startScreen();
  const { stack } = screen;
  admin = rest(stack, await stack.token('owner@test'));
  bob = rest(stack, await stack.token('bob@test'));
  carol = rest(stack, await stack.token('carol@test'));
  for (const [name, displayName] of [
    ['ana', 'Ana'],
    ['bob', 'Bob'],
    ['carol', 'Carol'],
  ] as const) {
    const made = await admin.post('members', {
      email: `${name}@test`,
      role: 'editor',
      displayName,
    });
    ids[name] = made.body.principalId;
  }
  for (const [group, people] of [
    ['acme', ['ana', 'bob']],
    ['people-team', ['ana']],
    ['empty', []],
  ] as const) {
    ids[group] = (await admin.post('groups', { name: group })).body.id;
    for (const name of people) {
      await admin.post(`groups/${ids[group]}/members`, { email: `${name}@test` });
    }
  }
  const [owner] = await stack.adminSql`select id from principals where email = 'owner@test'`;
  me = owner?.id;
  expect((await admin.post('folders', { path: 'team' })).status).toBe(201);
}, 120_000);
afterAll(() => screen?.stack.stop());

describe('adding a rule', () => {
  it('starts with an empty list, and nothing about memories that wait: none does without a rule', async () => {
    const page = await listed();
    expect(page.status).toBe(200);
    expect(page.text).not.toContain('Nothing here yet');
    expect(rows(page)).toEqual([[expect.stringMatching(/^No rules yet/)]]);
    expect(page.text).not.toContain('Learning is off');
    expect(page.text).not.toContain('One Brain cannot tell');
    await learning({ enabled: true, monthlyCapCents: 1_000 });
  });

  it('asks for a sentence, with two examples, and ticks nobody by itself', async () => {
    const page = await follow(await listed(), 'Add a rule');
    expect(page.text).toContain('"Anything about the client Acme"');
    expect(page.text).toContain('"Salaries, hiring and performance reviews"');
    expect(page.text).toMatch(/acme 2 people/);
    expect(page.text).toMatch(/Ana ana@test/);
    expect(ticked(page)).toEqual([]);
  });

  it('refuses a rule that is not whole with what to do, and keeps what was typed', async () => {
    const page = await listed('&add=1');
    const [ana, empty, acme] = [ids.ana as string, ids.empty as string, ids.acme as string];
    const cases: [Record<string, string>, string, string[]][] = [
      [{ sentence: 'Anything about Ana & Bob' }, 'Tick at least one person', []],
      [{ sentence: 'Ana, always', group: empty }, 'Tick at least one person', [empty]],
      [{ sentence: 'ab', group: acme, person: ana }, 'A rule is a sentence of 3', [acme, ana]],
      [{ sentence: 'Pay', person: acme }, 'not on the team any more', []],
    ];
    for (const [fields, why, kept] of cases) {
      const refused = await press(page, 'save', fields);
      expect([fields, refused.status]).toEqual([fields, 400]);
      expect(refused.text).toContain(why);
      expect(refused.html).toContain(`>${fields.sentence?.replaceAll('&', '&amp;')}</textarea>`);
      expect(ticked(refused).sort()).toEqual([...kept].sort());
    }
    expect(rows(await listed())).toHaveLength(1);
  });
});

// Step 2b of the acceptance test.
it('switches two rules on in an empty team, each with 0 memories covered', async () => {
  for (const [sentence, group] of [
    ['Anything about the client Acme', 'acme'],
    ['Salaries, hiring and performance reviews', 'people-team'],
  ] as const) {
    await send('save', { picks: '1', sentence, group: ids[group] as string });
    await screen.stack.runJobs();
    const ready = await listed(`&preview=${await ruleId('draft')}`);
    expect(ready.text).toContain('This would hide no memories');
    expect(ready.text).toContain('Every memory in the shared folders was looked at: 0.');
    // Nothing to read closely, as no example is shown.
    expect(ready.text).not.toContain('read the examples');
    expect(rows(await listed()).at(-1)?.[2]).toBe('Not on yet Would hide no memories');
    await press(ready, 'on');
    await screen.stack.runJobs();
  }
  expect(rows(await listed())).toEqual([
    ['Anything about the client Acme', 'acme (2 people)', 'On 0 memories covered', 'Change'],
    [
      'Salaries, hiring and performance reviews',
      'people-team (1 person)',
      'On 0 memories covered',
      'Change',
    ],
  ]);
  for (const _ of [1, 2]) await send('remove', { remove: await ruleId('active') });
  await screen.stack.runJobs();
});

it('counts what nothing decided about, and never says that nothing opens when a rule goes', async () => {
  await save('Bob may leave soon');
  await save('Perhaps paid leave changes');
  await screen.stack.runJobs();
  await send('save', { picks: '1', sentence: PAY, person: ids.ana as string });
  await answers([null, null]);
  await screen.stack.runJobs();
  const ready = await listed(`&preview=${await ruleId('draft')}`);
  expect(ready.text).toContain(
    `This would hide 2 memories, and One Brain could not tell about any of them. Each of those ${UNSETTLED}`,
  );
  await press(ready, 'on');
  await screen.stack.runJobs();
  const unsure = await listed();
  expect(rows(unsure)[0]?.[2]).toBe('On 0 memories covered');
  expect(unsure.text).not.toContain('Learning is off');
  expect(unsure.text).toContain(
    `One Brain has not settled who may see 2 memories : it could not tell about 2. Each ${UNSETTLED}`,
  );
  // Where no provider signs people in, it names the command that opens that page.
  const issuer = screen.ctx.env.OIDC_ISSUER;
  delete screen.ctx.env.OIDC_ISSUER;
  const bare = await listed();
  if (issuer) screen.ctx.env.OIDC_ISSUER = issuer;
  expect(bare.text).toContain('which they open with onebrain page on their own computer');
  await learning({ enabled: false });
  await save('Bob earns ninety');
  await screen.stack.runJobs();
  const off = await listed();
  expect(off.text).toContain(
    'One Brain has not settled who may see 3 memories : it did not read 1 yet and it could not tell about 2.',
  );
  expect(off.text).toContain(
    `Learning is off, and rules need it. While a rule is on, each new memory shows ${ITS_PERSON}, until an admin switches learning on.`,
  );
  expect(await reads(bob)).toEqual([]);

  const page = await listed(`&remove=${await ruleId('active')}`);
  expect(page.text).toContain('This opens none of the memories it covers.');
  expect(page.text).toContain(`${CHECKED_AGAIN} That is at most 3 memories now.`);
  const done = await press(page, 'remove');
  expect(done.text).toContain(
    `Removed the rule, which opened none of the memories it covered. ${CHECKED_AGAIN}`,
  );
  // As both say: no rule is left, so each opens to who can read the folder.
  await screen.stack.runJobs();
  expect(await reads(bob)).toHaveLength(3);
  expect((await listed()).text).not.toContain('has not settled');

  await learning({ enabled: true, monthlyCapCents: 1_000 });
  await screen.stack.adminSql`delete from memories`;
  await screen.stack.adminSql`delete from chunks where owner_kind = 'memory'`;
});

// Step 7d: a rule for what is there already.
describe('a rule for old memories', () => {
  it('works the preview out on a page that reloads itself, and cannot be switched on yet', async () => {
    await save('We deploy on Tuesday at noon');
    await save('The office opens at nine');
    await screen.stack.runJobs();
    const page = await send('save', { picks: '1', sentence: DEPLOY, group: ids.acme as string });
    expect(page.status).toBe(200);
    const id = await ruleId('draft');
    const [, to = ''] = RELOADS.exec(page.html) ?? [];
    // By its own address: a reload of the answer itself would send the form again.
    expect(to).toBe(`/admin/rules?workspace=kenso&amp;preview=${id}`);
    const again = await screen.get(to.replaceAll('&amp;', '&'));
    for (const one of [page, again]) {
      expect(one.text).toContain('This page reloads itself every 5 seconds');
      expect(one.text).toContain('The look at old memories is not done: 0 memories so far');
      expect(one.text.match(/so far/g)).toHaveLength(1);
      expect(one.text).toContain(LEFT_OUT);
      expect(one.html).toMatch(RELOADS);
      expect(one.html).not.toContain('Switch it on');
    }
    expect(rows(await listed())).toEqual([[DEPLOY, 'acme (2 people)', 'Not on yet', 'Look at it']]);
    const early = await send('on', { preview: id });
    expect(early.status).toBe(409);
    expect(early.text).toContain('still looking at the memories nearest to this rule');
  });

  it('says what it waits for, and reloads only while it can go on by itself', async () => {
    const preview = `&preview=${await ruleId('draft')}`;
    await learning({ enabled: false });
    const off = await listed(preview);
    expect(off.text).toContain('Learning is switched off, and it is what judges the memories');
    await learning({ enabled: true, monthlyCapCents: 1_000 });
    await screen.stack.adminSql`update loop_settings set paused_reason = 'endpoint'`;
    const down = await listed(preview);
    expect(down.text).toContain(
      'The model does not answer. The look at old memories goes on by itself',
    );
    expect(down.html).toMatch(RELOADS);
    expect((await listed()).text).toMatch(
      /The model does not answer\. While a rule is on, each new memory shows .*, until it answers again\./,
    );
    await learning({ enabled: true, monthlyCapCents: 0 });
    await screen.stack.runJobs();
    const page = await listed(preview);
    expect(page.text).toContain(
      "This month's spending cap is reached. The look at old memories goes on once",
    );
    for (const one of [off, page]) {
      expect(one.html).not.toMatch(RELOADS);
      expect(one.text).not.toContain('reloads itself');
      expect(one.text).toContain(
        'This is not worked out yet. Do what is said below, then press Check again.',
      );
      expect(href(one, 'Open Settings')).toBe('/admin/settings?workspace=kenso');
    }
    expect((await listed()).text).toContain(
      `spending cap is reached. While a rule is on, each new memory shows ${ITS_PERSON}, until an admin`,
    );
    const back = await learning({ enabled: true, monthlyCapCents: 1_000 });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const again = await press(page, 'again');
    expect(again.text).toContain('Checking again');
    expect(again.html).toMatch(RELOADS);
  });

  it('then says what it would hide, how sure it is, and which model judged, above the button', async () => {
    await answers(quick(true), [true], [false]);
    await screen.stack.runJobs();
    const page = await listed(`&preview=${await ruleId('draft')}`);
    expect(page.html).not.toMatch(RELOADS);
    expect(page.text).toContain('This would hide 1 memory from everyone except acme (2 people).');
    expect(page.html).toContain('<li>We deploy on Tuesday at noon</li>');
    expect(page.text).toContain('Every memory in the shared folders was looked at: 2.');
    expect(page.text).toContain(LEFT_OUT);
    const note = page.html.indexOf('fake-model judged these memories, which was not measured');
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(page.html.indexOf('Switch it on'));
    expect(await carolReads()).toHaveLength(2);
  });

  it('is on at once for new memories, and hides the old ones when its job ran', async () => {
    const on = await press(await listed(`&preview=${await ruleId('draft')}`), 'on');
    expect(on.text).toContain('The rule is on');
    // Nothing is hidden yet, so no number says that it covers none.
    expect(rows(on)[0]?.[2]).toBe('Being applied to old memories');
    const early = await follow(await listed(), `Change ${DEPLOY}`);
    expect(early.text).toContain('Who may see what it covers: acme (2 people).');
    expect(early.text).not.toContain('0 memories');
    await screen.stack.runJobs();
    expect(rows(await listed())[0]?.[2]).toBe('On 1 memory covered');
    expect(await carolReads()).toEqual(['The office opens at nine']);
    // A page left open cannot drop it now, which would open what it hides.
    const late = await send('drop', { preview: await ruleId('active') });
    expect(late.status).toBe(409);
    expect(await carolReads()).toHaveLength(1);
  });

  // DEV-35560: the count is a statement of its own, hundreds of ms with a few dozen rules on a
  // large workspace, and every page and form of the screen sent it, also those that say no number.
  it('counts what the rules cover only for a page that says the number, also at an address left behind', async () => {
    const on = await ruleId('active');
    const draft = await readyDraft('What we plan for next year');
    const COVERED = '1 memory covered';
    /** A page, and how often the memories of the rules were counted for it. */
    const counting = async (open: () => Promise<Page>): Promise<[Page, number]> => {
      const options = screen.ctx.db.$client.options as { debug?: unknown };
      let counted = 0;
      options.debug = (_connection: number, text: string) => {
        if (text.includes('access_rules_covered')) counted += 1;
      };
      const page = await open().finally(() => {
        options.debug = false;
      });
      return [page, counted];
    };

    for (const query of ['&add=1', `&draft=${draft}`, `&preview=${draft}`, `&remove=${on}`]) {
      const [page, counted] = await counting(() => listed(query));
      expect([query, page.status, counted]).toEqual([query, 200, 0]);
      expect(page.text).not.toContain(COVERED);
      expect(rows(page)).toEqual([]); // its own page, not the list
    }
    // The list, also where an address names a rule that is gone, switched on or no draft any more:
    // the number it says is the rule's, never the 0 of rules nobody counted.
    const gone = '00000000-0000-4000-8000-000000000000';
    const stale = [`&preview=${on}`, `&draft=${on}`, `&remove=${draft}`, `&preview=${gone}`];
    for (const query of ['', ...stale, '&preview=x']) {
      const [page, counted] = await counting(() => listed(query));
      expect([query, counted, rows(page)[0]?.[2]]).toEqual([query, 1, `On ${COVERED}`]);
    }
    // And the page of a rule that is on, which comes before the others an address names.
    for (const query of ['', `&preview=${on}`, '&add=1', `&remove=${draft}`]) {
      const [page, counted] = await counting(() => listed(`${query}&rule=${on}`));
      expect([query, counted]).toEqual([query, 1]);
      expect(page.text).toContain(`${COVERED}. Who may see what it covers: acme (2 people).`);
    }

    // A form counts nothing, and neither does the preview that answers it, nor the page it shows
    // again when it is refused.
    const [again, forAgain] = await counting(() => send('again', { preview: draft }));
    expect([again.status, forAgain]).toEqual([200, 0]);
    expect(again.text).toContain('Checking again');
    const same = { draft, picks: '1', sentence: 'What we plan for next year' };
    const [saved, forSaved] = await counting(() => send('save', { ...same, person: me }));
    expect([saved.status, forSaved]).toEqual([200, 0]);
    expect(saved.text).toContain('Saved. It changes nothing until you switch it on');
    const [behind, forBehind] = await counting(() => send('on', { preview: draft, seen: 'x/y' }));
    expect([behind.status, forBehind]).toEqual([200, 0]);
    expect(behind.text).toContain('who may see it is not what the page said');
    const [reworded, forReworded] = await counting(() =>
      send('wording', { rule: on, sentence: 'When we deploy' }),
    );
    expect([reworded.status, forReworded]).toEqual([200, 0]);
    expect(reworded.text).toContain(`"${DEPLOY}", which stays on until you switch this one on`);
    await send('drop', { preview: await ruleId('draft') });
    const short = { add: '1', picks: '1', sentence: 'ab', person: ids.ana as string };
    const [refused, forRefused] = await counting(() => send('save', short));
    expect([refused.status, forRefused]).toEqual([400, 0]);
    // Refused because its rule is on by now, or not on yet: the list shows, with the number.
    for (const [action, fields] of [
      ['drop', { preview: on }],
      ['remove', { remove: draft }],
    ] as const) {
      const [late, forLate] = await counting(() => send(action, fields));
      expect([action, late.status, forLate]).toEqual([action, 409, 1]);
      expect(rows(late)[0]?.[2]).toBe(`On ${COVERED}`);
    }
    // The one form whose answer says the number: who gains and who loses sight of how many. It reads
    // the rules once, counted, also when the page it was sent from is behind and it asks again.
    const lists = async () => {
      const [row] = await screen.stack.adminSql`
        select count(*)::int as n from audit_events where action = 'access_rule.list'`;
      return row?.n as number;
    };
    const picks = { rule: on, picks: '1', person: ids.ana as string };
    for (const fields of [picks, { ...picks, seen: 'x/y' }]) {
      const before = await lists();
      const [asked, forAsked] = await counting(() => send('people', fields));
      expect([forAsked, (await lists()) - before]).toEqual([1, 1]);
      expect(asked.text).toContain(`Who may see it then: Ana. ${COVERED}.`);
    }
    // Dropping the draft counts nothing, and the list it leads to counts once.
    const [dropped, forDropped] = await counting(() => send('drop', { preview: draft }));
    expect([rows(dropped), forDropped]).toEqual([
      [[DEPLOY, 'acme (2 people)', `On ${COVERED}`, 'Change']],
      1,
    ]);
    await screen.stack.runJobs();
  });
});

describe('changing a rule', () => {
  it('asks before people change, with who gains and who loses sight', async () => {
    const rule = await follow(await listed(), `Change ${DEPLOY}`);
    expect(ticked(rule)).toEqual([ids.acme]);
    const picks = { picks: '1', person: [ids.ana as string, ids.carol as string] };
    const nobody = await press(rule, 'people', { group: ids.empty as string });
    expect([nobody.status, ticked(nobody)]).toEqual([400, [ids.empty]]);
    const asked = await press(rule, 'people', picks);
    expect(asked.text).toContain('Nothing has changed yet');
    expect(asked.text).toMatch(/Gains sight Carol \(carol@test\) Loses sight Bob \(bob@test\)/);
    expect(asked.text).toContain(LEFT_OUT);
    expect(await carolReads()).toHaveLength(1);

    // Somebody else changes it meanwhile: the page would no longer say the truth, so it asks again.
    await admin.put(`access-rules/${await ruleId('active')}/audience`, {
      principalIds: [ids.carol],
      groupIds: [ids.acme],
    });
    const again = await press(asked, 'people');
    expect(again.text).toContain('Nothing has changed yet');
    expect(again.text).toMatch(/Gains sight Nobody Loses sight Bob/);
    const done = await press(again, 'people');
    expect(rows(done)[0]?.slice(0, 2)).toEqual([DEPLOY, 'Ana and Carol']);
    expect(await carolReads()).toHaveLength(2);
  });

  it('changes the wording by the same preview, and the old one holds until the new one is on', async () => {
    const rule = await follow(await listed(), `Change ${DEPLOY}`);
    const same = await press(rule, 'wording', { sentence: ` ${DEPLOY} ` });
    expect(same.status).toBe(400);
    expect(same.text).toContain('the same as before');
    const page = await press(rule, 'wording', { sentence: 'When the office opens' });
    expect(page.html).toMatch(RELOADS);
    expect(page.text).toContain(`"${DEPLOY}", which stays on until you switch this one on`);
    expect(page.text).not.toContain('sight');
    // About the memory with words of the sentence, and about what the old wording hides, which gets no
    // quick look.
    await answers(quick(true), [false], [false]);
    await screen.stack.runJobs();
    const narrow = await listed(`&preview=${await ruleId('draft')}`);
    expect(narrow.text).toContain('This would hide no memories.');
    expect(narrow.text).not.toContain('so no example is shown');
    expect(narrow.text).toContain('It would open 1 memory that only the old wording hides');

    // Not that one: a better wording takes the place of the draft, and still of the rule.
    const edit = await follow(narrow, 'Change it');
    const people = [ids.ana as string, ids.bob as string, ids.carol as string];
    await press(edit, 'save', { sentence: 'The office and deploys', person: people });
    await answers(quick(true), [true, true]);
    await screen.stack.runJobs();
    const ready = await listed(`&preview=${await ruleId('draft')}`);
    expect(ready.text).toContain(
      'This would hide 2 memories from everyone except Ana, Bob and Carol.',
    );
    expect(ready.text).toContain('1 of them is new: the old wording hides the other already.');
    expect(ready.text).toMatch(/Gains sight Bob \(bob@test\) Loses sight Nobody/);
    expect(ready.text).not.toContain('It would open');
    expect(ready.html).toContain('<li>The office opens at nine</li>');
    expect(rows(await listed()).map((row) => row[2])).toEqual([
      'On 1 memory covered',
      'Not on yet Would hide 2 memories, 1 new',
    ]);
    const on = await press(ready, 'on');
    // The old one goes by itself, so there is nothing to change on it.
    expect(rows(on).map((row) => row.slice(2))).toEqual([
      ['On until its new wording is applied 1 memory covered', ''],
      ['Being applied to old memories', 'Change'],
    ]);
    const own = await follow(on, 'Change The office and deploys');
    expect(own.text).toContain('Being applied to old memories');
    await screen.stack.runJobs();
    expect(rows(await listed()).map((row) => row[0])).toEqual(['The office and deploys']);
  });

  it('changes a rule that is not on yet: people as they are, a new sentence by a new preview', async () => {
    await send('save', { picks: '1', sentence: PAY, group: ids.acme as string });
    await screen.stack.runJobs();
    const first = await ruleId('draft');
    const edit = await follow(await listed(`&preview=${first}`), 'Change it');
    expect(edit.html).toContain(`>${PAY}</textarea>`);
    expect(ticked(edit)).toEqual([ids.acme]);
    const people = await press(edit, 'save', { sentence: PAY, person: me });
    expect(people.text).not.toContain(LEFT_OUT);
    expect(await ruleId('draft')).toBe(first);
    const reworded = await press(edit, 'save', { sentence: 'Salaries', person: me });
    expect(reworded.html).toMatch(RELOADS);
    expect(rows(await listed()).map((row) => row[0])).toEqual([
      'The office and deploys',
      'Salaries',
    ]);
    const dropped = await press(await listed(`&preview=${await ruleId('draft')}`), 'drop');
    // Not that nothing changed: what the model was not sure about is asked again.
    expect(dropped.text).toContain('Dropped the rule. It was never on, so it hid nothing');
    expect(rows(dropped)).toHaveLength(1);
  });
});

it('says in one sentence how many memories One Brain could not tell about, and who sees those', async () => {
  await save('Bob is paid well', carol);
  await save('Perhaps paid leave changes', carol);
  await screen.stack.runJobs();
  await send('save', { picks: '1', sentence: PAY, person: ids.ana as string });
  await answers(quick(true, true), [true, null], [false, false]);
  await screen.stack.runJobs();
  const page = await listed(`&preview=${await ruleId('draft')}`);
  expect(page.text).toContain(
    `This would hide 2 memories: 1 from everyone except Ana, and 1 that One Brain could not tell about. That one ${UNSETTLED}`,
  );
  expect(rows(await listed()).at(-1)?.[2]).toBe('Not on yet Would hide 2 memories');

  // As while the rest is still looked at.
  const id = await ruleId('draft');
  await screen.stack.adminSql`update access_rules set previewed_at = null where id = ${id}`;
  const running = await listed(`&preview=${id}`);
  expect(running.text).toContain(
    'So far, this would hide 2 memories: 1 from everyone except Ana, and 1 that One Brain could not tell about.',
  );
  expect(running.text).toContain('Still looking at old memories: more may follow.');
  expect(rows(await listed()).at(-1)?.[2]).toBe('Not on yet Would hide 2 memories so far');
  await press(page, 'drop');
  await screen.stack.runJobs();
});

// DEV-32619: in a large workspace the look takes hours, and what it finds first is most of it.
it('switches a rule on while old memories are still looked at, and says before that more may follow', async () => {
  const goesOn = () =>
    screen.stack.adminSql`update loop_settings set paused_reason = null, endpoint_failed_at = null`;
  // In place of the two that wait for their own check, which the job of a rule leaves to that.
  await screen.stack.adminSql`
    delete from memories where id in (select memory_id from memory_access where state = 'pending')`;
  await answers([false], [false]);
  await save('Bob is paid on Fridays');
  await save('Paid parking is full');
  await screen.stack.runJobs();
  await send('save', { picks: '1', sentence: PAY, person: ids.ana as string });
  const id = await ruleId('draft');
  const early = await listed(`&preview=${id}`);
  expect(early.html).not.toContain('Switch it on');
  // The two with a word of the rule are judged, and the model is gone before the sample is.
  await answers(quick(true, true), [true, false], 'down');
  await screen.stack.runJobs();
  const stopped = await listed(`&preview=${id}`);
  expect(stopped.text).toContain('The model does not answer.');
  expect(stopped.text).toContain('The look at old memories is not done: 2 memories so far');
  await goesOn();
  const page = await listed(`&preview=${id}`);
  expect(page.html).toMatch(RELOADS);
  expect(page.text).toContain('So far, this would hide 1 memory from everyone except Ana.');
  expect(page.text).toContain('Still looking at old memories: more may follow.');
  const button = page.html.indexOf('Switch it on');
  for (const said of [
    'The look at old memories is not done: 2 memories so far, the ones nearest to the rule first.',
    'You can switch the rule on now. The 1 memory it would hide so far is hidden at once, and more may follow: the look goes on while the rule is on, and what it finds is hidden as it comes.',
  ]) {
    expect(page.html).toContain(said);
    expect(page.html.indexOf(said)).toBeLessThan(button);
  }
  expect(await carolReads()).toHaveLength(4);

  // Somebody changed who may see it since: it shows that first, also while the look goes on.
  await admin.put(`access-rules/${id}/audience`, { principalIds: [ids.bob], groupIds: [] });
  const asked = await press(page, 'on');
  expect(asked.text).toContain(
    'Nothing has changed yet: who may see it is not what the page said.',
  );
  const on = await press(asked, 'on');
  expect(on.text).toContain(
    'The rule is on. What it would hide so far is hidden in the next few minutes.',
  );
  expect(on.text).toContain('The look goes on, and more may follow');
  expect(rows(on).at(-1)?.[2]).toBe('On, still looking at old memories');

  // Its job hides what was found, and the model is gone again before the rest.
  await answers('down');
  await screen.stack.runJobs();
  await goesOn();
  expect(await carolReads()).toHaveLength(3);
  expect(rows(await listed()).at(-1)?.[2]).toBe(
    'On, still looking at old memories 1 memory hidden so far',
  );
  const rule = await listed(`&rule=${id}`);
  expect(rule.text).toContain('1 memory hidden so far. Who may see what it covers: Bob.');
  expect(rule.text).toContain('The look at old memories is not done: 2 memories so far');
  expect(rule.text).not.toContain('You can switch the rule on now');

  // It comes back, and finds one more in the sample.
  await answers([false, true]);
  await screen.stack.tick();
  expect(rows(await listed()).at(-1)?.[2]).toBe('On 2 memories covered');
  expect((await listed(`&rule=${id}`)).text).not.toContain('is not done');
  await admin.del(`access-rules/${id}`);
  await screen.stack.runJobs();
});

it('leads to the agent nobody sees the memories of, and its person sees and opens them once picked', async () => {
  const bot = (await admin.post('agents', { name: 'support-bot' })).body.id as string;
  await admin.put('grants', { path: 'team', principal: 'support-bot', role: 'edit' });
  const { key } = (await admin.post(`agents/${bot}/keys`, {})).body;
  const text = 'The support line opens at nine';
  await save(text, rest(screen.stack, key));
  const page = await listed();
  expect(page.text).toContain(UNSETTLED);
  const agents = await follow(page, 'Pick who looks after it');
  // A rule is on, so somebody is needed: not the "Not needed yet" of a team without one.
  expect(agents.text).toContain('Nobody Nobody can see 1 of its memories: pick somebody');
  expect(agents.text).not.toContain('Not needed yet');
  const problem = 'Nobody can see some of what support-bot saved: pick who looks after support-bot';
  expect((await screen.get('/admin/status')).text).toContain(problem);
  expect(await reads(bob)).not.toContain(text);
  const fields = { agent: bot, person: ids.bob as string };
  const picked = await screen.post('/admin/keys/person?workspace=kenso', fields);
  expect(picked.text).toContain('bob@test now looks after support-bot');
  expect(picked.text).not.toContain('Nobody can see');
  expect((await screen.get('/admin/status')).text).not.toContain(problem);
  expect(await reads(bob)).toContain(text);
  expect(await reads(carol)).not.toContain(text);
  // He is no admin, and as the page says, who else sees it is up to him.
  const { body } = await bob.get('memories?folder=team');
  const its = (body.data as { id: string; text: string }[]).find((row) => row.text === text);
  expect((await bob.put(`memories/${its?.id}/access`, { open: true })).status).toBe(204);
  expect(await reads(carol)).toContain(text);
  // The tests after this one count what the rule covers and what waits.
  await screen.stack.adminSql`delete from memories where author_principal_id = ${bot}`;
});

describe('a form for a draft, once somebody else has changed that draft', () => {
  it.each([
    ['dropping it', 'drop', () => ({})],
    ['its people', 'save', () => ({ person: ids.carol as string })],
    ['its wording', 'save', () => ({ sentence: 'Other words', person: ids.carol as string })],
  ] as const)(
    'refuses %s when the rule is on by now, and leaves it on',
    async (_what, form, fields) => {
      const id = await readyDraft('Plans for the summer');
      const page = await listed(`&${form === 'drop' ? 'preview' : 'draft'}=${id}`);
      const sentence = { sentence: 'Plans for the summer' };
      const late = await meanwhile(id, 'active', () =>
        press(page, form, form === 'drop' ? {} : { ...sentence, ...fields() }),
      );
      expect([late.status, late.text.includes(ON_BY_NOW)]).toEqual([409, true]);
      expect(late.text).not.toMatch(/Dropped|Saved/);
      expect(await stored(id)).toMatchObject({ state: 'active', principal_ids: [ids.ana] });
      // Nor is there a second rule with the other words.
      expect(rows(await listed()).map((row) => row[0])).toEqual([
        'The office and deploys',
        'Plans for the summer',
      ]);
      await admin.del(`access-rules/${id}`);
    },
  );

  it('asks again before it switches on a draft whose people somebody changed since the page', async () => {
    const id = await readyDraft('Plans for the autumn');
    const page = await listed(`&preview=${id}`);
    expect(page.text).toContain('Who may see it: Ana.');
    const changed = await admin.put(`access-rules/${id}/audience`, {
      principalIds: [ids.carol],
      groupIds: [],
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const asked = await press(page, 'on');
    expect(asked.status).toBe(200);
    expect(asked.text).toContain(
      'Nothing has changed yet: who may see it is not what the page said. Look at it again, then switch it on',
    );
    expect(asked.text).toContain('Who may see it: Carol.');
    expect(await stored(id)).toMatchObject({ state: 'draft', principal_ids: [ids.carol] });
    // Changed while the page's answer is worked out: refused under the rule's lock.
    const late = await meanwhile(id, { principalIds: [ids.bob as string] }, () =>
      press(asked, 'on'),
    );
    expect(late.status).toBe(409);
    expect(late.text).toContain('Who may see this rule changed since you looked at it');
    expect(await stored(id)).toMatchObject({ state: 'draft', principal_ids: [ids.bob] });
    // On a page that shows the people of now, it is switched on.
    const on = await press(await listed(`&preview=${id}`), 'on');
    expect(on.text).toContain('The rule is on.');
    expect(await stored(id)).toMatchObject({ state: 'active', principal_ids: [ids.bob] });
    await admin.del(`access-rules/${id}`);
  });

  it('says of a draft written over the API that nobody asked yet, and works it out when asked', async () => {
    const made = await admin.post('access-rules', {
      sentence: 'Plans for the harvest',
      principalIds: [ids.ana],
      groupIds: [],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const page = await listed(`&preview=${made.body.id}`);
    expect(page.text).toContain('This is not worked out yet. Press Work it out.');
    expect(page.text).toContain('Nobody asked yet what this rule would hide');
    expect(page.text).not.toContain('Working out what this would hide');
    expect(page.html).not.toMatch(RELOADS);
    expect(page.text).not.toContain('Open Settings');
    const asked = await press(page, 'again');
    expect(asked.text).toContain('Working it out');
    expect(asked.text).toContain('Working out what this would hide');
    expect(asked.html).toMatch(RELOADS);
    await screen.stack.runJobs();
    await admin.del(`access-rules/${made.body.id}`);
  });

  it('keeps a new wording that was saved when the old draft is gone already', async () => {
    const id = await readyDraft('Plans for the winter');
    const page = await listed(`&draft=${id}`);
    const fields = { sentence: 'Plans for the spring', person: ids.ana as string };
    const saved = await meanwhile(id, 'removed', () => press(page, 'save', fields));
    expect([saved.status, saved.text.includes('Saved. It changes nothing')]).toEqual([200, true]);
    expect(rows(await listed()).map((row) => row[0])).toEqual([
      'The office and deploys',
      'Plans for the spring',
    ]);
    await admin.del(`access-rules/${await ruleId('draft')}`);
  });

  it('never says a rule was dropped that was on, when both are pressed at once', async () => {
    for (let i = 0; i < 6; i += 1) {
      const id = await readyDraft(`Plans for the year ${i}`);
      // Both buttons of the same page, which sends who may see it with the first.
      const page = await listed(`&preview=${id}`);
      const [on, drop] = await Promise.all([press(page, 'on'), press(page, 'drop')]);
      const now = await stored(id);
      if (drop.status === 200) {
        expect([on.status, now]).toMatchObject([404, { state: 'removed', was_on: false }]);
      } else {
        expect([drop.status, on.status, now.state]).toEqual([409, 200, 'active']);
      }
      if (now.state === 'active') await admin.del(`access-rules/${id}`);
    }
    await screen.stack.runJobs();
  });
});

describe('a rule that goes', () => {
  it('says when nobody can pass it any more, with the way to pick people', async () => {
    for (const name of ['ana', 'bob', 'carol']) await admin.del(`members/${ids[name]}`);
    const page = await listed();
    expect(rows(page)[0]?.[1]).toBe('Nobody: what it covers stays hidden Pick people');
    expect((await follow(page, 'Pick people')).text).toContain(
      'Who may see what it covers: nobody.',
    );
  });

  it('says how many memories removing it opens, and to whom, before it does', async () => {
    const page = await follow(
      await follow(await listed(), 'Change The office and deploys'),
      'Remove the rule',
    );
    expect(page.text).toContain(
      'This opens 2 memories to everyone who can read their folders. Now nobody sees them.',
    );
    expect(page.text).toContain(CHECKED_AGAIN);
    expect(rows(await listed())).toHaveLength(1);
    const done = await press(page, 'remove');
    expect(done.text).toContain(`Removed the rule, which opened 2 memories. ${CHECKED_AGAIN}`);
    expect(rows(done)).toEqual([[expect.stringMatching(/^No rules yet/)]]);
    const twice = await press(page, 'remove');
    expect(twice.status).toBe(404);
    expect(twice.text).toContain('That rule is gone');
  });

  it('prints a hostile sentence as text', async () => {
    const evil = '<img src=x> & "prices"';
    const page = await send('save', { picks: '1', sentence: evil, person: me });
    for (const { html } of [page, await listed()]) {
      expect(html).toContain('&lt;img src=x&gt;');
      expect(html).not.toContain('<img');
    }
  });
});
