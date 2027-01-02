// AMEM-161: the one list of what can be done with the coding agents. The MCP tools, the REST routes
// and `onebrain agents` are made from it, so what holds for all of them is checked here.
import { AGENT_SCOPES } from '@onebrain/db';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AGENT_OPERATIONS, agentOperation, changesSomething } from '../../src/index.ts';

const sorted = (words: readonly string[]) => [...words].sort();
const names = (scope: string) =>
  sorted(AGENT_OPERATIONS.filter((one) => one.scope === scope).map(({ op }) => op));

describe('the operations of the coding agents', () => {
  it('are those of the spec, each under its scope', () => {
    expect(names('agents:read')).toEqual(
      sorted(
        `options pick servers accounts branches worktrees list needs get read events tool_output logs
         diff tree wait usage share screen skills skill commands page_answers`.split(/\s+/),
      ),
    );
    expect(names('agents:control')).toEqual(
      sorted(
        `file_add create subagent send waiting skill_invoke command_run answer keys interrupt close stop resume configure
         fork handoff seen settle page_answer_stage page_answer_send`.split(/\s+/),
      ),
    );
    expect(names('agents:admin')).toEqual(
      sorted('server_manage account_manage limits webhooks'.split(' ')),
    );
    expect(AGENT_OPERATIONS.every(({ scope }) => AGENT_SCOPES.includes(scope))).toBe(true);
  });

  it('have a tool, an operation and commands that no other one has', () => {
    const all = {
      tool: AGENT_OPERATIONS.map(({ tool }) => tool),
      op: AGENT_OPERATIONS.map(({ op }) => op),
      command: AGENT_OPERATIONS.flatMap(({ commands }) => commands),
    };
    for (const [what, words] of Object.entries(all)) {
      expect(
        words.filter((word, at) => words.indexOf(word) !== at),
        what,
      ).toEqual([]);
    }
    expect(all.tool.filter((tool) => !/^agent_[a-z_]+$/.test(tool))).toEqual([]);
    expect(all.op.filter((op) => !/^[a-z_]+$/.test(op))).toEqual([]);
    expect(AGENT_OPERATIONS.filter(({ commands }) => commands.length === 0)).toEqual([]);
  });

  it('take an idempotency_key exactly when they change something', () => {
    for (const { op, change, input } of AGENT_OPERATIONS) {
      expect([op, 'idempotency_key' in input.shape]).toEqual([op, change]);
    }
    expect(
      AGENT_OPERATIONS.filter(({ scope, change }) => change === (scope === 'agents:read')),
    ).toEqual([]);
  });

  it('say in one line what they do, and of every field and answer what it is', () => {
    for (const { op, help, input, answer } of AGENT_OPERATIONS) {
      expect(help, op).toMatch(/^[A-Z][^\n]{10,300}\.$/);
      const { properties = {} } = z.toJSONSchema(input) as {
        properties?: Record<string, { description?: string }>;
      };
      const said = [
        ...Object.entries(properties).map(([name, { description }]) => [name, description]),
        ...Object.entries(answer),
      ];
      expect(
        said.filter(([, words]) => !words),
        op,
      ).toEqual([]);
      expect(JSON.stringify([help, said]), op).not.toMatch(/[–—]/);
    }
  });

  it('refuse a field they do not know, so a slip of the pen starts nothing on the wrong server', () => {
    const create = agentOperation('create');
    expect(create?.input.safeParse({ prompt: 'x', box: 'box-c' }).success).toBe(true);
    expect(create?.input.safeParse({ prompt: 'x', allowed_box: ['box-c'] }).success).toBe(false);
    for (const { op, input } of AGENT_OPERATIONS) {
      expect([op, input.safeParse({ nobody_has_this: 1 }).success]).toEqual([op, false]);
    }
  });

  it('take every field of a start that the spec and the issue name', () => {
    const start = {
      prompt: 'Fix the import',
      title: 'Import',
      repo: 'acme-app',
      base: 'main',
      harness: 'claude',
      provider: 'anthropic',
      model: 'opus',
      effort: 'high',
      mode: 'auto',
      account: 'auto',
      box: 'auto',
      allowed_boxes: ['box-a', 'box-c'],
      excluded_boxes: ['dev'],
      on_capacity: 'queue',
      worktree: 'new',
      worktree_name: 'import',
      cwd: '/srv/x',
      share: 'new',
      linear: 'AMEM-161',
      skills: [{ id: 'acme-plugins:acme-tools:autonomous-mode', mode: 'invoke', args: 'pr' }],
      files: ['261230-k3f9qa'],
      limits: { max_depth: 2, max_children: 3, max_tokens: 1_000_000 },
      idempotency_key: 'one',
    };
    expect(agentOperation('create')?.input.parse(start)).toEqual(start);
    const { limits: _, share, repo, base, ...child } = start; // the parent has these
    const sub = { ...child, parent: '261230-k3f9qa', keep: true, timeout: 600 };
    expect(agentOperation('subagent')?.input.parse(sub)).toEqual(sub);
  });

  it('read a thread in the form the spec pins, so what one answer names the next call takes', () => {
    const has = (op: string) => {
      const { input, answer = {} } = agentOperation(op) ?? {};
      return [Object.keys(input?.shape ?? {}), Object.keys(answer)].map(sorted);
    };
    expect(has('read')).toEqual([
      sorted(['id', 'messages', 'before']), // what it says of the sub-agents it always says
      sorted(['chat', 'messages', 'requests', 'children', 'cursor', 'before', 'missing']),
    ]);
    // A cursor is a text and covers a tree; `since` is the number of one event of one chat.
    const reads = (input: object) =>
      agentOperation('events')?.input.safeParse({ id: 'x', ...input }).success;
    expect([{ cursor: 'c1' }, { since: 0 }, { cursor: 7 }, { since: 'c1' }].map(reads)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(has('events')).toEqual([
      sorted('id cursor since limit wait types descendants cursors'.split(' ')),
      sorted(['events', 'cursor', 'cursors', 'more', 'state', 'missing']),
    ]);
    expect(has('tree')[1]).toEqual(['missing', 'root']);
    expect(has('wait')).toEqual([sorted(['id', 'for', 'timeout']), sorted(['done', 'chats'])]);
    const waits = (what: string) =>
      agentOperation('wait')?.input.safeParse({ id: 'x', for: what }).success;
    expect(['turn', 'any_child', 'all_children', 'chat'].map(waits)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('limit a tree from its root: at the start, and later, when a limit can also go', () => {
    const takes = (op: string, limits: object) => {
      const base = { create: { prompt: 'x' }, configure: { id: 'x' } }[op] ?? {
        parent: 'x',
        prompt: 'x',
      };
      return agentOperation(op)?.input.safeParse({ ...base, limits }).success;
    };
    const some = { max_depth: 0, max_children: 3, max_tokens: 1_000_000 };
    const none = { max_depth: null, max_children: null, max_tokens: null };
    expect([takes('create', some), takes('configure', some)]).toEqual([true, true]);
    expect([takes('create', none), takes('configure', none)]).toEqual([false, true]);
    expect(takes('configure', { max_children: 0 })).toBe(false);
    expect(takes('configure', { max_width: 1 })).toBe(false);
    expect(takes('subagent', some)).toBe(false); // they stand on the root
  });

  it('hold a webhook to one tree or one repository, let it go again, and turn it off', () => {
    const webhooks = agentOperation('webhooks');
    const takes = (input: object) =>
      webhooks?.input.safeParse({ action: 'set', id: 'wh-1', ...input }).success;
    expect([{ root: '261230-k3f9qa' }, { repo: 'app' }, { on: false }].map(takes)).toEqual([
      true,
      true,
      true,
    ]);
    expect(takes({ root: null, repo: null })).toBe(true);
    expect(takes({ on: null })).toBe(false);
    expect(Object.keys(webhooks?.answer ?? {})).toEqual(['webhooks', 'secret', 'delivery']);
  });

  it('give skills as their routes take them: a start of a skill alone, and one into the turn', () => {
    const takes = (op: string, input: object) => agentOperation(op)?.input.safeParse(input).success;
    const skills = [{ id: 'acme-plugins:acme-tools:autonomous-mode', mode: 'invoke', args: 'pr' }];
    expect(takes('create', { skills })).toBe(true);
    expect(takes('subagent', { parent: 'x', skills })).toBe(true);
    const into = { id: 'x', skill: 'acme-plugins:acme-tools:grilling', delivery: 'steer' };
    expect(takes('skill_invoke', into)).toBe(true);
    expect(takes('skill_invoke', { ...into, files: ['f1', 'f2'] })).toBe(true);
    expect(Object.keys(agentOperation('skill_invoke')?.answer ?? {})).toEqual(['done', 'skill']);
  });

  it('let a message go in at the next step, and one that waits be sent now or taken out (AMEM-174)', () => {
    const takes = (op: string, input: object) =>
      agentOperation(op)?.input.safeParse({ id: 'x', ...input }).success;
    expect(takes('send', { text: 'x', delivery: 'step' })).toBe(true);
    expect(takes('skill_invoke', { skill: 'x', delivery: 'step' })).toBe(true);
    expect(takes('command_run', { name: 'x', delivery: 'step' })).toBe(false); // it goes between two turns
    expect(takes('waiting', { message: 'm1', do: 'now' })).toBe(true);
    expect(takes('waiting', { message: 'm1', do: 'remove' })).toBe(true);
    expect(takes('waiting', { message: 'm1', do: 'later' })).toBe(false);
    expect(takes('waiting', { message: 'm1' })).toBe(false);
  });

  it('list what can be run in a chat, whole or in short pages, and run one with its args', () => {
    const takes = (op: string, input: object) =>
      agentOperation(op)?.input.safeParse({ id: 'x', ...input }).success;
    const page = { q: 'context', kind: 'skills', brief: true, limit: 40, cursor: 'c' };
    expect([{}, page, { kind: 'command' }].map((one) => takes('commands', one))).toEqual([
      true,
      true,
      false,
    ]);
    expect(Object.keys(agentOperation('commands')?.answer ?? {})).toEqual(
      'harness version commands skills recent next errors'.split(' '),
    );
    const run = { name: 'model', args: 'opus', delivery: 'steer' };
    expect([run, { name: 'compact' }, {}].map((one) => takes('command_run', one))).toEqual([
      true,
      true,
      false,
    ]);
    expect(Object.keys(agentOperation('command_run')?.answer ?? {})).toEqual(
      'done command how result waits'.split(' '),
    );
    // One may clear the chat, and the same one again does it again.
    expect(agentOperation('command_run')).toMatchObject({ destructive: true, idempotent: false });
  });

  it('say of a skill that it is the one of the menu, wherever it is picked', () => {
    expect(agentOperation('skill_invoke')?.help).toContain('/ menu');
    expect(agentOperation('commands')?.answer.skills).toContain('agent_skill_invoke');
  });

  it('leave a sub-agent the repository and the branch of its parent', () => {
    const takes = (input: object) =>
      agentOperation('subagent')?.input.safeParse({ parent: 'x', prompt: 'x', ...input }).success;
    expect([{}, { box: 'auto' }, { repo: 'app' }, { base: 'main' }].map(takes)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('interrupt a chat alone or its whole tree, and name what a stop could not reach', () => {
    const interrupts = (input: object) =>
      agentOperation('interrupt')?.input.safeParse({ id: 'x', ...input }).success;
    expect([{}, { tree: true }, { tree: 'x' }].map(interrupts)).toEqual([true, true, false]);
    const stop = agentOperation('stop');
    expect(sorted(Object.keys(stop?.input.shape ?? {}))).toEqual(
      sorted(['id', 'only', 'idempotency_key']),
    );
    expect(Object.keys(stop?.answer ?? {})).toEqual(['done', 'chats', 'pending']);
  });

  it('read a file of a share page in pages, and say what a chat would not change', () => {
    const share = agentOperation('share');
    const page = { id: 'x', file: 'index.html', offset: 20_000, limit: 20_000 };
    expect(share?.input.safeParse(page).success).toBe(true);
    expect(sorted(Object.keys(share?.answer ?? {}))).toEqual(
      sorted('url files file text offset next size'.split(' ')),
    );
    expect(Object.keys(agentOperation('configure')?.answer ?? {})).toEqual(['took', 'refused']);
  });

  it('tell an action that only reads from one that changes something', () => {
    const changes = (op: string, input: object) => {
      const operation = agentOperation(op);
      return operation && changesSomething(operation, { ...input });
    };
    expect(changes('list', {})).toBe(false);
    expect(changes('stop', { id: 'x' })).toBe(true);
    expect(changes('limits', { action: 'get' })).toBe(false);
    expect(changes('limits', { action: 'set', auto: true })).toBe(true);
    expect(changes('webhooks', { action: 'list' })).toBe(false);
    expect(changes('account_manage', { action: 'login_read' })).toBe(false);
    expect(changes('account_manage', { action: 'login' })).toBe(true);
    expect(agentOperation('nothing')).toBeUndefined();
    expect(agentOperation('constructor')).toBeUndefined();
  });
});
