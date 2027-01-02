import { describe, expect, it } from 'vitest';
import { FixAnswer, fixPrompt } from '../../src/loop/prompts/fix.ts';

describe('fixPrompt', () => {
  it('numbers each item, shows the correction or says the claim must go, and asks for fix_answer', () => {
    const request = fixPrompt({
      path: 'clients/acme.md',
      body: '# Acme\n\nRenewal is in April.\n',
      corrections: [
        { old: 'Acme renews in April.', new: 'Acme renews in May.' },
        { old: 'Acme pays by card.', new: '' },
      ],
    });
    const user = request.messages[0]?.content as string;
    expect(user).toContain('File: clients/acme.md');
    expect(user).toContain('Renewal is in April.');
    expect(user).toContain(
      '1. It said: "Acme renews in April."\n   Now true: "Acme renews in May."',
    );
    expect(user).toContain(
      '2. It said: "Acme pays by card."\n   No correction: take this claim out of the file.',
    );
    expect(request.schemaName).toBe('fix_answer');
    expect(request.system).toContain('corrections');
  });

  it('parses a short answer with what is left out as empty', () => {
    expect(FixAnswer.parse({ change: false })).toEqual({
      change: false,
      title: '',
      why: '',
      edits: [],
    });
    expect(
      FixAnswer.parse({ change: true, edits: [{ find: 'a', with: 'b' }] }).edits[0]?.corrections,
    ).toEqual([]);
  });
});
