// AMEM-162: onebrain agents, what starts, steers and manages the coding agents. Against a fake server.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { splitGlobalFlags } from '../src/args.ts';
import { setMark } from '../src/capture/private.ts';
import { type Io, NoAnswer } from '../src/client.ts';
import { CHAT, CHILD, cut, ok, refused, run } from './agents-fake.ts';
import type { FakeReply } from './helpers.ts';

const started = {
  chat: { id: CHAT, state: 'starting', box: 'box-c', account: 'a@ken.test' },
  picked: {
    box: { value: 'box-c', reason: 'least busy' },
    account: { value: 'a@ken.test', reason: 'most use left' },
  },
};
const ended = (over: object = {}) => ({
  done: true,
  chats: [{ id: CHAT, state: 'idle', reason: 'done', text: 'It works.', requests: [], ...over }],
});
const none = refused(503, 'unavailable', 'The coding agents did not answer. It may still happen.');
/** What was sent, without the key that every change has. */
const sent = ({ asked }: Awaited<ReturnType<typeof run>>) =>
  asked.map(([op, { idempotency_key: _, ...body }]) => [op, body]);
const keys = ({ asked }: Awaited<ReturnType<typeof run>>) =>
  asked.map(([, body]) => body.idempotency_key);

afterEach(() => vi.useRealTimers());

describe('start', () => {
  it('sends what its flags say, and prints the id alone on stdout', async () => {
    const args = `start --server auto --allowed-servers box-a,box-c --repo acme-app --base main
      --harness claude --model opus --effort high --mode auto --account auto --linear AMEM-162
      --skill one:a:b --skill repo:x:y --max-children 3 --worktree new`.split(/\s+/);
    const result = await run([...args, 'Fix', 'it'], { create: started });
    expect(result.code).toBe(0);
    expect(result.out).toBe(`${CHAT}\n`);
    expect(result.err).toMatch(/box-c \(least busy\).*a@ken\.test \(most use left\)/);
    expect(sent(result)).toEqual([
      [
        'create',
        {
          prompt: 'Fix it',
          box: 'auto',
          allowed_boxes: ['box-a', 'box-c'],
          repo: 'acme-app',
          base: 'main',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          mode: 'auto',
          account: 'auto',
          linear: 'AMEM-162',
          worktree: 'new',
          limits: { max_children: 3 },
          skills: [{ id: 'one:a:b' }, { id: 'repo:x:y' }],
        },
      ],
    ]);
    expect(keys(result)[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('takes the prompt from its words, a file or stdin, and says when there is none or two', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-agents-')), 'prompt.md');
    writeFileSync(file, 'From a file\n');
    const from: [string[], string | undefined, string][] = [
      [['Fix it'], undefined, 'Fix it'],
      [['--file', file], undefined, 'From a file'],
      [['--file', '-'], 'From stdin\n', 'From stdin'],
      [['-'], 'From stdin\n', 'From stdin'],
      [[], 'From stdin\n', 'From stdin'],
    ];
    for (const [args, stdin, prompt] of from) {
      const result = await run(['start', ...args], { create: started }, stdin ? { stdin } : {});
      expect([args, sent(result)]).toEqual([args, [['create', { prompt }]]]);
    }
    // An empty word is an empty prompt: what a script has on stdin is not meant for the agent.
    const empty = await run(['send', CHAT, ''], { send: {} }, { stdin: 'the next ids' });
    expect([empty.code, empty.asked]).toEqual([2, []]);
    for (const args of [[], ['--file', file, 'Fix it'], ['--file', `${file}.gone`]]) {
      const { code, asked } = await run(['start', ...args], { create: started });
      expect([args, asked]).toEqual([args, []]);
      expect(code).toBeGreaterThan(0);
    }
  });

  it('takes every word behind -- as the prompt, also one that looks like a flag', async () => {
    const words = 'run df -h with --help and --workspace other';
    const { out, asked } = await run(['start', '--', ...words.split(' ')], { create: started });
    expect([out, asked[0]?.[1].prompt]).toEqual([`${CHAT}\n`, words]);
    const both = splitGlobalFlags(['start', '--workspace', 'a', '--', '--workspace', 'b']);
    expect(both).toEqual({ args: ['start', '--', '--workspace', 'b'], workspace: 'a' });
  });

  it('invokes a skill with the word behind it, when the prompt stands elsewhere', async () => {
    const skill = ['--invoke-skill', 'x:y:z'];
    const forms: [string[], object][] = [
      [['Do it', ...skill, 'pr'], { prompt: 'Do it', args: 'pr' }],
      [[...skill, 'pr', 'Do it'], { prompt: 'Do it', args: 'pr' }],
      [['--invoke-skill=x:y:z pr now', '--', 'Do it'], { prompt: 'Do it', args: 'pr now' }],
      [[...skill, 'Do it'], { prompt: 'Do it' }],
      [[...skill, 'pr', '--file', '-'], { prompt: 'In', args: 'pr' }],
    ];
    for (const [args, { prompt, ...more }] of forms as [string[], { prompt: string }][]) {
      const result = await run(['start', ...args], { create: started }, { stdin: 'In' });
      const skills = [{ id: 'x:y:z', mode: 'invoke', ...more }];
      expect([args, sent(result)]).toEqual([args, [['create', { prompt, skills }]]]);
    }
    const child = await run(['subagent', CHAT, ...skill, 'Do it'], { subagent: started });
    expect(sent(child)[0]?.[1]).toMatchObject({ parent: CHAT, prompt: 'Do it' });
  });

  it('needs no prompt where a skill is invoked or files go along, and reads no stdin then', async () => {
    const invoke = ['--invoke-skill', 'x:y:z'];
    const skills = [{ id: 'x:y:z', mode: 'invoke' }];
    const forms: [string[], string, object][] = [
      [invoke, 'not meant for it', { skills }],
      [['--attachments', 'f1'], 'not meant for it', { files: ['f1'] }],
      [[...invoke, '--file', '-'], '\n', { skills }],
      [[...invoke, '-'], 'From stdin', { skills, prompt: 'From stdin' }],
    ];
    for (const [args, stdin, body] of forms) {
      const result = await run(['start', ...args], { create: started }, { stdin });
      expect([args, sent(result)]).toEqual([args, [['create', body]]]);
    }
    // A skill that is only there to use does nothing by itself.
    const idle = await run(['start', '--skill', 'x:y:z'], { create: started });
    expect([idle.code, idle.asked]).toEqual([2, []]);
  });

  it('pins a skill to a version by its id, and refuses one for a skill it does not get', async () => {
    const args = ['start', 'Do it', '--skill', 'a:b:c', '--invoke-skill', 'x:y:z pr'];
    const versions = ['--skill-version', 'a:b:c=1.2', '--skill-version', 'x:y:z=abc'];
    const result = await run([...args, ...versions], { create: started });
    expect(sent(result)[0]?.[1]).toMatchObject({
      skills: [
        { id: 'a:b:c', version: '1.2' },
        { id: 'x:y:z', mode: 'invoke', args: 'pr', version: 'abc' },
      ],
    });
    for (const wrong of ['a:b:c', 'q:r:s=1', 'a:b:c=']) {
      const { code, asked } = await run([...args, '--skill-version', wrong], { create: started });
      expect([wrong, code, asked]).toEqual([wrong, 2, []]);
    }
  });

  it('waits with --wait and ends as ob-agent run does, and follows with --follow', async () => {
    const wait = await run(['start', 'Fix it', '--wait'], { create: started, wait: ended() });
    expect([wait.code, wait.out]).toEqual([0, 'It works.\n']);
    expect(wait.err).toContain(CHAT);
    expect(wait.asked[1]).toEqual(['wait', { id: CHAT, timeout: 45 }]);

    const request = { type: 'approval.request', request: 'r1', title: 'Run rm', options: [] };
    const asks = ended({ state: 'waiting_approval', reason: null, requests: [request] });
    expect((await run(['start', 'Fix it', '--wait'], { create: started, wait: asks })).code).toBe(
      2,
    );

    const both = await run(['start', 'Fix it', '--wait', '--json'], {
      create: started,
      wait: ended({ reason: 'error' }),
    });
    expect(both.code).toBe(1);
    const printed = both.out.trimEnd().split('\n');
    expect(printed.map((line) => JSON.parse(line))).toEqual([
      { v: 1, ...started },
      { v: 1, ...ended({ reason: 'error' }) },
    ]);

    const event = { type: 'text', chat_id: CHAT, text: 'Looking' };
    const follow = await run(['start', 'Fix it', '--follow'], {
      create: started,
      events: [ok({ events: [event], cursor: 'c', state: 'ended' }), ok({ state: 'ended' })],
    });
    expect([follow.code, follow.out.includes('Looking')]).toEqual([0, true]);
    const two = await run(['start', 'Fix it', '--follow', '--wait'], { create: started });
    expect([two.code, two.asked]).toEqual([2, []]);
  });

  it('says that a queued start waits for a slot', async () => {
    const queued = { ...started, chat: { ...started.chat, state: 'queued' } };
    const { err } = await run(['start', 'Fix it'], { create: queued });
    expect(err).toContain('waits for a free slot');
  });
});

describe('a change that got no answer', () => {
  it('is asked again with the same key, and never with another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let call = 0;
    const running = run(['start', 'Fix it'], {
      create: () => (++call === 1 ? none : call === 2 ? cut() : ok(started)),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await running;
    expect([result.code, result.out]).toEqual([0, `${CHAT}\n`]);
    expect(new Set(keys(result)).size).toBe(1);
    expect(result.asked).toHaveLength(3);
    expect(result.err).toContain('same key');
  });

  it('ends with the key and how to ask again when no answer comes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const running = run(['stop', CHAT, '--idempotency-key', 'mine'], { stop: [none] });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await running;
    expect(result.code).toBe(1);
    expect(new Set(keys(result))).toEqual(new Set(['mine']));
    expect(result.asked.length).toBeGreaterThan(1);
    expect(result.err).toContain('The same command with --idempotency-key mine');
  });

  it('is asked for as long as the server holds it, as a start that fetches a repository is', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let call = 0;
    const running = run(['start', 'Fix it'], {
      create: () => {
        vi.advanceTimersByTime(45_000);
        return ++call < 9 ? none : ok(started);
      },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await running;
    expect([result.code, result.asked.length]).toEqual([0, 9]);
    expect(new Set(keys(result)).size).toBe(1);
    expect(result.err.match(/same key/g)).toHaveLength(1);
  });

  it('is asked for a minute when nothing is at work, however long each try takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    // A host that drops every packet, a server that takes the call and says nothing, a full one.
    const nobody = () => {
      throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    };
    const silent = () => {
      throw new NoAnswer(60_000);
    };
    const tries: [() => FakeReply, boolean][] = [
      [nobody, false],
      [silent, true],
      [() => refused(503, 'busy', 'One Brain is busy.'), false],
    ];
    for (const [reply, open] of tries) {
      const running = run(['stop', CHAT, '--idempotency-key', 'mine'], {
        stop: () => {
          vi.advanceTimersByTime(23_000);
          return reply();
        },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      const { code, asked, err } = await running;
      expect([code, asked.length]).toEqual([1, 6]);
      // Only where the call may have arrived does nobody know.
      expect(err.includes('Nobody can say')).toBe(open);
    }
  });

  it('is not asked again when the server said no', async () => {
    const conflict = refused(409, 'conflict', 'a@ken.test answered it already.');
    const result = await run(['answer', CHAT, 'q3', '--answer', 'q1=a'], { answer: [conflict] });
    expect([result.code, result.asked.length]).toEqual([1, 1]);
    expect(result.err).toContain('answered it already');
    expect(result.err).not.toContain('idempotency');
    // Nobody knows here either, but the server answered: whoever tries again needs the key.
    const broken = await run(['stop', CHAT], { stop: [refused(500, 'internal')] });
    expect([broken.code, broken.asked.length]).toEqual([1, 1]);
    expect(broken.err).toContain(`--idempotency-key ${keys(broken)[0]}`);
  });
});

describe('what steers a chat', () => {
  it('says in the help of waiting where the id of a message comes from', async () => {
    expect((await run(['waiting', '--help'])).out).toMatch(/done\.cmd in what send --json printed/);
  });

  // The review of agent_waiting: a message goes one way, and a waiting one needs what to do with it.
  it('takes one of --steer and --step, and no waiting message without --do: nothing is sent', async () => {
    for (const [words, why] of [
      [['send', CHAT, 'x', '--steer', '--step'], 'Take one of --steer and --step.'],
      [['skills', 'invoke', CHAT, 'x', '--steer', '--step'], 'Take one of --steer and --step.'],
      [['waiting', CHAT, 'm1'], 'Take --do now or --do remove.'],
    ] as const) {
      const { code, asked, err } = await run([...words], { send: {}, waiting: {} });
      expect([words, code, asked]).toEqual([words, 2, []]);
      expect(err).toContain(why);
    }
  });

  it('sends each change what its words and flags say, and one short line', async () => {
    const chat = { chat: { id: CHAT, state: 'idle' } };
    const done = { done: { ok: true } };
    const changes: [string[], string, object, object, RegExp][] = [
      [['send', CHAT, 'Go', 'on'], 'send', { id: CHAT, text: 'Go on' }, done, /^Sent/],
      [
        ['send', CHAT, 'Stop that', '--steer', '--attachments', 'f1,f2'],
        'send',
        { id: CHAT, text: 'Stop that', delivery: 'steer', files: ['f1', 'f2'] },
        done,
        /^Sent/,
      ],
      [
        ['send', CHAT, 'And this', '--step'],
        'send',
        { id: CHAT, text: 'And this', delivery: 'step' },
        done,
        /^Sent/,
      ],
      [
        ['waiting', CHAT, 'm1', '--do', 'now'],
        'waiting',
        { id: CHAT, message: 'm1', do: 'now' },
        done,
        /^Sent now/,
      ],
      [
        ['waiting', CHAT, 'm1', '--do', 'remove'],
        'waiting',
        { id: CHAT, message: 'm1', do: 'remove' },
        done,
        /^Taken out/,
      ],
      [
        ['answer', CHAT, 'r1', '--option', 'allow-once'],
        'answer',
        { id: CHAT, request: 'r1', option: 'allow-once' },
        done,
        /^Answered/,
      ],
      [
        ['answer', CHAT, 'q3', '--answer', 'q1=a', '--answer', 'q1=b=c', '--answer', 'q2=my words'],
        'answer',
        { id: CHAT, request: 'q3', answers: { q1: ['a', 'b=c'], q2: ['my words'] } },
        done,
        /^Answered/,
      ],
      [
        ['answer', CHAT, 'q3', '--answers', '{"q1":["a"]}'],
        'answer',
        { id: CHAT, request: 'q3', answers: { q1: ['a'] } },
        done,
        /^Answered/,
      ],
      [['keys', CHAT, '1', 'Enter'], 'keys', { id: CHAT, keys: ['1', 'Enter'] }, done, /^Pressed/],
      [['interrupt', CHAT], 'interrupt', { id: CHAT }, done, /^Interrupted/],
      [['interrupt', CHAT, '--tree'], 'interrupt', { id: CHAT, tree: true }, done, /^Interr/],
      [['close', CHAT], 'close', { id: CHAT }, done, /^Closed/],
      [['stop', CHAT, '--only'], 'stop', { id: CHAT, only: true }, done, /^Stopped/],
      [['resume', CHAT], 'resume', { id: CHAT }, chat, /idle/],
      [
        ['fork', CHAT, 'Why this way?', '--title', 'Why', '--mode', 'auto'],
        'fork',
        { id: CHAT, prompt: 'Why this way?', title: 'Why', mode: 'auto' },
        { chat: { id: CHILD } },
        new RegExp(`^${CHILD}\n$`),
      ],
      [
        ['handoff', CHAT, '--account', 'b'],
        'handoff',
        { id: CHAT, account: 'b' },
        { ...chat, handoff: { from: 'a', account: 'b', reason: 'most use left' } },
        /from a to b \(most use left\)/,
      ],
      [['seen', CHAT, '12'], 'seen', { id: CHAT, seq: 12 }, chat, /./],
      [['settle', CHAT], 'settle', { id: CHAT, settled: true }, chat, /^Settled/],
      [['settle', CHAT, '--undo'], 'settle', { id: CHAT, settled: false }, chat, /open again/],
      [
        ['skills', 'invoke', CHAT, 'x:y:z', 'pr', 'now', '--version', '3'],
        'skill_invoke',
        { id: CHAT, skill: 'x:y:z', args: 'pr now', version: '3' },
        done,
        /./,
      ],
      [
        ['skills', 'invoke', CHAT, 'x:y:z', '--steer'],
        'skill_invoke',
        { id: CHAT, skill: 'x:y:z', delivery: 'steer' },
        done,
        /./,
      ],
      [
        ['skills', 'invoke', CHAT, 'x:y:z', 'pr', '--step', '--attachments', 'f1,f2'],
        'skill_invoke',
        { id: CHAT, skill: 'x:y:z', args: 'pr', delivery: 'step', files: ['f1', 'f2'] },
        done,
        /./,
      ],
      [
        ['skills', 'invoke', CHAT, 'x:y:z', '--attach'],
        'skill_invoke',
        { id: CHAT, skill: 'x:y:z', mode: 'attach' },
        done,
        /./,
      ],
      [
        ['command', CHAT, '/model', 'opus', 'high'],
        'command_run',
        { id: CHAT, name: 'model', args: 'opus high' },
        { done: true, command: 'model', result: { text: 'It is opus now' }, waits: false },
        /^It is opus now\n$/,
      ],
      [
        ['command', CHAT, 'compact', '--', '--keep', 'the plan'],
        'command_run',
        { id: CHAT, name: 'compact', args: '--keep the plan' },
        { done: true, command: 'compact', result: null, waits: false },
        /^Ran \/compact\n$/,
      ],
    ];
    for (const [args, op, body, answer, says] of changes) {
      const result = await run(args, { [op]: answer as Record<string, unknown> });
      expect([args, result.code, sent(result)]).toEqual([args, 0, [[op, body]]]);
      expect(keys(result)[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.out).toMatch(says);
    }
  });

  it('says where the result of a command comes that has none yet, and why one did not run', async () => {
    const late = await run(['command', CHAT, 'compact'], {
      command_run: { done: true, command: 'compact', how: 'harness', result: null, waits: true },
    });
    expect([late.code, late.out]).toEqual([0, '']);
    expect(late.err).toContain('/compact has no result yet');
    expect(late.err).toContain(`onebrain agents events ${CHAT} --types command.result`);
    const why = 'permissions gives an agent more access: it needs a key with agents:admin';
    const no = await run(['command', CHAT, 'permissions'], {
      command_run: [refused(403, 'insufficient_scope', why)],
    });
    expect([no.code, no.out]).toEqual([1, '']);
    expect(no.err).toContain(why);
    expect(no.err).toContain('--scope agents:admin');
    const not = await run(['command', CHAT, 'model', 'opsu'], {
      command_run: { done: false, command: 'model', result: { text: 'No such model' } },
    });
    expect([not.code, not.out]).toEqual([1, 'No such model\n']);
    expect(not.err).toContain('/model was not done');
    expect((await run(['command', CHAT], { command_run: {} })).code).toBe(2);
    const never = await run(['command', CHAT, 'compact'], { command_run: {} }, { never: true });
    expect([never.code, never.asked]).toEqual([1, []]);
  });

  it('follows a message from before it was sent, so that nothing of its turn is missing', async () => {
    const { asked, code } = await run(['send', CHAT, 'Go on', '--follow'], {
      read: { chat: { id: CHAT }, cursor: 'c4' },
      send: { done: {} },
      events: { events: [], cursor: 'c4', state: 'ended' },
    });
    expect(code).toBe(0);
    expect(asked.map(([op]) => op)).toEqual(['read', 'send', 'events']);
    expect(asked[2]?.[1]).toMatchObject({ id: CHAT, cursor: 'c4' });
  });

  it('refuses an answer that is none, or two', async () => {
    for (const args of [
      [],
      ['--option', 'a', '--answer', 'q1=b'],
      ['--answer', 'no question'],
      ['--answers', 'no json'],
      ['--answers', '["a"]'],
    ]) {
      const { code, asked } = await run(['answer', CHAT, 'q3', ...args], { answer: {} });
      expect([args, code, asked]).toEqual([args, 2, []]);
    }
  });

  it('names what may still run after stop, and then exits 1', async () => {
    const chats = [
      { id: CHAT, box: 'box-c', state: 'ended' },
      { id: CHILD, box: 'box-c', state: 'busy', why: 'It did not end in time' },
    ];
    const pending = [{ chat_id: '261230-aaaaaa', box: 'box-a', why: 'It does not answer' }];
    const some = await run(['stop', CHAT], { stop: { done: {}, chats, pending } });
    expect(some.code).toBe(1);
    expect(some.err).toContain(`${CHILD} on box-c did not end: It did not end in time`);
    expect(some.err).toContain('261230-aaaaaa on box-a may still run: It does not answer');
    const all = await run(['stop', CHAT], { stop: { chats: chats.slice(0, 1), pending: [] } });
    expect([all.code, all.out, all.err]).toEqual([0, 'Stopped\n', '']);
  });

  it('says what a sub-agent on another server does not have of its parent', async () => {
    const notice = '2 commits of its parent are not pushed';
    const { out, err } = await run(['subagent', CHAT, 'Look'], {
      subagent: { ...started, notice },
    });
    expect(out).toBe(`${CHAT}\n`);
    expect(err).toContain(notice);
    // It has the repository of its parent.
    expect((await run(['subagent', CHAT, 'Look', '--repo', 'x'], { subagent: {} })).code).toBe(2);
  });

  describe('--attachments', () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    const files = { 'shot.png': bytes, 'plan.md': 'Fix it\n' };
    /** The server's upload: each new key is a new file. */
    const uploads = () => {
      const ids = new Map<unknown, string>();
      return ({ idempotency_key: key, name }: Record<string, unknown>) => {
        if (!ids.has(key)) ids.set(key, `261230-aaaaa${ids.size + 2}`);
        return ok({ file: { id: ids.get(key), name } });
      };
    };
    const added = (name: string, content: Buffer | string) => [
      'file_add',
      { name, content: Buffer.from(content).toString('base64') },
    ];

    it('uploads a path that is here and passes an id on, for every command that takes files', async () => {
      const at = ['--attachments', './shot.png,261230-k3f9qb', '--attachments', 'plan.md'];
      const commands: [string[], string][] = [
        [['start', 'Do it'], 'create'],
        [['subagent', CHAT, 'Do it'], 'subagent'],
        [['fork', CHAT, 'Why?'], 'fork'],
        [['send', CHAT, 'Look'], 'send'],
        [['skills', 'invoke', CHAT, 'x:y:z'], 'skill_invoke'],
      ];
      for (const [args, op] of commands) {
        const answers = { file_add: uploads(), [op]: started };
        const result = await run([...args, ...at], answers, { files });
        const [first, second, last] = sent(result);
        expect([args, result.code, first, second]).toEqual([
          args,
          0,
          added('shot.png', bytes),
          added('plan.md', 'Fix it\n'),
        ]);
        expect(last).toMatchObject([
          op,
          { files: ['261230-aaaaa2', '261230-k3f9qb', '261230-aaaaa3'] },
        ]);
      }
    });

    it('goes on with the same uploads under the same key, and names that key when nobody can say', async () => {
      const file_add = uploads();
      const args = ['send', CHAT, 'Look', '--attachments', 'shot.png,plan.md'];
      const again = [...args, '--idempotency-key', 'k-1'];
      const [one, two] = [
        await run(again, { file_add, send: {} }, { files }),
        await run(again, { file_add, send: {} }, { files }),
      ];
      expect(two.asked).toEqual(one.asked); // or the message would be another one under that key
      expect(new Set(keys(one)).size).toBe(3);
      expect(keys(one).at(-1)).toBe('k-1');
      vi.useFakeTimers();
      const lost = run(again, { file_add: [none], send: {} }, { files });
      await vi.runAllTimersAsync();
      const { code, err, asked } = await lost;
      expect([code, new Set(asked.map(([op]) => op))]).toEqual([1, new Set(['file_add'])]);
      expect(err).toContain('--idempotency-key k-1 asks again');
    });

    it('sends nothing when one of them is no file here, is empty, or may not leave', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'onebrain-files-'));
      const wrong: [string, RegExp, object?][] = [
        ['plan.md,./gone.md', /no file \.\/gone\.md here/],
        [`plan.md,${dir}`, /no file .* here/],
        ['plan.md,empty.txt', /empty\.txt is empty/],
        ['plan.md', /--never/, { never: true }],
      ];
      for (const [value, why, more] of wrong) {
        const args = ['send', CHAT, 'Look', '--attachments', value];
        const answers = { file_add: uploads(), send: {} };
        const here = { files: { ...files, 'empty.txt': '' }, ...more };
        const { code, asked, err } = await run(args, answers, here);
        expect([value, code, asked]).toEqual([value, 1, []]);
        expect(err).toMatch(why);
      }
    });

    it('takes no file out of a folder marked --never, by its path or by a link, from anywhere', async () => {
      const before = ({ cwd, home }: Io) => {
        const secret = join(cwd, 'secret');
        mkdirSync(secret);
        writeFileSync(join(secret, 'notes.md'), 'Not for anybody');
        symlinkSync(join(secret, 'notes.md'), join(cwd, 'link.md'));
        setMark(home, secret, 'never');
      };
      for (const path of ['secret/notes.md', 'link.md']) {
        for (const args of [
          ['send', CHAT, 'Look', '--attachments', `plan.md,${path}`],
          ['files', 'add', path],
        ]) {
          const answers = { file_add: uploads(), send: {} };
          const { code, asked, err } = await run(args, answers, { files, before });
          expect([args, code, asked]).toEqual([args, 1, []]);
          expect(err).toContain('--never');
        }
      }
    });

    it('says why the server did not take a file, and does not send the message without it', async () => {
      const file_add = [refused(400, 'invalid_request', 'plan.md is 900 KB')];
      const args = ['send', CHAT, 'Look', '--attachments', 'plan.md'];
      const { code, asked, err } = await run(args, { file_add, send: {} }, { files });
      expect([code, asked.map(([op]) => op)]).toEqual([1, ['file_add']]);
      expect(err).toContain('plan.md is 900 KB');
    });
  });

  it('uploads a file alone with files add, under another name too, and prints its id', async () => {
    const answers = { file_add: { file: { id: '261230-aaaaa2', name: 'a.txt', size: 6 } } };
    const options = { files: { 'notes.txt': 'Six by' } };
    const plain = await run(['files', 'add', 'notes.txt'], answers, options);
    expect([plain.code, plain.out]).toEqual([0, '261230-aaaaa2\n']);
    const content = Buffer.from('Six by').toString('base64');
    expect(sent(plain)).toEqual([['file_add', { name: 'notes.txt', content }]]);
    const named = await run(['files', 'add', 'notes.txt', '--name', 'a.txt'], answers, options);
    expect(sent(named)).toEqual([['file_add', { name: 'a.txt', content }]]);
    const gone = await run(['files', 'add', 'gone'], answers, options);
    expect([gone.code, gone.asked]).toEqual([1, []]);
  });

  it('sends nothing from a folder that is marked --never, and may look there', async () => {
    const never = { never: true };
    const no = await run(['send', CHAT, 'Go on'], { send: {} }, never);
    expect([no.code, no.asked]).toEqual([1, []]);
    expect(no.err).toContain('Nothing was sent');
    expect(no.err).toContain('--never');
    expect((await run(['limits'], { limits: { auto: true } }, never)).code).toBe(0);
    expect((await run(['screen', CHAT], { screen: { text: 'x' } }, never)).code).toBe(0);
  });

  it('says what of a chat was changed and what was refused, and then exits 1', async () => {
    const args = ['configure', CHAT, '--title', 'Two', '--model', 'opus', '--mode', 'auto'];
    const answer = { took: ['title', 'mode'], refused: { model: 'no such model' } };
    const some = await run(args, { configure: answer });
    expect(sent(some)[0]?.[1]).toEqual({ id: CHAT, title: 'Two', model: 'opus', mode: 'auto' });
    expect([some.code, some.out]).toEqual([1, 'Changed: title, mode\n']);
    expect(some.err).toContain('model: no such model');
    expect((await run(args, { configure: { took: ['title'], refused: {} } })).code).toBe(0);
    const limits = ['configure', CHAT, '--max-depth', '0', '--max-tokens', 'none'];
    const free = await run(limits, { configure: { took: ['limits'], refused: {} } });
    expect(sent(free)[0]?.[1]).toEqual({ id: CHAT, limits: { max_depth: 0, max_tokens: null } });
  });
});

describe('what manages servers and accounts', () => {
  it('sends each action what its words and flags say', async () => {
    const login = 'accounts login'.split(' ');
    const actions: [string[], string, object][] = [
      [
        ['servers', 'add', 'box-d', '--ssh', 'box-d', '--max-agents', '4'],
        'server_manage',
        { action: 'add', name: 'box-d', ssh: 'box-d', max_agents: 4 },
      ],
      [
        ['servers', 'set', 'box-c', '--draining', 'on', '--enabled', 'off', '--max-agents', 'none'],
        'server_manage',
        { action: 'set', name: 'box-c', draining: true, enabled: false, max_agents: null },
      ],
      [['servers', 'remove', 'box-d'], 'server_manage', { action: 'remove', name: 'box-d' }],
      [
        [...login, 'claude', 'a@ken.test', '--server', 'box-c', '--again'],
        'account_manage',
        { action: 'login', harness: 'claude', account: 'a@ken.test', server: 'box-c', again: true },
      ],
      [
        [...login, '--id', 'l1', '--server', 'box-c'],
        'account_manage',
        { action: 'login_read', id: 'l1', server: 'box-c' },
      ],
      [
        [...login, '--id', 'l1', '--server', 'box-c', '--input', '-'],
        'account_manage',
        { action: 'login_input', id: 'l1', server: 'box-c', text: 'the code' },
      ],
      [
        [...login, '--id', 'l1', '--server', 'box-c', '--cancel'],
        'account_manage',
        { action: 'login_cancel', id: 'l1', server: 'box-c' },
      ],
      [
        ['accounts', 'check', 'codex', 'main', '--server', 'dev'],
        'account_manage',
        { action: 'check', harness: 'codex', account: 'main', server: 'dev' },
      ],
      [
        ['accounts', 'remove', 'codex', 'main'],
        'account_manage',
        { action: 'remove', harness: 'codex', account: 'main' },
      ],
      [['limits'], 'limits', { action: 'get' }],
      [['limits', '--auto', 'off'], 'limits', { action: 'set', auto: false }],
      [['webhooks'], 'webhooks', { action: 'list' }],
      [
        ['webhooks', 'set', '--url', 'https://x.test', '--events', 'turn.completed,pr.updated'],
        'webhooks',
        { action: 'set', url: 'https://x.test', events: ['turn.completed', 'pr.updated'] },
      ],
      [
        ['webhooks', 'set', 'w1', '--root', CHAT, '--repo', 'none', '--on', 'off'],
        'webhooks',
        { action: 'set', id: 'w1', root: CHAT, repo: null, on: false },
      ],
      [['webhooks', 'test', 'w1'], 'webhooks', { action: 'test', id: 'w1' }],
    ];
    for (const [args, op, body] of actions) {
      const result = await run(args, { [op]: {} }, { stdin: 'the code\n' });
      expect([args, result.code, sent(result)]).toEqual([args, 0, [[op, body]]]);
    }
    for (const args of [
      ['servers', 'set', 'box-c', '--draining', 'yes'],
      ['servers', 'set', 'box-c', '--max-agents', 'few'],
      ['limits', '--auto', 'maybe'],
    ]) {
      expect([args, (await run(args, { server_manage: {}, limits: {} })).code]).toEqual([args, 2]);
    }
  });

  it('types into a sign-in from a file or stdin, and takes no text from the command line', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'onebrain-input-')), 'code.txt');
    writeFileSync(file, 'from the file\n');
    const input = ['accounts', 'login', '--id', 'l1', '--input'];
    const typed = await run([...input, file], { account_manage: {} });
    const body = { action: 'login_input', id: 'l1', text: 'from the file' };
    expect([typed.code, sent(typed)]).toEqual([0, [['account_manage', body]]]);
    // Every program on the machine can read a command line: what stands there is a path, and no text.
    const shown = await run([...input, 'the-pasted-code'], { account_manage: {} });
    expect([shown.code, sent(shown)]).toEqual([2, []]);
    expect(shown.out + shown.err).not.toContain('the-pasted-code');
    expect(shown.err).toContain('--input takes a file or - for stdin');
    const empty = await run([...input, '-'], { account_manage: {} }, { stdin: ' \n' });
    expect([empty.code, sent(empty)]).toEqual([2, []]);
  });

  it('shows a sign-in with its link and how to go on, and a secret once', async () => {
    const login = { id: 'l1', server: 'box-c', state: 'needs_input', url: 'https://claude.ai/x' };
    const args = ['accounts', 'login', 'claude', 'a', '--server', 'box-c'];
    const { out, err } = await run(args, { account_manage: { ...login, screen: 'Paste it' } });
    expect(out).toContain('https://claude.ai/x');
    expect(err).toContain('onebrain agents accounts login --id l1 --server box-c');

    const hook = await run(['webhooks', 'set', '--url', 'https://x.test'], {
      webhooks: { webhooks: [{ id: 'w1', url: 'https://x.test' }], secret: 'shown-once' },
    });
    expect(hook.out).toContain('w1');
    expect(hook.out).toContain('shown-once');
    const tested = await run(['webhooks', 'test', 'w1'], {
      webhooks: {
        webhooks: [{ id: 'w1', url: 'https://x.test', on: false, repo: 'my-app' }],
        delivery: { id: 'd1', status: 500, error: 'It answered 500' },
      },
    });
    expect(tested.out).toMatch(/w1 +off +my-app/);
    expect(tested.out).toContain('It answered 500');
  });
});
