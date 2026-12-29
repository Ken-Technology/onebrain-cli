/**
 * Where pull requests #1112 and #1137 meet: a session over LARGEST_CAP_BYTES learns the cap from
 * the capture settings and is not sent whole, so no answer of the sources route has named the
 * server's rules when the parts are made. A blank source asks for them: the route refuses it and
 * stores nothing, and its answer names the rules. Without it such a session would always be cut
 * before it is masked, which is the fault of DEV-37367 for exactly the longest sessions.
 */
import { describe, expect, it } from 'vitest';
import { createOneBrain } from '../src/index.ts';
import {
  type CutFirst,
  LARGEST_CAP_BYTES,
  MASK_RULES_HEADER,
  type PostSource,
  type SessionMask,
  splitSession,
  uploadSession,
} from '../src/upload.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SAME = 'the-rules-of-this-test';
const SECRET = /key-[a-z]{12}/g;
/** A redactor of one rule, which masks the whole text and gives it back in the parts asked for. */
const parts = (text: string, cuts: readonly number[]): string[] => {
  const upTo = (to: number) => text.slice(0, to).replace(SECRET, '[masked]').length;
  const masked = text.replace(SECRET, '[masked]');
  return [...cuts, text.length].map((cut, index) =>
    masked.slice(index === 0 ? 0 : upTo(cuts[index - 1] as number), upTo(cut)),
  );
};
const row = 'Line: we looked at how the tunnel reaches the API, and nothing else happened.\n';
const session = `${row.repeat(60_000)}the key is key-abcdefghjkmn\n${row.repeat(60_000)}`;
const bytes = encoder.encode(session);

/** A server that names `rules` with every answer, and refuses a part other rules masked. */
function server(rules: string | null | (() => string)) {
  const posts: { text: string; part: boolean }[] = [];
  const post: PostSource = async (content, part) => {
    const named = typeof rules === 'function' ? rules() : rules;
    const headers: Record<string, string> = named === null ? {} : { [MASK_RULES_HEADER]: named };
    if (part?.maskedBy !== undefined && part.maskedBy !== named) {
      const error = { code: 'conflict', message: 'Masked by other rules' };
      return { error: { error }, response: new Response(null, { status: 409, headers }) };
    }
    const text = decoder.decode(content);
    posts.push({ text, part: part !== undefined });
    if (text.trim() === '') {
      const error = { code: 'invalid_request', message: 'content is empty' };
      return { error: { error }, response: new Response(null, { status: 400, headers }) };
    }
    const data = { id: `s${posts.length}`, duplicate: false } as never;
    return { data, response: new Response(null, { status: 201, headers }) };
  };
  return { post, posts, sent: () => posts.filter((one) => one.part).map((one) => one.text) };
}
const send = async (rules: string | null | (() => string), mask?: SessionMask) => {
  const fake = server(rules);
  const heard: CutFirst[] = [];
  const outcome = await uploadSession({
    bytes,
    post: fake.post,
    cap: async () => LARGEST_CAP_BYTES,
    ...(mask ? { mask: () => mask } : {}),
    onCutFirst: (why) => heard.push(why),
  });
  if ('whole' in outcome) throw new Error('the session was not sent in parts');
  expect(outcome.refused).toEqual([]);
  return { ...fake, heard };
};
const cutFirst = splitSession(bytes, LARGEST_CAP_BYTES).map((part) => decoder.decode(part));

describe('a session whose cap the capture settings said, with a mask', () => {
  it('is over the cap, and cut first it holds the key', () => {
    expect(bytes.length).toBeGreaterThan(LARGEST_CAP_BYTES);
    expect(cutFirst.length).toBe(2);
    expect(cutFirst.join('')).toContain('key-abcdefghjkmn');
  });

  it('same rules: one blank source asks for them, then the session goes masked whole, never whole', async () => {
    const { posts, sent, heard } = await send(SAME, { rules: SAME, parts });
    expect(posts[0]).toEqual({ text: ' ', part: false });
    expect(posts.filter((one) => !one.part)).toHaveLength(1);
    expect(sent().join('')).toBe(session.replace(SECRET, '[masked]'));
    expect(heard).toEqual([]);
  });

  it.each([
    ['other rules', 'the-rules-of-another-deploy'],
    ['no rules, as a server from before it named any', null],
  ])('%s: cut first, as without a mask, and it says so', async (_name, rules) => {
    const { sent, heard } = await send(rules, { rules: SAME, parts });
    expect(sent()).toEqual(cutFirst);
    expect(heard).toEqual(['rules']);
  });

  it('a deploy between the blank source and the first part: that part is refused for its rules, which is no answer for the session, and the session goes again as it is', async () => {
    let answers = 0;
    const named = () => {
      answers += 1;
      return answers === 1 ? SAME : 'the-rules-of-the-next-deploy';
    };
    const { sent, heard } = await send(named, { rules: SAME, parts });
    expect(heard).toEqual(['rules-changed']);
    expect(sent()).toEqual(cutFirst);
  });

  it.each([
    ['a limit', 429, 'too_many_requests'],
    ['a scope the key lacks', 403, 'insufficient_scope'],
  ])(
    '%s refuses the blank source: that is the answer for the session, nothing more is sent, and nothing is masked',
    async (_name, status, code) => {
      let posts = 0;
      let asked = 0;
      const heard: CutFirst[] = [];
      const outcome = await uploadSession({
        bytes,
        post: async () => {
          posts += 1;
          const error = { code, message: 'No' };
          return { error: { error }, response: new Response(null, { status }) };
        },
        cap: async () => LARGEST_CAP_BYTES,
        mask: () => {
          asked += 1;
          return { rules: SAME, parts };
        },
        onCutFirst: (why) => heard.push(why),
      });
      expect('whole' in outcome && outcome.whole.response.status).toBe(status);
      expect({ posts, asked, heard }).toEqual({ posts: 1, asked: 0, heard: [] });
    },
  );

  it('without a mask nothing is asked: the parts go at once', async () => {
    const { posts, sent, heard } = await send(SAME);
    expect(posts.every((one) => one.part)).toBe(true);
    expect(sent()).toEqual(cutFirst);
    expect(heard).toEqual([]);
  });
});

describe('the question for the largest source', () => {
  it('has the limit of any request: a server that never answers it holds no capture, which then goes whole first (DEV-35560)', async () => {
    const asked: string[] = [];
    const brain = createOneBrain({
      url: 'https://brain.example',
      apiKey: 'ob_abcdefabcdef_secretsecretsecret',
      workspace: 'kenso',
      timeoutMs: 50,
      fetch: (input, init) => {
        const request = new Request(input, init);
        asked.push(`${request.method} ${new URL(request.url).pathname.split('/').at(-1)}`);
        if (request.method === 'GET') return new Promise<Response>(() => {});
        return Promise.resolve(Response.json({ id: 's1', duplicate: false }, { status: 201 }));
      },
    });
    const long = 'x'.repeat(LARGEST_CAP_BYTES + 1);
    const stored = await brain.capture({ messages: [{ role: 'user', content: long }] });
    expect(stored).toEqual([{ id: 's1', duplicate: false }]);
    expect(asked).toEqual(['GET config', 'POST sources']);
  }, 20_000);
});
