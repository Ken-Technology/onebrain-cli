import { describe, expect, it } from 'vitest';
import { normalizePath, toNode } from '../src/tree/nodes.ts';
import type { NodeRow } from '../src/types.ts';

it('toNode shapes a nodes row and its facts as the Node a route returns', () => {
  const at = new Date('2026-11-13T10:00:00Z');
  const row = {
    id: 'n',
    workspaceId: 'w',
    parentId: null,
    kind: 'file',
    name: 'notes.md',
    path: 'me/notes.md',
    ancestors: ['m'],
    ownerPrincipalId: 'p',
    visibility: 'private',
    access: null,
    writePolicy: null,
    currentVersion: 2,
    deletedAt: null,
    createdAt: at,
    updatedAt: at,
  } satisfies NodeRow;
  const owner = { id: 'p', displayName: 'Pat' };
  const original = { version: 2, mediaType: 'application/pdf', sizeBytes: 9 };
  const facts = {
    level: 'manage',
    restricted: false,
    owner,
    sizeBytes: 12,
    tags: ['policy'],
    sensitivity: 'internal',
    reviewBy: '2027-01-15',
    original,
  } as const;
  expect(toNode(row, { ...facts, tags: [...facts.tags] })).toEqual({
    id: 'n',
    kind: 'file',
    name: 'notes.md',
    path: 'me/notes.md',
    visibility: 'private',
    access: null,
    writePolicy: null,
    currentVersion: 2,
    updatedAt: '2026-11-13T10:00:00.000Z',
    owner,
    level: 'manage',
    restricted: false,
    sizeBytes: 12,
    original,
    tags: ['policy'],
    sensitivity: 'internal',
    reviewBy: '2027-01-15',
  });
});

describe('normalizePath', () => {
  it.each([
    ['clients/acme/overview.md', 'clients/acme/overview.md'],
    ['/Clients/Acme/Overview.md/', 'Clients/Acme/Overview.md'],
    [' /notes/q3_plan.md/ ', 'notes/q3_plan.md'],
    ['skills/x/scripts/fill_form.py', 'skills/x/scripts/fill_form.py'],
    ['clients/acme/skills/reply-pricing/SKILL.md', 'clients/acme/skills/reply-pricing/SKILL.md'],
    ['skills/x/REFERENCE.md', 'skills/x/REFERENCE.md'],
    ['a..b/c', 'a..b/c'],
    ['', ''],
    ['/', ''],
  ])('%j becomes %j', (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
  });

  it.each([
    'a//b',
    '../x',
    'a/./b',
    'a/..',
    'a/b?c',
    'a/b\\c',
    '.hidden/x',
    'My Notes/plan.md',
    'a/ b',
    `a/${'x'.repeat(1100)}`,
  ])('%j is refused', (input) => {
    expect(() => normalizePath(input)).toThrow(
      expect.objectContaining({ code: 'invalid_request' }),
    );
  });
});
