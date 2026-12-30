import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { addressWords, type HookAnswer, type HookCall, startWords, TOLD } from './hooks.ts';
import {
  foldersBeside,
  isPlain,
  lives,
  type Mail,
  namesIn,
  peekMail,
  putMail,
  readCard,
  takeMail,
  writeCard,
  writeWhole,
} from './mail.ts';
import { folderWith } from './moved.ts';
import { fitting, INTRO, leftBy, shown, takeFitting } from './show.ts';
import {
  ANSWER_MS,
  askedBy,
  giveUp,
  isAlone,
  leftFor,
  NO_ANSWER,
  questionsOf,
  wordsIn,
} from './wake.ts';

/**
 * The sub-agents inside a session of Claude Code (DEV-33727). Each has an address of its own, such
 * as k7f2.1, and gets its own messages alone. The hooks know them by Claude Code's id and leave
 * files in the session's folder, which `onebrain mcp` tells the server of:
 *
 *   sub-<id>     it runs: what Claude Code gave the hook at its start, and the process id of that
 *                Claude Code
 *   end-<id>     it has ended, and the server does not know yet
 *   asked-<id>   its open questions, as `asked` has the session's (wake.ts)
 *   intro-<id>   it was given its introduction. It stays: one that is resumed has read it
 *   running-<process id>  what that Claude Code said still runs in the background when a turn ended.
 *                Hooks of an older `onebrain connect` name none
 *
 * and beside the folders `.call-<id of a tool call>`: who makes this call of the tool `message`.
 */
const at = (dir: string, what: 'sub' | 'end' | 'intro', id: string) => join(dir, `${what}-${id}`);
const RUNNING = /^running(?:-(\d*))?$/;

/** The most of a task line the server takes. */
const TASK_MOST = 200;
/** How long a sub-agent waits to be registered for its title, and how often that is looked for. */
const TITLE = { ms: 1_000, every: 100 };
/** How often a sub-agent that waits for an answer looks. */
const LOOK_MS = 250;
/** One that started this shortly before a turn ended can be missing from the list of that moment. */
const JUST_MS = 2_000;
/**
 * How often in a row a hook can hold an agent back. When it made no tool call in between, Claude
 * Code (2.1.358) ends it the next time, whatever the hook says.
 */
const MOST_HELD = Number(process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP) || 8;

export type PutSubAgent = (sub: {
  agent: string;
  task?: string;
  state: 'working' | 'ended';
}) => Promise<{ address: string }>;

/** A line that is only tags, as Claude Code puts one around what a person pasted. */
const ONLY_TAGS = /^(\s*<\/?[A-Za-z][\w-]*(\s[^<>]*)?>)+\s*$/;
/** Such tags in front of the words of a line. */
const TAGS_FIRST = /^(\s*<\/?[A-Za-z][\w-]*(\s[^<>]*)?>)+/;

/**
 * The first line of a text that a person would read: not an empty one, and not one that is only a
 * tag. A prompt that is all pasted starts with `<pasted_content id="f6ce">`, and that was the task
 * the other agents read of a real session. It looks at the first 50 lines: a prompt can be long.
 */
function readable(text: string): string {
  let from = 0;
  for (let n = 0; n < 50 && from < text.length; n += 1) {
    const end = text.indexOf('\n', from);
    const line = text.slice(from, end === -1 ? text.length : end).slice(0, 10_000);
    if (line.trim() !== '' && !ONLY_TAGS.test(line)) return line.replace(TAGS_FIRST, '').trim();
    if (end === -1) break;
    from = end + 1;
  }
  return '';
}

/**
 * One line on what an agent does: the first of a text that a person would read, with what the server
 * masks in a session masked, so no secret leaves the machine.
 */
export async function taskLine(text: string): Promise<string> {
  // Imported only here: it is most of what a hook loads.
  const { redact } = await import('@useonebrain/sdk/redaction');
  const line = readable(text).slice(0, 10 * TASK_MOST);
  const masked = redact(line, { toolOutput: true }).text.trim();
  return masked.slice(0, TASK_MOST).replace(/[\ud800-\udbff]$/, ''); // never half an emoji
}

const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

/** What Claude Code wrote of a sub-agent beside its transcript. Null: not there, or not whole yet. */
function metaOf(dir: string, id: string): Record<string, unknown> | null {
  try {
    const { transcript_path: transcript } = read(at(dir, 'sub', id));
    const folder = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
    const flows = join(folder, 'workflows'); // each has a folder for its agents
    const places = [folder, ...namesIn(flows).map((name) => join(flows, name))];
    const file = places.map((place) => join(place, `agent-${id}.meta.json`)).find(existsSync);
    return file ? read(file) : null;
  } catch {
    return null;
  }
}

/** The title a sub-agent was started with. Claude Code may write its file a moment after the start. */
async function titleOf(folder: Folder, id: string): Promise<string | undefined> {
  for (let waited = 0; ; waited += TITLE.every) {
    const dir = folder();
    const meta = dir && metaOf(dir, id);
    if (meta) {
      const { description } = meta;
      return (typeof description === 'string' && (await taskLine(description))) || undefined;
    }
    if (waited >= TITLE.ms) return undefined;
    await sleep(TITLE.every);
  }
}

/**
 * Who waits for a sub-agent to end, '' for the session, and whether it runs at all by the list of
 * what is in the background. That one names a workflow and not its agents, and no agent that another
 * one waits for: so this goes up from one to the next until it finds one in the background.
 */
function placeOf(dir: string, id: string, list: unknown[]): { runs: boolean; above: string[] } {
  const tasks = list as ({ id?: unknown; type?: unknown } | null)[];
  const above: string[] = [];
  for (let one = id; ; ) {
    if (tasks.some((task) => task?.id === one)) return { runs: true, above };
    const { inWorkflowRun, parentAgentId } = metaOf(dir, one) ?? {};
    if (inWorkflowRun && tasks.some((task) => task?.type === 'workflow'))
      return { runs: true, above };
    one = typeof parentAgentId === 'string' && isPlain(parentAgentId) ? parentAgentId : '';
    if (one === '' || above.includes(one)) return { runs: false, above: [...above, ''] };
    above.push(one);
  }
}

/**
 * The folder of the session by now, or null when this Claude Code is another agent. Asked again after
 * every wait: with a /clear it gets another name, and a write would make the old one again.
 */
type Folder = () => string | null;

/**
 * Tells the server which sub-agents started and ended, and gives each its introduction. One run at
 * a time, and again when files came meanwhile. A request that fails leaves the files as they are,
 * for the next look, and says nothing: the line itself reports a server that is down.
 */
export function keepSubAgents(folder: Folder, put: PutSubAgent): () => Promise<void> {
  let busy = false;
  let again = false;
  return async () => {
    again = true;
    if (busy) return;
    busy = true;
    while (again) {
      again = false;
      const dir = folder();
      if (dir === null) break;
      endGone(dir);
      // Side by side: one that waits for its title holds up no other.
      await Promise.allSettled(idsIn(dir).map((id) => keep(folder, id, put)));
    }
    busy = false;
  };
}

/** The sub-agents that run or ended, and those a message waits for. */
function idsIn(dir: string): string[] {
  try {
    const ids = readdirSync(dir).map((name) => /^(?:sub|end|new)-(.+)$/.exec(name)?.[1]);
    return [...new Set(ids.filter((id) => id !== undefined))];
  } catch {
    return []; // the folder is gone
  }
}

async function keep(folder: Folder, id: string, put: PutSubAgent): Promise<void> {
  const runs = (dir: string) => existsSync(at(dir, 'sub', id));
  let dir = folder();
  if (dir === null) return;
  if (runs(dir)) rmSync(at(dir, 'end', id), { force: true }); // it was resumed
  // Asked after that: its hook can have turned the one file into the other in between.
  if (!runs(dir)) return over(folder, id, put);
  if (readCard(dir)?.agents[id]) return;
  const task = await titleOf(folder, id);
  dir = folder();
  if (dir === null) return;
  if (!runs(dir)) return over(folder, id, put);
  const { address } = await put({ agent: id, ...(task ? { task } : {}), state: 'working' });
  dir = folder();
  const card = dir && readCard(dir);
  if (!dir || !card) return; // the folder is gone
  if (!existsSync(at(dir, 'intro', id))) {
    // Before any message, and at a time of its own: the file of a message is named by time and id.
    const sentAt = new Date(Number(address.split('.')[1])).toISOString();
    const own = { id: INTRO, to: address, agent: id, kind: 'notice', wake: false } as const;
    // Its start hook told it the rest, but for one of a session that had no address yet, or another.
    const [session = ''] = address.split('.');
    const start = toldBy(dir, id) === session ? '' : `${startWords(session)} `;
    putMail(dir, { ...own, show: `${start}${addressWords(address)}`, sentAt });
    writeFileSync(at(dir, 'intro', id), '', { mode: 0o600 });
  }
  // Last: what goes wrong above is mended by the next look, which registers it again.
  writeCard(dir, { ...card, agents: { ...card.agents, [id]: address } });
}

/**
 * One that ended: the server hears it, and its session gets what it did not see. For a question that
 * was on its way then the server hears it again: who asked is told that it has ended.
 */
async function over(folder: Folder, id: string, put: PutSubAgent): Promise<void> {
  let dir = folder();
  // It runs: a /clear renamed the folder between the look for its file and this one.
  if (dir === null || existsSync(at(dir, 'sub', id))) return;
  const isAsked = peekMail(dir, id).some(({ kind }) => kind === 'question');
  if (isAsked || readCard(dir)?.agents[id]) {
    await put({ agent: id, state: 'ended' });
    dir = folder();
    const card = dir && readCard(dir);
    if (!dir || !card) return;
    const { [id]: _, ...agents } = card.agents;
    writeCard(dir, { ...card, agents });
  }
  // Else it was resumed meanwhile, and is registered again with what waits for it.
  if (!existsSync(at(dir, 'sub', id))) {
    const held: string[] = [];
    for (const mail of takeMail(dir, id, undefined, held)) {
      // It never read it: one that is resumed gets it again.
      if (mail.id === INTRO) rmSync(at(dir, 'intro', id), { force: true });
      const left = leftBy(mail);
      if (left) putMail(dir, left);
    }
    for (const file of [...held, join(dir, askedBy(id))]) rmSync(file, { force: true });
  }
  rmSync(at(dir, 'end', id), { force: true });
}

/** Notes that one has ended, as the hook does in sh when nothing waits for it. */
function ended(dir: string, id: string): void {
  if (existsSync(at(dir, 'sub', id))) renameSync(at(dir, 'sub', id), at(dir, 'end', id));
}

/** What the hook at its start noted of a sub-agent, '' where its file does not say. */
function noted(dir: string, id: string, key: string): string {
  try {
    return String(read(at(dir, 'sub', id))[key] ?? '');
  } catch {
    return ''; // it ended just now, or the hook is writing it
  }
}
/** The Claude Code it runs in. */
const claudeOf = (dir: string, id: string): string => noted(dir, id, 'claude_pid');
/** The orchestrator that its start words named. */
const toldBy = (dir: string, id: string): string => noted(dir, id, TOLD);

/**
 * Ends those that run no more, by the lists the Stop hook left: one that was stopped or interrupted
 * had no hook of its own. A list is of one Claude Code and says nothing of the sub-agents of another
 * one, as when the session is open in two windows. Those of one that is gone went with it.
 */
function endGone(dir: string): void {
  for (const id of idsIn(dir)) {
    const claude = Number(claudeOf(dir, id));
    try {
      if (claude > 0 && !lives(claude)) ended(dir, id);
    } catch {} // its hook was faster
  }
  for (const name of namesIn(dir)) {
    // Nothing else is touched here: the FIFO `wake` would hold this process.
    const list = RUNNING.exec(name);
    if (!list) continue;
    const claude = list[1] ?? '';
    try {
      const file = join(dir, name);
      const { mtimeMs } = statSync(file);
      const { background_tasks: tasks } = read(file);
      rmSync(file, { force: true });
      if (!Array.isArray(tasks)) continue;
      for (const id of idsIn(dir)) {
        const began = statSync(at(dir, 'sub', id), { throwIfNoEntry: false })?.mtimeMs;
        if (began === undefined || began > mtimeMs - JUST_MS) continue;
        if (claude !== '' && ![claude, ''].includes(claudeOf(dir, id))) continue;
        if (!placeOf(dir, id, tasks).runs) ended(dir, id);
      }
    } catch {} // it is not whole yet
  }
}

/** For a session that is resumed: the sub-agents of the run before ended with that run. */
export function endSubAgents(dir: string): void {
  for (const id of idsIn(dir)) ended(dir, id);
}

/**
 * Fetches the sub-agents of the Claude Code `claude` from the folders beside. A session that is open
 * in two windows has one folder. It goes with one of them after a /clear, or stays with the other
 * (moved.ts), and so does the address. The sub-agents of the one that is left are agents of its new
 * session: each is registered again, told its new address, and gets here what it did not see. At its
 * old one it has ended, and who waits for its answer there is told so. `beside`: the only ones of
 * those folders where one can be.
 */
export function bringSubAgents(dir: string, claude: number, beside = foldersBeside(dir)): void {
  for (const from of beside) {
    // Nor one in a folder that got no new file since then: a machine has those of a week.
    const { mtimeMs = 0 } = statSync(from, { throwIfNoEntry: false }) ?? {};
    if (mtimeMs < performance.timeOrigin) continue;
    for (const id of namesIn(from).flatMap((name) => /^sub-(.+)$/.exec(name)?.[1] ?? [])) {
      try {
        // One from before we started can be of another Claude Code: a process id is given out again.
        if (statSync(at(from, 'sub', id)).mtimeMs < performance.timeOrigin) continue;
        const started = read(at(from, 'sub', id));
        if (Number(started.claude_pid) !== claude) continue;
        writeWhole(dir, `sub-${id}`, JSON.stringify(started));
        const held: string[] = [];
        for (const mail of takeMail(from, id, undefined, held)) {
          if (mail.id !== INTRO) putMail(dir, mail);
        }
        for (const file of held) rmSync(file, { force: true });
        ended(from, id);
      } catch {} // it ended just now, or the hook is writing it
    }
  }
}

/** Which agent made a tool call of `message`: a sub-agent's id, or '' for the session itself. */
export function callerOf(dir: string, toolUse: string): string {
  if (!isPlain(toolUse)) return '';
  const file = join(dirname(dir), `.call-${toolUse}`);
  try {
    const agent = readFileSync(file, 'utf8');
    rmSync(file, { force: true });
    return agent || '?'; // a full disk leaves it empty: a sub-agent's all the same, but nobody's name
  } catch {
    return '';
  }
}

/** What waits for a sub-agent beside its introduction, which alone is no reason to go on. `taken`: takeMail. */
function newsFor(dir: string, id: string, taken: string[]): string {
  const isNews = (mail: Mail) => mail.id !== INTRO;
  const there = peekMail(dir, id);
  if (!there.some(isNews)) return '';
  // The introduction goes first. Where it leaves no room for a very long message, it waits.
  return shown(takeFitting(dir, id, fitting(there).some(isNews) ? undefined : isNews, taken));
}

/** Whether Claude Code would end a sub-agent now, whatever the hook says, by its own transcript. */
function isSpent({ stop_hook_active: again, agent_transcript_path: file }: HookCall['input']) {
  if (again !== true || typeof file !== 'string') return false;
  let held = 0;
  try {
    for (const line of readFileSync(file, 'utf8').trimEnd().split('\n').reverse()) {
      if (!/"(?:tool_use|hook_blocking_error)"/.test(line)) continue; // most lines, and long ones
      const { attachment, message } = JSON.parse(line);
      if (attachment?.type === 'hook_blocking_error') held += 1;
      const parts = Array.isArray(message?.content) ? message.content : [];
      if (parts.some((part: { type?: unknown }) => part?.type === 'tool_use')) return false;
      if (held >= MOST_HELD) return true;
    }
  } catch {} // then it goes on as if it had never been held back
  return false;
}

/**
 * What a hook does for the sub-agents: SubagentStop answers here. Null: the event is not for it.
 *
 * One that ends goes on with what came for it. With an open question it waits for the answer, but
 * not for one of those who wait for it to end: its session, or the sub-agent it runs in, unless
 * something between the two runs in the background. And not where Claude Code would end it anyway:
 * what still waits then goes to its session.
 */
export async function subAgents(
  { event, dir: before, input }: HookCall,
  answerMs = ANSWER_MS,
): Promise<HookAnswer | null> {
  if (event !== 'SubagentStop') return null;
  const id = typeof input.agent_id === 'string' ? input.agent_id : '';
  if (!isPlain(id)) return {};
  // A /clear can come while this process starts. By the old name it would find no question, and end.
  let dir = folderWith(`sub-${id}`, before, process.env.CLAUDE_PID);
  const tasks = Array.isArray(input.background_tasks) ? input.background_tasks : [];
  if (isSpent(input)) {
    ended(dir, id);
    return {};
  }
  const { above } = placeOf(dir, id, tasks);
  const taken: string[] = [];
  const goOn = (reason: string) => ({
    stdout: `${JSON.stringify({ decision: 'block', reason })}\n`,
    taken,
  });
  const since = Date.now();
  for (;;) {
    // Before its mail: an answer is there before its question is taken out.
    const asked = questionsOf(dir, id);
    const news = newsFor(dir, id, taken);
    if (news !== '') return goOn(news);
    const card = readCard(dir);
    const waitForIt = above.map((one) => (one === '' ? card?.address : card?.agents[one]));
    if (asked.every(({ to }) => waitForIt.includes(to))) {
      ended(dir, id);
      return {};
    }
    const left = leftFor(asked, since, answerMs);
    if (left <= 0) {
      // `onebrain mcp` took them away in this moment: its word is in the folder (noAnswer in wake.ts).
      if (!giveUp(dir, id) && wordsIn(dir, askedBy(id)) === null) continue;
      return goOn(NO_ANSWER);
    }
    if (isAlone()) return {};
    await sleep(Math.min(LOOK_MS, left));
    dir = folderWith(`sub-${id}`, dir, process.env.CLAUDE_PID);
  }
}
