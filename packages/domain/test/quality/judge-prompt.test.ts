// The accuracy judge's prompt (S-tier D37). No database.
import { describe, expect, it } from 'vitest';
import { JudgeAnswer, judgePrompt } from '../../src/loop/prompts/judge.ts';

describe('judgePrompt', () => {
  it('holds the item, its evidence, the nearby memories and today, and asks for judge_answer', () => {
    const request = judgePrompt({
      subject: 'memory',
      text: 'Acme renews in April.',
      evidence: ['user: Acme told us they renew in April'],
      nearby: ['Acme renews every April.'],
      today: '2026-11-23',
    });
    expect(request.schemaName).toBe('judge_answer');
    for (const label of ['right', 'wrong', 'duplicate', 'stale', 'sensitive']) {
      expect(request.system).toContain(label);
    }
    const user = request.messages[0]?.content ?? '';
    for (const part of [
      '<item kind="memory">',
      'Acme renews in April.',
      'Acme told us they renew in April',
      'Acme renews every April.',
      '2026-11-23',
    ]) {
      expect(user).toContain(part);
    }
  });

  it('accepts exactly the five labels', () => {
    expect(JudgeAnswer.parse({ label: 'stale' })).toEqual({ label: 'stale' });
    expect(() => JudgeAnswer.parse({ label: 'maybe' })).toThrow();
  });
});
