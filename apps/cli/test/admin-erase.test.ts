// Task 48 (erasure-core, D28): onebrain admin erase (--email <e> | --name <n>) [--wait] [--json].
import { describe, expect, it } from 'vitest';
import { run } from '../src/commands/admin/erase.ts';
import admin from '../src/commands/admin.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '0b5e0000-0000-4000-8000-0000000000e1';
const at = '2026-11-23T00:00:00.000Z';
const queued = { id: ID, state: 'queued', counts: null, requestedAt: at, finishedAt: null };
const counts = {
  memories: 2,
  sources: 1,
  forgotten: 1,
  chunks: 3,
  evidence: 1,
  extractions: 0,
  fileVersions: 0,
  improvements: 0,
  descriptions: 0,
  skillVersions: 0,
  messages: 4,
};
const done = { ...queued, state: 'done', counts, finishedAt: at };

describe('admin erase', () => {
  it('asks for the erasure of an email and prints its id and state', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/erasure`]: () => ({ status: 202, body: queued }),
    });
    const t = testIo({ api });
    expect(await admin.run(['erase', '--email', 'jane@example.com'], t.io)).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${W}/erasure`]);
    expect(calls[0]?.body).toEqual({ email: 'jane@example.com' });
    expect(t.stdout()).toBe(`${ID} queued\n`);
  });

  it('waits with --wait until it ends, then prints what it erased', async () => {
    let reads = 0;
    const { api, calls } = fakeApi({
      [`POST ${W}/erasure`]: () => ({ status: 202, body: queued }),
      [`GET ${W}/erasure/${ID}`]: () => {
        reads += 1;
        return { body: reads < 2 ? { ...queued, state: 'running' } : done };
      },
    });
    const t = testIo({ api });
    expect(await run(['--name', 'Jane Doe', '--wait'], t.io, async () => {})).toBe(0);
    expect(calls[0]?.body).toEqual({ name: 'Jane Doe' });
    expect(reads).toBe(2);
    expect(t.stdout()).toBe(
      `${ID} done: memories 2, sources 1, forgotten 1, chunks 3, evidence quotes 1, extractions 0, file versions 0, improvements 0, descriptions 0, skill versions 0, messages 4\n`,
    );
  });

  it('prints 0 for a count that an older server does not send', async () => {
    const { messages: _, ...older } = counts;
    const { api } = fakeApi({
      [`POST ${W}/erasure`]: () => ({ status: 202, body: { ...done, counts: older } }),
    });
    const t = testIo({ api });
    expect(await run(['--name', 'Jane Doe', '--wait'], t.io, async () => {})).toBe(0);
    expect(t.stdout()).toMatch(/, skill versions 0, messages 0\n$/);
  });

  it('prints the erasure as JSON with --json, and exits 1 when it failed', async () => {
    const failed = { ...done, state: 'failed' };
    const { api } = fakeApi({
      [`POST ${W}/erasure`]: () => ({ status: 202, body: queued }),
      [`GET ${W}/erasure/${ID}`]: () => ({ body: failed }),
    });
    const t = testIo({ api });
    expect(await run(['--name', 'Jane Doe', '--wait', '--json'], t.io, async () => {})).toBe(1);
    expect(JSON.parse(t.stdout())).toEqual(failed);
  });

  it('prints its usage and exits 2 without exactly one of --email and --name', async () => {
    const t = testIo();
    expect(await admin.run(['erase'], t.io)).toBe(2);
    expect(await admin.run(['erase', '--email', 'a@test', '--name', 'A'], t.io)).toBe(2);
    expect(await admin.run(['erase', 'jane'], t.io)).toBe(2);
    expect(t.stderr()).toContain('Usage: onebrain admin erase (--email <email> | --name <name>)');
  });
});
