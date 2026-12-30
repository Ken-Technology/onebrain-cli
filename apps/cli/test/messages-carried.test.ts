// AMEM-171: an agent of Claude Code that was stopped at a usage limit goes on under another account, as
// another session in another Claude Code. It keeps its address and its mail, nobody hears that it ended,
// and what it was asked and had not answered comes in front of it again. With real `onebrain mcp`s.
import type { ChildProcess } from 'node:child_process';
import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliClient } from '../src/client.ts';
import message from '../src/commands/message.ts';
import { main } from '../src/main.ts';
import { carryOver } from '../src/messages/carried.ts';
import {
  type Mail,
  mailDir,
  peekMail,
  putMail,
  readCard,
  writeCard,
} from '../src/messages/mail.ts';
import { fakeApi, testIo } from './helpers.ts';
import {
  end,
  type MessagesServer,
  mailOf,
  messagesHome,
  messagesServer,
  startHook,
  startMcp,
} from './messages-server.ts';

const UNANSWERED = '/v1/workspaces/kenso/agent-messages/unanswered';
let server: MessagesServer;
let home: string;
const children: ChildProcess[] = [];
const at = (session: string) => mailDir(home, 'claude-code', session) as string;
const shows = (session: string) =>
  peekMail(at(session), '')
    .filter(({ id }) => id !== 'intro')
    .map(({ show }) => show);
const question = (text: string, more: Partial<Mail> = {}) =>
  mailOf(text, { kind: 'question', wake: true, ...more });
/** One Brain, which has these questions without an answer. */
const has = (open: Mail[]) => async () =>
  ({
    api: fakeApi({ [`GET ${UNANSWERED}`]: () => ({ body: { data: open } }) }).api,
    workspace: 'kenso',
  }) as unknown as CliClient;
const carried = (open: Mail[] = [], waits = 2_000) =>
  carryOver(home, 's-1', 's-2', has(open), waits);
const start = async (session: string) => {
  const mcp = await startMcp(server, home, session);
  children.push(mcp);
  await server.open();
  await vi.waitUntil(() => existsSync(join(at(session), 'intro')), { timeout: 5_000 });
  return mcp;
};
const states = () => server.bodies('PUT agent-sessions').map((one) => [one.session, one.state]);

beforeEach(async () => {
  server = await messagesServer({ 's-1': 'maax', 's-2': 'g7sv' });
  ({ home } = messagesHome());
});
afterEach(async () => {
  for (const child of children.splice(0)) await end(child);
  await server.stop();
});

describe('an agent that goes on as another session', () => {
  it('keeps its address, what waits for it and what it had not answered, and never ended', async () => {
    const old = await start('s-1');
    expect(await carried()).toBe('noted');
    // As Claude Code ends: its hook, then its `onebrain mcp`, whose input closes.
    await startHook(home, 'SessionEnd', { input: { reason: 'prompt_input_exit' } }).ended;
    old.stdin?.end();
    await vi.waitUntil(() => old.exitCode !== null, { timeout: 5_000 });
    expect(states().map(([, state]) => state)).not.toContain('ended');

    putMail(at('s-1'), mailOf('Came while it was stopped', { to: 'maax' }));
    const open = [
      question('Which port?', { sentAt: '2026-12-24T09:00:00.000Z' }),
      question('Which host?', { to: 'maax.2', agent: 'sub', sentAt: '2026-12-24T10:00:00.000Z' }),
    ];
    expect(await carried(open)).toEqual({ address: 'maax', questions: 2 });
    expect(existsSync(at('s-1'))).toBe(false);
    expect(shows('s-2')).toEqual([
      expect.stringContaining('Which port?'),
      expect.stringMatching(/^maax\.2 ended before it saw this: .*Which host\?/),
      expect.stringContaining('Came while it was stopped'),
    ]);

    await start('s-2');
    expect(server.lines()).toEqual(['maax']);
    expect(readCard(at('s-2'))?.address).toBe('maax');
    expect(states().every(([session]) => session === 's-1')).toBe(true);
    // It ends like any other from here on.
    await startHook(home, 'SessionEnd', { session: 's-2', input: { reason: 'other' } }).ended;
    await vi.waitUntil(() => states().at(-1)?.[1] === 'ended', { timeout: 5_000 });
  });

  it('waits a moment for the old one to go, and leaves the address where that one stays', async () => {
    const old = await start('s-1');
    expect([await carried(), await carried([], 200)]).toEqual(['noted', 'held']);
    expect(server.lines()).toEqual(['maax']);
    const second = carried();
    setTimeout(() => old.kill('SIGKILL'), 100);
    expect(await second).toEqual({ address: 'maax', questions: 0 });
  });

  it('that did not end after all says it when it does, half an hour on', async () => {
    const old = await start('s-1');
    await carried();
    const then = Date.now() / 1000 - 31 * 60;
    utimesSync(join(at('s-1'), 'goes'), then, then);
    old.stdin?.end();
    await vi.waitUntil(() => old.exitCode !== null, { timeout: 5_000 });
    expect(states().at(-1)).toEqual(['s-1', 'ended']);
  });

  it('goes on without its questions where One Brain does not answer, and says so', async () => {
    writeCard(at('s-1'), { address: 'maax', orchestrator: null, agents: {} });
    const none = () => Promise.reject(new Error('down'));
    expect(await carryOver(home, 's-1', 's-2', none)).toEqual({ address: 'maax', questions: null });
    expect(readCard(at('s-2'))?.address).toBe('maax');
  });

  it('takes no address from a session that runs already, and none where there is none', async () => {
    expect(await carried()).toBe('nobody');
    await start('s-2');
    writeCard(at('s-1'), { address: 'maax', orchestrator: null, agents: {} });
    writeFileSync(join(at('s-1'), 'goes'), 's-2\n');
    // Its `onebrain mcp` said nothing when it went, so whoever asked it hears it now.
    const told: unknown[] = [];
    const { api } = fakeApi({
      [`GET ${UNANSWERED}`]: () => ({ body: { data: [question('Which port?')] } }),
      'PUT /v1/workspaces/kenso/agent-sessions': ({ body }) => {
        told.push(body);
        return { body: { address: 'maax', orchestrator: null, intro: '' } };
      },
    });
    const client = async () => ({ api, workspace: 'kenso' }) as unknown as CliClient;
    expect(await carryOver(home, 's-1', 's-2', client)).toBe('taken');
    expect(told).toEqual([{ harness: 'claude-code', session: 's-1', state: 'ended' }]);
    expect([server.lines(), readCard(at('s-1'))?.address]).toEqual([['g7sv'], 'maax']);
    expect([shows('s-1'), shows('s-2'), existsSync(join(at('s-1'), 'goes'))]).toEqual([
      [],
      [],
      false,
    ]);
  });
});

describe('onebrain message', () => {
  const run = async (args: string[], open: Mail[] = []) => {
    const { api, calls } = fakeApi({ [`GET ${UNANSWERED}`]: () => ({ body: { data: open } }) });
    const t = testIo({ api, home, env: { CLAUDE_CODE_SESSION_ID: 's-1' } });
    const code = await main(['message', ...args], { ...t.io, workspace: null }, [message]);
    return { code, out: t.stdout(), err: t.stderr(), asked: calls.length };
  };

  it('--unanswered prints the questions as they came, oldest first', async () => {
    expect(await run(['--unanswered'])).toMatchObject({ code: 1, asked: 0 });
    writeCard(at('s-1'), { address: 'maax', orchestrator: null, agents: {} });
    const open = [question('Which port?'), question('Which \u001b[2Jhost?')];
    const got = await run(['--unanswered'], open);
    expect(got.code).toBe(0);
    expect(got.out).toBe(`${open[0]?.show}\n${open[1]?.show.replace('\u001b', '')}\n`);
    expect((await run(['--unanswered'])).err).toBe('No question waits for an answer of yours.\n');
    // The ref to answer under stands in a tag, and no text of the JSON has one.
    const tagged = question('', {
      show: '<onebrain-message from="k7f2 (another agent of yours)" question="c2vp" means="a question=&quot;x&quot;">Port?</onebrain-message>',
    });
    const { data } = JSON.parse((await run(['--unanswered', '--json'], [tagged, ...open])).out);
    expect(data.map((one: { ref: string | null }) => one.ref)).toEqual([
      'c2vp',
      ...open.map(({ show }) => /question="(\w+)"/.exec(show)?.[1] ?? null),
    ]);
    expect(data[0].show).not.toContain('<onebrain-message');
    expect((await run(['--unanswered', 'k7f2'])).code).toBe(2);
  });

  it('--carry says what became of the address', async () => {
    expect(await run(['--carry', 's-1'])).toMatchObject({ code: 2 });
    expect(await run(['--carry', 's-1', '--as', 's-2'])).toMatchObject({
      code: 0,
      out: 'That session has no address: nothing to carry.\n',
    });
    writeCard(at('s-1'), { address: 'maax', orchestrator: null, agents: {} });
    expect(await run(['--carry', 's-1', '--as', 's-2'], [question('Which port?')])).toMatchObject({
      code: 0,
      out: 'maax goes on there, with 1 unanswered question.\n',
    });
  });
});
