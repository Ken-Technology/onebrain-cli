// DEV-38705: the answers on a chat's share page are staged, sent together and changed afterwards.
import { describe, expect, it } from 'vitest';
import { CHAT, run } from './agents-fake.ts';

const Q = 'share:calls:index.html:q1';
const asks = (over: object = {}) => ({
  questions: [
    {
      id: Q,
      question: 'Where should it dock?',
      options: [
        { value: 'right', label: 'Docked right', own_words: false },
        { value: '__other__', label: 'Other', own_words: true },
      ],
      state: 'open',
      answer: null,
      ...over,
    },
  ],
  total: 1,
  answered: 0,
  staged: 0,
  goes_out_in: null,
});
const said = (picks: string[], more: object = {}) => ({
  picks,
  other: '',
  skip: false,
  note: '',
  change: false,
  ...more,
});
const sent = ({ asked }: Awaited<ReturnType<typeof run>>) =>
  asked.map(([op, { idempotency_key: key, ...body }]) => [op, body, typeof key]);

describe('answers', () => {
  it('shows each question with its options, its state and its answer', async () => {
    const open = await run(['answers', CHAT], { page_answers: asks() });
    expect(open.code).toBe(0);
    expect(open.out).toMatch(
      /q1 +open +Where should it dock\?.*right \(Docked right\).*__other__\* \(Other\)/,
    );
    expect(sent(open)).toEqual([['page_answers', { id: CHAT }, 'undefined']]);
    const over = { state: 'sent', answer: said(['__other__'], { other: 'On the left' }) };
    const gone = await run(['answers', CHAT], { page_answers: asks(over) });
    expect(gone.out).toMatch(/sent +Where should it dock\? +On the left/);
  });

  it('stages an answer, and says of a change that it is one and when it goes', async () => {
    const answer = said(['right'], { note: 'For now', change: true });
    const result = await run(
      ['answers', 'stage', CHAT, Q, '--option', 'right', '--note', 'For now'],
      { page_answer_stage: { ...asks({ state: 'staged', answer }), staged: 1, goes_out_in: 290 } },
    );
    expect(result.code).toBe(0);
    expect(sent(result)).toEqual([
      [
        'page_answer_stage',
        { id: CHAT, question: Q, options: ['right'], note: 'For now' },
        'string',
      ],
    ]);
    expect(result.out).toMatch(/staged change .*Docked right \(For now\)/);
    expect(result.err).toContain(`1 staged: they go with onebrain agents answers send ${CHAT}`);
    expect(result.err).toContain('in 290 s');
    const there = await run(
      ['answers', CHAT],
      { page_answers: { ...asks({ state: 'staged', answer }), staged: 1 } },
      { workspace: 'kenso' },
    );
    expect(there.err).toContain(`answers send ${CHAT} --workspace kenso`);
  });

  it('takes one kind of answer', async () => {
    for (const flags of [[], ['--skip', '--option', 'right'], ['--clear', '--other', 'x']]) {
      const result = await run(['answers', 'stage', CHAT, Q, ...flags], { page_answer_stage: {} });
      expect([result.code, result.asked]).toEqual([2, []]);
    }
    const skip = await run(['answers', 'stage', CHAT, Q, '--skip'], { page_answer_stage: asks() });
    expect(sent(skip)[0]?.[1]).toEqual({ id: CHAT, question: Q, skip: true });
    const answer = said([], { skip: true, note: 'Not now' });
    const noted = await run(['answers', CHAT], { page_answers: asks({ state: 'staged', answer }) });
    expect(noted.out).toContain('skipped (Not now)');
  });

  it('sends what is staged, and says why nobody reads it soon', async () => {
    const result = await run(['answers', 'send', CHAT], {
      page_answer_send: { sent: true, answers: 2, delivery: 'none', warning: 'No agent listens' },
    });
    expect([result.code, result.out, result.err]).toEqual([0, 'Sent 2\n', 'No agent listens\n']);
    const none = await run(['answers', 'send', CHAT], { page_answer_send: { sent: false } });
    expect(none.out).toBe('Nothing is staged.\n');
  });
});
