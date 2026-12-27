// DEV-20542: onebrain memories move and onebrain memories archive read a JSONL of memory ids, send
// them 200 a call, print each skipped id as a JSON line and keep their place in a progress file,
// so a run that stopped goes on where it was. And an admin sets agentsMayWiden.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import adminCommand from '../src/commands/admin.ts';
import memories, { readIds, timing } from '../src/commands/memories.ts';
import { type FakeCall, type FakeRoutes, fakeApi, testIo } from './helpers.ts';

const MOVE = 'POST /v1/workspaces/kenso/memories/move';
const ARCHIVE = 'POST /v1/workspaces/kenso/memories/archive';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const admin = adminCommand.run;

let dir: string;
let waits: number[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'onebrain-memories-'));
  waits = [];
  timing.sleep = async (seconds) => {
    waits.push(seconds);
  };
});

const idsFile = (count: number, name = 'ids.jsonl') => {
  const file = join(dir, name);
  writeFileSync(
    file,
    `${Array.from({ length: count }, (_, i) => JSON.stringify({ id: id(i) })).join('\n')}\n`,
  );
  return file;
};
const run = async (args: string[], routes: FakeRoutes) => {
  const { api, calls } = fakeApi(routes);
  const { io, stdout, stderr } = testIo({ api });
  const code = await memories.run(args, io);
  return { code, calls, stdout: stdout(), stderr: stderr() };
};
const sent = (calls: FakeCall[]) => calls.map((call) => (call.body as { ids: string[] }).ids);

describe('readIds', () => {
  it('reads {"id"}, a JSON string or a bare id a line, once each, and names a bad line', () => {
    const file = join(dir, 'mixed.jsonl');
    writeFileSync(file, `{"id":"a"}\n"b"\nc\n\n{"id":"a"}\n  d  \n`);
    expect(readIds(file)).toEqual(['a', 'b', 'c', 'd']);
    writeFileSync(file, `{"id":"a"}\n{"text":"no id"}\n`);
    expect(() => readIds(file)).toThrow(/line 2/);
    writeFileSync(file, `two words\n`);
    expect(() => readIds(file)).toThrow(/line 1/);
    expect(() => readIds(join(dir, 'missing.jsonl'))).toThrow(/Cannot read/);
  });
});

describe('onebrain memories move', () => {
  it('sends 200 ids a call and prints each skipped id as a JSON line', async () => {
    const file = idsFile(450);
    const { code, calls, stdout, stderr } = await run(['move', file, '--to', 'clients/acme'], {
      [MOVE]: (call) => {
        const { ids } = call.body as { ids: string[] };
        const skipped = ids.includes(id(3)) ? [{ id: id(3), reason: 'forgotten' }] : [];
        return { body: { moved: ids.length - skipped.length - 1, merged: 1, skipped } };
      },
    });
    expect(code).toBe(0);
    expect(sent(calls).map((ids) => ids.length)).toEqual([200, 200, 50]);
    expect(calls[0]?.body).toMatchObject({ to: 'clients/acme' });
    expect(stdout).toBe(`${JSON.stringify({ id: id(3), reason: 'forgotten' })}\n`);
    expect(stderr).toContain('446 moved, 3 merged, 1 skipped');
  });

  it('goes on after the last finished call, and starts over with --restart', async () => {
    const file = idsFile(450);
    let n = 0;
    const failing: FakeRoutes = {
      [MOVE]: (call) => {
        n++;
        if (n === 2) return { status: 500, body: { error: { code: 'internal', message: 'x' } } };
        return {
          body: { moved: (call.body as { ids: string[] }).ids.length, merged: 0, skipped: [] },
        };
      },
    };
    const { api } = fakeApi(failing);
    const first = testIo({ api });
    await expect(memories.run(['move', file, '--to', 'notes'], first.io)).rejects.toThrow();
    expect(existsSync(`${file}.onebrain-progress`)).toBe(true);

    const ok: FakeRoutes = {
      [MOVE]: (call) => ({
        body: { moved: (call.body as { ids: string[] }).ids.length, merged: 0, skipped: [] },
      }),
    };
    const second = await run(['move', file, '--to', 'notes'], ok);
    expect(second.code).toBe(0);
    expect(sent(second.calls).map((ids) => ids[0])).toEqual([id(200), id(400)]);
    expect(second.stderr).toContain('200 done in an earlier run');

    // All done: nothing is sent again.
    const third = await run(['move', file, '--to', 'notes'], ok);
    expect(third.calls).toHaveLength(0);
    expect(third.stderr).toContain('--restart');

    // Another folder is another job, and --restart sends everything again.
    expect((await run(['move', file, '--to', 'other'], ok)).calls).toHaveLength(3);
    expect((await run(['move', file, '--to', 'notes', '--restart'], ok)).calls).toHaveLength(3);
  });

  it('sends a call again after 409 conflict and after 429, and gives up after five', async () => {
    const file = idsFile(2);
    let n = 0;
    const flaky = await run(['move', file, '--to', 'notes'], {
      [MOVE]: () => {
        n++;
        if (n === 1) return { status: 409, body: { error: { code: 'conflict', message: 'x' } } };
        if (n === 2) {
          return {
            status: 429,
            body: { error: { code: 'rate_limited', message: 'x' } },
            headers: { 'retry-after': '7' },
          };
        }
        return { body: { moved: 2, merged: 0, skipped: [] } };
      },
    });
    expect(flaky.code).toBe(0);
    expect(flaky.calls).toHaveLength(3);
    expect(waits).toEqual([1, 7]);

    const { api, calls } = fakeApi({
      [MOVE]: () => ({ status: 409, body: { error: { code: 'conflict', message: 'still' } } }),
    });
    const { io } = testIo({ api });
    const again = idsFile(2, 'again.jsonl');
    await expect(memories.run(['move', again, '--to', 'notes'], io)).rejects.toThrow('still');
    expect(calls).toHaveLength(6);
  });

  it('needs a file and --to', async () => {
    const file = idsFile(1);
    expect((await run(['move', file], {})).code).toBe(2);
    expect((await run(['move', '--to', 'notes'], {})).code).toBe(2);
    expect((await run(['shuffle', file], {})).code).toBe(2);
    const empty = join(dir, 'empty.jsonl');
    writeFileSync(empty, '\n');
    const none = await run(['move', empty, '--to', 'notes'], {});
    expect(none.code).toBe(0);
    expect(none.calls).toHaveLength(0);
  });

  it('refuses --to on archive, an empty --to or --from, an extra argument and a line with no id, before any call', async () => {
    const file = idsFile(1);
    for (const args of [
      ['archive', file, '--to', 'notes'],
      ['move', file, '--to', '/'],
      ['move', file, '--to', 'notes', '--from', ''],
      ['archive', file, '--from', ' / '],
      ['move', file, 'more.jsonl', '--to', 'notes'],
    ]) {
      const refused = await run(args, {});
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain('Usage: onebrain memories move');
      expect(refused.calls).toHaveLength(0);
    }
    const bad = join(dir, 'bad.jsonl');
    writeFileSync(bad, `${JSON.stringify({ id: id(1) })}\n{"memory":"x"}\n`);
    const unread = await run(['archive', bad], {});
    expect(unread.code).toBe(2);
    expect(unread.stderr).toContain('line 2: needs a memory id');
    expect(unread.calls).toHaveLength(0);
  });
});

describe('onebrain memories archive', () => {
  it('archives 200 a call and resumes from its own progress file', async () => {
    const file = idsFile(201);
    const { code, calls, stdout, stderr } = await run(['archive', file], {
      [ARCHIVE]: (call) => {
        const { ids } = call.body as { ids: string[] };
        const skipped = ids.includes(id(200)) ? [{ id: id(200), reason: 'not_live' }] : [];
        return { body: { archived: ids.length - skipped.length, skipped } };
      },
    });
    expect(code).toBe(0);
    expect(sent(calls).map((ids) => ids.length)).toEqual([200, 1]);
    expect(stdout).toBe(`${JSON.stringify({ id: id(200), reason: 'not_live' })}\n`);
    expect(stderr).toContain('200 archived, 1 skipped');
    expect(readFileSync(`${file}.onebrain-progress`, 'utf8').split('\n')[0]).toMatch(
      / kenso archive$/,
    );
  });
});

describe('--from', () => {
  it('sends the folder the memories are planned to be in, and another one is another run', async () => {
    const file = idsFile(3);
    const routes: FakeRoutes = {
      [MOVE]: () => ({
        body: { moved: 2, merged: 0, skipped: [{ id: id(1), reason: 'elsewhere' }] },
      }),
      [ARCHIVE]: () => ({ body: { archived: 3, skipped: [] } }),
    };
    const moved = await run(['move', file, '--to', 'sales', '--from', '/inbox/'], routes);
    expect(moved.code).toBe(0);
    expect(moved.calls[0]?.body).toEqual({
      ids: [id(0), id(1), id(2)],
      to: 'sales',
      from: 'inbox',
    });
    expect(moved.stdout).toBe(`${JSON.stringify({ id: id(1), reason: 'elsewhere' })}\n`);
    expect(moved.stderr).toContain('2 moved, 0 merged, 1 skipped (1 elsewhere)');
    expect(readFileSync(`${file}.onebrain-progress`, 'utf8').split('\n')[0]).toMatch(
      / kenso move sales from inbox$/,
    );
    // Planned from another folder: it starts over.
    const again = await run(['move', file, '--to', 'sales', '--from', 'eng'], routes);
    expect(again.calls).toHaveLength(1);
    expect(again.calls[0]?.body).toMatchObject({ from: 'eng' });

    const archived = await run(['archive', join(dir, 'ids.jsonl'), '--from', 'inbox'], routes);
    expect(archived.calls[0]?.body).toEqual({ ids: [id(0), id(1), id(2)], from: 'inbox' });
    // Without it, the body is as it was.
    const plain = await run(['archive', file, '--restart'], routes);
    expect(plain.calls[0]?.body).toEqual({ ids: [id(0), id(1), id(2)] });
    expect((await run(['archive', file, '--from', ' / '], routes)).code).toBe(2);
  });
});

describe('the summary', () => {
  it('counts the skipped by reason and says a refused one never goes', async () => {
    const file = idsFile(3);
    const { code, stderr } = await run(['archive', file], {
      [ARCHIVE]: () => ({
        body: {
          archived: 1,
          skipped: [
            { id: id(1), reason: 'refused' },
            { id: id(2), reason: 'not_live' },
          ],
        },
      }),
    });
    expect(code).toBe(0);
    expect(stderr).toContain('1 archived, 2 skipped (1 refused, 1 not_live)');
    expect(stderr).toContain('sending them again changes nothing');
  });
});

describe('onebrain admin workspace set', () => {
  it('turns agentsMayWiden on and off', async () => {
    const { api, calls } = fakeApi({
      'PATCH /v1/workspaces/kenso': (call) => ({
        body: {
          id: 'w1',
          slug: 'kenso',
          name: 'Kenso',
          agentsMayWiden: (call.body as { agentsMayWiden: boolean }).agentsMayWiden,
        },
      }),
    });
    const on = testIo({ api });
    expect(await admin(['workspace', 'set', 'kenso', '--agents-may-widen', 'on'], on.io)).toBe(0);
    expect(calls[0]?.body).toEqual({ agentsMayWiden: true });
    expect(on.stdout()).toBe('agents may widen: on\n');
    const off = testIo({ api });
    expect(await admin(['workspace', 'set', 'kenso', '--agents-may-widen', 'off'], off.io)).toBe(0);
    expect(calls[1]?.body).toEqual({ agentsMayWiden: false });
    expect(off.stdout()).toBe('agents may widen: off\n');
    const bad = testIo({ api });
    expect(await admin(['workspace', 'set', 'kenso', '--agents-may-widen', 'yes'], bad.io)).toBe(2);
    expect(await admin(['workspace', 'set', 'kenso'], bad.io)).toBe(2);
    expect(calls).toHaveLength(2);
  });
});
