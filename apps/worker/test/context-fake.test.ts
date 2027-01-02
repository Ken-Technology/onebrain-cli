import { loadEnv } from '@onebrain/core';
import { createEmbedder } from '@onebrain/domain';
import { describe, expect, it } from 'vitest';
import { fakeEmbedding, getEmbedder } from '../src/embed.ts';

const LINE = 'Context: overview in clients acme\n\n';

describe('the fake embedders and the context line', () => {
  it('give a prefixed text the vector of its bare text, in the worker and in the API', async () => {
    const worker = getEmbedder({ EMBEDDINGS: 'fake' });
    expect(await worker.embed(`${LINE}Acme renewal`, 'document')).toEqual(
      fakeEmbedding('Acme renewal'),
    );
    const api = createEmbedder(loadEnv({ EMBEDDINGS: 'fake' }));
    expect(await api(`${LINE}Acme renewal`, 'document')).toEqual({
      embedding: fakeEmbedding('Acme renewal'),
      modelId: 'fake',
    });
    // A text without the line is hashed as it is.
    expect(await worker.embed('Acme renewal', 'query')).toEqual(fakeEmbedding('Acme renewal'));
  });
});
