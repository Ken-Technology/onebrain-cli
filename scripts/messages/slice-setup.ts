// The parts of slice.sh and sub-agents.sh that are easier in TypeScript. Each works in the throwaway
// folder it is given.
//
//   stack <folder>            an API on a database of its own, with messages on, and the settings
//                             of a Claude Code that is connected to it. Runs until stdin closes.
//                             For each address on stdin, <folder>/<address> then says how long
//                             it took from the last question to that agent to its answer. For
//                             `agents <address>` <folder>/agents-<address> lists that session
//                             and its sub-agents, as the server knows them.
//                             `asker <name>` registers an agent without a Claude Code, with its
//                             address in <folder>/asker-<name>. `ask <name> <address>` sends its
//                             question, and `heard <name>` lists in <folder>/heard-<name> all
//                             that came for it.
//   claude <folder> <args>    Claude Code with that folder's home and settings and nothing else of
//                             this machine. It runs on this machine's Claude Code sign-in.
//   seen <folder> <session>   what the session and each of its sub-agents was shown of messages, from
//                             their transcripts: a line each, `<title>: <what>`.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { putMessageHooks } from '../../apps/cli/src/agents/claude-code.ts';
import { messageHooks } from '../../apps/cli/src/messages/hooks.ts';
import { makeMail } from '../../apps/cli/src/messages/mail.ts';

const cli = fileURLToPath(new URL('../../apps/cli/src/index.ts', import.meta.url));
const [mode = '', folder = '', ...rest] = process.argv.slice(2);
const home = join(folder, 'home');
const settings = join(folder, 'claude');
const save = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value, null, 2), { mode: 0o600 });

async function stack(): Promise<void> {
  const helpers = new URL('../../apps/api/test/acceptance/helpers.ts', import.meta.url).href;
  const { startStack, rest: restOf } = await import(helpers);
  const running = await startStack();
  await running.bootstrap('Kenso', 'admin@test', 'kenso');
  const admin = restOf(running, await running.token('admin@test'));
  await admin.patch('/v1/workspaces/kenso', { agentMessages: true });
  const agent = await admin.post('agents', { name: 'laptop', owner: 'admin@test' });
  const { key } = (await admin.post(`agents/${agent.body.id}/keys`, {})).body;

  for (const dir of [home, settings, join(folder, 'work')]) mkdirSync(dir, { recursive: true });
  makeMail(home, 'claude-code'); // as `onebrain connect` does where messages are on
  const hooks = {};
  putMessageHooks(hooks, messageHooks(process.execPath, cli)); // and the hooks as it writes them
  save(join(settings, 'settings.json'), hooks);
  save(join(settings, '.claude.json'), {
    hasCompletedOnboarding: true,
    theme: 'dark',
    projects: { [join(folder, 'work')]: { hasTrustDialogAccepted: true } },
    mcpServers: {
      onebrain: {
        type: 'stdio',
        command: process.execPath,
        args: [cli, 'mcp'],
        env: { ONEBRAIN_URL: running.url, ONEBRAIN_API_KEY: key },
      },
    },
  });
  writeFileSync(join(folder, 'ready'), running.url);

  /** A session and its sub-agents, as the board will show them. */
  async function agents(session: string): Promise<void> {
    const rows = await running.adminSql`
      select id, workspace_id as workspace, address, repo, branch, state, task_enc as task
      from agent_sessions where address = ${session} or address like ${`${session}.%`}
      order by address`;
    const lines = rows.map(async ({ id, workspace, address, repo, branch, state, task }) => {
      const words = task && (await running.decrypt(workspace, 'agent_sessions.task_enc', id, task));
      return [address, state, repo, branch, words].map((one) => one || '-').join(' | ');
    });
    writeFileSync(join(folder, `agents-${session}`), `${(await Promise.all(lines)).join('\n')}\n`);
  }

  const laptop = restOf(running, key);
  const askers = new Map<string, string>();
  /** Another agent that writes to these sessions, one whose every step is known. */
  const others: Record<string, (name: string, to: string) => Promise<void>> = {
    asker: async (name) => {
      const card = { harness: 'claude-code', session: `asker-${name}`, state: 'working' };
      const { address } = (await laptop.put('agent-sessions', card)).body;
      askers.set(name, address);
      writeFileSync(join(folder, `asker-${name}`), address);
    },
    ask: async (name, to) => {
      const text = 'Which port does the shop use?';
      const body = { from: askers.get(name), to, text, needsReply: true };
      const { status } = await laptop.post('agent-messages', body);
      if (status !== 201) console.error(`The question to ${to} was refused: ${status}`);
    },
    heard: async (name) => {
      const { body } = await laptop.get(`agent-messages/waiting?session=${askers.get(name)}`);
      const lines = body.data.map(({ show }: { show: string }) => `${show}\n`);
      writeFileSync(join(folder, `heard-${name}`), lines.join(''));
    },
  };

  for await (const line of createInterface({ input: process.stdin })) {
    if (line.startsWith('agents ')) {
      await agents(line.slice('agents '.length));
      continue;
    }
    const [what = '', name = '', to = ''] = line.split(' ');
    if (others[what]) {
      await others[what](name, to);
      continue;
    }
    const address = line;
    // Some models answer in a plain message, which does as well.
    const [row] = await running.adminSql`
      select extract(epoch from a.created_at - q.created_at)::numeric(10, 1) as seconds, a.kind
      from agent_messages q
      join agent_sessions s on s.id = q.to_id
      join agent_messages a
        on a.from_id = q.to_id and a.to_id = q.from_id and a.created_at > q.created_at
      where s.address = ${address} and q.kind = 'question'
      order by q.created_at desc, a.created_at limit 1`;
    const how = row?.kind === 'answer' ? '' : ' in a plain message';
    writeFileSync(join(folder, address), row ? `answer after ${row.seconds} s${how}` : 'no answer');
  }
  await running.stop();
  process.exit(0);
}

function claude(): void {
  const from = join(
    process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
    '.credentials.json',
  );
  // Only the access token goes on: a refresh in the throwaway folder would end this login.
  const login =
    process.env.CLAUDE_CODE_OAUTH_TOKEN ??
    JSON.parse(readFileSync(from, 'utf8')).claudeAiOauth.accessToken;
  const { PATH, TERM, USER, TMPDIR, ONEBRAIN_PARENT } = process.env;
  const env = {
    PATH,
    TERM,
    USER,
    TMPDIR,
    LANG: 'C.UTF-8',
    HOME: home,
    CLAUDE_CONFIG_DIR: settings,
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_OAUTH_TOKEN: login,
    ...(ONEBRAIN_PARENT ? { ONEBRAIN_PARENT } : {}),
  };
  const child = spawn('claude', rest, { cwd: join(folder, 'work'), env, stdio: 'inherit' });
  process.on('SIGHUP', () => {}); // stays until Claude Code is gone: slice.sh waits for that
  child.on('exit', (code) => process.exit(code ?? 1));
}

/** The words of ours that hooks put in front of an agent. What tools gave back is not among them. */
function shownIn(transcript: string): string[] {
  const words: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      const ours = /<onebrain-message from="([^"]*)"[^>]*>([\s\S]*?)<\/onebrain-message>/g;
      const introduced = /One Brain: you are ([a-z0-9]+(?:\.\d+)?)\./.exec(value);
      if (introduced) words.push(`its introduction as ${introduced[1]}`);
      for (const [, from, text] of value.matchAll(ours)) words.push(`"${text}" from ${from}`);
    } else if (typeof value === 'object' && value !== null) Object.values(value).forEach(collect);
  };
  for (const line of readFileSync(transcript, 'utf8').trim().split('\n')) {
    const { type, attachment, message, isMeta } = JSON.parse(line);
    if (type === 'attachment' && /^hook_/.test(attachment?.type)) collect(attachment.content);
    if (type === 'user' && isMeta) collect(message?.content); // the reason a hook gave to go on
  }
  return words;
}

function seen(): void {
  const [session = ''] = rest;
  const projects = join(settings, 'projects');
  const project = readdirSync(projects).find((one) =>
    existsSync(join(projects, one, `${session}.jsonl`)),
  );
  const at = join(projects, project ?? '', session);
  const print = (who: string, transcript: string) =>
    console.log(`${who}: ${shownIn(transcript).join(', then ') || 'nothing'}`);
  print('The session', `${at}.jsonl`);
  const subs = existsSync(join(at, 'subagents')) ? readdirSync(join(at, 'subagents')) : [];
  for (const name of subs.filter((one) => one.endsWith('.meta.json'))) {
    const file = join(at, 'subagents', name);
    const { description } = JSON.parse(readFileSync(file, 'utf8'));
    print(description, file.replace(/\.meta\.json$/, '.jsonl'));
  }
}

await { stack, claude, seen }[mode]?.();
