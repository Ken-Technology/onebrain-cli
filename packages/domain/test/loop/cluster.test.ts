// Task 13: the grouping is pure. Short hand-made vectors; ids and places are names, so the
// expectations read as names.
import { describe, expect, it } from 'vitest';
import { clusterMemories, cosine, type PlacedMemory } from '../../src/loop/cluster.ts';

type Place = { folder?: string; owner?: string };
const memory = (
  id: string,
  embedding: number[],
  place: Place = { folder: 'folder-1' },
): PlacedMemory => ({
  id,
  folderNodeId: place.folder ?? null,
  ownerPrincipalId: place.owner ?? null,
  sourceItemIds: [],
  kind: null,
  embedding,
});
const names = (groups: PlacedMemory[][]) => groups.map((group) => group.map((m) => m.id));
const x = [1, 0, 0];
const y = [0, 1, 0];
const z = [0, 0, 1];

describe('cosine', () => {
  it.each<{ name: string; a: number[]; b: number[]; expected: number }>([
    { name: 'is 1 for the same direction at any length', a: [3, 4], b: [6, 8], expected: 1 },
    { name: 'is 0 for unrelated vectors', a: x, b: y, expected: 0 },
    { name: 'is -1 for opposite vectors', a: [1, 0], b: [-1, 0], expected: -1 },
    { name: 'is 0.96 for close vectors', a: [3, 4], b: [4, 3], expected: 0.96 },
    { name: 'is 0 when a vector is all zeros', a: [0, 0], b: [1, 0], expected: 0 },
    { name: 'is 0 when the lengths differ', a: [1, 0], b: [1, 0, 0], expected: 0 },
  ])('$name', ({ a, b, expected }) => {
    expect(cosine(a, b)).toBeCloseTo(expected, 12);
  });

  it('is exact on the vectors the floor tests use', () => {
    expect(cosine([3, 4, 0], [4, 3, 0])).toBe(0.96);
    expect(cosine(x, [3, 4, 0])).toBe(0.6);
  });
});

describe('clusterMemories', () => {
  it.each<{ name: string; input: PlacedMemory[]; floor?: number; expected: string[][] }>([
    { name: 'returns nothing for nothing', input: [], expected: [] },
    {
      name: 'puts identical vectors in one folder in one group',
      input: [memory('a', x), memory('b', x), memory('c', x)],
      expected: [['a', 'b', 'c']],
    },
    {
      name: 'keeps unrelated vectors in one folder apart',
      input: [memory('a', x), memory('b', y)],
      expected: [['a'], ['b']],
    },
    {
      name: 'never groups two folders, even with identical vectors',
      input: [
        memory('a', x, { folder: 'folder-1' }),
        memory('b', x, { folder: 'folder-2' }),
        memory('c', x, { folder: 'folder-1' }),
      ],
      expected: [['a', 'c'], ['b']],
    },
    {
      name: 'never groups a private memory with a shared one, even with identical vectors',
      input: [
        memory('shared', x, { folder: 'folder-1' }),
        memory('private', x, { owner: 'person-1' }),
      ],
      expected: [['shared'], ['private']],
    },
    {
      name: "never groups two people's private memories",
      input: [
        memory('mine', x, { owner: 'person-1' }),
        memory('theirs', x, { owner: 'person-2' }),
        memory('mine-too', x, { owner: 'person-1' }),
      ],
      expected: [['mine', 'mine-too'], ['theirs']],
    },
    {
      // A memory under me/ has its private folder and no owner, as remember stores it.
      name: "keeps a me/ folder's memories to that folder",
      input: [
        memory('me-note', x, { folder: 'me-folder-of-person-1' }),
        memory('private', x, { owner: 'person-1' }),
        memory('shared', x, { folder: 'folder-1' }),
        memory('me-note-too', x, { folder: 'me-folder-of-person-1' }),
      ],
      expected: [['me-note', 'me-note-too'], ['private'], ['shared']],
    },
    {
      name: 'takes the folder as the place when a memory has a folder and an owner',
      input: [
        memory('in-folder', x, { folder: 'folder-1', owner: 'person-1' }),
        memory('private', x, { owner: 'person-1' }),
      ],
      expected: [['in-folder'], ['private']],
    },
    {
      name: 'groups at exactly the floor',
      input: [memory('a', [3, 4, 0]), memory('b', [4, 3, 0])],
      floor: 0.96,
      expected: [['a', 'b']],
    },
    {
      name: 'keeps apart just under the floor',
      input: [memory('a', [3, 4, 0]), memory('b', [4, 3, 0])],
      floor: 0.9600001,
      expected: [['a'], ['b']],
    },
    {
      // c is 0.8 from b but 0 from a, the group's first member.
      name: "compares with a group's first member, never a later one",
      input: [memory('a', x), memory('b', [3, 4, 0]), memory('c', y)],
      floor: 0.6,
      expected: [['a', 'b'], ['c']],
    },
    {
      // c is 0.6 from a and 0.8 from b; d is 0.8 from a and 0.6 from b.
      name: 'joins the most similar group, not the first one above the floor',
      input: [memory('a', x), memory('b', y), memory('c', [3, 4, 0]), memory('d', [4, 3, 0])],
      floor: 0.5,
      expected: [
        ['a', 'd'],
        ['b', 'c'],
      ],
    },
    {
      name: 'joins the group that started first on a tie',
      input: [memory('a', x), memory('b', y), memory('c', [1, 1, 0])],
      floor: 0.5,
      expected: [['a', 'c'], ['b']],
    },
    {
      name: 'returns the largest group first, equal sizes in the order they started',
      input: [
        memory('a', x, { folder: 'folder-1' }),
        memory('b', y, { folder: 'folder-2' }),
        memory('c', y, { folder: 'folder-2' }),
        memory('d', z, { folder: 'folder-1' }),
        memory('e', z, { folder: 'folder-1' }),
        memory('f', z, { folder: 'folder-1' }),
        memory('g', x, { folder: 'folder-2' }),
      ],
      expected: [['d', 'e', 'f'], ['b', 'c'], ['a'], ['g']],
    },
    {
      name: 'leaves out a memory with neither a folder nor an owner',
      input: [memory('nowhere', x, {}), memory('a', x)],
      expected: [['a']],
    },
  ])('$name', ({ input, floor, expected }) => {
    expect(names(clusterMemories(input, floor ?? 0.7))).toEqual(expected);
  });

  it('gives the same groups for the same input and changes nothing in it', () => {
    const input = [
      memory('a', x),
      memory('b', y),
      memory('c', x, { owner: 'person-1' }),
      memory('d', x),
    ];
    const before = structuredClone(input);
    expect(names(clusterMemories(input, 0.7))).toEqual(names(clusterMemories(input, 0.7)));
    expect(input).toEqual(before);
  });

  it('returns the memories themselves, with their sources and kind', () => {
    const one = { ...memory('a', x), sourceItemIds: ['s1', 's2'], kind: 'procedure' };
    expect(clusterMemories([one], 0.7)).toEqual([[one]]);
  });
});
