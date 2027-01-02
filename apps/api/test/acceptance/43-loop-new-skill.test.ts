// The skills task of the loop's quality check (step 15 of the loop's acceptance test).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './helpers.ts';

describe('a new skill (step 15)', () => {
  it('the skills task of the quality check runs on the fake endpoint and prints its numbers', async () => {
    // As 37-loop-eval.test.ts runs it: only PATH and a fresh HOME, so no setting or key of this machine reaches it.
    const run = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            'scripts/eval-loop.ts',
            '--task',
            'skills',
            '--set',
            'scripts/eval/sets/invented-skills.jsonl',
            '--endpoint',
            'fake',
          ],
          {
            cwd: repoRoot,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              HOME: mkdtempSync(join(tmpdir(), 'onebrain-eval-')),
            },
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
      },
    );
    expect(run.code, run.stderr).toBe(0);
    for (const line of [
      'groups: 8',
      'skills produced when one was expected: 5 of 5',
      'skills produced when none was expected: 0 of 3',
      'frontmatter valid: 5 of 5',
    ]) {
      expect(run.stdout).toContain(line);
    }
    expect(run.stdout).toMatch(/body length: \d+ characters on average/);
    expect(run.stdout).toMatch(/text read: \d+ characters/);
    expect(run.stdout).toMatch(/cost: \d+\.\d{6} USD per group/);
    expect(run.stdout).not.toMatch(/administrator rights|Globex|renewal call/); // numbers, never the set's text
  });
});
