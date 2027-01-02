// Task 48 (erasure-core, D28): how an erased term is found and masked. No database.
import { describe, expect, it } from 'vitest';
import {
  ERASED_MASK,
  holdsTerm,
  maskJson,
  maskTerm,
  namePattern,
  termPattern,
} from '../../src/erasure/match.ts';

describe('termPattern', () => {
  it('matches a name in any case and across any run of whitespace', () => {
    const pattern = termPattern('Jane Doe');
    expect(maskTerm('Jane Doe, JANE DOE and jane\n  doe called.', pattern)).toEqual({
      text: '[erased], [erased] and [erased] called.',
      count: 3,
    });
    expect(ERASED_MASK).toBe('[erased]');
  });

  it('matches whole words only', () => {
    const pattern = termPattern('Jane Doe');
    for (const text of [
      'Janet Doe',
      'Jane Doer',
      'MaryJane Doe',
      'Mary-Jane Doe',
      'Jane Doe-Smith',
      'jane.doe',
    ]) {
      expect(holdsTerm(text, pattern), text).toBe(false);
    }
    expect(maskTerm("Jane Doe's renewal (Jane Doe).", pattern).text).toBe(
      "[erased]'s renewal ([erased]).",
    );
  });

  it('matches an email address only as the whole address', () => {
    const pattern = termPattern('jane@example.com');
    expect(maskTerm('Mail <Jane@Example.com>, or jane@example.com.', pattern)).toEqual({
      text: 'Mail <[erased]>, or [erased].',
      count: 2,
    });
    for (const text of [
      'mary.jane@example.com',
      'xjane@example.com',
      'a+jane@example.com',
      'jane@example.com.au',
      'jane@example.community',
    ]) {
      expect(holdsTerm(text, pattern), text).toBe(false);
    }
  });

  it('matches an address as a link spells it, and right after an escape of a link or of JSON', () => {
    const pattern = termPattern('jane.doe+x@acme.com');
    const plain = termPattern('jane.doe@acme.com');
    for (const [text, masked] of [
      ['https://a.test/?to=jane.doe%40acme.com&x=1', 'https://a.test/?to=[erased]&x=1'],
      ['?next=%2Fu%3Fto%3DJane.Doe%40Acme.com%26x', '?next=%2Fu%3Fto%3D[erased]%26x'],
      ['mailto%3ajane.doe%40acme.com', 'mailto%3a[erased]'],
      // As in pasted JSON: a backslash and an n, not a line break.
      ['{"a":"Hi\\njane.doe@acme.com\\nBye"}', '{"a":"Hi\\n[erased]\\nBye"}'],
      ['\\u003cjane.doe@acme.com\\u003e', '\\u003c[erased]\\u003e'],
    ] as const) {
      expect(maskTerm(text, plain), text).toEqual({ text: masked, count: 1 });
    }
    expect(maskTerm('?to=jane.doe%2Bx%40acme.com', pattern).text).toBe('?to=[erased]');
    // The escape of a character that belongs to an address makes it another one.
    for (const text of [
      'mary%2Bjane.doe%40acme.com',
      'mary%2Djane.doe@acme.com',
      'mary%2Ejane.doe@acme.com',
      'mary%5Fjane.doe@acme.com',
      'Ren%C3%A9jane.doe@acme.com',
      'Ren\\u00e9jane.doe@acme.com',
      'njane.doe@acme.com',
      'jane.doe%40acme.com.au',
    ]) {
      expect(holdsTerm(text, plain), text).toBe(false);
    }
    expect(maskTerm('Hi\\nJane Doe', termPattern('Jane Doe')).text).toBe('Hi\\n[erased]');
  });

  it('takes the term as text, never as a pattern', () => {
    const pattern = termPattern('A.B (C)');
    expect(holdsTerm('AxB (C)', pattern)).toBe(false);
    expect(maskTerm('Ask A.B (C) today', pattern).text).toBe('Ask [erased] today');
  });

  it('answers the same on every call with one pattern', () => {
    const pattern = termPattern('Jane Doe');
    expect([holdsTerm('Jane Doe', pattern), holdsTerm('Jane Doe', pattern)]).toEqual([true, true]);
    expect(maskTerm('Jane Doe', pattern).count).toBe(1);
    expect(maskTerm('Jane Doe', pattern).count).toBe(1);
  });
});

describe('namePattern', () => {
  it('matches in the middle of a word, with or without anything between the words of a name', () => {
    const name = namePattern('Jane Doe');
    for (const [text, masked] of [
      ['fix/jane-doe-signature', 'fix/[erased]-signature'],
      ['fix_JaneDoe2', 'fix_[erased]2'],
      ['github.com/xjane_doe/app', 'github.com/x[erased]/app'],
      ['jane/doe', '[erased]'],
    ] as const) {
      expect(maskTerm(text, name), text).toEqual({ text: masked, count: 1 });
    }
    for (const text of ['fix/jane-and-doe', 'fix/jane', 'main']) {
      expect(holdsTerm(text, name), text).toBe(false);
    }
    const email = namePattern('jane.doe@acme.com');
    expect(maskTerm('fix-jane.doe@acme.com-login', email).text).toBe('fix-[erased]-login');
    expect(holdsTerm('fix/jane-doe-acme-com', email)).toBe(false);
  });
});

describe('maskJson', () => {
  it('masks every string of a JSON value and leaves the rest', () => {
    const pattern = termPattern('Jane Doe');
    expect(
      maskJson(
        [{ text: 'Jane Doe wants a discount', kind: 'fact', n: 2, tags: ['jane doe', 'x'] }],
        pattern,
      ),
    ).toEqual({
      value: [{ text: '[erased] wants a discount', kind: 'fact', n: 2, tags: ['[erased]', 'x'] }],
      count: 2,
    });
  });
});
