import { describe, expect, it } from 'vitest';
import { reverifyPrompt } from '../../src/loop/prompts/reverify.ts';

describe('reverifyPrompt', () => {
  it("is the draft's question with the check rule, the memories numbered, and the reverify_answer schema", () => {
    const request = reverifyPrompt({
      path: 'clients/acme.md',
      body: '# Acme\n\nRenewal is in March.\n',
      memories: [
        { text: 'Acme renews in April.', date: '2026-11-20', quotes: ['we moved it to April'] },
      ],
    });
    const user = request.messages[0]?.content as string;
    expect(user).toContain('<file path="clients/acme.md">');
    expect(user).toContain('1. (2026-11-20) Acme renews in April.');
    expect(request.system).toContain("This is the file's periodic check.");
    expect(request.schemaName).toBe('reverify_answer');
    expect(request.system).not.toContain('too long for one read');
  });

  it('tells a window of a long file which part it is, and to change only by replace (task 205)', () => {
    const request = reverifyPrompt({
      path: 'handbook.md',
      body: '# Refunds\n\nWithin 14 days.\n',
      memories: [{ text: 'Refunds are within 30 days.', date: '2026-11-20', quotes: [] }],
      window: { n: 2, of: 3 },
    });
    expect(request.system).toContain('you see part 2 of 3');
    expect(request.system).toContain('Change only by "replace"');
  });
});
