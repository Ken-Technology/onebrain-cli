import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadEnv } from '@onebrain/core';
import { describe, expect, it, vi } from 'vitest';
import { QUESTIONS, readWorkspace, runEval, WORKSPACE } from '../../../scripts/eval-search.ts';
import { readQuestions } from '../src/compare.ts';

// A test that needs createTestDatabase to fail turns this on; the rest get the real one.
const noDatabase = vi.hoisted(() => ({ on: false }));
vi.mock('../../../packages/db/src/testing.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../packages/db/src/testing.ts')>();
  return {
    ...real,
    createTestDatabase: (...args: Parameters<typeof real.createTestDatabase>) =>
      noDatabase.on
        ? Promise.reject(new Error('no test database'))
        : real.createTestDatabase(...args),
  };
});

type Line = { question: string; expected: string[]; type: 'words' | 'meaning' };
const lines = readFileSync(QUESTIONS, 'utf8')
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => JSON.parse(line) as Line);
const workspace = readWorkspace(WORKSPACE);
const memoryKey = (item: string) => (item.startsWith('memory:') ? item.slice(7) : null);
// Task 30's phrases: a time phrase filters memories by valid_from, a kind word by kind (task 29).
const TIME = new RegExp(
  '\\b(today|yesterday|last\\s+week|last\\s+month|since)\\b|\\bin\\s+(january|february|march|april|may|june|' +
    'july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\\b',
  'i',
);
const KIND_WORDS = [
  ['decision', /\b(decide|decides|decided|deciding|decision|decisions)\b/i],
  ['preference', /\b(prefer|prefers|preferred|preference|preferences)\b/i],
  ['procedure', /\b(how to|how do i|how do we)\b/i],
] as const;

describe('the search question set', () => {
  it('has 57 questions, 20 or more of each type and 10 or more that expect a memory', async () => {
    expect(lines).toHaveLength(57);
    expect(lines.filter((line) => line.type === 'words').length).toBeGreaterThanOrEqual(20);
    expect(lines.filter((line) => line.type === 'meaning').length).toBeGreaterThanOrEqual(20);
    expect(lines.filter((line) => line.expected.some(memoryKey)).length).toBeGreaterThanOrEqual(10);
    expect(await readQuestions(QUESTIONS)).toHaveLength(57);
  });

  it('expects only files and memories the workspace holds', () => {
    expect(workspace.files).toHaveLength(20);
    expect(workspace.memories).toHaveLength(30);
    const paths = new Set(workspace.files.map((file) => file.path));
    const keys = new Set(workspace.memories.map((memory) => memory.key));
    expect(keys.size).toBe(30);
    for (const { question, expected } of lines) {
      for (const item of expected) {
        const key = memoryKey(item);
        expect(key ? keys.has(key) : paths.has(item), `${question} expects ${item}`).toBe(true);
      }
    }
  });

  it('keeps every memory in a folder that a file creates', () => {
    const folders = new Set(workspace.files.map((file) => dirname(file.path)));
    for (const memory of workspace.memories)
      expect([...folders], memory.key).toContain(memory.folder);
  });

  it('holds no time phrase and no "who", and a kind word expects only memories of that kind', () => {
    const kinds = new Map(workspace.memories.map((memory) => [memory.key, memory.kind]));
    for (const { question, expected } of lines) {
      expect(TIME.test(question), question).toBe(false);
      expect(/\bwho\b/i.test(question), question).toBe(false);
      for (const [kind, words] of KIND_WORDS) {
        if (!words.test(question)) continue;
        for (const key of expected.map(memoryKey)) {
          if (key) expect(kinds.get(key), question).toBe(kind);
        }
      }
    }
  });
});

describe('runEval on the fake embedder', () => {
  it('removes its key folder when the test database cannot be made', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'onebrain-eval-search-test-'));
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp; // os.tmpdir() reads it on each call
    noDatabase.on = true;
    try {
      await expect(
        runEval({ env: loadEnv({ EMBEDDINGS: 'fake' }), questions: [] }),
      ).rejects.toThrow('no test database');
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      noDatabase.on = false;
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('finds 80 percent or more of the word questions in the top 5, with hybrid search', async () => {
    const words = lines
      .filter((line) => line.type === 'words')
      .map(({ question, expected }) => ({ question, expected }));
    const result = await runEval({
      env: loadEnv({ EMBEDDINGS: 'fake' }),
      questions: words,
    });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ provider: 'fake' });
    expect(result.rows[0]?.recall5).toBeGreaterThanOrEqual(0.8);
  }, 180_000);
});

// Downloads and runs the local model: ONEBRAIN_REAL_MODEL_TEST=1 only, like embed-real.test.ts.
describe.skipIf(process.env.ONEBRAIN_REAL_MODEL_TEST !== '1')('runEval on the local model', () => {
  it('runs the whole set with the vector half answering most questions', async () => {
    const result = await runEval({
      env: loadEnv({ EMBEDDINGS: 'local' }),
      questions: await readQuestions(QUESTIONS),
    });
    expect(result.rows[0]?.provider).toBe('local');
    expect(result.rows[0]?.emptyVector).toBeLessThan(0.5);
  }, 900_000);
});
