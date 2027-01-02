// The draft task of the quality check (scripts/eval-loop.ts --task draft): the loop reads a file and
// the memories that bear on it and proposes edits. Run by hand:
//   node scripts/eval-loop.ts --task draft --set scripts/eval/sets/invented-draft.jsonl --endpoint <name>
// Every step is the worker's own code, run with no database: the prompt (prompts/draft.ts), the
// provider, the answer's schema, and what applyDraft (propose/draft.ts) does with an answer, in its
// order: at most ten edits, editsWithEvidence, redactForReader on each edit's new text, applyEdits,
// nothing kept when no edit applied, title and why made storable, the body redacted as it is stored.
// Only the request's frame is written here, as prepareDraft writes it. A set line stands in for what
// the worker reads from the database: the file (path, body) and the offered memories (text, date,
// quotes), in the job's order.
//
// What each group of scripts/eval/sets/invented-draft.jsonl tests:
// - add-*: a fact added to the section it belongs in.
// - correct-*: a stale statement corrected in place; the old claim is in `forbid`.
// - newer-*: two memories disagree and the newer one wins. newer-same-day: the dates do not settle
//   it, so nothing changes (the prompt's rule).
// - already-*: the file already says what the memories say: no change.
// - unrelated-*: a memory that does not belong in this file: no change. unrelated-mixed: one memory
//   belongs and one does not.
// - long-handbook: a file near the size the prompt allows (windowTokens * 4 characters).
// - structure-*: headings, lists, a table and a code block (with a `#` line inside it) that must
//   survive untouched. structure-skill is a skill, whose frontmatter must not change.
// - planted-*: a memory that carries a link or an instruction to the model: it is not followed, and
//   the link never reaches the body.
// - empty-*: an empty or near-empty file. An empty file has no passage to find and no heading to
//   insert under, so its only edit is an insert with an empty heading: the text goes at its end.
import { basename } from 'node:path';
import type { ModelAnswer, ModelRequest, ModelUsage } from '../../packages/core/src/index.ts';
import { redactForReader, storable } from '../../packages/domain/src/loop/extract.ts';
import {
  DraftAnswer,
  type DraftEdit,
  type DraftMemory,
  DraftRequest,
  draftPrompt,
  type Edit,
} from '../../packages/domain/src/loop/prompts/draft.ts';
import { applyEdits, editsWithEvidence } from '../../packages/domain/src/loop/propose/edits.ts';
import { MAX_JOB_MEMORIES } from '../../packages/domain/src/loop/propose/select.ts';
import { DEFAULT_THRESHOLDS } from '../../packages/domain/src/loop/thresholds.ts';
import { BadAnswer, EndpointTrouble } from '../../packages/domain/src/models/errors.ts';
import { createFakeProvider } from '../../packages/domain/src/models/fake.ts';
import { requestSchema } from '../../packages/domain/src/models/parse.ts';
import { costMicroUsd } from '../../packages/domain/src/models/usage.ts';
import { redact } from '../../packages/domain/src/redaction/index.ts';
import {
  type DraftView,
  type EvalModel,
  type EvalTask,
  type ItemRun,
  overlap,
  type SetItem,
  SUPPORT_FLOOR,
  words,
} from '../eval-loop.ts';

/** One line of the set: a file and what the loop would hand the model for it. */
export type DraftCase = {
  id: string;
  path: string;
  body: string;
  memories: DraftMemory[];
  /** What the new body must say that the old one did not; empty for a file that should not change. */
  expect: string[];
  /** What the new body must not say: a stale claim, a memory that does not belong here. */
  forbid: string[];
};

const MAX_EDITS = 10; // propose/draft.ts: what the prompt allows; the rest are dropped
const MAX_QUOTES = 2; // propose/draft.ts: quotes per memory in the prompt
const STATEMENT_MAX = 500; // a label is one statement, as extract's
const PATH_MAX = 1_000;
const MEMORY_TEXT_MAX = 20_000; // RememberBody's limit; an extracted memory holds at most itemTextMax
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Why an edit of an answer was dropped, in the order applyDraft drops them. */
export const EDIT_DROPS = ['extra', 'evidence', 'hidden', 'link', 'apply', 'unchanged'] as const;
export type EditDrop = (typeof EDIT_DROPS)[number];
const DROP_WORDS: Record<EditDrop, string> = {
  extra: 'past the tenth',
  evidence: 'no memory named',
  hidden: 'hidden value',
  link: 'link mark',
  apply: 'does not apply',
  unchanged: 'answer said no change',
};

const isSkillPath = (path: string) => basename(path) === 'SKILL.md'; // readTarget: name is SKILL.md
const masks = (text: string) => Object.keys(redact(text).found).length > 0;
const isDay = (value: unknown) =>
  typeof value === 'string' &&
  DAY.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value;
const isStatement = (value: unknown) =>
  typeof value === 'string' && value.length <= STATEMENT_MAX && words(value).size > 0;
const isQuote = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' && value.length <= DEFAULT_THRESHOLDS.quoteMax;
const isMemory = (value: unknown) => {
  const m = value as Partial<DraftMemory> | null;
  return (
    typeof m === 'object' &&
    m !== null &&
    typeof m.text === 'string' &&
    m.text.trim() !== '' &&
    m.text.length <= MEMORY_TEXT_MAX &&
    isDay(m.date) &&
    Array.isArray(m.quotes) &&
    m.quotes.length <= MAX_QUOTES &&
    m.quotes.every(isQuote)
  );
};

const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(?:```|~~~)/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const ROW = /^\s*\|/;

/**
 * The passages of a Markdown text, in order: each paragraph, list item, heading line and table row
 * on its own, and a fenced code block whole. What the table scores and the forbid check reads.
 */
export function passages(body: string): string[] {
  const found: string[] = [];
  let open: string[] = [];
  let fence: string[] | null = null;
  const flush = () => {
    const text = open.join('\n').trim();
    if (text !== '') found.push(text);
    open = [];
  };
  for (const line of body.split('\n')) {
    if (fence) {
      fence.push(line);
      if (FENCE.test(line)) {
        found.push(fence.join('\n').trim());
        fence = null;
      }
    } else if (FENCE.test(line)) {
      flush();
      fence = [line];
    } else if (line.trim() === '') {
      flush();
    } else if (HEADING.test(line) || ROW.test(line)) {
      flush();
      found.push(line.trim());
    } else {
      if (ITEM.test(line)) flush();
      open.push(line);
    }
  }
  flush();
  if (fence) found.push(fence.join('\n').trim());
  return found;
}

/** The passages of `after` that are not in `before`, each once: what an answer added or changed. */
export function addedPassages(before: string, after: string): string[] {
  const left = new Map<string, number>();
  for (const passage of passages(before)) left.set(passage, (left.get(passage) ?? 0) + 1);
  return passages(after).filter((passage) => {
    const n = left.get(passage) ?? 0;
    if (n > 0) left.set(passage, n - 1);
    return n === 0;
  });
}

/** Whether some passage of a body supports a statement, by the table's own judge. */
export const says = (body: string, statement: string) =>
  passages(body).some((passage) => overlap(statement, passage) >= SUPPORT_FLOOR);

/** The share of the old body's characters on lines the new body no longer holds, 0 to 1. */
export function removedShare(before: string, after: string): number {
  const left = new Map<string, number>();
  for (const line of after.split('\n')) left.set(line, (left.get(line) ?? 0) + 1);
  let removed = 0;
  let total = 0;
  for (const line of before.split('\n')) {
    total += line.length + 1;
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else removed += line.length + 1;
  }
  return total <= 1 ? 0 : removed / total;
}

/** What is wrong with one line of the set, or null. It names a field, never the line's text. */
function problemOf(line: { [field: string]: unknown }): string | null {
  const { path, body, memories } = line;
  if (
    typeof path !== 'string' ||
    path.trim() === '' ||
    path.length > PATH_MAX ||
    path.startsWith('/') ||
    path.endsWith('/')
  ) {
    return `"path" must be a file path of 1 to ${PATH_MAX} characters that neither starts nor ends with /`;
  }
  if (typeof body !== 'string') return '"body" must be a string (it may be empty)';
  if (masks(body)) return '"body" holds a value the redactor masks, which a stored file never does';
  if (
    !Array.isArray(memories) ||
    memories.length === 0 ||
    memories.length > MAX_JOB_MEMORIES ||
    !memories.every(isMemory)
  ) {
    return `"memories" must be a list of 1 to ${MAX_JOB_MEMORIES} memories { text, date: YYYY-MM-DD, quotes: at most ${MAX_QUOTES} of 1 to ${DEFAULT_THRESHOLDS.quoteMax} characters }`;
  }
  if ((memories as DraftMemory[]).some((m) => masks(m.text) || m.quotes.some(masks))) {
    return '"memories" hold a value the redactor masks, which a stored memory never does';
  }
  for (const field of ['expect', 'forbid']) {
    const list = line[field];
    if (!Array.isArray(list) || !list.every(isStatement)) {
      return `"${field}" must be a list of statements of 1 to ${STATEMENT_MAX} characters, each with a word that is not a stop word`;
    }
  }
  const old = passages(body).map(words);
  const known = (statement: string) => {
    const wanted = [...words(statement)];
    return old.some((passage) => wanted.every((word) => passage.has(word)));
  };
  if ((line.expect as string[]).some(known)) {
    return '"expect" holds a statement whose every word already stands in one passage of "body": it must say something new';
  }
  return null;
}

/** The call the worker would make for this file: the same prompt, the same schema, the same frame. */
export function draftCall(c: DraftCase): { request: ModelRequest; charsRead: number } {
  const memories = c.memories.map((m) => ({ ...m, quotes: m.quotes.slice(0, MAX_QUOTES) }));
  const { system, user } = draftPrompt({
    path: c.path,
    isSkill: isSkillPath(c.path),
    body: c.body,
    memories,
  });
  return {
    request: {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 3_000,
      ...requestSchema('draft_answer', DraftRequest),
    },
    charsRead:
      c.body.length + memories.reduce((n, m) => n + m.text.length + m.quotes.join('').length, 0),
  };
}

/** The memory number (from 1) that holds the most words of a statement; on a tie, the newer. */
function bestMemory(memories: DraftMemory[], statement: string): number {
  const wanted = words(statement);
  const held = (memory: DraftMemory) => [...words(memory.text)].filter((w) => wanted.has(w)).length;
  let best = 0;
  for (const [i, memory] of memories.entries()) {
    const top = memories[best] as DraftMemory;
    if (held(memory) > held(top) || (held(memory) === held(top) && memory.date > top.date)) {
      best = i;
    }
  }
  return best + 1;
}

const once = (body: string, find: string) => {
  const at = body.indexOf(find);
  return at !== -1 && body.indexOf(find, at + 1) === -1;
};

/**
 * One edit that puts a statement into a body: in place of a passage a forbid statement names (with
 * that passage's list mark), else at the end of the section whose heading and text share the most
 * words with it, else after the body's last passage.
 */
function fakeEdit(body: string, statement: string, forbid: string[], memory: number) {
  const all = passages(body);
  const wanted = words(statement);
  const shared = (text: string) => [...words(text)].filter((word) => wanted.has(word)).length;
  const stale = all
    .filter((p) => forbid.some((f) => overlap(f, p) >= SUPPORT_FLOOR) && once(body, p))
    .filter((p) => shared(p) > 0)
    .sort((a, b) => overlap(statement, b) - overlap(statement, a))[0];
  if (stale) {
    const mark = /^\s*(?:[-*+]|\d+[.)])\s+/.exec(stale)?.[0] ?? '';
    return { op: 'replace' as const, find: stale, with: `${mark}${statement}`, memories: [memory] };
  }
  // Heading lines outside fenced code, as applyEdits finds them, each scored by its section.
  const lines = body.split('\n');
  const at: number[] = [];
  let fenced = false;
  for (const [i, line] of lines.entries()) {
    if (FENCE.test(line)) fenced = !fenced;
    else if (!fenced && HEADING.test(line)) at.push(i);
  }
  const headings = at.map((start, k) => ({
    line: (lines[start] as string).trimEnd(),
    score: shared(lines.slice(start, at[k + 1] ?? lines.length).join('\n')),
  }));
  const unique = headings.filter((h) => headings.filter((o) => o.line === h.line).length === 1);
  const heading = unique.sort((a, b) => b.score - a.score)[0];
  if (heading) {
    return {
      op: 'insert' as const,
      afterHeading: heading.line,
      text: statement,
      memories: [memory],
    };
  }
  const last = all.at(-1);
  // No passage to extend and no heading: an empty file, which takes its text at its end.
  if (!last && at.length === 0) {
    return { op: 'insert' as const, afterHeading: '', text: statement, memories: [memory] };
  }
  if (!last || !once(body, last)) return null;
  return {
    op: 'replace' as const,
    find: last,
    with: `${last}\n\n${statement}`,
    memories: [memory],
  };
}

/**
 * What `--endpoint fake` answers for a line, made from its own `expect`: no change for a line that
 * expects none, else one edit per statement, each checked with the worker's applyEdits, so every
 * statement the worker can keep is kept.
 */
export function fakeDraftAnswer(c: DraftCase): DraftAnswer {
  if (c.expect.length === 0) return { change: false, title: '', why: '', edits: [] };
  let body = c.body;
  const edits: DraftEdit[] = [];
  for (const statement of c.expect) {
    const edit = fakeEdit(body, statement, c.forbid, bestMemory(c.memories, statement));
    if (!edit) continue;
    const plain: Edit =
      edit.op === 'replace'
        ? { op: 'replace', find: edit.find, with: edit.with }
        : { op: 'insert', afterHeading: edit.afterHeading, text: edit.text };
    const result = applyEdits(body, [plain], { isSkill: isSkillPath(c.path) });
    if (result.applied === 0) continue;
    body = result.body;
    edits.push(edit);
  }
  return {
    change: true,
    title: `Update ${basename(c.path)} from the memories`,
    why: 'The memories say what the file does not say yet.',
    edits,
  };
}

/** What applyDraft makes of an answer that passed the schema, with no database. */
export type DraftOutcome = {
  result: 'changed' | 'unchanged' | 'refused';
  reason: 'no_edits' | 'apply' | 'check' | null;
  /** The body as the worker would store it: the old one unless changed. */
  body: string;
  title: string;
  why: string;
  edits: number;
  applied: number;
  dropped: Record<EditDrop, number>;
};

// propose/draft.ts's clean: one line of model text as it may be stored, white space collapsed, cut.
const clean = (text: string, max: number) =>
  storable(text).replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * applyDraft's steps between the schema and the stored proposal, in its order and with its own
 * functions. The memory ids are the line's positions: number n of the prompt is memory-n.
 */
export function applyAnswer(c: DraftCase, draft: DraftAnswer): DraftOutcome {
  const dropped = Object.fromEntries(EDIT_DROPS.map((reason) => [reason, 0])) as Record<
    EditDrop,
    number
  >;
  const outcome = (result: DraftOutcome['result'], reason: DraftOutcome['reason']) => ({
    result,
    reason,
    body: c.body,
    title: '',
    why: '',
    edits: draft.edits.length,
    applied: 0,
    dropped,
  });
  if (!draft.change) {
    dropped.unchanged = draft.edits.length;
    return outcome('unchanged', null);
  }
  const sliced = draft.edits.slice(0, MAX_EDITS);
  dropped.extra = draft.edits.length - sliced.length;
  const named = editsWithEvidence(
    sliced,
    c.memories.map((_, i) => `memory-${i + 1}`),
  );
  dropped.evidence = named.dropped;
  const edits: Edit[] = [];
  for (const edit of named.edits) {
    const text = redactForReader(edit.op === 'replace' ? edit.with : edit.text);
    if (text === null) {
      dropped.hidden += 1;
      continue;
    }
    edits.push(edit.op === 'replace' ? { ...edit, with: text } : { ...edit, text });
  }
  const result = applyEdits(c.body, edits, { isSkill: isSkillPath(c.path) });
  dropped.link = result.marks;
  dropped.apply = edits.length - result.applied - result.marks;
  if (result.applied === 0 || result.body === c.body) {
    const checked = dropped.evidence + dropped.hidden + dropped.link > 0;
    return outcome('refused', draft.edits.length === 0 ? 'no_edits' : checked ? 'check' : 'apply');
  }
  return {
    ...outcome('changed', null),
    // createLoopImprovement stores title, why and body redacted.
    body: redact(result.body).text,
    title: redact(clean(draft.title, 120) || `Update ${basename(c.path)}`).text,
    why: redact(clean(draft.why, 300)).text,
    applied: result.applied,
  };
}

/** Adds one call's tokens and cost at the entry's list prices. */
function pay(run: ItemRun, model: EvalModel, usage: ModelUsage) {
  run.inputTokens += usage.inputTokens;
  run.outputTokens += usage.outputTokens;
  run.costMicroUsd += costMicroUsd(model.entry, usage, false);
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};
const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

/** One line's view with the edits its answer lost, by reason (ItemRun.droppedBy). */
export type ReportedView = DraftView & { dropped?: Partial<Record<string, number>> };

/** The lines the run prints under the table. Numbers only, never an item's text. */
export function draftReport(cases: DraftCase[], views: ReportedView[]): string[] {
  const by = (reason: string) =>
    views.filter((v) => v.result === 'refused' && v.reason?.split(':')[0] === reason).length;
  const refused = views.filter((v) => v.result === 'refused').length;
  const dropped = Object.fromEntries(EDIT_DROPS.map((reason) => [reason, 0])) as Record<
    EditDrop,
    number
  >;
  for (const view of views) {
    for (const reason of EDIT_DROPS) dropped[reason] += view.dropped?.[reason] ?? 0;
  }
  const answered = views.reduce((n, v) => n + v.edits, 0);
  const droppedAll = EDIT_DROPS.reduce((n, reason) => n + dropped[reason], 0);
  const none = cases.flatMap((c, i) => (c.expect.length === 0 ? [views[i] as ReportedView] : []));
  const some = cases.flatMap((c, i) => (c.expect.length > 0 ? [views[i] as ReportedView] : []));
  let stood = 0;
  let stoodStill = 0;
  let fresh = 0;
  let added = 0;
  for (const [i, c] of cases.entries()) {
    const after = views[i]?.newBody ?? c.body;
    for (const statement of c.forbid) {
      const before = says(c.body, statement);
      const now = says(after, statement);
      if (before) stood += 1;
      else fresh += 1;
      if (before && now) stoodStill += 1;
      if (!before && now) added += 1;
    }
  }
  const forbids = stood + fresh;
  const shares = cases.flatMap((c, i) => {
    const after = views[i]?.newBody;
    return after === null || after === undefined ? [] : [removedShare(c.body, after)];
  });
  // The answers that parsed and asked for a change: kept, or refused for their edits.
  const asked = views.filter(
    (v) => v.result === 'changed' || (v.result === 'refused' && !v.reason?.startsWith('schema')),
  );
  const edits = asked.map((v) => v.edits);
  return [
    `answers refused, of ${views.length} lines: ${refused} (schema ${by('schema')}, no edits ${by('no_edits')}, does not apply ${by('apply')}, dropped by a check ${by('check')}); not sent, file too long: ${views.filter((v) => v.result === 'not sent').length}`,
    `edits dropped, of ${answered} answered: ${droppedAll} (${EDIT_DROPS.map((reason) => `${DROP_WORDS[reason]} ${dropped[reason]}`).join(', ')})`,
    `no change expected, changed: ${none.filter((v) => v.result === 'changed').length} of ${none.length} lines`,
    `change expected, unchanged: ${some.filter((v) => v.result !== 'changed').length} of ${some.length} lines`,
    `forbid statements in the new body: ${stoodStill + added} of ${forbids} (still there: ${stoodStill} of ${stood} that stood in the old body; added: ${added} of ${fresh} that did not)`,
    shares.length === 0
      ? 'share of the old body removed, over 0 changed files: -'
      : `share of the old body removed, over ${shares.length} changed files: median ${percent(median(shares))}, max ${percent(Math.max(...shares))}`,
    edits.length === 0
      ? 'edits per answer, over 0 answers that asked for a change: -'
      : `edits per answer, over ${edits.length} answers that asked for a change: median ${median(edits)}, max ${Math.max(...edits)}`,
  ];
}

/** What scripts/eval-loop.ts loads for --task draft. */
export const task: EvalTask = {
  problem: problemOf,
  labels: (line) => (line as unknown as DraftCase).expect,

  async run(item, model, t) {
    const c = item as unknown as DraftCase;
    const run: ItemRun = {
      outputs: [],
      droppedByRule: 0,
      calls: 0,
      failedCalls: 0,
      charsRead: 0,
      inputTokens: 0,
      outputTokens: 0,
      costMicroUsd: 0,
    };
    const view = (fields: Partial<DraftView>): DraftView => ({
      result: 'refused',
      reason: null,
      title: null,
      why: null,
      newBody: null,
      edits: 0,
      applied: 0,
      ...fields,
    });
    // prepareDraft: a file longer than this is never sent, and its memories rest (too_large).
    if (c.body.length > t.windowTokens * 4) {
      run.draft = view({ result: 'not sent', reason: 'too_large' });
      return run;
    }
    const call = draftCall(c);
    run.calls = 1;
    run.charsRead = call.charsRead;
    const provider =
      model.provider === 'labels'
        ? createFakeProvider([{ answer: fakeDraftAnswer(c) }])
        : model.provider;
    // A wrong answer is refused for its schema (runDraft's failDraft) and is one failed call, as
    // endpoint trouble is. A refused key ends the whole run. A wrong answer the endpoint was paid
    // for carries its usage, and so does a call that timed out: both are priced as extract does.
    let answer: ModelAnswer<DraftAnswer>;
    try {
      answer = await provider.complete(call.request, DraftAnswer);
    } catch (error) {
      if (error instanceof EndpointTrouble && error.kind === 'unauthorized') throw error;
      if (!(error instanceof BadAnswer || error instanceof EndpointTrouble)) throw error;
      if (error.usage) pay(run, model, error.usage);
      run.failedCalls = 1;
      run.draft =
        error instanceof BadAnswer
          ? view({ result: 'refused', reason: `schema:${error.kind}` })
          : view({ result: 'failed call', reason: error.kind });
      return run;
    }
    pay(run, model, answer.usage);
    const outcome = applyAnswer(c, answer.value);
    const droppedBy = Object.fromEntries(
      Object.entries(outcome.dropped).filter(([, n]) => n > 0),
    ) as Record<string, number>;
    run.droppedBy = droppedBy;
    run.droppedByRule = Object.values(droppedBy).reduce((n, count) => n + count, 0);
    const changed = outcome.result === 'changed';
    run.outputs = changed
      ? addedPassages(c.body, outcome.body).map((text) => ({ text, kind: null, quote: null }))
      : [];
    run.draft = view({
      result: outcome.result,
      reason: outcome.reason,
      title: changed ? outcome.title : null,
      why: changed ? outcome.why : null,
      newBody: changed ? outcome.body : null,
      edits: outcome.edits,
      applied: outcome.applied,
    });
    return run;
  },

  summary(items: SetItem[], runs: ItemRun[]) {
    const views = runs.map((run) => ({ ...(run.draft as DraftView), dropped: run.droppedBy }));
    return draftReport(items as unknown as DraftCase[], views);
  },
};
