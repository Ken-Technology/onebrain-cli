import { afterAll, beforeAll, expect, it } from 'vitest';
import { createKey } from '../../src/agents/keys.ts';
import { redactForReader, storable } from '../../src/loop/extract.ts';
import { type Fixture, setup } from '../improvements/fixture.ts';

// The loop's two helpers call redact(); this proves they mask a One Brain key once redact() knows
// it. No loop file is edited, and no model is called: both helpers are pure.
let fx: Fixture;
let key = ''; // minted by createKey: never a literal in this file

beforeAll(async () => {
  fx = await setup();
  key = (await createKey(fx.ctx, fx.asA, { agentId: fx.agentId })).key;
});
afterAll(() => fx?.close());

it('storable masks a key in loop text that is kept', () => {
  expect(storable(`Deploy with ${key} on Fridays`)).toBe(
    'Deploy with [redacted:secret] on Fridays',
  );
});

it('redactForReader masks a key in loop text that keeps its links', () => {
  expect(redactForReader(`See [the runbook](https://example.com/run) and use ${key}`)).toBe(
    'See [the runbook](https://example.com/run) and use [redacted:secret]',
  );
});

it('refuses loop text where a mark of emphasis hides a key from the redactor but not from a reader', () => {
  // `**` four characters into the secret: the stored text holds no whole key, the rendered page does.
  const split = `${key.slice(0, 20)}**${key.slice(20)}`;
  expect(redactForReader(`use ${split} today`)).toBeNull();
  expect(storable(`use ${split} today`)).toBe('');
});
