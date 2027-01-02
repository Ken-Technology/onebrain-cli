import { expect, it, vi } from 'vitest';
import { embedForSave } from '../../src/memories/embed-save.ts';
import type { Ctx } from '../../src/types.ts';

// Task 20 turned FORGOTTEN_CHECK_ON on, so vectorNeeded() is true (memories/forgotten-check.test.ts).
it('embeds nothing while no check needs the vector', async () => {
  const embed = vi.fn();
  const none = false;
  expect(await embedForSave({ embed } as unknown as Ctx, 'w', 'Acme pays yearly', none)).toBeNull();
  expect(embed).not.toHaveBeenCalled();
});

it('embeds the save as a document once a check needs it, and gives null when the embedder fails', async () => {
  const embed = vi.fn(async () => ({ embedding: [1, 0], modelId: 'test-model' }));
  expect(await embedForSave({ embed } as unknown as Ctx, 'w', 'Acme pays yearly', true)).toEqual({
    embedding: [1, 0],
    modelId: 'test-model',
  });
  expect(embed).toHaveBeenCalledWith('Acme pays yearly', 'document', 'w');
  const down = { embed: async () => null } as unknown as Ctx;
  expect(await embedForSave(down, 'w', 'x', true)).toBeNull();
  const broken = {
    embed: async () => {
      throw new Error('worker down');
    },
  } as unknown as Ctx;
  expect(await embedForSave(broken, 'w', 'x', true)).toBeNull();
});
