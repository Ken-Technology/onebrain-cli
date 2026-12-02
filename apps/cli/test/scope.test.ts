import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readScope, SCOPE_FILE, writeScope } from '../src/scope.ts';

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), 'onebrain-scope-'));
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  return root;
};

it('reads the scope of the repository holding cwd, from any folder in it', () => {
  const root = repo();
  expect(readScope(root)).toBeNull();
  writeScope(root, ['clients/acme', 'handbook']);
  expect(JSON.parse(readFileSync(join(root, SCOPE_FILE), 'utf8'))).toEqual({
    scope: ['clients/acme', 'handbook'],
  });
  expect(readScope(join(root, 'src', 'deep'))).toEqual(['clients/acme', 'handbook']);
});

it('keeps the other keys of the file, and never throws on a bad one', () => {
  const root = repo();
  writeFileSync(join(root, SCOPE_FILE), JSON.stringify({ note: 'kept', scope: ['old'] }));
  writeScope(root, ['new']);
  expect(JSON.parse(readFileSync(join(root, SCOPE_FILE), 'utf8'))).toEqual({
    note: 'kept',
    scope: ['new'],
  });
  // A file that sets no scope means none.
  for (const body of ['{}', '{"note": "kept"}', '{"scope": []}']) {
    writeFileSync(join(root, SCOPE_FILE), body);
    expect(readScope(root), body).toBeNull();
  }
  // One that cannot be read as a scope is bad, never no scope (task 212).
  for (const body of ['not json', '[]', 'null', '{"scope": "one"}', '{"scope": [1]}']) {
    writeFileSync(join(root, SCOPE_FILE), body);
    expect(readScope(root), body).toEqual({ bad: expect.stringContaining(join(root, SCOPE_FILE)) });
  }
});

it('reads a scope the API would refuse as bad, naming what to fix: a bad path, or more than 20 (task 212)', () => {
  const root = repo();
  const many = Array.from({ length: 21 }, (_, i) => `p${i}`);
  for (const [scope, named] of [
    [['clients/Acme Corp'], '"clients/Acme Corp"'],
    [['handbook', 'clients/../me'], '"clients/../me"'],
    [['.hidden'], '".hidden"'],
    [many, '21 paths'],
  ] as const) {
    writeScope(root, [...scope]);
    const read = readScope(root);
    expect(read, scope.join(',')).toEqual({ bad: expect.stringContaining(named) });
    expect((read as { bad: string }).bad).toContain('onebrain init --scope');
    expect((read as { bad: string }).bad).not.toContain('\n');
  }
  const twenty = ['/clients/acme/', 'v1.2/notes_x', ...many.slice(3)];
  writeScope(root, twenty);
  expect(readScope(root)).toEqual(twenty);
});
