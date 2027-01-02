import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Json, rest, type Stack, setupKenso, startStack } from './helpers.ts';

// D34, second sentence: the personal-data rules add IBANs and US Social Security numbers.
const TEXT = 'Acme pays into DE89 3704 0044 0532 0130 00; the contact SSN is 123-45-6789.';
const MASKED = 'Acme pays into [redacted:iban]; the contact SSN is [redacted:ssn].';

describe('80-stier pii-rules: IBANs and Social Security numbers are masked', () => {
  let stack: Stack;
  let admin = '';
  let a = '';
  beforeAll(async () => {
    stack = await startStack();
    ({ admin, a } = await setupKenso(stack));
  });
  afterAll(() => stack?.stop());

  it('a memory with an IBAN and an SSN is stored masked and audited with both counts', async () => {
    const saved = await rest(stack, a).post('memories', { text: TEXT });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.text).toBe(MASKED);
    const read = await rest(stack, a).get(`memories/${saved.body.id}`);
    expect(read.status).toBe(200);
    expect(read.body.text).toBe(MASKED);
    const audit = await rest(stack, admin).get('audit?action=memory.create');
    expect(audit.status).toBe(200);
    const event = audit.body.data.find((item: Json) => item.resourceId === saved.body.id);
    expect(event?.detail.redacted).toEqual({ iban: 1, ssn: 1 });
  });

  it('a file with an IBAN and an SSN is stored masked', async () => {
    const path = 'clients/acme/bank.md';
    const put = await rest(stack, a).put('files', { path, body: TEXT, baseVersion: 0 });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.body).toBe(MASKED);
    const read = await rest(stack, a).get(`files?path=${encodeURIComponent(path)}`);
    expect(read.status).toBe(200);
    expect(read.body.body).toBe(MASKED);
  });
});
