// DEV-32614: the verifier compares a memory only with memories that everyone who sees it sees, so
// its verdict tells nobody of a hidden one. Alice is in the rule about pay, Carol in the one about
// Acme (access-rules/audience.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyMemory } from '../../src/verify/memory.ts';
import { twoAudiences } from '../access-rules/audience.ts';
import { axisVector, type LoopFixture, loopFixture } from '../loop/helpers.ts';
import { addMemory } from '../loop/propose-helpers.ts';

let fx: LoopFixture;
let who: Awaited<ReturnType<typeof twoAudiences>>;
beforeAll(async () => {
  fx = await loopFixture({ calibrated: true });
  who = await twoAudiences(fx);
});
afterAll(() => fx?.close());
beforeEach(() => {
  fx.provider.calls.length = 0;
  fx.provider.script([{ answer: { supported: false, confidence: 0.9, reason: 'It says 90k.' } }]);
});

/** A memory of Alice's session in clients/acme, decided by the check, at `vector`. */
const memory = async (text: string, vector: number[], rules: string[] | 'unsure', tier = 2) => {
  fx.vectors.set(text, vector);
  const id = await addMemory(fx, text);
  await fx.sql`update memories set source_tier = ${tier} where id = ${id}`;
  await who.cameFrom(id, who.alice);
  await who.decide(id, text, rules);
  await fx.index({ kind: 'memory', id }, vector);
  return id;
};
/** One as an agent saves it, waiting for the verifier. Its own quote is taken out: it says nothing. */
const saved = async (text: string, vector: number[], rules: string[] | 'unsure') => {
  const id = await memory(text, vector, rules, 4);
  await fx.sql`update memories set verify_state = 'waiting' where id = ${id}`;
  await fx.sql`delete from memory_evidence where memory_id = ${id}`;
  return id;
};
const check = async (id: string) => {
  await verifyMemory(fx.deps, { workspaceId: fx.kenso, memoryId: id });
  const [row] = await fx.sql`select verify_state as state from memories where id = ${id}`;
  return row?.state;
};
const verdictOf = async (id: string) => {
  const [row] = await fx.sql`
    select verify_state as state, verifier_confidence as confidence, verified_at
      from memories where id = ${id}`;
  return row && { ...row };
};

describe('verifyMemory and the access rules', () => {
  it('checks a memory everyone sees against none that a rule hides from Carol', async () => {
    await memory('Dana is paid 90k.', axisVector(400), [who.pay]);
    const open = await saved('Dana is paid 70k.', axisVector(400, 0.2), []);
    expect(await check(open)).toBe('no_evidence');
    expect(fx.provider.calls).toHaveLength(0);
    // Carol reads the verdict with the memory.
    expect((await who.read(who.carol, open))?.verification).toBe('no_evidence');
  });

  it("checks a memory of Alice's rule against what all its readers see, open ones included", async () => {
    await memory('Omar is paid 90k.', axisVector(410), [who.pay]);
    await memory('Omar is paid monthly.', axisVector(410, 0.1), []);
    await memory('Omar is paid by Acme.', axisVector(410, 0.15), [who.acme]);
    const ruled = await saved('Omar is paid 70k.', axisVector(410, 0.2), [who.pay]);
    expect(await check(ruled)).toBe('unsupported');
    const asked = String(fx.provider.calls[0]?.messages[0]?.content);
    expect(asked).toContain('90k');
    expect(asked).toContain('monthly');
    expect(asked).not.toContain('Acme.');
  });

  it("checks one that waits for its check against none of its person's hidden ones: it may open yet", async () => {
    await memory('Lena is paid 90k.', axisVector(420), 'unsure');
    const waiting = await saved('Lena is paid 70k.', axisVector(420, 0.2), 'unsure');
    await fx.sql`update memory_access set state = 'pending', attempts = 0 where memory_id = ${waiting}`;
    expect(await check(waiting)).toBe('no_evidence');
    expect(fx.provider.calls).toHaveLength(0);
  });

  it("checks an unsure one against none of its person's hidden ones: a person may open it yet", async () => {
    await memory('Ines is paid 90k.', axisVector(430), 'unsure');
    const unsure = await saved('Ines is paid 70k.', axisVector(430, 0.2), 'unsure');
    expect(await check(unsure)).toBe('no_evidence');
    expect(fx.provider.calls).toHaveLength(0);
  });

  it('checks an overruled one it is unsure about again only by the rules it keeps', async () => {
    await memory('Bo is paid 90k.', axisVector(440), [who.pay]);
    await memory('Bo got a bonus.', axisVector(440, 0.1), 'unsure');
    const text = 'Bo is paid 70k.';
    const overruled = await saved(text, axisVector(440, 0.2), [who.pay]);
    await fx.sql`
      update memory_access set state = 'overruled', overruled_rules = array[${who.pay}]::uuid[]
       where memory_id = ${overruled}`;
    await who.decide(overruled, text, 'unsure');
    expect((await who.stored(overruled))?.keys).toEqual([who.pay, fx.a]);
    expect(await check(overruled)).toBe('unsupported');
    const asked = String(fx.provider.calls[0]?.messages[0]?.content);
    expect(asked).toContain('90k');
    expect(asked).not.toContain('bonus');
  });

  it('drops a verdict when the memory was opened while the model answered', async () => {
    await memory('Kai is paid 90k.', axisVector(450), [who.pay]);
    const text = 'Kai is paid 70k.';
    const ruled = await saved(text, axisVector(450, 0.2), [who.pay]);
    const complete = fx.provider.complete.bind(fx.provider);
    const spy = vi.spyOn(fx.provider, 'complete').mockImplementationOnce(async (...args) => {
      await who.decide(ruled, text, []);
      return complete(...args);
    });
    try {
      expect(await check(ruled)).toBe('waiting');
    } finally {
      spy.mockRestore();
    }
    expect(fx.provider.calls).toHaveLength(1);
    expect((await who.read(who.carol, ruled))?.verification).toBe('waiting');
    // The next check compares it with what Carol sees too: nothing.
    expect(await check(ruled)).toBe('no_evidence');
    expect(fx.provider.calls).toHaveLength(1);
  });

  it('takes a verdict back when the memory opens, and Carol reads only that of the next check', async () => {
    await memory('Mia is paid 90k.', axisVector(460), [who.pay]);
    const text = 'Mia is paid monthly.';
    const ruled = await saved(text, axisVector(460, 0.2), [who.pay]);
    expect(await check(ruled)).toBe('unsupported');
    expect((await who.read(who.alice, ruled))?.verification).toBe('unsupported');
    expect(await who.read(who.carol, ruled)).toBeNull();

    await who.decide(ruled, text, []);
    expect((await who.read(who.carol, ruled))?.verification).toBe('waiting');
    expect(await verdictOf(ruled)).toEqual({
      state: 'waiting',
      confidence: null,
      verified_at: null,
    });

    await memory('Mia gets her pay each month.', axisVector(460, 0.1), []);
    fx.provider.script([{ answer: { supported: true, confidence: 0.9, reason: 'It says so.' } }]);
    expect(await check(ruled)).toBe('supported');
    const asked = String(fx.provider.calls.at(-1)?.messages[0]?.content);
    expect(asked).toContain('each month');
    expect(asked).not.toContain('90k');
    expect((await who.read(who.carol, ruled))?.verification).toBe('supported');
  });

  it('keeps a verdict when only fewer people see the memory, and leaves tier 1 to 3 with none', async () => {
    const [narrowed, other, trusted] = ['Zoe is paid 1k.', 'Zoe is paid 2k.', 'Zoe is paid 3k.'];
    const verdict = (id: string) => fx.sql`
      update memories set verify_state = 'supported', verifier_confidence = 0.9, verified_at = now()
       where id = ${id}`;
    const a = await saved(narrowed, axisVector(470), []);
    await verdict(a);
    await who.decide(a, narrowed, [who.pay]);
    expect(await verdictOf(a)).toMatchObject({ state: 'supported', confidence: 0.9 });
    await who.decide(a, narrowed, [who.pay, who.acme]);
    expect(await verdictOf(a)).toMatchObject({ state: 'supported' });

    // From Alice's rule to Carol's: not fewer people, but other ones.
    const b = await saved(other, axisVector(473), [who.pay]);
    await verdict(b);
    await who.decide(b, other, [who.acme]);
    expect(await verdictOf(b)).toMatchObject({ state: 'waiting', confidence: null });

    const c = await memory(trusted, axisVector(476), [who.pay], 3);
    await verdict(c);
    await who.decide(c, trusted, []);
    expect(await verdictOf(c)).toMatchObject({ state: null, confidence: null });
  });
});
