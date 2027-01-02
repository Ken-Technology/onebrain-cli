// S-tier task 58, acceptance step 14: `node scripts/team-bench.ts --endpoint fake` prints
// recall@5, leaks 0, and contradiction accuracy. The script starts its own stack in a child
// process (in process on a test database, or attached to the image in the acceptance job, through
// the environment it inherits), so this file starts none. Its stdout also holds the stack's JSON
// log lines: the report is matched line by line.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BenchReport } from '../../../../scripts/eval/team-bench/bench.ts';
import { repoRoot } from './helpers.ts';

/**
 * This process's environment (the test database's settings, or the attached image's) without
 * Vitest's own variables: the child is a plain Node process, as when a person runs the script.
 */
const childEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')));

function bench(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(repoRoot, 'scripts/team-bench.ts'), ...args], {
      cwd: repoRoot,
      env: childEnv(),
    });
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
  });
}

const reportFile = () => join(mkdtempSync(join(tmpdir(), 'onebrain-team-bench-')), 'report.json');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as BenchReport;

describe('80 stier: team bench', () => {
  it('14. node scripts/team-bench.ts --endpoint fake prints recall@5, leaks 0, and contradiction accuracy', async () => {
    const file = reportFile();
    const run = await bench(['--endpoint', 'fake', '--json', file]);
    expect(run.code, run.stderr.slice(-4000)).toBe(0);
    expect(run.stdout).toMatch(/^recall@5: [01]\.\d\d \(\d+ of 13 expected items in the top 5\)$/m);
    expect(run.stdout).toMatch(/^leaks: 0$/m);
    expect(run.stdout).toMatch(/^contradiction accuracy: 1\.00 \(3 of 3\)$/m);
    expect(run.stdout).toMatch(/^checked memories: 2 /m);
    const report = read(file);
    expect(report.leaks).toEqual([]);
    expect(report.recallAt5).toBeGreaterThanOrEqual(0.75);
    expect(report.memories.checked.count).toBe(2);
    expect(report.memories.unchecked.count).toBe(9);
  }, 300_000);

  it('with the uncalibrated endpoint no memory is checked, and still nothing leaks', async () => {
    const file = reportFile();
    const run = await bench(['--endpoint', 'fake-uncalibrated', '--json', file]);
    expect(run.code, run.stderr.slice(-4000)).toBe(0);
    const report = read(file);
    expect(report.leaks).toEqual([]);
    expect(report.memories.checked.count).toBe(0);
    expect(report.contradictions).toEqual({ correct: 3, total: 3 });
  }, 300_000);
});
