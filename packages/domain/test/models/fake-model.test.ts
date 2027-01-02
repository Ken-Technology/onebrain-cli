import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type FakeModel, fakeModelClient, startFakeModel } from './fake-model.ts';

// Built at run time from parts: never a secret-shaped literal in a file.
const KEY = ['fake', 'model', 'key'].join('-');

let model: FakeModel;
beforeAll(async () => {
  model = await startFakeModel();
});
afterAll(() => model.stop());
beforeEach(() => model.reset());

async function send(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${model.url}${path}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}
const json = (text: string): unknown => JSON.parse(text);
const lines = (text: string): unknown[] =>
  text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);
const chat = { model: 'm', messages: [{ role: 'user', content: 'x' }] };

describe('chat completions', () => {
  it('answers from the script in order, then { items: [] }, with usage by the fixed rule', async () => {
    const first = { items: [{ text: 'a' }] };
    await model.script([{ answer: first }, { text: 'plain words' }]);
    const body = {
      model: 'm',
      messages: [
        { role: 'system', content: 'abcd' },
        { role: 'user', content: 'efghijkl' },
      ],
    };
    const answers: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      answers.push(json((await send('POST', '/v1/chat/completions', body)).text));
    }
    expect(answers).toMatchObject([
      {
        object: 'chat.completion',
        model: 'm',
        choices: [
          { message: { role: 'assistant', content: JSON.stringify(first), refusal: null } },
        ],
        usage: {
          prompt_tokens: 3,
          completion_tokens: Math.ceil(JSON.stringify(first).length / 4),
          prompt_tokens_details: { cached_tokens: 0 },
        },
      },
      { choices: [{ message: { content: 'plain words' } }], usage: { completion_tokens: 3 } },
      { choices: [{ message: { content: '{"items":[]}' } }] },
    ]);
  });

  it('turns failure steps into statuses, and a timeout or hang step into no answer', async () => {
    await model.script([
      { fail: 'unauthorized' },
      { fail: 'rate_limited' },
      { fail: 'server' },
      { status: 422 },
      { refusal: 'no' },
    ]);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await send('POST', '/v1/chat/completions', chat)).status);
    }
    expect(statuses).toEqual([401, 429, 503, 422]);
    expect(json((await send('POST', '/v1/chat/completions', chat)).text)).toMatchObject({
      choices: [{ message: { content: null, refusal: 'no' } }],
    });

    await model.script([{ hang: true }, { fail: 'timeout' }]);
    for (let i = 0; i < 2; i += 1) {
      await expect(
        fetch(`${model.url}/v1/chat/completions`, {
          method: 'POST',
          body: JSON.stringify(chat),
          signal: AbortSignal.timeout(200),
        }),
      ).rejects.toThrow();
    }
    expect((await send('POST', '/v1/chat/completions', chat)).status).toBe(200);
  });

  it('answers 503 under /down and takes no step', async () => {
    await model.script([{ answer: { items: [{ text: 'kept' }] } }]);
    expect((await send('POST', '/down/v1/chat/completions', chat)).status).toBe(503);
    expect((await send('POST', '/down/v1/messages', chat)).status).toBe(503);
    expect(json((await send('POST', '/v1/chat/completions', chat)).text)).toMatchObject({
      choices: [{ message: { content: '{"items":[{"text":"kept"}]}' } }],
    });
    expect((await model.calls()).map((call) => call.route)).toEqual([
      'POST /down/v1/chat/completions',
      'POST /down/v1/messages',
      'POST /v1/chat/completions',
    ]);
  });

  it('records each call with its model and messages, and only whether a key was sent', async () => {
    await send(
      'POST',
      '/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      { authorization: `Bearer ${KEY}`, 'x-extra': 'yes' },
    );
    await send(
      'POST',
      '/v1/messages',
      {
        model: 'c',
        max_tokens: 10,
        system: 'sys',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      },
      { 'x-api-key': KEY },
    );
    const calls = await model.calls();
    expect(calls).toMatchObject([
      {
        route: 'POST /v1/chat/completions',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        customId: null,
        bearer: true,
        apiKey: false,
        headers: { 'x-extra': 'yes' },
      },
      {
        route: 'POST /v1/messages',
        model: 'c',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hello' },
        ],
        bearer: false,
        apiKey: true,
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain(KEY);
  });
});

describe('messages', () => {
  it('answers text blocks, a refusal as its stop reason, and errors in the Messages shape', async () => {
    await model.script([{ answer: { ok: true } }, { refusal: 'no' }, { status: 529 }]);
    const body = {
      model: 'c',
      max_tokens: 100,
      system: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
    };
    const answer = await send('POST', '/v1/messages', body);
    const refusal = await send('POST', '/v1/messages', body);
    const overloaded = await send('POST', '/v1/messages', body);
    expect(json(answer.text)).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'c',
      content: [{ type: 'text', text: '{"ok":true}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0 },
    });
    expect(json(refusal.text)).toMatchObject({ content: [], stop_reason: 'refusal' });
    expect(overloaded.status).toBe(529);
    expect(json(overloaded.text)).toMatchObject({
      type: 'error',
      error: { type: 'overloaded_error' },
    });
  });
});

describe('OpenAI batch files', () => {
  it('stays in progress until finished, then splits the items into an output and an error file', async () => {
    await model.script([{ answer: { n: 1 } }, { fail: 'server' }]);
    const requests = ['one', 'two'].map((content, i) => ({
      custom_id: `x-${i + 1}`,
      method: 'POST',
      url: '/v1/chat/completions',
      body: { model: 'm', messages: [{ role: 'user', content }] },
    }));
    const form = new FormData();
    form.append('purpose', 'batch');
    form.append(
      'file',
      new Blob([requests.map((line) => JSON.stringify(line)).join('\n')]),
      'batch.jsonl',
    );
    const uploaded = await fetch(`${model.url}/v1/files`, {
      method: 'POST',
      body: form,
      headers: { authorization: `Bearer ${KEY}` },
    });
    const file = (await uploaded.json()) as { id: string };
    expect(file).toMatchObject({ object: 'file', purpose: 'batch', filename: 'batch.jsonl' });

    const created = await send(
      'POST',
      '/v1/batches',
      { input_file_id: file.id, endpoint: '/v1/chat/completions', completion_window: '24h' },
      { authorization: `Bearer ${KEY}` },
    );
    expect(json(created.text)).toMatchObject({
      object: 'batch',
      status: 'in_progress',
      output_file_id: null,
      request_counts: { total: 2, completed: 0, failed: 0 },
    });
    const { id } = json(created.text) as { id: string };
    expect(json((await send('GET', `/v1/batches/${id}`)).text)).toMatchObject({
      status: 'in_progress',
    });
    const items = (await model.calls()).filter((call) => call.customId !== null);
    expect(items).toMatchObject([
      {
        route: 'POST /v1/chat/completions',
        customId: 'x-1',
        model: 'm',
        messages: [{ role: 'user', content: 'one' }],
        bearer: true,
      },
      { route: 'POST /v1/chat/completions', customId: 'x-2' },
    ]);

    await model.finishBatches();
    const done = json((await send('GET', `/v1/batches/${id}`)).text) as {
      output_file_id: string;
      error_file_id: string;
    };
    expect(done).toMatchObject({
      status: 'completed',
      request_counts: { total: 2, completed: 1, failed: 1 },
    });
    const output = await send('GET', `/v1/files/${done.output_file_id}/content`);
    expect(lines(output.text)).toMatchObject([
      {
        custom_id: 'x-1',
        response: {
          status_code: 200,
          body: {
            choices: [{ message: { content: '{"n":1}' } }],
            usage: { prompt_tokens: 1, completion_tokens: 2 },
          },
        },
      },
    ]);
    const errors = await send('GET', `/v1/files/${done.error_file_id}/content`);
    expect(lines(errors.text)).toMatchObject([
      { custom_id: 'x-2', response: { status_code: 503 } },
    ]);

    // A batch finishes once: finishing again takes no step and changes nothing.
    await model.script([{ answer: { n: 2 } }]);
    await model.finishBatches();
    expect(json((await send('GET', `/v1/batches/${id}`)).text)).toMatchObject({
      output_file_id: done.output_file_id,
    });
    expect(json((await send('POST', '/v1/chat/completions', chat)).text)).toMatchObject({
      choices: [{ message: { content: '{"n":2}' } }],
    });
  });
});

describe('Anthropic message batches', () => {
  it('stays in progress until finished, then serves one result line per request', async () => {
    await model.script([{ answer: { n: 1 } }, { status: 500 }]);
    const created = await send(
      'POST',
      '/v1/messages/batches',
      {
        requests: ['one', 'two'].map((content, i) => ({
          custom_id: `y-${i + 1}`,
          params: { model: 'c', max_tokens: 100, messages: [{ role: 'user', content }] },
        })),
      },
      { 'x-api-key': KEY },
    );
    expect(json(created.text)).toMatchObject({
      type: 'message_batch',
      processing_status: 'in_progress',
      results_url: null,
      request_counts: { processing: 2, succeeded: 0, errored: 0 },
    });
    const { id } = json(created.text) as { id: string };
    expect((await send('GET', `/v1/messages/batches/${id}/results`)).status).toBe(404);
    const items = (await model.calls()).filter((call) => call.customId !== null);
    expect(items).toMatchObject([
      { route: 'POST /v1/messages', customId: 'y-1', model: 'c', apiKey: true },
      { route: 'POST /v1/messages', customId: 'y-2' },
    ]);

    await model.finishBatches();
    const ended = json((await send('GET', `/v1/messages/batches/${id}`)).text) as {
      results_url: string;
    };
    expect(ended).toMatchObject({
      processing_status: 'ended',
      request_counts: { processing: 0, succeeded: 1, errored: 1 },
    });
    expect(ended.results_url).toBe(`${model.url}/v1/messages/batches/${id}/results`);
    const results = await fetch(ended.results_url);
    expect(lines(await results.text())).toMatchObject([
      {
        custom_id: 'y-1',
        result: { type: 'succeeded', message: { content: [{ type: 'text', text: '{"n":1}' }] } },
      },
      {
        custom_id: 'y-2',
        result: { type: 'errored', error: { type: 'error', error: { type: 'api_error' } } },
      },
    ]);
  });
});

describe('control', () => {
  it('reset forgets the steps, the calls, the files and the batches', async () => {
    await model.script([{ answer: { items: [{ text: 'left over' }] } }]);
    const created = await send('POST', '/v1/messages/batches', {
      requests: [{ custom_id: 'z', params: { model: 'c', max_tokens: 5, messages: [] } }],
    });
    const { id } = json(created.text) as { id: string };
    await model.reset();
    expect(await model.calls()).toEqual([]);
    expect((await send('GET', `/v1/messages/batches/${id}`)).status).toBe(404);
    expect(json((await send('POST', '/v1/chat/completions', chat)).text)).toMatchObject({
      choices: [{ message: { content: '{"items":[]}' } }],
    });
  });

  it('refuses a script that is not a list of steps', async () => {
    expect((await send('POST', '/__script', { steps: 'none' })).status).toBe(400);
  });

  it('runs as a script: --port 0 prints its url and serves', async () => {
    const script = fileURLToPath(new URL('./fake-model.ts', import.meta.url));
    const child = spawn(process.execPath, [script, '--port', '0']);
    try {
      const [line] = (await once(child.stdout, 'data')) as [Buffer];
      const { url } = JSON.parse(line.toString()) as { url: string };
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(await fakeModelClient(url).calls()).toEqual([]);
    } finally {
      child.kill();
    }
  });
});
