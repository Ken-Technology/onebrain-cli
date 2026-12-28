import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Command, Io } from '../client.ts';
import type { HookAnswer } from '../messages/hooks.ts';
import { dropShown, mailDir } from '../messages/mail.ts';
import { moved } from '../messages/moved.ts';
import { showMail } from '../messages/show.ts';
import { subAgents, taskLine } from '../messages/sub-agents.ts';
import { TASK, wake } from '../messages/wake.ts';

/** Notes what the session does: the first line of its first prompt. */
export async function noteTask(dir: string, prompt: unknown): Promise<void> {
  const text = typeof prompt === 'string' ? prompt.trimStart() : '';
  // Not a person's words: Claude Code tells the agent of a command that ended.
  if (text === '' || text.startsWith('<task-notification>') || existsSync(join(dir, TASK))) return;
  writeFileSync(join(dir, TASK), `${await taskLine(text)}\n`, { mode: 0o600 });
}

/**
 * Prints what connect writes into Claude Code's settings for messages, and writes nothing there
 * itself: for a machine where a sync of its own keeps the settings of many config folders, and
 * where connect would move the capture of sessions too. Imported here alone: a hook pays for
 * every file.
 */
async function printSettings(args: string[], io: Io): Promise<number> {
  if (args.length !== 1 || args[0] !== 'claude-code') {
    io.stderr('Usage: onebrain mail --settings claude-code\n');
    return 2;
  }
  const { messageSettings } = await import('../agents/claude-code.ts');
  const { installCli } = await import('../connect/install.ts');
  // The copy that the hooks of connect run too: one from npx's cache would be gone tomorrow.
  const { node, cli } = installCli(io.home);
  io.stdout(`${JSON.stringify(messageSettings(node, cli), null, 2)}\n`);
  return 0;
}

export default {
  name: 'mail',
  hidden: true,
  describe:
    'Show an agent its messages: what the message hooks run (messages/hooks.ts)\n\nUsage: onebrain mail --hook <client> <event>\n       onebrain mail --settings claude-code',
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
          answer = (await subAgents(call)) ?? showMail(call);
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
