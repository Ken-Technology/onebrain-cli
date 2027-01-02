import { type Env, loadEnv, type ModelEndpoint, QUEUES, requireSetting } from '@onebrain/core';
import { closeDb, createDb, type Db } from '@onebrain/db';
import {
  endpointWithoutKey,
  findEndpoint,
  type LoopDeps,
  LoopWait,
  loadLoopState,
  loopTick,
  mergeExtraction,
  providerFor,
  runExtraction,
} from '@onebrain/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getEmbedder } from '../../../worker/src/embed.ts';
import { createApp } from '../../src/app.ts';
import { type Json, postSession, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// startStack attaches to the built image's API and worker when this is set. The image runs with
// the stack's own model settings, so the steps that need settings of their own skip there.
const onImage = Boolean(process.env.ONEBRAIN_ACCEPTANCE_API_URL);

const RENEWAL = 'The Acme renewal moves to April this year.';

describe('31. the fallback chain and the server list (steps 17 and 20)', () => {
  let stack: Stack;
  let admin = '';

  beforeAll(async () => {
    stack = await startStack();
    ({ admin } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  it('20. PUT loop/settings with an endpoint the server does not list returns 400 and saves nothing', async () => {
    const api = rest(stack, admin);
    const refused = await api.put('loop/settings', {
      enabled: true,
      mode: 'direct',
      endpoint: 'not-on-this-server',
      monthlyCapCents: 500,
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toEqual({
      code: 'invalid_request',
      message: "That endpoint is not on this server's list",
    });
    const settings = await api.get('loop/settings');
    expect(settings.status).toBe(200);
    expect(settings.body).toMatchObject({ enabled: false, endpoint: null });
  });

  describe.skipIf(onImage)('in process, with model settings of its own', () => {
    type Sent = { name: string; data: Json };
    let ctx: NonNullable<Stack['ctx']>;
    let loopDb: Db | undefined;
    let workspaceId = '';

    /** The stack's settings with another model list and default chain, parsed as the worker parses them. */
    const withModels = (list: ModelEndpoint[], chain: string[]): Env => {
      const parsed = loadEnv({
        MODEL_ALLOW_PRIVATE: 'true',
        MODEL_ENDPOINTS: JSON.stringify(list),
        MODEL_DEFAULT: chain.join(','),
      });
      return {
        ...ctx.env,
        MODEL_ENDPOINTS: parsed.MODEL_ENDPOINTS,
        MODEL_DEFAULT: parsed.MODEL_DEFAULT,
        MODEL_ALLOW_PRIVATE: parsed.MODEL_ALLOW_PRIVATE,
      };
    };

    /** The worker's side on the stack's database with these settings. `used` names each endpoint called. */
    const worker = (env: Env) => {
      const pending: Sent[] = [];
      const used: string[] = [];
      const deps: LoopDeps = {
        db: loopDb as Db,
        keys: ctx.keys,
        env,
        queue: {
          send: async (name: string, data: unknown) => {
            pending.push({ name, data });
            return 'job';
          },
          insert: async (name: string, jobs: { data?: unknown }[]) => {
            for (const job of jobs) pending.push({ name, data: job.data });
            return null;
          },
        } as unknown as LoopDeps['queue'],
        // The worker's local embedder (EMBEDDINGS=fake on the stack): what embedderFor answers for
        // a workspace with no remote embeddings. The merge job embeds each candidate.
        embedder: async () => getEmbedder(env),
        // As the worker's getLoopDeps builds it: the fake model is a private address.
        provider: (endpoint, key) => {
          used.push(endpoint.name);
          return providerFor(endpoint, key, { allowPrivate: env.MODEL_ALLOW_PRIVATE });
        },
        now: () => new Date(),
      };
      /** One loop-tick, then the extract and merge jobs it led to. */
      const tick = async () => {
        await loopTick(deps);
        for (let job = pending.shift(); job; job = pending.shift()) {
          try {
            if (job.name === QUEUES.loopExtract) await runExtraction(deps, job.data);
            if (job.name === QUEUES.loopMerge) await mergeExtraction(deps, job.data);
          } catch (error) {
            // As the worker's handlers: a wait ends the job. runExtraction ends its own waits and
            // wrong answers; the row says what comes next.
            if (!(error instanceof LoopWait)) throw error;
          }
        }
      };
      return { deps, used, tick };
    };

    const entry = (name: string): ModelEndpoint => {
      const found = findEndpoint(ctx.env, name);
      if (!found) throw new Error(`the stack lists no ${name} entry`);
      return found;
    };

    /** A session private to the admin: a source the loop extracts like any other. Answers its id. */
    const session = async (text: string): Promise<string> => {
      const posted = await postSession(stack, admin, text, { private: true });
      expect(posted.status).toBe(201);
      return posted.body.id as string;
    };

    const extractionOf = async (sourceId: string) => {
      const [row] = await stack.adminSql`select state, attempts from extractions
        where source_item_id = ${sourceId} order by ordinal limit 1`;
      return row ? { state: row.state as string, attempts: row.attempts as number } : undefined;
    };

    beforeAll(async () => {
      if (!stack.ctx) throw new Error('these steps need the stack in this process');
      ctx = stack.ctx;
      loopDb = createDb(requireSetting(ctx.env, 'DATABASE_LOOP_URL'), { max: 2 });
      const [row] = await stack.adminSql`select id from workspaces where slug = 'kenso'`;
      workspaceId = String(row?.id);
      // The default chain (endpoint null); the API checks it against the stack's own list.
      const on = await rest(stack, admin).put('loop/settings', {
        enabled: true,
        mode: 'direct',
        monthlyCapCents: 500,
      });
      expect(on.status).toBe(200);
      expect(on.body).toMatchObject({ enabled: true, endpoint: null });
    });
    afterAll(async () => {
      if (loopDb) await closeDb(loopDb);
    });

    it('17. the first entry answers 503: the extraction waits with attempts unchanged, the next entry is used after three failures in ten minutes, and an entry with no key is skipped', async () => {
      const fake = entry('fake');
      // In front: an entry with no key. It points at the working route, so calling it would show.
      const noKey: ModelEndpoint = { ...fake, name: 'no-key', keyEnv: undefined };
      const { used, tick } = worker(
        withModels([noKey, entry('fake-down'), fake], ['no-key', 'fake-down', 'fake']),
      );
      const sourceId = await session(`user: ${RENEWAL}\nassistant: Noted.`);

      for (const failures of [1, 2, 3]) {
        await tick();
        expect(used).toEqual(Array(failures).fill('fake-down'));
        expect(await extractionOf(sourceId)).toEqual({ state: 'queued', attempts: 0 });
      }

      await stack.model.script([
        {
          answer: {
            items: [{ text: 'The Acme renewal is in April.', quote: RENEWAL, kind: 'fact' }],
          },
        },
      ]);
      await tick();
      expect(used).toEqual(['fake-down', 'fake-down', 'fake-down', 'fake']);
      expect(await extractionOf(sourceId)).toEqual({ state: 'done', attempts: 0 });
      const [evidence] = await stack.adminSql`select count(*)::int as n from memory_evidence
        where source_item_id = ${sourceId}`;
      expect(evidence?.n).toBe(1);
    });

    it('17. a wrong answer never moves the chain', async () => {
      const { deps, used, tick } = worker(
        withModels([entry('fake'), entry('fake-down')], ['fake', 'fake-down']),
      );
      await session('user: The Acme kickoff is on Monday.\nassistant: Noted.');
      await stack.model.script([{ text: 'not json' }, { text: 'not json' }, { text: 'not json' }]);
      for (let round = 0; round < 3; round += 1) await tick();
      expect(used).toEqual(['fake', 'fake', 'fake']);
      const state = await loadLoopState(deps, workspaceId);
      expect(state).not.toBeNull();
      expect(endpointWithoutKey(deps, state as NonNullable<typeof state>)?.name).toBe('fake');
    });

    it('20. an endpoint taken off the list after it was saved is not called; the admin still sees it named and can switch back', async () => {
      const saved = await rest(stack, admin).put('loop/settings', { endpoint: 'fake-down' });
      expect(saved.status).toBe(200);
      expect(saved.body.endpoint).toBe('fake-down');
      const pausedBefore = saved.body.pausedReason;

      // The same database after a restart whose list no longer holds fake-down. Its one entry is
      // the fake model's Messages route, so the switch back also runs the Anthropic shape.
      const messages: ModelEndpoint = {
        ...entry('fake'),
        name: 'fake-messages',
        shape: 'anthropic',
        batch: 'anthropic',
      };
      const env = withModels([messages], ['fake-messages']);
      const { deps, used, tick } = worker(env);
      const restarted = createApp({ ctx: { ...ctx, env } });
      const settings = async (method: 'GET' | 'PUT', body?: unknown) => {
        const response = await restarted.request('/v1/workspaces/kenso/loop/settings', {
          method,
          headers: {
            Authorization: `Bearer ${admin}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as Json };
      };

      expect(await loadLoopState(deps, workspaceId)).toBeNull();
      const sourceId = await session('user: The Globex pilot starts in June.\nassistant: Noted.');
      await tick();
      await tick();
      expect(used).toEqual([]);

      const shown = await settings('GET');
      expect(shown.status).toBe(200);
      expect(shown.body).toMatchObject({
        enabled: true,
        endpoint: 'fake-down',
        pausedReason: pausedBefore,
      });
      expect(shown.body.endpoints.map((listed: Json) => listed.name)).toEqual(['fake-messages']);

      const fixed = await settings('PUT', { endpoint: null });
      expect(fixed.status).toBe(200);
      expect(fixed.body.endpoint).toBeNull();
      await stack.model.script([{ answer: { items: [] } }]);
      await tick();
      expect(used).toEqual(['fake-messages']);
      expect(await extractionOf(sourceId)).toMatchObject({ state: 'done' });
    });

    // A4 of the whole-feature review: an own endpoint never rested, so through an outage every
    // job of every tick called it (with a hang, 60 seconds each on the one worker).
    it("17. a workspace's own endpoint that failed three times in a row is not called while it rests: the jobs wait, and the next call after the rest is the probe", async () => {
      // A name of its own, so the failures of step 17 above on fake-down do not count here.
      const own: ModelEndpoint = { ...entry('fake-down'), name: 'own-down' };
      const { deps, used, tick } = worker(withModels([entry('fake'), own], ['fake']));
      let ahead = 0; // how far the worker's clock runs ahead of the real one
      deps.now = () => new Date(Date.now() + ahead);
      // The stack's own list does not hold own-down, so the setting is written as the operator.
      await stack.adminSql`update loop_settings set endpoint = 'own-down', paused_reason = null
        where workspace_id = ${workspaceId}`;
      const requests = async () =>
        (await stack.model.calls()).filter((call) => call.route.startsWith('POST /down/')).length;
      const before = await requests();
      const sources: string[] = [];
      for (const n of [1, 2, 3, 4, 5]) {
        sources.push(await session(`user: Outage session number ${n}.\nassistant: Noted.`));
      }

      // The first tick sends all five; three calls fail, and the other two wait without calling.
      await tick();
      expect(used).toEqual(['own-down', 'own-down', 'own-down']);
      expect((await requests()) - before).toBe(3);
      // Two more ticks while it rests: no request at all, and no extraction spends anything.
      await tick();
      await tick();
      expect((await requests()) - before).toBe(3);
      expect(used).toHaveLength(3);
      for (const sourceId of sources) {
        expect(await extractionOf(sourceId)).toEqual({ state: 'queued', attempts: 0 });
      }
      const [settings] = await stack.adminSql`select paused_reason from loop_settings
        where workspace_id = ${workspaceId}`;
      expect(settings?.paused_reason).toBe('endpoint');

      // Ten minutes after the latest failure: the paused tick's one probe goes out.
      ahead = 10 * 60_000 + 1_000;
      await tick();
      expect((await requests()) - before).toBe(4);
      expect(used).toHaveLength(4);
      for (const sourceId of sources) {
        expect(await extractionOf(sourceId)).toEqual({ state: 'queued', attempts: 0 });
      }

      await stack.adminSql`update loop_settings set endpoint = null, paused_reason = null
        where workspace_id = ${workspaceId}`;
    });
  });
});
