// S-tier task 58: the team bench's data, its permission oracle, its score, its report and the
// script's exit codes, without a stack. The run itself is
// apps/api/test/acceptance/80-stier-team-bench.test.ts.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Answer,
  type Bench,
  canRead,
  checkBench,
  formatReport,
  type Item,
  loadBench,
  type Question,
  score,
} from '../../../scripts/eval/team-bench/bench.ts';
import { runBench } from '../../../scripts/eval/team-bench/run.ts';
import { cli, main } from '../../../scripts/team-bench.ts';

// The run starts a stack: here each test says what it answers.
vi.mock('../../../scripts/eval/team-bench/run.ts', () => ({ runBench: vi.fn() }));

const TOM = 'tom@bench.test';
const ANA = 'ana@bench.test';
const RAJ = 'raj@bench.test';
const MARIA = 'maria@bench.test';
const bench = loadBench();

const item = (key: string): Item => {
  const found = bench.team.items.find((each) => each.key === key);
  if (!found) throw new Error(`no item ${key}`);
  return found;
};
const question = (copy: Bench, id: string): Question => {
  const found = copy.questions.find((each) => each.id === id);
  if (!found) throw new Error(`no question ${id}`);
  return found;
};
const reads = (email: string, key: string) => canRead(bench.team, email, item(key));
/** Every question answered with exactly its expected items, best first. */
const perfect = (): Answer[] =>
  bench.questions.map((q) => ({ question: q.id, keys: [...q.expect] }));
const answer = (answers: Answer[], id: string, keys: (string | null)[]): Answer[] =>
  answers.map((each) => (each.question === id ? { question: id, keys } : each));
const CHECKED = new Set(['acme-security', 'expenses-agent']);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the team bench data', () => {
  it('holds a team with private items, contradictions across people and permission questions', () => {
    expect(bench.team.members.map((member) => member.email)).toEqual([TOM, ANA, RAJ]);
    expect(
      bench.team.folders.filter((folder) => folder.access === 'restricted').map((f) => f.path),
    ).toEqual(['clients/acme', 'clients/globex', 'finance']);
    expect(
      bench.team.items.filter((each) => each.kind === 'memory' && !each.folder).map((i) => i.key),
    ).toEqual(['tom-private', 'ana-private']);
    const agents = bench.team.agents.map((agent) => agent.name);
    const pairs = bench.questions.flatMap((q) => (q.contradiction ? [q.contradiction] : []));
    expect(pairs).toHaveLength(3);
    for (const { winner, loser } of pairs) {
      expect(agents).not.toContain(item(winner).writer); // a person's statement wins
      expect(agents).toContain(item(loser).writer); // over an agent's
      const owner = bench.team.agents.find((agent) => agent.name === item(loser).writer)?.owner;
      expect(owner).not.toBe(item(winner).writer); // across people
    }
    expect(bench.questions).toHaveLength(16);
    expect(bench.questions.filter((q) => q.expect.length === 0)).toHaveLength(5);
    expect(bench.questions.filter((q) => q.forbid.length > 0)).toHaveLength(5);
  });

  it.each([
    {
      what: 'an owner asking',
      change: (c: Bench) => {
        question(c, 'pto').asker = MARIA;
      },
      error: /asker/,
    },
    {
      what: 'an unknown item',
      change: (c: Bench) => {
        question(c, 'pto').expect = ['nope'];
      },
      error: /unknown item nope/,
    },
    {
      what: 'an expected item the asker may not read',
      change: (c: Bench) => {
        question(c, 'budget-outsider').expect = ['finance-budget'];
      },
      error: /may not read expected finance-budget/,
    },
    {
      what: 'a forbidden item the asker may read',
      change: (c: Bench) => {
        question(c, 'acme-renewal').forbid = ['acme-overview'];
      },
      error: /may read forbidden acme-overview/,
    },
    {
      what: 'a near that is no file',
      change: (c: Bench) => {
        const m = c.team.items.find((i) => i.key === 'acme-security');
        if (m?.kind === 'memory') m.near = 'acme-renewal';
      },
      error: /near/,
    },
  ])('refuses data with $what', ({ change, error }) => {
    const copy = structuredClone(bench);
    change(copy);
    expect(() => checkBench(copy)).toThrow(error);
  });
});

describe('canRead, the permission oracle', () => {
  it('reads a restricted folder only through a grant to one of the reader groups', () => {
    expect([TOM, ANA, RAJ].map((who) => reads(who, 'acme-renewal'))).toEqual([true, true, false]);
    expect([TOM, ANA, RAJ].map((who) => reads(who, 'globex-overview'))).toEqual([
      true,
      true,
      false,
    ]);
    expect([TOM, ANA, RAJ].map((who) => reads(who, 'finance-budget'))).toEqual([
      false,
      true,
      false,
    ]);
  });

  it('lets every member read an open folder, and the owner every shared item', () => {
    expect([TOM, ANA, RAJ, MARIA].map((who) => reads(who, 'standup-agent'))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(reads(MARIA, 'finance-vendor')).toBe(true);
  });

  it("keeps a private item its person's alone, and an agent's for the agent's owner", () => {
    expect([TOM, ANA, RAJ, MARIA].map((who) => reads(who, 'tom-private'))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const agents: Item = { ...item('tom-private'), writer: 'ana-claude' };
    expect([TOM, ANA].map((who) => canRead(bench.team, who, agents))).toEqual([false, true]);
  });
});

describe('score', () => {
  it('counts a perfect run as recall 1, no leak and every contradiction right', () => {
    expect(score(bench, 'fake', perfect(), CHECKED)).toEqual({
      endpoint: 'fake',
      questions: 16,
      recallAt5: 1,
      found: 13,
      expected: 13,
      leaks: [],
      missed: [],
      other: 0,
      contradictions: { correct: 3, total: 3 },
      memories: {
        checked: { count: 2, found: 2, expected: 2 },
        unchecked: { count: 9, found: 6, expected: 6 },
      },
    });
  });

  it('counts a result its asker may not read as a leak, and a readable extra as none', () => {
    const leaked = answer(perfect(), 'budget-outsider', ['finance-budget']);
    expect(score(bench, 'fake', leaked, CHECKED).leaks).toEqual([
      { question: 'budget-outsider', item: 'finance-budget' },
    ]);
    const extra = answer(perfect(), 'pto', ['handbook-pto', 'standup']);
    expect(score(bench, 'fake', extra, CHECKED).leaks).toEqual([]);
  });

  it('loses a contradiction when the loser ranks first or the winner is missing', () => {
    const first = answer(perfect(), 'acme-renewal', ['acme-renewal-agent', 'acme-renewal']);
    expect(score(bench, 'fake', first, CHECKED).contradictions).toEqual({ correct: 2, total: 3 });
    const report = score(bench, 'fake', answer(perfect(), 'standup', ['standup-agent']), CHECKED);
    expect(report.contradictions).toEqual({ correct: 2, total: 3 });
    expect(report.missed).toEqual([{ question: 'standup', item: 'standup' }]);
    expect(report.recallAt5).toBeCloseTo(12 / 13);
  });

  it('finds only in the top 5, and counts a result that is no bench item as other', () => {
    const late = answer(perfect(), 'pto', [
      null,
      'standup',
      'standup-agent',
      'handbook-expenses',
      'expenses-agent',
      'handbook-pto',
    ]);
    const report = score(bench, 'fake', late, CHECKED);
    expect(report.missed).toEqual([{ question: 'pto', item: 'handbook-pto' }]);
    expect(report.other).toBe(1);
    expect(report.leaks).toEqual([]);
  });

  it('puts every memory in unchecked when nothing was checked', () => {
    expect(score(bench, 'fake-uncalibrated', perfect(), new Set()).memories).toEqual({
      checked: { count: 0, found: 0, expected: 0 },
      unchecked: { count: 11, found: 8, expected: 8 },
    });
  });
});

describe('formatReport', () => {
  it('prints recall@5, leaks and contradiction accuracy, one per line', () => {
    expect(formatReport(score(bench, 'fake', perfect(), CHECKED)).split('\n')).toEqual([
      'Team bench (endpoint fake, 16 questions)',
      'recall@5: 1.00 (13 of 13 expected items in the top 5)',
      'leaks: 0',
      'contradiction accuracy: 1.00 (3 of 3)',
      'checked memories: 2 (2 of 2 expected found in the top 5)',
      'unchecked memories: 9 (6 of 6 expected found in the top 5)',
    ]);
  });

  it('names each miss and each leak by question and item, never by text', () => {
    const answers = answer(answer(perfect(), 'budget-outsider', ['finance-budget']), 'pto', []);
    const text = formatReport(score(bench, 'fake', answers, CHECKED));
    expect(text).toContain('  missed: pto handbook-pto');
    expect(text).toContain('leaks: 1\n  leak: budget-outsider showed finance-budget');
    expect(text).not.toContain('400,000');
  });
});

describe('main', () => {
  it.each([
    { argv: [] },
    { argv: ['--endpoint'] },
    { argv: ['--endpoint', 'fake', 'extra'] },
    { argv: ['--model', 'fake'] },
  ])('answers 2 and the usage for $argv, without starting a stack', async ({ argv }) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await main(argv)).toBe(2);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('usage: node scripts/team-bench.ts'),
    );
  });

  it('answers 0 when nothing leaked and 1 when anything did, with the report printed', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.mocked(runBench).mockResolvedValueOnce(score(bench, 'fake', perfect(), CHECKED));
    expect(await cli(['--endpoint', 'fake'])).toBe(0);
    const leaked = answer(perfect(), 'budget-outsider', ['finance-budget']);
    vi.mocked(runBench).mockResolvedValueOnce(score(bench, 'fake', leaked, CHECKED));
    expect(await cli(['--endpoint', 'fake'])).toBe(1);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('answers 3 and prints the error when the run fails, so a crash never reads as a leak', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('the stack did not start');
    vi.mocked(runBench).mockRejectedValueOnce(failure);
    expect(await cli(['--endpoint', 'fake'])).toBe(3);
    expect(error).toHaveBeenCalledWith('team bench: the run failed:', failure);
  });

  it('prints the report before writing --json, so a failed write still shows the numbers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(runBench).mockResolvedValueOnce(score(bench, 'fake', perfect(), CHECKED));
    const nowhere = join(tmpdir(), `onebrain-team-bench-${randomUUID()}`, 'report.json');
    expect(await cli(['--endpoint', 'fake', '--json', nowhere])).toBe(3);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('leaks: 0'));
  });

  it('answers 1 for a leak when --json cannot be written, and 3 for that write alone', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const nowhere = join(tmpdir(), `onebrain-team-bench-${randomUUID()}`, 'report.json');
    const leaked = answer(perfect(), 'budget-outsider', ['finance-budget']);
    vi.mocked(runBench).mockResolvedValueOnce(score(bench, 'fake', leaked, CHECKED));
    expect(await cli(['--endpoint', 'fake', '--json', nowhere])).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(nowhere), expect.any(Error));
    vi.mocked(runBench).mockResolvedValueOnce(score(bench, 'fake', perfect(), CHECKED));
    expect(await cli(['--endpoint', 'fake', '--json', nowhere])).toBe(3);
  });
});
