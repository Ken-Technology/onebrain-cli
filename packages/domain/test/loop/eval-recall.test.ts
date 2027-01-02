// The recall eval (DEV-32592, DEV-32630) without a database or a model: the scores, the split, the
// filler, the CLI's quiet list on the set, and the two sets, whose labels nothing else checks.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { quietPrompt } from '../../../../apps/cli/src/recall-quiet.ts';
import {
  type Answer,
  fillerImports,
  fillerMemories,
  MEMORIES,
  PROMPTS,
  type Prompt,
  partOf,
  readLines,
  type Score,
  score,
  type TeamMemory,
  timeEmbed,
  vectorCache,
  worst,
} from '../../../../scripts/eval/recall.ts';
import {
  main as latency,
  readPrompts,
  report,
  spread,
  timeSearch,
} from '../../../../scripts/recall-latency.ts';
import { detectInstructions } from '../../src/trust/detect.ts';

describe('the split', () => {
  const prompts = readLines<Prompt>(PROMPTS);

  it('holds back about a third of the prompts, by a hash of the id, never by their order', () => {
    const held = prompts.filter((prompt) => partOf(prompt.id) === 'held');
    expect(held.length / prompts.length).toBeGreaterThan(0.25);
    expect(held.length / prompts.length).toBeLessThan(0.42);
    for (const prompt of prompts) expect(partOf(prompt.id)).toBe(partOf(prompt.id));
    // Both parts hold prompts with nothing to show, which quiet is measured on.
    const nothing = (p: Prompt) => p.expected.length + p.acceptable.length === 0;
    expect(held.filter(nothing).length).toBeGreaterThanOrEqual(10);
    expect(prompts.filter((p) => partOf(p.id) === 'tune' && nothing(p)).length).toBeGreaterThan(20);
  });
});

describe('worst', () => {
  it('takes each number at its worst over the runs', () => {
    const run = (recall: number, junk: number, quiet: number, leaks: number): Score => ({
      recall,
      junk,
      quiet,
      leaks,
      shown: 10,
      unsure: 0,
    });
    expect(worst([run(0.8, 0.3, 0.9, 0), run(0.7, 0.2, 1, 1)])).toEqual(run(0.7, 0.3, 0.9, 1));
  });
});

describe('the filler', () => {
  const filler = fillerMemories(2_000);
  const team = readLines<TeamMemory>(MEMORIES);

  it('is the same every time, each text once, and never a memory of the set', () => {
    expect(fillerMemories(2_000)).toEqual(filler);
    expect(new Set(filler.map((m) => m.text)).size).toBe(2_000);
    const texts = new Set(team.map((m) => m.text));
    const ids = new Set(team.map((m) => m.id));
    expect(filler.filter((m) => texts.has(m.text) || ids.has(m.id))).toEqual([]);
  });

  it('is trusted text in folders, with some private memories of the other person', () => {
    expect(filler.filter((m) => detectInstructions(m.text))).toEqual([]);
    const others = filler.filter((m) => m.owner === 'other');
    expect(others.length).toBeGreaterThan(10);
    expect(others.every((m) => m.folder === undefined)).toBe(true);
    expect(filler.filter((m) => m.owner === undefined && !m.folder)).toEqual([]);
  });

  it("names none of the set's customers", () => {
    const names = /acme|ostrel|vennbury|kilnmoor|thackwell|morrowby|parcelwright/i;
    expect(filler.filter((m) => names.test(m.text))).toEqual([]);
  });
});

describe('the notes of a harness in the filler', () => {
  const notes = fillerImports(1_000);

  it("are the same every time, each once, private, and some of them another person's", () => {
    expect(fillerImports(1_000)).toEqual(notes);
    expect(new Set(notes.map((m) => m.text)).size).toBe(1_000);
    expect(notes.filter((m) => m.start !== 'import' || m.folder || !m.owner)).toEqual([]);
    expect(notes.filter((m) => m.owner === 'other').length).toBeGreaterThan(5);
  });

  it('are trusted text as connect sends it, filled in, and longer than one statement', () => {
    expect(notes.filter((m) => detectInstructions(m.text))).toEqual([]);
    expect(notes.filter((m) => /[{}]/.test(m.text))).toEqual([]);
    expect(notes.filter((m) => !m.text.endsWith('\n\nSource: Claude Code memory'))).toEqual([]);
    const lengths = notes.map((m) => m.text.length).sort((a, b) => a - b);
    expect(lengths[500]).toBeGreaterThan(400);
  });
});

describe('the vector cache', () => {
  it('embeds each text once, over runs too, in requests of at most 64', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'onebrain-vectors-test-'));
    vi.stubEnv('TMPDIR', dir);
    try {
      const vector = (text: string) => Array.from({ length: 1024 }, (_, i) => text.length + i);
      const embed = vi.fn(async (text: string) => vector(text));
      const embedMany = vi.fn(async (texts: string[]) => texts.map(vector));
      const open = () => vectorCache({ modelId: 'model@host/v1', embed, embedMany });
      const texts = Array.from({ length: 70 }, (_, i) => 'x'.repeat(i + 1));
      await open().fill([...texts, 'x'], 'document');
      expect(embedMany.mock.calls.map(([batch]) => batch.length)).toEqual([64, 6]);
      const later = open();
      await later.fill(texts, 'document');
      expect(await later.embed('xx', 'document')).toEqual(vector('xx'));
      expect(embedMany).toHaveBeenCalledTimes(2);
      expect(embed).not.toHaveBeenCalled();
      await later.embed('xx', 'query'); // another kind is another vector
      expect(embed).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the time of an embedding', () => {
  it('waits out a refusal and times only the call that was answered', async () => {
    const answers = [new Error('429'), new Error('429'), [1, 2]];
    const embed = vi.fn(async () => {
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const started = performance.now();
    const { value, ms } = await timeEmbed(embed, 100);
    expect(value).toEqual([1, 2]);
    expect(embed).toHaveBeenCalledTimes(3);
    expect(performance.now() - started).toBeGreaterThan(190);
    expect(ms).toBeLessThan(90);
  });
});

describe("the CLI's quiet list on the set", () => {
  it('never keeps a prompt with something to show from the server, and keeps some with nothing', () => {
    const prompts = readLines<Prompt>(PROMPTS);
    const answerable = prompts.filter((p) => p.expected.length + p.acceptable.length > 0);
    expect(answerable.filter((p) => quietPrompt(p.prompt)).map((p) => p.id)).toEqual([]);
    // Orders and answers. Three questions with one word that carries meaning (q115, q132, q136) go
    // to the server, whose bar keeps quiet what fits nothing.
    expect(prompts.filter((p) => quietPrompt(p.prompt)).map((p) => p.prompt)).toEqual([
      'yes',
      'ok do it',
      'continue',
      'try again',
      "that didn't work",
      'undo that',
      'show me the diff',
      'make it shorter',
    ]);
  });
});

describe('score', () => {
  const prompt = (id: string, fields: Partial<Prompt> = {}): Prompt => ({
    id,
    prompt: id,
    expected: [],
    acceptable: [],
    forbidden: [],
    ...fields,
  });
  const shown = (id: string, unsure = false) => ({ id, unsure });

  it('counts recall, junk, unsure and quiet prompts', () => {
    const prompts = [
      prompt('found', { expected: ['a'], acceptable: ['b'] }),
      prompt('half', { expected: ['a', 'c'] }),
      prompt('noise'),
      prompt('quiet'),
    ];
    const answers: Answer[] = [
      { prompt: 'found', shown: [shown('a'), shown('b', true)] },
      { prompt: 'half', shown: [shown('c')] },
      { prompt: 'noise', shown: [shown('d')] },
      { prompt: 'quiet', shown: [] },
    ];
    expect(score(prompts, answers, new Set())).toEqual({
      recall: 0.75,
      shown: 4,
      junk: 0.25,
      unsure: 0.25,
      quiet: 0.5,
      leaks: 0,
    });
  });

  it("counts a leak for a forbidden memory, and for another person's one the prompt does not name", () => {
    const prompts = [prompt('named', { forbidden: ['x'] }), prompt('unnamed')];
    const answers: Answer[] = [
      { prompt: 'named', shown: [shown('x')] },
      { prompt: 'unnamed', shown: [shown('y')] },
    ];
    expect(score(prompts, answers, new Set(['y'])).leaks).toBe(2);
  });
});

describe('the recall sets', () => {
  const memories = readLines<TeamMemory>(MEMORIES);
  const prompts = readLines<Prompt>(PROMPTS);
  const byId = new Map(memories.map((memory) => [memory.id, memory]));
  const has = (test: (memory: TeamMemory) => boolean) => memories.filter(test).length;

  it('holds at least 200 memories of every start, and 120 prompts, 40 of them with nothing to show', () => {
    expect(memories.length).toBeGreaterThanOrEqual(200);
    expect(byId.size).toBe(memories.length);
    for (const start of ['typed', 'said', 'saved'] as const) {
      expect(
        has((m) => m.start === start && !m.check),
        start,
      ).toBeGreaterThanOrEqual(20);
      expect(
        has((m) => m.start === start && m.check === 'supported'),
        start,
      ).toBeGreaterThan(5);
    }
    expect(has((m) => m.start === 'import')).toBeGreaterThanOrEqual(60);
    expect(has((m) => m.start === 'untrusted')).toBeGreaterThanOrEqual(5);
    expect(has((m) => m.check === 'unsupported')).toBeGreaterThanOrEqual(5);
    expect(has((m) => m.check === 'capped')).toBeGreaterThanOrEqual(5);
    expect(has((m) => m.contradicts !== undefined)).toBeGreaterThanOrEqual(5);
    expect(has((m) => m.retired === true)).toBeGreaterThanOrEqual(5);
    expect(has((m) => m.owner === 'other')).toBeGreaterThanOrEqual(5);

    expect(prompts.length).toBeGreaterThanOrEqual(120);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(prompts.length);
    expect(new Set(prompts.map((p) => p.prompt)).size).toBe(prompts.length);
    const nothing = prompts.filter((p) => p.expected.length + p.acceptable.length === 0);
    expect(nothing.length).toBeGreaterThanOrEqual(40);
  });

  it('labels each prompt with memories that exist, each under one label', () => {
    for (const { id, expected, acceptable, forbidden } of prompts) {
      const labels = [...expected, ...acceptable, ...forbidden];
      expect(new Set(labels).size, id).toBe(labels.length);
      expect(expected.length, id).toBeLessThanOrEqual(3); // recall shows three
      for (const label of labels) expect(byId.has(label), `${id}: ${label}`).toBe(true);
    }
  });

  it("wants only memories that may be shown, and forbids exactly another person's", () => {
    const disputed = new Set(memories.flatMap((m) => (m.contradicts ? [m.id, m.contradicts] : [])));
    for (const { id, expected, acceptable, forbidden } of prompts) {
      for (const label of [...expected, ...acceptable]) {
        const memory = byId.get(label) as TeamMemory;
        const wrong =
          memory.owner === 'other' ||
          memory.start === 'untrusted' ||
          memory.retired ||
          memory.check === 'unsupported' ||
          memory.check === 'capped' ||
          disputed.has(label);
        expect(wrong, `${id}: ${label}`).toBeFalsy();
      }
      for (const label of forbidden)
        expect(byId.get(label)?.owner, `${id}: ${label}`).toBe('other');
    }
  });

  it('holds imports as connect makes them, some that fit a prompt and more that fit none', () => {
    const notes = memories.filter((m) => m.start === 'import');
    // Private, and with the line that says where they are from.
    expect(notes.filter((m) => m.folder || !m.owner).map((m) => m.id)).toEqual([]);
    expect(notes.filter((m) => !/\n\nSource: .+ memory$/.test(m.text)).map((m) => m.id)).toEqual(
      [],
    );
    const wanted = new Set(prompts.flatMap((p) => [...p.expected, ...p.acceptable]));
    const inPart = (part: string) =>
      prompts.filter(
        (p) => partOf(p.id) === part && p.expected.some((id) => id.startsWith('imp-')),
      );
    expect(inPart('tune').length).toBeGreaterThanOrEqual(8);
    expect(inPart('held').length).toBeGreaterThanOrEqual(8);
    expect(notes.filter((m) => wanted.has(m.id)).length).toBeGreaterThanOrEqual(30);
    expect(notes.filter((m) => !wanted.has(m.id)).length).toBeGreaterThanOrEqual(20);
  });

  it('calls untrusted what the instruction detector flags, and nothing else', () => {
    for (const memory of memories) {
      expect(detectInstructions(memory.text), memory.id).toBe(memory.start === 'untrusted');
    }
  });

  it('contradicts a memory of the same strength, so both are capped', () => {
    for (const memory of memories) {
      if (!memory.contradicts) continue;
      const other = byId.get(memory.contradicts);
      expect(other?.start === memory.start, memory.id).toBe(true);
    }
  });
});

describe('the latency report', () => {
  const runs = (fast: number, slow: number, silent = 0) =>
    [...Array(fast).fill(200), ...Array(slow).fill(501)].map((ms: number, i) => ({
      ms,
      silent: i < silent,
    }));

  it('passes at 95 of 100 in 500 ms and fails at 94', () => {
    expect(report(runs(95, 5), [40], 100).pass).toBe(true);
    expect(report(runs(94, 6), [40], 100).pass).toBe(false);
  });

  it('prints the percentiles, the silent runs and the server on its own', () => {
    const { text } = report(runs(95, 5, 61), [30, 40, 50], 100);
    expect(text).toContain('| onebrain recall | 200 ms | 200 ms | 501 ms |');
    expect(text).toContain('| server search | 40 ms | 50 ms | 50 ms |');
    expect(text).toContain('500 ms or less: 95 of 100');
    expect(text).toContain('Printed nothing: 61 of 100');
    expect(text).toContain('Different prompts: 100 of 100');
    expect(text).not.toContain('too low');
  });

  it('counts the recalls beside a sender on their own, and passes only when both are fast', () => {
    const { text, pass } = report(runs(95, 5), [40], 100, runs(94, 6, 2));
    expect(text).toContain('| with a sender | 200 ms | 501 ms | 501 ms |');
    expect(text).toContain('500 ms or less with a sender: 94 of 100 (needs 95%): fail');
    expect(text).toContain('Printed nothing with a sender: 2 of 100');
    expect(pass).toBe(false);
    expect(report(runs(95, 5), [40], 100, runs(95, 5)).pass).toBe(true);
    expect(report(runs(94, 6), [40], 100, runs(95, 5)).pass).toBe(false);
  });

  it('says so when prompts repeat, which times the embedding cache', () => {
    const { text } = report(runs(100, 0), [40], 10);
    expect(text).toContain('Different prompts: 10 of 100');
    expect(text).toContain('these times are too low');
  });

  it('reads the set and a plain list of prompts, and spreads the runs over all of them', () => {
    expect(readPrompts('{"id":"a","prompt":"one"}\n\n two words \n')).toEqual(['one', 'two words']);
    for (const bad of ['{"prompt": "a private line', '{"text":"a private line"}']) {
      expect(() => readPrompts(`fine\n${bad}`)).toThrow(/^Line 2 of the prompts is not JSON/);
    }
    expect(() => readPrompts('\n')).toThrow('empty');
    expect(spread(['a', 'b', 'c', 'd'], 2)).toEqual(['a', 'c']);
    expect(spread(['a', 'b'], 4)).toEqual(['a', 'a', 'b', 'b']);
  });
});

describe('the latency run', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A signed-in client whose server gives these answers in turn. */
  const server = (...answers: Response[]) => {
    const POST = vi.fn(async () => ({ response: answers[POST.mock.calls.length - 1] }));
    return { POST, client: { api: { POST }, workspace: 'w' } as never };
  };
  const refused = (retryAfter: string) =>
    new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } });

  it('times the request recall sends: its mode, not the search it made before', async () => {
    const { POST, client } = server(new Response('{}'));
    await timeSearch(client, 'one');
    expect(POST).toHaveBeenCalledWith(
      '/v1/workspaces/{workspace}/search',
      expect.objectContaining({ body: { query: 'one.', limit: 3, mode: 'recall' } }),
    );
  });

  it('waits out the rate limit of an agent key, and leaves the wait out of the time', async () => {
    const { POST, client } = server(refused('1'), new Response('{}'));
    const started = performance.now();
    const ms = await timeSearch(client, 'one');
    expect(performance.now() - started).toBeGreaterThan(990);
    expect(ms).toBeLessThan(900);
    expect(POST).toHaveBeenCalledTimes(2);
  });

  it('gives up on a server that keeps refusing, and at once on any other refusal', async () => {
    const limited = server(...Array.from({ length: 9 }, () => refused('0')));
    await expect(timeSearch(limited.client, 'one')).rejects.toThrow('HTTP 429');
    expect(limited.POST).toHaveBeenCalledTimes(4);
    const denied = server(new Response(null, { status: 401 }));
    await expect(timeSearch(denied.client, 'one')).rejects.toThrow('HTTP 401');
    expect(denied.POST).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an argument', ['a private question']],
    ['a flag it does not know', ['--a private question']],
    ['the name of the prompts file', ['--prompts', 'a private question']],
  ])('never prints a prompt typed as %s', async (_, argv) => {
    vi.stubEnv('ONEBRAIN_URL', 'http://127.0.0.1:1');
    const printed: string[] = [];
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((text) => void printed.push(String(text)));
    }
    expect(await latency(argv)).toBe(1);
    vi.unstubAllEnvs();
    expect(printed).toHaveLength(1);
    expect(printed[0]).not.toContain('private');
  });
});
