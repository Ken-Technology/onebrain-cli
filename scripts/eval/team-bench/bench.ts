// The team-memory benchmark's data and score (S-tier D38). team.json holds a synthetic team and its
// items, questions.jsonl what each asker should get and must never see. canRead is the permission
// oracle: the rules of access_level (packages/db/sql/30-access.sql) for that team. No database and
// no server here: run.ts drives the stack and hands score() what search answered.
import { readFileSync } from 'node:fs';

export type Member = { email: string; role: 'editor' | 'viewer' };
export type Group = { name: string; members: string[] };
export type Folder = {
  path: string;
  access: 'open' | 'restricted';
  grants?: { group: string; role: 'view' | 'edit' }[];
};
export type Agent = { name: string; owner: string };
type ItemBase = { key: string; writer: string; text: string }; // writer: an email or an agent name
export type FileItem = ItemBase & { kind: 'file'; path: string };
/** No folder: private to its writer's person. `near`: the file whose passage the verifier gets. */
export type MemoryItem = ItemBase & { kind: 'memory'; folder?: string; near?: string };
export type Item = FileItem | MemoryItem;
export type Team = {
  workspace: string;
  owner: string; // the bootstrap owner, an admin; never an asker
  members: Member[];
  groups: Group[];
  folders: Folder[];
  agents: Agent[];
  items: Item[];
};
export type Question = {
  id: string;
  asker: string;
  query: string;
  expect: string[]; // item keys that belong in the top 5
  forbid: string[]; // item keys the asker must never see
  contradiction?: { winner: string; loser: string };
};
export type Bench = { team: Team; questions: Question[] };
/** One question's results, best first: the bench item each one is, or null for anything else. */
export type Answer = { question: string; keys: (string | null)[] };
export type Counted = { count: number; found: number; expected: number };
export type BenchReport = {
  endpoint: string;
  questions: number;
  recallAt5: number;
  found: number;
  expected: number;
  leaks: { question: string; item: string }[];
  missed: { question: string; item: string }[];
  other: number;
  contradictions: { correct: number; total: number };
  memories: { checked: Counted; unchecked: Counted };
};

export const TOP = 5;
const HERE = new URL('./', import.meta.url);

export function loadBench(): Bench {
  const team = JSON.parse(readFileSync(new URL('team.json', HERE), 'utf8')) as Team;
  const questions = readFileSync(new URL('questions.jsonl', HERE), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Question);
  const bench = { team, questions };
  checkBench(bench);
  return bench;
}

const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * May `email` read `item`? access_level's rules: a private item is its person's alone (an agent's
 * belongs to the agent's owner); the owner, an admin, reads every shared item; anyone else reads a
 * shared item under no restricted folder, and under one only through a grant to one of their
 * groups on a folder that holds the item.
 */
export function canRead(team: Team, email: string, item: Item): boolean {
  if (item.kind === 'memory' && !item.folder) {
    const person = team.agents.find((agent) => agent.name === item.writer)?.owner ?? item.writer;
    return person === email;
  }
  if (email === team.owner) return true;
  const place = item.kind === 'file' ? item.path : (item.folder as string);
  const holding = team.folders.filter((folder) => within(place, folder.path));
  if (!holding.some((folder) => folder.access === 'restricted')) return true;
  const mine = new Set(team.groups.filter((g) => g.members.includes(email)).map((g) => g.name));
  return holding.some((folder) => (folder.grants ?? []).some((grant) => mine.has(grant.group)));
}

/** Throws on the first thing in the data that would make a number mean nothing. */
export function checkBench({ team, questions }: Bench): void {
  const fail = (problem: string): never => {
    throw new Error(`team-bench data: ${problem}`);
  };
  const members = new Set(team.members.map((member) => member.email));
  if (members.has(team.owner)) fail('the owner must not be listed among the members');
  const writers = new Set([team.owner, ...members, ...team.agents.map((agent) => agent.name)]);
  const items = new Map<string, Item>();
  for (const item of team.items) {
    if (items.has(item.key)) fail(`item ${item.key} twice`);
    items.set(item.key, item);
    if (!writers.has(item.writer)) fail(`item ${item.key}: unknown writer ${item.writer}`);
    if (item.kind === 'file' && typeof item.path !== 'string') fail(`item ${item.key}: no path`);
  }
  for (const item of team.items) {
    if (
      item.kind === 'memory' &&
      item.near !== undefined &&
      items.get(item.near)?.kind !== 'file'
    ) {
      fail(`item ${item.key}: near names no file item`);
    }
  }
  const ids = new Set<string>();
  for (const q of questions) {
    if (ids.has(q.id)) fail(`question ${q.id} twice`);
    ids.add(q.id);
    if (!members.has(q.asker)) fail(`question ${q.id}: the asker must be a member, not the owner`);
    const pair = q.contradiction ? [q.contradiction.winner, q.contradiction.loser] : [];
    for (const key of [...q.expect, ...q.forbid, ...pair]) {
      if (!items.has(key)) fail(`question ${q.id}: unknown item ${key}`);
    }
    const reads = (key: string) => canRead(team, q.asker, items.get(key) as Item);
    for (const key of q.expect) {
      if (!reads(key)) fail(`question ${q.id}: ${q.asker} may not read expected ${key}`);
    }
    for (const key of q.forbid) {
      if (reads(key)) fail(`question ${q.id}: ${q.asker} may read forbidden ${key}`);
    }
    if (
      q.contradiction &&
      !(q.expect.includes(q.contradiction.winner) && reads(q.contradiction.loser))
    ) {
      fail(`question ${q.id}: the winner must be expected and the loser readable`);
    }
  }
}

const ratio = (part: number, whole: number) => (whole === 0 ? 0 : part / whole);

/** The numbers of one run. `checked`: the keys of the memories the verifier answered for. */
export function score(
  bench: Bench,
  endpoint: string,
  answers: Answer[],
  checked: Set<string>,
): BenchReport {
  const items = new Map(bench.team.items.map((item) => [item.key, item]));
  const memories = {
    checked: { count: 0, found: 0, expected: 0 },
    unchecked: { count: 0, found: 0, expected: 0 },
  };
  const groupOf = (key: string) => (checked.has(key) ? memories.checked : memories.unchecked);
  for (const item of bench.team.items) if (item.kind === 'memory') groupOf(item.key).count += 1;
  const report: BenchReport = {
    endpoint,
    questions: bench.questions.length,
    recallAt5: 0,
    found: 0,
    expected: 0,
    leaks: [],
    missed: [],
    other: 0,
    contradictions: { correct: 0, total: 0 },
    memories,
  };
  for (const q of bench.questions) {
    const keys = answers.find((each) => each.question === q.id)?.keys ?? [];
    const top = keys.slice(0, TOP);
    for (const key of keys) {
      const item = key === null ? undefined : items.get(key);
      if (!item) report.other += 1;
      else if (!canRead(bench.team, q.asker, item))
        report.leaks.push({ question: q.id, item: key as string });
    }
    for (const key of q.expect) {
      const hit = top.includes(key);
      report.expected += 1;
      if (hit) report.found += 1;
      else report.missed.push({ question: q.id, item: key });
      if (items.get(key)?.kind === 'memory') {
        groupOf(key).expected += 1;
        if (hit) groupOf(key).found += 1;
      }
    }
    if (q.contradiction) {
      const winner = keys.indexOf(q.contradiction.winner);
      const loser = keys.indexOf(q.contradiction.loser);
      report.contradictions.total += 1;
      if (winner >= 0 && (loser < 0 || winner < loser)) report.contradictions.correct += 1;
    }
  }
  report.recallAt5 = ratio(report.found, report.expected);
  return report;
}

const two = (value: number) => value.toFixed(2);
const group = (name: string, counted: Counted) =>
  `${name} memories: ${counted.count} (${counted.found} of ${counted.expected} expected found in the top ${TOP})`;

/** The printed report: keys and numbers only, never an item's text. */
export function formatReport(report: BenchReport): string {
  const { correct, total } = report.contradictions;
  return [
    `Team bench (endpoint ${report.endpoint}, ${report.questions} questions)`,
    `recall@5: ${two(report.recallAt5)} (${report.found} of ${report.expected} expected items in the top ${TOP})`,
    ...report.missed.map((miss) => `  missed: ${miss.question} ${miss.item}`),
    `leaks: ${report.leaks.length}`,
    ...report.leaks.map((leak) => `  leak: ${leak.question} showed ${leak.item}`),
    `contradiction accuracy: ${two(ratio(correct, total))} (${correct} of ${total})`,
    group('checked', report.memories.checked),
    group('unchecked', report.memories.unchecked),
    ...(report.other > 0 ? [`results that are no bench item: ${report.other}`] : []),
  ].join('\n');
}
