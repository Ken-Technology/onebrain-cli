// The acceptance harness empties the database while the image's worker may still run a job of the
// file before: a deadlock there is retried, anything else is thrown at once. No database here.
import { expect, it, vi } from 'vitest';
import { retryOnDeadlock } from './acceptance/helpers.ts';

const failing = (code: string) => Object.assign(new Error('refused'), { code });

it('runs again after a deadlock and answers once the statement gets through', async () => {
  const run = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(failing('40P01'))
    .mockRejectedValueOnce(failing('40P01'))
    .mockResolvedValue('done');
  await expect(retryOnDeadlock(run, { tries: 10, waitMs: 0 })).resolves.toBe('done');
  expect(run).toHaveBeenCalledTimes(3);
});

it('runs again after a lock timeout too', async () => {
  const run = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(failing('55P03'))
    .mockResolvedValue();
  await expect(retryOnDeadlock(run, { tries: 10, waitMs: 0 })).resolves.toBeUndefined();
  expect(run).toHaveBeenCalledTimes(2);
});

it('throws any other error at once', async () => {
  const run = vi.fn<() => Promise<void>>().mockRejectedValue(failing('42P01'));
  await expect(retryOnDeadlock(run, { tries: 10, waitMs: 0 })).rejects.toMatchObject({
    code: '42P01',
  });
  expect(run).toHaveBeenCalledTimes(1);
});

it('gives up after its tries and throws the last deadlock', async () => {
  const run = vi.fn<() => Promise<void>>().mockRejectedValue(failing('40P01'));
  await expect(retryOnDeadlock(run, { tries: 10, waitMs: 0 })).rejects.toMatchObject({
    code: '40P01',
  });
  expect(run).toHaveBeenCalledTimes(10);
});
