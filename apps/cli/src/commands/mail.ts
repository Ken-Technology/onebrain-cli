import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command, Io } from '../client.ts';
import { typedWords } from '../hook.ts';
import { aboveIn, type HookAnswer, startWords, TOLD } from '../messages/hooks.ts';
import { dropShown, mailDir } from '../messages/mail.ts';
import { moved } from '../messages/moved.ts';
import { putBefore, showMail } from '../messages/show.ts';
import { subAgents, taskLine } from '../messages/sub-agents.ts';
import { TASK, wake } from '../messages/wake.ts';

/** Notes what the session does: the first line of its first prompt. */
export async function noteTask(dir: string, prompt: unknown): Promise<void> {
  // Only a person's words: Claude Code also sends a prompt when a command ended.
  const text = typeof prompt === 'string' ? typedWords(prompt) : '';
  if (text === '' || existsSync(join(dir, TASK))) return;
  const line = await taskLine(text);
  // Nothing a person would read, as a paste of tags alone: the next prompt sets it.
  if (line !== '') writeFileSync(join(dir, TASK), `${line}\n`, { mode: 0o600 });
}

/**
 * The start words of a session that did not have them, with its first prompt (startWords in
 * hooks.ts), and the note that it has them now. Only `onebrain mcp` makes the folder this hook runs
 * in, so a session without one is told nothing (DEV-35730). Null: it was told before.
 */
function startOf(dir: string, env: Record<string, string | undefined>): string | null {
  if (existsSync(join(dir, TOLD))) return null;
  const above = aboveIn(env);
  writeFileSync(join(dir, TOLD), `${above ?? ''}\n`, { mode: 0o600 });
  return startWords(above);
}

/** An answer with these words in front of what it shows. */
function after(words: string, event: string, answer: HookAnswer): HookAnswer {
  if (!answer.stdout) return { ...answer, ...putBefore(event, words) };
  const shown = JSON.parse(answer.stdout).hookSpecificOutput.additionalContext;
  return { ...answer, ...putBefore(event, `${words}\n${shown}`) };
}

/**
 * Prints what connect writes into Claude Code's settings for messages, and writes nothing there
 * itself: for a machine where a sync of its own keeps the settings of many config folders, and
 * where connect would move the capture of sessions too. Imported here alone: a hook pays for
 * every file.
 *
 * `--context` adds the hooks of the brief and the recall. A sync has to ask for them: one that does
 * not know them would have no mark by which to take them out again.
 */
async function printSettings(args: string[], io: Io): Promise<number> {
  const [client, flag, ...more] = args;
  const withContext = flag === '--context';
  if (client !== 'claude-code' || (flag !== undefined && !withContext) || more.length > 0) {
    io.stderr('Usage: onebrain mail --settings claude-code [--context]\n');
    return 2;
  }
  const { messageSettings } = await import('../agents/claude-code.ts');
  const { installCli } = await import('../connect/install.ts');
  // The copy that the hooks of connect run too: one from npx's cache would be gone tomorrow.
  const { node, cli } = installCli(io.home);
  const context = withContext
    ? (await import('./init.ts')).contextHooks('claude-code', process.platform, node, cli)
    : undefined;
  io.stdout(`${JSON.stringify(messageSettings(node, cli, context), null, 2)}\n`);
  return 0;
}

export default {
  name: 'mail',
  hidden: true,
  describe:
    'Show an agent its messages: what the message hooks run (messages/hooks.ts)\n\nUsage: onebrain mail --hook <client> <event>\n       onebrain mail --settings claude-code [--context]',
  /** A hook never stands in the agent's way: whatever fails, it exits 0 and prints nothing. */
  run: async (args, io) => {
    // No hook: a sync that writes a machine's settings itself asks, and has to hear when it fails.
    if (args[0] === '--settings') return printSettings(args.slice(1), io);
    try {
      const [flag, client = '', event = '', shell] = args;
      if (flag === '--hook' && client !== 'claude-code') {
        return await (await import('../messages/client-hooks.ts')).runClientHook(client, event, io);
      }
      const session = io.env.CLAUDE_CODE_SESSION_ID ?? '';
      const dir = mailDir(io.home, 'claude-code', session);
      if (flag !== '--hook' || client !== 'claude-code' || dir === null) return 0;
      let answer: HookAnswer;
      if (event === 'StopWake') {
        answer = await wake({ event, dir, input: {}, shell }); // the shell read the input
      } else {
        const call = { event, dir, input: JSON.parse((await io.readStdin()) ?? '') };
        // Another client's session, which has this one's variables (hooks.ts).
        if (call.input.session_id !== session) return 0;
        if (event === 'Stop') {
          answer = await wake(call);
        } else if (event === 'SessionStart') {
          answer = moved(call, io.home, io.env.CLAUDE_PID);
        } else {
          if (event === 'UserPromptSubmit') await noteTask(dir, call.input.prompt);
          // Before what waits is shown: an introduction among it then leaves these words out.
          const words = event === 'UserPromptSubmit' ? startOf(dir, io.env) : null;
          answer = (await subAgents(call)) ?? showMail(call);
          if (words !== null) answer = after(words, event, answer);
        }
      }
      if (answer.stdout) io.stdout(answer.stdout);
      if (answer.stderr) io.stderr(answer.stderr);
      dropShown(answer.taken);
      return answer.code ?? 0;
    } catch {
      return 0;
    }
  },
} satisfies Command;
