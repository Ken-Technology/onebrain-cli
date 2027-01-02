import { describe, expect, it } from 'vitest';
import { checkSkill, parseFrontmatter, readFrontmatter } from '../../src/skills/frontmatter.ts';

const doc = (front: string) => `---\n${front}\n---\n# Body\n`;

describe('readFrontmatter', () => {
  it('reads name and description and keeps the block verbatim', () => {
    const front =
      'name: reply-pricing\ndescription: "Use when reply-pricing replies are needed."\nlicense: MIT\nmetadata:\n  owner: sales';
    expect(readFrontmatter(doc(front))).toEqual({
      raw: front,
      name: 'reply-pricing',
      description: 'Use when reply-pricing replies are needed.',
    });
  });

  it('reads folded and literal descriptions and CRLF files', () => {
    expect(
      readFrontmatter(doc('name: a\ndescription: >\n  First line\n  second line'))?.description,
    ).toBe('First line second line');
    expect(readFrontmatter(doc('name: a\ndescription: |\n  One\n  Two'))?.description).toBe(
      'One\nTwo',
    );
    expect(readFrontmatter('---\r\nname: a\r\ndescription: x\r\n---\r\nbody')?.name).toBe('a');
  });

  it('returns null without a leading block, and refuses a block that is not YAML', () => {
    expect(readFrontmatter('# No frontmatter')).toBeNull();
    expect(() => readFrontmatter(doc('name: [unclosed'))).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });

  it('reads the two keys from a stored block', () => {
    expect(parseFrontmatter('name: a\ndescription: Does a.')).toEqual({
      name: 'a',
      description: 'Does a.',
    });
  });
});

describe('checkSkill', () => {
  const ok = (front: string, folder = 'reply-pricing') =>
    checkSkill(folder, readFrontmatter(doc(front)));
  it('accepts a valid skill', () => {
    expect(ok('name: reply-pricing\ndescription: Prices replies.')).toEqual({
      name: 'reply-pricing',
      description: 'Prices replies.',
    });
  });
  it.each([
    ['no frontmatter', () => checkSkill('reply-pricing', null)],
    ['a name that differs from the folder', () => ok('name: other\ndescription: x')],
    ['a name with capitals', () => ok('name: Reply-Pricing\ndescription: x', 'Reply-Pricing')],
    [
      'a name over 64 characters',
      () => ok(`name: ${'a'.repeat(65)}\ndescription: x`, 'a'.repeat(65)),
    ],
    ['no description', () => ok('name: reply-pricing')],
    [
      'a description over 1,024 characters',
      () => ok(`name: reply-pricing\ndescription: ${'x'.repeat(1025)}`),
    ],
  ])('refuses %s', (_label, check) => {
    let thrown: unknown;
    try {
      check();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'invalid_request' });
  });
});
