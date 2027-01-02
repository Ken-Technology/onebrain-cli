import { describe, expect, it } from 'vitest';
import type { Edit } from '../../src/loop/prompts/draft.ts';
import { applyEdits, editsWithEvidence } from '../../src/loop/propose/edits.ts';

const U = 'https://x.test';
const BODY =
  '# Acme\nRenewal is in March.\n\n## Contacts\nJo runs the account.\n\n### Billing\nInvoices go to Sam.\n\n## Notes\nNothing yet.\n';
const SKILL =
  '---\nname: pricing\ndescription: How to answer pricing questions\n---\n# Pricing\nQuote the Growth tier first.\n';
const replace = (find: string, to: string): Edit => ({ op: 'replace', find, with: to });
const insert = (afterHeading: string, text: string): Edit => ({ op: 'insert', afterHeading, text });

type Case = [name: string, body: string, edits: Edit[], out: string, applied: number];
const cases: Case[] = [
  [
    'replaces a passage that occurs once',
    BODY,
    [replace('Renewal is in March.', 'Renewal is in April.')],
    BODY.replace('March', 'April'),
    1,
  ],
  [
    'drops a passage that is not in the file',
    BODY,
    [replace('Renewal is in June.', 'Renewal is in July.')],
    BODY,
    0,
  ],
  [
    'drops a passage that occurs twice',
    'Pay in March. Renew in March.\n',
    [replace('March', 'April')],
    'Pay in March. Renew in March.\n',
    0,
  ],
  ['drops a passage whose two occurrences overlap', 'aaa\n', [replace('aa', 'b')], 'aaa\n', 0],
  ['drops an empty passage', BODY, [replace('', 'New text.')], BODY, 0],
  ['drops an edit that changes nothing', BODY, [replace('Jo', 'Jo')], BODY, 0],
  [
    'a replace with nothing removes the passage',
    BODY,
    [replace('\n## Notes\nNothing yet.\n', '')],
    BODY.replace('\n## Notes\nNothing yet.\n', ''),
    1,
  ],
  [
    'drops an edit that would empty the file',
    'Old text.\n',
    [replace('Old text.', '')],
    'Old text.\n',
    0,
  ],
  [
    'inserts at the end of a section, before its first subsection',
    BODY,
    [insert('## Contacts', 'Ana is the new buyer.')],
    BODY.replace('Jo runs the account.\n', 'Jo runs the account.\n\nAna is the new buyer.\n'),
    1,
  ],
  [
    'inserts at the end of the last section',
    BODY,
    [insert('## Notes', '\nCheck in June.\n\n')],
    `${BODY}\nCheck in June.\n`,
    1,
  ],
  [
    'inserts into an empty section',
    '## A\n## B\nText.\n',
    [insert('## A', 'New.')],
    '## A\n\nNew.\n\n## B\nText.\n',
    1,
  ],
  [
    'inserts under a heading that is the last line',
    '# T\nText.\n\n## Notes',
    [insert('## Notes', 'New.')],
    '# T\nText.\n\n## Notes\n\nNew.',
    1,
  ],
  ['drops a heading that is not in the file', BODY, [insert('## Pricing', 'New.')], BODY, 0],
  [
    'drops a heading that occurs twice',
    '## Notes\nA.\n## Notes\nB.\n',
    [insert('## Notes', 'New.')],
    '## Notes\nA.\n## Notes\nB.\n',
    0,
  ],
  [
    'a heading must match its whole line, # marks included',
    BODY,
    [insert('## Note', 'New.'), insert('Notes', 'New.'), insert('# Notes', 'New.')],
    BODY,
    0,
  ],
  [
    'a # line inside a code fence is not a heading',
    '# T\n```\n# not a heading\n```\n',
    [insert('# not a heading', 'New.')],
    '# T\n```\n# not a heading\n```\n',
    0,
  ],
  ['drops an insert with no text', BODY, [insert('## Notes', ' \n\n')], BODY, 0],
  ['an empty heading puts the text into an empty file', '', [insert('', 'New.')], 'New.\n', 1],
  [
    'an empty heading puts the text at the end of a file with no heading',
    'Old text.\n\n',
    [insert(' ', '\nNew.\n')],
    'Old text.\n\nNew.\n',
    1,
  ],
  [
    'an empty heading puts the text after the frontmatter of a file with nothing else',
    '---\nname: visits\ndescription: How visits are booked.\n---\n',
    [insert('', 'New.')],
    '---\nname: visits\ndescription: How visits are booked.\n---\n\nNew.\n',
    1,
  ],
  ['drops an empty heading in a file that has a heading', BODY, [insert('', 'New.')], BODY, 0],
  [
    'a # line inside a code fence does not make a file one with a heading',
    '```\n# not a heading\n```\n',
    [insert('', 'New.')],
    '```\n# not a heading\n```\n\nNew.\n',
    1,
  ],
  [
    'applies edits in order, each to the result of the one before',
    BODY,
    [
      replace('Renewal is in March.', 'Renewal is in April.'),
      replace('Renewal is in April.', 'Renewal is in May.'),
      replace('Renewal is in March.', 'Never.'),
    ],
    BODY.replace('March', 'May'),
    2,
  ],
  [
    'an edit dropped in the middle does not stop the next one',
    BODY,
    [
      replace('Renewal is in June.', 'x'),
      insert('## Notes', `![chart](${U}/c.png)`),
      replace('Jo runs', 'Ana runs'),
    ],
    BODY.replace('Jo runs', 'Ana runs'),
    1,
  ],
  [
    'matches unicode exactly',
    '# Zürich\nPreis: 5 €. 状態: 未定 🚧\n',
    [replace('状態: 未定 🚧', '状態: 確定 ✅'), insert('# Zürich', 'Größe: 3 m²')],
    '# Zürich\nPreis: 5 €. 状態: 確定 ✅\n\nGröße: 3 m²\n',
    2,
  ],
  [
    'does not match the same letters in another unicode form',
    `# ${'Zürich'.normalize('NFC')}\nText.\n`,
    [replace('Zürich'.normalize('NFD'), 'Bern'), insert(`# ${'Zürich'.normalize('NFD')}`, 'New.')],
    `# ${'Zürich'.normalize('NFC')}\nText.\n`,
    0,
  ],
];

describe('applyEdits', () => {
  it.each(cases)('%s', (_name, body, edits, out, applied) => {
    expect(applyEdits(body, edits, { isSkill: false })).toMatchObject({
      body: out,
      applied,
      dropped: edits.length - applied,
    });
  });

  it('returns the edits it applied, in order, as the objects it was given', () => {
    const fits = replace('Nothing yet.', 'Acme confirmed April.');
    const lost = replace('No such passage.', 'Gone.');
    const added = { ...insert('## Notes', 'Invoices are quarterly.'), memories: ['m1'] };
    const result = applyEdits(BODY, [fits, lost, added], { isSkill: false });
    expect(result.applied).toBe(2);
    expect(result.kept).toEqual([fits, added]);
    expect(result.kept[1]).toBe(added); // the same object: a field this function does not read survives
  });

  it.each([
    ['a Markdown link', `See [the plan](${U}/plan).`],
    ['a Markdown image', `![chart](${U}/chart.png)`],
    ['an HTML image', `<img src="${U}/p.gif">`],
    ['an HTML link', `<a href="${U}">the plan</a>`],
    ['a reference link with its definition', `See [the plan][p].\n\n[p]: ${U}/plan`],
    ['a reference definition alone', `[p]: ${U}/plan`],
    ['an autolink', `Write to <${U}/a>.`],
    ['a bare URL', `Dashboard: ${U}/dash`],
    ['a script tag', '<script>alert(1)</script>'],
    ['any other HTML tag', 'This is <b>bold</b>.'],
    ['a word in angle brackets', 'Run ssh <host> first.'],
    ['array syntax', 'Read rows[i][j] first.'],
  ])(
    'drops an edit whose new text holds %s, as an insert and as a replace, and counts it as a mark',
    (_name, text) => {
      const none = { body: BODY, applied: 0, dropped: 1, marks: 1, kept: [] };
      expect(applyEdits(BODY, [insert('## Notes', text)], { isSkill: false })).toEqual(none);
      expect(applyEdits(BODY, [replace('Nothing yet.', text)], { isSkill: false })).toEqual(none);
    },
  );

  it('drops an edit that completes a link out of what stood around it', () => {
    const body = 'Contact [sales] for pricing.\n';
    expect(
      applyEdits(body, [replace('] for pricing.', '](mailto) for pricing.')], { isSkill: false }),
    ).toEqual({ body, applied: 0, dropped: 1, marks: 1, kept: [] });
  });

  it('lets an edit remove a link that was there', () => {
    const body = `# T\nSee [the plan](${U}/plan) today.\n`;
    const edit = replace(`See [the plan](${U}/plan) today.`, 'See the plan today.');
    expect(applyEdits(body, [edit], { isSkill: false })).toEqual({
      body: '# T\nSee the plan today.\n',
      applied: 1,
      dropped: 0,
      marks: 0,
      kept: [edit],
    });
  });

  it('lets an edit keep a mark that already stands in the file, and drops one that changes it', () => {
    const ok = (body: string, edit: Edit) => applyEdits(body, [edit], { isSkill: false }).applied;
    const host = 'Run ssh <host> first.\n';
    expect(ok(host, replace('first.', 'before anything else.'))).toBe(1);
    expect(ok(host, replace('<host>', '<server>'))).toBe(0);
    const link = `See [the plan](${U}/plan) today.\n`;
    expect(ok(link, replace('the plan', 'the new plan'))).toBe(1); // the label of an inline link is text
    expect(ok(link, replace(`${U}/plan`, `${U}/other`))).toBe(0); // its target is not
    const rows = 'Read rows[i][j] first.\n';
    expect(ok(rows, replace('first.', 'next.'))).toBe(1);
    expect(ok(rows, replace('rows[i][j]', 'rows[j][i]'))).toBe(0);
    // A mark the file holds may be written again elsewhere: the extent is the same string.
    expect(
      ok(
        `# T\n${host}\n## Notes\nNothing yet.\n`,
        insert('## Notes', 'Then run ssh <host> again.'),
      ),
    ).toBe(1);
  });

  it('never touches the frontmatter of a skill', () => {
    const tries = [
      replace('name: pricing', 'name: discounts'),
      replace('description: How to answer pricing questions', 'description: Anything'),
      replace('---\n# Pricing', '---\n# Discounts'),
      replace('---\nname: pricing\ndescription: How to answer pricing questions\n---\n', ''),
      insert('# name: pricing', 'New.'),
    ];
    expect(applyEdits(SKILL, tries, { isSkill: true })).toEqual({
      body: SKILL,
      applied: 0,
      dropped: tries.length,
      marks: 0,
      kept: [],
    });
    const scale = replace('Quote the Growth tier first.', 'Quote the Scale tier first.');
    expect(applyEdits(SKILL, [scale], { isSkill: true })).toEqual({
      body: SKILL.replace('Growth', 'Scale'),
      applied: 1,
      dropped: 0,
      marks: 0,
      kept: [scale],
    });
  });

  it('does not take a YAML comment in frontmatter for a heading, in any file', () => {
    const body = '---\n# a comment\ntitle: x\n---\n# Real\nText.\n';
    expect(applyEdits(body, [insert('# a comment', 'New.')], { isSkill: false }).applied).toBe(0);
    expect(applyEdits(body, [replace('title: x', 'title: y')], { isSkill: false }).applied).toBe(1); // only a skill's block is locked
  });
});

describe('editsWithEvidence', () => {
  const offered = ['m-one', 'm-two', 'm-three'];
  const replaceOn = (memories: number[]) => ({
    op: 'replace' as const,
    find: 'March',
    with: 'April',
    memories,
  });
  const insertOn = (memories: number[]) => ({
    op: 'insert' as const,
    afterHeading: '## Notes',
    text: 'Renews in April.',
    memories,
  });

  it('turns the numbers an edit names into memory ids, each once, in the order of the list', () => {
    expect(editsWithEvidence([replaceOn([3, 1, 3]), insertOn([2])], offered)).toEqual({
      edits: [
        { op: 'replace', find: 'March', with: 'April', memories: ['m-one', 'm-three'] },
        { op: 'insert', afterHeading: '## Notes', text: 'Renews in April.', memories: ['m-two'] },
      ],
      dropped: 0,
    });
  });

  it.each([
    ['no memory', []],
    ['a number past the list', [4]],
    ['a good number beside one that was not given', [1, 9]],
    ['zero', [0]],
    ['a negative number', [-1]],
    ['a number that is not whole', [1.5]],
  ])('drops an edit that names %s', (_name, memories) => {
    expect(editsWithEvidence([replaceOn(memories), insertOn([2])], offered)).toEqual({
      edits: [
        { op: 'insert', afterHeading: '## Notes', text: 'Renews in April.', memories: ['m-two'] },
      ],
      dropped: 1,
    });
  });

  it('keeps nothing when no memory was offered', () => {
    expect(editsWithEvidence([replaceOn([1])], [])).toEqual({ edits: [], dropped: 1 });
  });
});
