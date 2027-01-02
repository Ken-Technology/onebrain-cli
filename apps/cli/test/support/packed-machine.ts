// A computer whose only sign-in is a key in its environment, for the packed command (package.test.ts): the
// hooks run as Claude Code runs them, each in a process of its own that is ended when it takes too long, and
// the sender they start goes on in the background (DEV-32571).
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { getClient, type Io } from '../../src/client.ts';
import { type FakeCall, serveFake, testIo } from '../helpers.ts';
import { oldInit } from './old-init.ts';

type Event = 'SessionStart' | 'UserPromptSubmit' | 'SessionEnd';

/** `envOf`: the environment of a process with this home. `entry`: the packed command. */
export async function packedMachine(
  own: string,
  entry: string,
  envOf: (home: string, env: Record<string, string>) => Record<string, string>,
) {
  const got: { key: string; said: string[] }[] = [];
  const asked: string[] = [];
  const keyOf = ({ headers }: FakeCall) => headers.get('authorization')?.slice(7) ?? '';
  const server = await serveFake({
    'GET /v1/me': (call) => {
      asked.push(keyOf(call));
      const slug = { slug: 'acme' };
      return { body: { actsFor: { id: keyOf(call) }, currentWorkspace: slug, workspaces: [slug] } };
    },
    'GET /v1/device': () => ({ body: { workspace: 'acme', agent: { id: 'a1' } } }),
    'GET /v1/workspaces/acme/context': () => ({ body: { text: 'The brief', items: [{}] } }),
    'POST /v1/workspaces/acme/search': () => ({ body: { workspace: 'acme', data: [] } }),
    'GET /v1/workspaces/acme/capture/config': () => ({ body: { captureFolder: 'sessions' } }),
    'POST /v1/workspaces/acme/sources': async (call) => {
      const text = await new Response(call.form?.get('content') ?? '').text();
      const said = [...text.matchAll(/<<(.*?)>>/g)].map((one) => one[1] ?? '');
      got.push({ key: keyOf(call), said });
      return { status: 201, body: { id: 's', folder: 'sessions' } };
    },
  });
  const config = join(own, '.config/onebrain');
  const fileOf = (id: string) => join(own, '.claude/projects/-work', `${id}.jsonl`);
  const lineOf = (words: string) =>
    `${JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), cwd: own, message: { content: `<<${words}>>` } })}\n`;
  mkdirSync(join(own, '.claude/projects/-work'), { recursive: true });
  writeFileSync(join(own, '.claude/settings.json'), '{}');
  /** What else the processes started from now on get, and the sender that such a hook starts. */
  const more: Record<string, string> = {};

  /** Ends it after `limitMs`, as Claude Code does. Its sender goes on. */
  const start = (command: string, args: string[], key: string, input = '', limitMs = 60_000) =>
    new Promise<string>((resolve, reject) => {
      const keyed: Record<string, string> = key === '' ? {} : { ONEBRAIN_API_KEY: key };
      const env = envOf(own, { ONEBRAIN_URL: server.url, ...keyed, ...more });
      const child = spawn(command, args, { cwd: own, env });
      const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
      let out = '';
      for (const from of [child.stdout, child.stderr]) from.on('data', (text) => (out += text));
      child.on('error', reject);
      child.on('close', () => {
        clearTimeout(timer);
        resolve(out);
      });
      child.stdin.end(input);
    });
  const inputOf = (id: string, event: Event, more: object) =>
    JSON.stringify({
      hook_event_name: event,
      session_id: id,
      transcript_path: fileOf(id),
      cwd: own,
      ...more,
    });
  /** The end of a session is given 1.5 seconds for all its hooks. */
  const END_MS = 1_500;
  const senders = () =>
    (existsSync(config) ? readdirSync(config) : []).flatMap((name) => {
      if (!/^capture-.*\.lock$/.test(name)) return [];
      try {
        return [JSON.parse(readFileSync(join(config, name), 'utf8')).pid as number];
      } catch {
        return []; // released just now
      }
    });
  return {
    own,
    more,
    asked,
    lineOf,
    say: (id: string, words: string) => appendFileSync(fileOf(id), lineOf(words)),
    run: (args: string[], key: string) => start(process.execPath, [entry, ...args], key),
    /** Sets the machine up as `onebrain init` of before 0.4.0 did, with the packed command's hooks. */
    init: (key: string) => {
      const keyed: Record<string, string> = key === '' ? {} : { ONEBRAIN_API_KEY: key };
      const env = envOf(own, { ONEBRAIN_URL: server.url, ...keyed });
      const { io } = testIo({ home: own });
      const client: Io['client'] = (options) => getClient({ ...options, env, home: own });
      return oldInit({ ...io, env, client }, ['claude-code'], entry);
    },
    /** The capture hook alone, which onebrain connect writes at the start of a session too. */
    hook: (key: string, id: string, event: Event) => {
      const args = [entry, 'init', 'hook', 'claude-code', '--share-captures'];
      const limitMs = event === 'SessionEnd' ? END_MS : 3_000;
      return start(process.execPath, args, key, inputOf(id, event, {}), limitMs);
    },
    /** Every hook that is in the client's settings for an event, as onebrain init wrote them. */
    fire: async (key: string, id: string, event: Event, more: object = {}) => {
      const { hooks } = JSON.parse(readFileSync(join(own, '.claude/settings.json'), 'utf8'));
      const all: { command: string; timeout: number }[] = (hooks[event] ?? []).flatMap(
        (group: { hooks: [] }) => group.hooks,
      );
      const out = all.map(({ command, timeout }) => {
        const limitMs = event === 'SessionEnd' ? END_MS : timeout * 1_000;
        return start('/bin/sh', ['-c', command], key, inputOf(id, event, more), limitMs);
      });
      return (await Promise.all(out)).join('');
    },
    until: async (what: string, isSo: () => boolean) => {
      for (const end = Date.now() + 60_000; !isSo(); ) {
        if (Date.now() > end) throw new Error(`waited 60 s for ${what}: ${JSON.stringify(got)}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    /** What came with a key. */
    saidTo: (key: string) => got.filter((one) => one.key === key).flatMap(({ said }) => said),
    senders,
    /** Whether a hook noted where a session starts. */
    isNoted: () => existsSync(join(config, 'capture-starts')),
    /** The connections that have begun. */
    begun: () => {
      const dir = join(config, 'connections');
      return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
    },
    stop: async () => {
      for (const pid of senders()) process.kill(pid);
      await server.stop();
    },
  };
}
