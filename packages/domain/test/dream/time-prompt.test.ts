// The dream pass's time rewrite (S-tier D39): the date reader and the prompt. No database.
import { describe, expect, it } from 'vitest';
import { passedDay, type StatedDay, statedDates, timePrompt } from '../../src/loop/prompts/time.ts';

describe('statedDates', () => {
  it.each([
    ['The kickoff is on 2025-11-14.', '2025-11-01', ['2025-11-14']],
    ['The kickoff is planned for Friday 14 Nov 2025.', '2025-11-10', ['2025-11-14']],
    ['Acme renews Nov 14, 2026.', '2025-11-10', ['2026-11-14']],
    ['We ship on 14 November.', '2025-11-10', ['2025-11-14']],
    ['The call moved to 14 Jan.', '2025-12-20', ['2026-01-14']],
    ['The demo is tomorrow.', '2025-11-10', ['2025-11-11']],
    ['We ship it next week.', '2025-11-12', ['2025-11-23']],
    ['The budget review is next month.', '2025-11-12', ['2025-12-31']],
    ['We met on 3 Nov and meet again on 30 Nov.', '2025-11-01', ['2025-11-03', '2025-11-30']],
    ['Acme prefers email over calls.', '2025-11-10', []],
    ['The market grew 3 percent.', '2025-11-10', []],
    ['It is due on 31 Feb 2026.', '2025-11-10', []],
    // The verb, and a time of day: neither is a day.
    ['Workspace 24 may get one, and at most 19 may be text.', '2026-11-26', []],
    ['The runs stopped on 2 Dec 03:15 UTC.', '2026-12-02', ['2026-12-02']],
    ['Acme renews on 24 May.', '2026-05-10', ['2026-05-24']],
    ['The contract ends 24 may 2026.', '2026-01-10', ['2026-05-24']],
  ])('%s (said %s)', (text, said, expected) => {
    expect(statedDates(text, said).map((stated) => stated.day)).toEqual(expected);
  });

  // A day without a year (DEV-38805): the words beside it say whether it is over or still ahead.
  it.each([
    // Over, said in January and in July.
    ['We met Acme on 28 December.', '2027-01-05', '2026-12-28'],
    ['We met Acme on 28 December.', '2027-07-05', '2026-12-28'],
    ['On December 28 Dana decided to keep Postfix.', '2027-01-05', '2026-12-28'],
    ['The board is live since 28 December.', '2027-07-05', '2026-12-28'],
    ['The pilot started on 14 March.', '2027-01-05', '2026-03-14'],
    ['The trial ended on 30 September.', '2027-01-05', '2026-09-30'],
    ['Merged 28 December: the new sidebar.', '2027-01-05', '2026-12-28'],
    // Still ahead, said in January and in July.
    ['The Acme contract ends 30 September.', '2027-01-05', '2027-09-30'],
    ['The Acme contract ends 30 September.', '2027-07-05', '2027-09-30'],
    ['The campaign is paused until 30 September.', '2027-01-05', '2027-09-30'],
    ['Send the report by 28 January.', '2027-07-05', '2028-01-28'],
    ['On 30 September the domain expires.', '2027-01-05', '2027-09-30'],
    ['The audit is planned for 28 January.', '2027-07-05', '2028-01-28'],
    ['Dana decided that the trial ends 30 September.', '2027-01-05', '2027-09-30'],
    // No word says it: the day within 60 days of the day it was said.
    ['Acme kickoff: 28 December.', '2027-01-05', '2026-12-28'],
    ['Acme kickoff: 14 February.', '2027-01-05', '2027-02-14'],
    ['The offer ran until 28 December.', '2027-01-05', '2026-12-28'],
    ['The launch was planned for 28 December.', '2027-01-05', '2026-12-28'],
    ['The launch is on 5 January.', '2027-01-05', '2027-01-05'],
    // The weekday beside it tells the year: 28 December is a Monday in 2026 and a Tuesday in 2027.
    ['Acme offer, valid until Mon 28 December.', '2027-01-05', '2026-12-28'],
    ['Acme offer, valid until Tuesday, December 28.', '2027-01-05', '2027-12-28'],
    ['First send: Mon 22 Feb.', '2026-12-02', '2027-02-22'],
    // A day within the next 60 is meant whatever the words beside it.
    ['The first send, timed to the reset, moved from 14 January.', '2026-12-20', '2027-01-14'],
  ])('settles the year of "%s" (said %s)', (text, said, expected) => {
    expect(statedDates(text, said)).toEqual([{ day: expected, orNext: null }]);
  });

  it.each([
    // It reads as ahead, and the day went by a week before it was said.
    ['The offer is valid until 28 December.', '2027-01-05', '2026-12-28', '2027-12-28'],
    ['The Acme contract ends 30 June.', '2027-07-05', '2027-06-30', '2028-06-30'],
    // No word says it, and neither day is near.
    ['Acme offsite: 30 September.', '2027-01-05', '2026-09-30', '2027-09-30'],
    ['Acme offsite: 28 December.', '2027-07-05', '2026-12-28', '2027-12-28'],
    // Only words close to the day count: "decided" is about something else.
    [
      'Dana decided it with the whole team in the room, so Acme pays from 30 September.',
      '2027-01-05',
      '2026-09-30',
      '2027-09-30',
    ],
    // The words say both.
    ['The offer ran until 30 September.', '2027-01-05', '2026-09-30', '2027-09-30'],
  ])('leaves the year of "%s" open (said %s)', (text, said, day, orNext) => {
    expect(statedDates(text, said)).toEqual([{ day, orNext }]);
  });

  it('reads each day of a sentence by the words beside that day', () => {
    const text = 'We met Acme on 28 December and the launch is planned for 20 January.';
    expect(statedDates(text, '2027-01-05')).toEqual([
      { day: '2026-12-28', orNext: null },
      { day: '2027-01-20', orNext: null },
    ]);
  });

  it('reads 29 February in the leap year beside it', () => {
    expect(statedDates('The pilot starts on 29 February.', '2027-07-05')).toEqual([
      { day: '2028-02-29', orNext: null },
    ]);
  });
});

describe('passedDay', () => {
  const january = '2027-01-06';
  it.each([
    ['We met Acme on 28 December.', { day: '2026-12-28', open: [] }],
    [
      'The offer is valid until 28 December.',
      { day: '2026-12-28', open: [{ day: '2026-12-28', orNext: '2027-12-28' }] },
    ],
    [
      'Acme offsite: 30 September.',
      { day: '2026-09-30', open: [{ day: '2026-09-30', orNext: '2027-09-30' }] },
    ],
    // A later day that is settled does not close the open one.
    [
      'We signed Acme on 3 January and the offer is valid until 28 December.',
      { day: '2027-01-03', open: [{ day: '2026-12-28', orNext: '2027-12-28' }] },
    ],
    ['The Acme contract ends 30 September.', null],
    ['We met Acme on 28 December and the launch is planned for 20 January.', null],
    ['Acme prefers email over calls.', null],
  ])('%s', (text, expected) => {
    expect(passedDay(text, '2027-01-05', january)).toEqual(expected);
  });

  it('takes the later day of an open year once that has passed too', () => {
    const text = 'The offer is valid until 28 December.';
    expect(passedDay(text, '2027-01-05', '2027-12-28')?.day).toBe('2026-12-28');
    expect(passedDay(text, '2027-01-05', '2027-12-29')).toEqual({
      day: '2027-12-28',
      open: [],
    });
  });
});

describe('timePrompt', () => {
  it('holds today, the day it was said, the date that passed, the memory and the newer ids, and asks for time_answer', () => {
    const request = timePrompt({
      text: 'Acme renews next month.',
      said: '2026-10-02',
      today: '2026-12-03',
      passed: '2026-11-30',
      open: [],
      newer: [{ id: 'm2', text: 'Acme renewed on 30 Oct.' }],
    });
    expect(request.schemaName).toBe('time_answer');
    expect(request.system).toContain('was planned for');
    const user = request.messages[0]?.content ?? '';
    expect(request.system).toContain('<passed>');
    // A period counts as its last day (statedDates): the model is told so, and to name the period.
    expect(request.system).toContain('only the last day of that period');
    expect(request.system).toContain('was planned for the week ending 23 Nov 2025');
    for (const part of [
      '<today>2026-12-03</today>',
      '<said>2026-10-02</said>',
      '<passed>2026-11-30</passed>',
      'Acme renews next month.',
      'id="m2"',
    ]) {
      expect(user).toContain(part);
    }
  });

  it('tells the model of both days when a year is open, and else says nothing of it (DEV-38805)', () => {
    const asked = (open: StatedDay[]) =>
      timePrompt({
        text: 'We signed Acme on 3 January and the offer is valid until 28 December.',
        said: '2027-01-05',
        today: '2027-01-06',
        passed: '2027-01-03',
        open,
        newer: [],
      });
    const open = asked([{ day: '2026-12-28', orNext: '2027-12-28' }]);
    expect(open.messages[0]?.content).toContain('2026-12-28 or 2027-12-28');
    expect(asked([]).messages[0]?.content).not.toContain('without a year');
    expect(asked([]).system).toBe(open.system);
  });
});
