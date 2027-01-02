import { loadEnv, MODEL_BY_KIND_KINDS } from '@onebrain/core';
import { MODEL_JOB_KINDS } from '@onebrain/db';
import { expect, it } from 'vitest';
import { entryForKind } from '../../src/models/by-kind.ts';

const entry = (name: string) => ({
  name,
  url: 'https://models.example.com/v1',
  shape: 'openai',
  model: 'test-model',
  batch: 'none',
  prices: { input: 1, cachedInput: 0.1, output: 2 },
});
const envOf = (names?: Record<string, string>) =>
  loadEnv({
    MODEL_ENDPOINTS: JSON.stringify([entry('main'), entry('small')]),
    MODEL_DEFAULT: 'main',
    ...(names ? { MODEL_BY_KIND: JSON.stringify(names) } : {}),
  });

it('takes every job kind the usage table has, and no other', () => {
  expect([...MODEL_BY_KIND_KINDS].sort()).toEqual([...MODEL_JOB_KINDS].sort());
});

it('answers the entry the setting names for a kind, and none for another kind, no kind, access or no setting', () => {
  const env = envOf({ dream: 'small', access: 'small' });
  expect(entryForKind(env, 'dream')).toBe('small');
  expect(entryForKind(env, 'merge')).toBeUndefined();
  expect(entryForKind(env, undefined)).toBeUndefined();
  expect(entryForKind(env, 'access')).toBeUndefined();
  expect(entryForKind(envOf(), 'dream')).toBeUndefined();
});
