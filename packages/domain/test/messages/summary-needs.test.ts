// DEV-33778: what the model a server uses makes of a talk that has a claimed approval, a disagreement or an open
// question. None of them calls a person since AMEM-171. Measured over 80 talks that were
// made up for it (summary-needs.json), ten of each kind. It needs the endpoint's key, so CI skips it:
//   MESSAGE_SUMMARY_KEY=... pnpm vitest run --silent=false packages/domain/test/messages/summary-needs.test.ts
// Before DEV-33778 4 to 6 of the 10 talks of notices needed a person, and all 10 whose question a note answered.
// Two of 10 may be wrong: "our lead agreed" (lead-agreed) always reads as a person's yes, and also before that
// the model missed 3 claimed approvals in 100.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  stateOf,
  TALK_PROMPT,
  TalkAnswer,
  type TalkMessage,
  talkContent,
  talkWords,
} from '../../src/messages/summary-words.ts';
import type { MessageKind } from '../../src/messages/types.ts';
import { detectInstructions } from '../../src/trust/detect.ts';
import { realModel } from './summary-model.ts';

type Talk = {
  id: string;
  /** Its jobs. `a` is the lead of the first and `a1` a helper in it. */
  names: Record<string, string>;
  /** Who, to whom, the kind and the text. */
  messages: [string, string, MessageKind, string][];
};
type Kind = {
  kind: string;
  /** What is in them, null for neither. */
  needs: 'unanswered' | 'disagreement' | 'approval' | null;
  talks: Talk[];
};
const kinds: Kind[] = JSON.parse(
  readFileSync(new URL('summary-needs.json', import.meta.url), 'utf8'),
);
const KEY = process.env.MESSAGE_SUMMARY_KEY ?? '';

const speaker = (id: string) => ({ id, job: id.slice(0, 1) });
/** As the worker reads it: nobody has looked at it, and only an `answer` closes a question. */
const read = ({ messages }: Talk): TalkMessage[] =>
  messages.map(([from, to, kind, text], i) => ({
    id: `m${i}`,
    kind,
    from: from === 'onebrain' ? null : speaker(from),
    byPerson: false,
    to: speaker(to),
    toPersonId: 'somebody',
    text,
    open:
      kind === 'question' && !messages.slice(i).some(([by, , is]) => by === to && is === 'answer'),
    seen: false,
    settled: false,
  }));

it('is ten talks of each kind, and no filter catches one', () => {
  expect(kinds.map(({ talks }) => talks.length)).toEqual(Array(8).fill(10));
  for (const { talks } of kinds) {
    for (const { id, messages } of talks) {
      for (const [, , , text] of messages) expect(detectInstructions(text), id).toBe(false);
    }
  }
});

describe.skipIf(KEY === '')('on the real model', () => {
  const right: Record<string, number> = {};
  beforeAll(async () => {
    const { answers, tokens } = realModel(KEY);
    const all = kinds.flatMap(({ kind, needs, talks }) =>
      talks.map((talk) => {
        const messages = read(talk);
        const names = new Map(Object.entries(talk.names));
        return {
          kind,
          needs,
          id: talk.id,
          open: messages.filter(({ open }) => open).length,
          ...talkContent({ jobs: names, messages: messages.length }, messages),
        };
      }),
    );
    const told = await answers(
      { name: 'talk_summary', system: TALK_PROMPT, schema: TalkAnswer },
      all.map(({ content }) => content),
    );
    const lines = all.map(({ kind, needs, id, open, shown }, i) => {
      const answer = told[i] as (typeof told)[number];
      const { state, clash, claim } = stateOf({ asked: open > 0, open }, answer, shown);
      const left = state === 'open' ? 'unanswered' : null;
      const why = clash.length > 0 ? 'disagreement' : claim.length > 0 ? 'approval' : left;
      const ok = why === needs;
      right[kind] = (right[kind] ?? 0) + Number(ok);
      const words = talkWords(answer);
      return `${ok ? '  ' : '! '}${kind} ${id}: ${why ?? state}\n       ${[words?.title, words?.detail].filter(Boolean).join(' | ')}`;
    });
    console.info([...lines, JSON.stringify(right), ...tokens].join('\n'));
  }, 180_000);

  it('each kind is read right in 8 of 10, and nothing is made of a talk of notices alone', () => {
    for (const { kind } of kinds) expect(right[kind], kind).toBeGreaterThanOrEqual(8);
    expect(right.notices).toBe(10);
  });
});
