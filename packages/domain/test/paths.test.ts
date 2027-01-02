import { describe, expect, it } from 'vitest';
import { assertNotRoot, baseName, isWithin, parentPath } from '../src/tree/paths.ts';

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'no code';
  }
}

describe('tree path helpers', () => {
  it('splits a path into its parent and its name', () => {
    expect(parentPath('guides/onboarding/intro.md')).toBe('guides/onboarding');
    expect(parentPath('top.md')).toBe('');
    expect(baseName('guides/onboarding/intro.md')).toBe('intro.md');
    expect(baseName('skills/reply-pricing/SKILL.md')).toBe('SKILL.md');
  });
  it('knows what lies within a folder, and that the root holds everything', () => {
    expect(isWithin('guides/faq.md', 'guides')).toBe(true);
    expect(isWithin('guides', 'guides')).toBe(true);
    expect(isWithin('guides-old/faq.md', 'guides')).toBe(false);
    expect(isWithin('anything.md', '')).toBe(true);
  });
  it('refuses the root where a node is required', () => {
    expect(codeOf(() => assertNotRoot(''))).toBe('invalid_request');
    expect(codeOf(() => assertNotRoot('guides'))).toBeNull();
  });
});
