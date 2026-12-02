import { describe, expect, it } from 'vitest';
import who from '../src/commands/who.ts';
import { fakeApi, testIo } from './helpers.ts';

const W = '/v1/workspaces/kenso';
const A = {
  principalId: 'p-a',
  name: 'A',
  kind: 'user',
  score: 10,
  files: 1,
  memories: 2,
  citations: 3,
  edits: 0,
};
const BOT = {
  principalId: 'p-b',
  name: 'a-claude',
  kind: 'agent',
  score: 2,
  files: 0,
  memories: 1,
  citations: 0,
  edits: 0,
};

describe('who', () => {
  it('asks for the topic and prints each expert with the counts in words', async () => {
    const { api, calls } = fakeApi({ [`GET ${W}/experts`]: () => ({ body: { data: [A, BOT] } }) });
    const t = testIo({ api });
    expect(await who.run(['acme', 'pricing'], t.io)).toBe(0);
    expect(calls[0]?.query.get('q')).toBe('acme pricing');
    expect(t.stdout()).toBe(
      'A  user  score 10\n  1 file, 2 memories, 3 citations\na-claude  agent  score 2\n  1 memory\n',
    );
  });

  it('prints JSON with --json, and says so when nobody knows', async () => {
    const { api } = fakeApi({ [`GET ${W}/experts`]: () => ({ body: { data: [A] } }) });
    const json = testIo({ api });
    expect(await who.run(['pricing', '--json'], json.io)).toBe(0);
    expect(JSON.parse(json.stdout())).toEqual({ data: [A] });

    const none = testIo({
      api: fakeApi({ [`GET ${W}/experts`]: () => ({ body: { data: [] } }) }).api,
    });
    expect(await who.run(['zebra'], none.io)).toBe(0);
    expect(none.stderr()).toBe('No one yet: nothing on this topic that you can read.\n');
  });

  it('refuses no topic and a topic over 200 characters', async () => {
    for (const args of [[], ['x'.repeat(201)]]) {
      const t = testIo();
      expect(await who.run(args, t.io)).toBe(2);
      expect(t.stderr()).toContain('Usage: onebrain who');
    }
  });
});
