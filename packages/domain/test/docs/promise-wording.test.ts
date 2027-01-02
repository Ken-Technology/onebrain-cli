import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { RETIRED, RETIRED_IN_DOCS, RULE } from './promise.ts';

// S-tier memory (DEV-14555, D44). The approval promise ("Knowledge and skills change only when a
// person approves. Memories save at once, marked unreviewed.") is retired: nothing is ever added
// to an approval queue. Where the repository defined the promise it now states the D44 sentence,
// and what an agent reads says what a write does now. A folder an admin set to review takes no
// agent's write at all (DEV-32642), so that case may be named.
// The web app (task 64) is checked by its own task.

const ROOT = new URL('../../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

const DOCS = ['README.md', 'docs/architecture.md', 'skills/onebrain/SKILL.md'];

const FILES = [
  ...DOCS,
  'apps/api/src/mcp/server.ts',
  'apps/api/src/mcp/tools.ts',
  'packages/domain/src/improvements/policy.ts',
  'apps/cli/src/commands/admin/loop.ts',
];

it('the retired promise is gone from every file that said it', () => {
  for (const path of FILES) {
    const text = read(path).toLowerCase();
    for (const phrase of RETIRED) expect(text, `${path}: "${phrase}"`).not.toContain(phrase);
  }
  for (const path of DOCS) {
    const text = read(path).toLowerCase();
    for (const phrase of RETIRED_IN_DOCS)
      expect(text, `${path}: "${phrase}"`).not.toContain(phrase);
  }
});

it('the D44 sentence is stated word for word where the promise was defined', () => {
  for (const path of [...DOCS, 'apps/api/src/mcp/server.ts']) {
    expect(read(path), path).toContain(RULE);
  }
});

it('the MCP instructions carry the sentence, keep their pins and stay under 512 characters', () => {
  const match = /export const INSTRUCTIONS =\s*"([^"]+)";/.exec(read('apps/api/src/mcp/server.ts'));
  expect(match, 'INSTRUCTIONS is one double-quoted string').not.toBeNull();
  const text = match?.[1] ?? '';
  expect(text.length).toBeLessThan(512);
  expect(text).toContain(RULE);
  expect(text).toMatch(/Search it before/);
  expect(text).toMatch(/remember/);
  expect(text).toMatch(/forget/);
});

it('the write tool description says what a write does', () => {
  const text = read('apps/api/src/mcp/tools.ts');
  expect(text).toContain('The write applies at once as a new version, with history and undo');
  expect(text).toContain('except a change to a skill');
  expect(text).toContain('In a folder an admin set to review,');
});
