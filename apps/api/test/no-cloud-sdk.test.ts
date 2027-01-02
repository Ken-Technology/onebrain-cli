import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

type Report = { cloud: string[]; resolved: number; stores: string[]; keyRef: string };

const PROBE = fileURLToPath(new URL('./no-cloud-sdk-probe.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'onebrain-no-cloud-'));
const originals = join(dir, 'originals');
const transcripts = join(dir, 'transcripts');
const kek = join(dir, 'kek');
mkdirSync(originals);
mkdirSync(transcripts);
writeFileSync(kek, randomBytes(32).toString('base64'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the probe; its report is the line of its output that starts with PROBE (logs go there too). */
const probe = (...extra: string[]) =>
  new Promise<Report>((resolve, reject) => {
    execFile(
      process.execPath,
      [PROBE, originals, transcripts, kek, ...extra],
      { timeout: 80_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const line = stdout.split('\n').find((text) => text.startsWith('PROBE '));
        if (error || !line)
          reject(new Error(`The probe failed: ${error?.message ?? ''}\n${stderr}`));
        else resolve(JSON.parse(line.slice('PROBE '.length)) as Report);
      },
    );
  });

describe('a server with no cloud setting (acceptance step 11)', () => {
  it('loads no @azure, @aws-sdk or @google-cloud module while the API and the worker start', async () => {
    const report = await probe();
    expect(report.cloud).toEqual([]);
    expect(report.resolved).toBeGreaterThan(100); // the hook saw the whole module graph
    expect(report.stores).toEqual(['originals', 'transcripts']);
    expect(report.keyRef).toBe('local:');
  }, 90_000);

  it('would see one: the control run loads @azure/storage-blob and the probe names it', async () => {
    const report = await probe('control');
    expect(report.cloud.some((name) => name.includes('@azure/'))).toBe(true);
  }, 90_000);
});
