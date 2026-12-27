// onebrain forget (DEV-32859): retires a memory by id, with a reason, and a correction in its place.
import { describe, expect, it } from 'vitest';
import forget from '../src/commands/forget.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const ID = '3f1c2a9e-0000-4000-8000-000000000001';
const NEXT = '3f1c2a9e-0000-4000-8000-000000000002';
const at = '2026-12-25T00:00:00.000Z';

const memory = (id: string, status: string, text: string) => ({
  id,
  text,
  status,
  kind: null,
  folder: 'notes',
  visibility: 'workspace',
  validFrom: at,
  validTo: null,
  supersedesId: null,
  source: null,
  author: { id: 'p1', displayName: 'A' },
  onBehalfOf: null,
  decidedBy: null,
  decidedAt: null,
  createdAt: at,
  evidence: [],
});

describe('forget', () => {
  it('retires a memory with a reason, and sends no correction when none was given', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories/${ID}/forget`]: () => ({
        body: { memory: memory(ID, 'retired', 'Old'), replacement: null },
      }),
    });
    const t = testIo({ api });
    expect(await forget.run([ID, '--reason', 'It moved'], t.io)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ reason: 'It moved' });
    expect(t.stdout()).toBe(`${ID}\nstatus: retired\n`);
  });

  it('sends a correction and prints the memory that replaces the old one', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories/${ID}/forget`]: () => ({
        body: {
          memory: memory(ID, 'retired', 'Old'),
          replacement: memory(NEXT, 'unreviewed', 'New'),
        },
      }),
    });
    const t = testIo({ api });
    expect(await forget.run([ID, '--reason', 'Stale', '--correction', 'New'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ reason: 'Stale', correction: 'New' });
    expect(t.stdout()).toBe(
      `${ID}\nstatus: retired\nreplaced by: ${NEXT}\nstatus: unreviewed\nfolder: notes\n`,
    );
  });

  it('reads the correction from stdin for -, so its newlines and quotes survive', async () => {
    const { api, calls } = fakeApi({
      [`POST ${W}/memories/${ID}/forget`]: () => ({
        body: {
          memory: memory(ID, 'retired', 'Old'),
          replacement: memory(NEXT, 'unreviewed', 'x'),
        },
      }),
    });
    const t = testIo({ api, stdin: 'A "title"\n\nand a `body`\n' });
    expect(await forget.run([ID, '--reason', 'Stale', '--correction', '-'], t.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ reason: 'Stale', correction: 'A "title"\n\nand a `body`\n' });
  });

  it('refuses a missing id, a word that is no id, no reason and an empty correction, before any request', async () => {
    for (const args of [
      [],
      ['--reason', 'x'],
      ['clients/acme', '--reason', 'x'],
      [ID],
      [ID, '--reason', '  '],
      [ID, ID, '--reason', 'x'],
      [ID, '--reason', 'x', '--correction', '  '],
      [ID, '--reason', 'x', '--correction', '-'], // nothing on stdin
    ]) {
      const { api, calls } = fakeApi({});
      const t = testIo({ api });
      expect(await forget.run(args, t.io), args.join(' ')).toBe(2);
      expect(calls, args.join(' ')).toHaveLength(0);
      expect(t.stderr()).toContain('Usage: onebrain forget');
    }
  });

  it('says so when the id is a folder or a path, as search once printed for a memory', async () => {
    const t = testIo();
    expect(await forget.run(['ken-brain', '--reason', 'x'], t.io)).toBe(2);
    expect(t.stderr()).toContain('ken-brain is not a memory id');
  });

  it('prints private for a correction with no folder', async () => {
    const next = { ...memory(NEXT, 'unreviewed', 'New'), folder: null };
    const { api } = fakeApi({
      [`POST ${W}/memories/${ID}/forget`]: () => ({
        body: { memory: memory(ID, 'retired', 'Old'), replacement: next },
      }),
    });
    const t = testIo({ api });
    expect(await forget.run([ID, '--reason', 'Stale', '--correction', 'New'], t.io)).toBe(0);
    expect(t.stdout()).toContain('folder: private\n');
  });

  it('passes on what the server refuses', async () => {
    const { api } = fakeApi({
      [`POST ${W}/memories/${ID}/forget`]: () => ({
        status: 404,
        body: { error: { code: 'not_found', message: 'No such memory' } },
      }),
    });
    await expect(forget.run([ID, '--reason', 'x'], testIo({ api }).io)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
