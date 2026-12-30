import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { targetOf } from '../src/capture/target.ts';
import { getClient } from '../src/client.ts';
import { writeConfig } from '../src/config.ts';
import { clearDevice, saveDevice } from '../src/device.ts';
import { fakeFetch, testIo } from './helpers.ts';

// Where a session goes and as whom. Two that differ in any of it may never share a sender.
const A = 'https://a.test';
const DEVICE = { url: A, workspace: 'kenso', key: 'ob_device', agentId: 'agent-1' };
let home: string;
beforeEach(() => {
  home = testIo().home;
});

type Env = Record<string, string>;
const of = (env: Env = {}, workspace: string | null = null, dir = home) =>
  targetOf({ env: { ONEBRAIN_URL: A, ...env }, home: dir, workspace });

/** Each must differ from every other, and be the same when asked again. */
function expectApart(targets: (() => { id: string })[]) {
  const ids = targets.map((target) => target().id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(targets.map((target) => target().id)).toEqual(ids);
}

describe('targetOf', () => {
  it('tells apart every server, workspace and sign-in', () => {
    expectApart([
      () => of({ ONEBRAIN_API_KEY: 'ob_ana' }),
      () => of({ ONEBRAIN_API_KEY: 'ob_ben' }),
      () => of({ ONEBRAIN_API_KEY: 'ob_ana', ONEBRAIN_URL: 'https://b.test' }),
      () => of({ ONEBRAIN_TOKEN: 'ob_ana' }),
      () => of({ ONEBRAIN_TOKEN: 'tok-ben' }),
      () => of({ ONEBRAIN_TOKEN: 'tok-ben', ONEBRAIN_WORKSPACE: 'kenso' }),
      () => of({ ONEBRAIN_TOKEN: 'tok-ben' }, 'acme'),
      () => of(),
      () => of({ ONEBRAIN_WORKSPACE: 'kenso' }),
    ]);
  });

  it('tells two people of one saved login apart, and their workspaces', () => {
    const as = (person: string | undefined, workspace: string) => () => {
      writeConfig(home, { person, workspace });
      return of();
    };
    expectApart([
      as(undefined, 'kenso'),
      as('p-ana', 'kenso'),
      as('p-ben', 'kenso'),
      as('p-ben', 'acme'),
    ]);
  });

  it('reads one address, key and workspace as one, however it is written', () => {
    const key = of({ ONEBRAIN_API_KEY: 'ob_ana' });
    for (const url of ['https://a.test/', 'https://A.test', 'https://a.test:443']) {
      expect(of({ ONEBRAIN_API_KEY: 'ob_ana', ONEBRAIN_URL: url })).toEqual(key);
    }
    // A key opens its own workspace, whatever else is set, and a header drops the spaces around it.
    expect(of({ ONEBRAIN_API_KEY: ' ob_ana\n', ONEBRAIN_WORKSPACE: 'acme' }, 'kenso')).toEqual(key);
    const inWorkspace = of({ ONEBRAIN_TOKEN: 'tok', ONEBRAIN_WORKSPACE: 'kenso' });
    expect(of({ ONEBRAIN_TOKEN: 'tok' }, 'kenso')).toEqual(inWorkspace);
    writeConfig(home, { workspace: 'kenso' });
    expect(of({ ONEBRAIN_TOKEN: 'tok' })).toEqual(inWorkspace);
    expect(of({ ONEBRAIN_TOKEN: 'tok' }, 'acme')).not.toEqual(inWorkspace);
  });

  it("is the device's only where requests go out with the device's key", async () => {
    saveDevice(home, DEVICE);
    const envs: [Env, boolean][] = [
      [{}, true],
      [{ ONEBRAIN_URL: 'https://a.test/' }, true],
      // A token of its own: one of the environment goes to its first server alone (key-server.test.ts).
      [{ ONEBRAIN_URL: 'https://b.test', ONEBRAIN_TOKEN: 'tok-b' }, false],
      [{ ONEBRAIN_API_KEY: 'ob_ana' }, false],
      [{ ONEBRAIN_TOKEN: 'tok' }, false],
    ];
    for (const [env, device] of envs) {
      expect(of(env).device, JSON.stringify(env)).toBe(device);
      // As getClient picks: the two must never part.
      let bearer: string | null = null;
      const answer = fakeFetch({ 'GET /v1/me': () => ({ status: 500, body: {} }) });
      const { api } = await getClient({
        env: { PATH: '', ONEBRAIN_URL: A, ...env },
        home,
        needWorkspace: false,
        fetch: (async (input: Request, init?: RequestInit) => {
          bearer = new Request(input, init).headers.get('authorization');
          return answer(input, init);
        }) as typeof fetch,
      });
      await api.GET('/v1/me').catch(() => {});
      expect(bearer === `Bearer ${DEVICE.key}`, JSON.stringify(env)).toBe(device);
    }
    const before = of();
    // Another agent's key is another sign-in; a renewed key of the same agent is not.
    saveDevice(home, { ...DEVICE, key: 'ob_renewed' });
    expect(of()).toEqual(before);
    saveDevice(home, { ...DEVICE, agentId: 'agent-2' });
    expect(of()).not.toEqual(before);
    clearDevice(home);
    expect(of().device).toBe(false);
  });

  it('is keyed with a text of this machine, and its files tell nothing about a key', () => {
    const env = { ONEBRAIN_API_KEY: 'ob_ana' };
    const { id } = of(env);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    const salt = join(home, '.config/onebrain/capture.salt');
    expect(readFileSync(salt, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
    // The same key on another machine is another id.
    expect(of(env, null, testIo().home).id).not.toBe(id);
  });

  it('only reads the text once it is there: a sender asks at every look', () => {
    const target = of();
    const write = vi.spyOn(fs, 'writeFileSync');
    const make = vi.spyOn(fs, 'mkdirSync');
    syncBuiltinESMExports();
    try {
      expect(of()).toEqual(target);
      expect([write.mock.calls, make.mock.calls]).toEqual([[], []]);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it('makes the text anew when its writer died over it', () => {
    mkdirSync(join(home, '.config/onebrain'), { recursive: true });
    writeFileSync(join(home, '.config/onebrain/capture.salt'), 'half');
    const target = of();
    expect(of()).toEqual(target);
  });
});
