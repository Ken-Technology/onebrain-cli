// The steps of the acceptance table about what keeps talks short, and what messages cost a session.
// What these tests leave to a run by hand is in the table at the top of
// 98-agent-messages-address.test.ts.
import { NOTE_MEANS } from '@onebrain/domain';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { endAll, type Machine, machine, made, startTeam } from './agent-messages-world.ts';
import { type Stack, startStack } from './helpers.ts';

let stack: Stack;
let on: Machine; // Alice's
let off: Machine; // Carol's: messages are off in her workspace here

beforeAll(async () => {
  stack = await startStack();
  const { carol } = await startTeam(stack);
  await made(carol.patch('/v1/workspaces/harbor', { agentMessages: false }), 200);
  [on, off] = await Promise.all([machine(stack, 'alice@test'), machine(stack, 'carol@test')]);
}, 120_000);
afterAll(() => endAll(stack), 90_000);

// Not beside step 13: its two agents would be in the introduction as who else is at work.
it('12. with messages on and nobody writing, a session gets its introduction and one tool more, once, and nothing with any of 20 prompts', async () => {
  const [window, without] = await Promise.all([
    on.claude(on.repository('acme-app', 'main')),
    off.claude(off.repository('acme-app', 'main')),
  ]);
  // Off: not a hook, not a word, and no tool.
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];
  for (const event of events) {
    expect([event, off.hooksOf('claude-code', event, 'mcp__onebrain__message')]).toEqual([
      event,
      [],
    ]);
  }
  expect(without.told).toBe('');
  const names = ({ tools }: typeof window) => tools.map(({ name }) => name);
  expect(names(window).filter((name) => !names(without).includes(name))).toEqual(['message']);
  expect(names(without).filter((name) => !names(window).includes(name))).toEqual([]);

  // On: the words at its start, and after a tool call its address alone: not those words again.
  expect(window.told).toMatch(/^Your user lets other agents write to you through One Brain/);
  expect(window.told).not.toContain('\n');
  expect(await window.seen(/you are \S+\./)).toMatch(/^One Brain: you are \w{4}\.$/);
  const more: string[] = [];
  for (let i = 1; i <= 20; i += 1) {
    more.push(await window.prompt(`Prompt ${i}`));
    more.push(await window.tool('Bash', { command: 'ls' }), await window.tool('Read'));
    more.push((await window.idle()).answer);
  }
  expect(more.filter((text) => text !== '')).toEqual([]);
}, 60_000);

it.concurrent('13. two agents with a note each from the other have nothing to reply to: no id, no turn, and no word of thanks asked for', async () => {
  const [one, two] = await Promise.all([
    on.claude(on.repository('acme-app', 'main')),
    on.claude(on.repository('acme-site', 'main')),
  ]);
  const [first, second] = await Promise.all([one.addressIn(), two.addressIn()]);
  // What an agent reads of a note before it gets one, and of the tool it would reply with.
  expect(one.told).toContain('Its own tag says who wrote it and what that means: go by the tag.');
  expect(NOTE_MEANS).toContain('Send no answer, take no new work');
  expect(one.tools.find(({ name }) => name === 'message')?.description).toContain(
    'Never to thank, confirm or report progress.',
  );
  await one.message({ to: second, text: 'The staging key was changed' });
  await two.message({ to: first, text: 'The logo has a new name' });
  const note = (from: string, text: string) =>
    `<onebrain-message from="${from} (another agent of yours)"${NOTE_MEANS}>${text}</onebrain-message>`;
  expect(await one.seen('logo')).toBe(note(second, 'The logo has a new name'));
  expect(await two.seen('staging')).toBe(note(first, 'The staging key was changed'));
  // Both are done with their turns, and none of them waits for anything of the other.
  const turns = [await one.idle(), await two.idle()];
  expect(turns.map(({ answer }) => answer)).toEqual(['', '']);
  const { data } = await made(on.api.get(`agent-messages?with=${first}`), 200);
  expect(data).toHaveLength(2);
  expect(turns.map(({ isOver }) => isOver())).toEqual([false, false]);
});
