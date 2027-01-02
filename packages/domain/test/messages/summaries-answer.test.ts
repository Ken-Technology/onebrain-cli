// DEV-33780, AMEM-171: a person writes into a talk, with the real answerTalk. A talk asks them nothing, so what they
// say decides it as any word of theirs, and the job of every minute goes on with what is asked after it alone.
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { answerTalk } from '../../src/index.ts';
import {
  alice,
  ask,
  bob,
  ctx,
  disagreement,
  disagrees,
  fx,
  pass,
  rows,
  session,
  summarize,
  talkAnswer,
  talkAt,
  tick,
  useSummaries,
} from './summaries-fixture.ts';

useSummaries();

const later = async (talk: string, minutes: number) => {
  await pass(talk, minutes);
  return (await tick(null)).unanswered;
};
const told = async (talk: string) =>
  (
    await rows(sql`
      select 1 from agent_messages n join agent_messages q on q.id = n.reply_to
       where n.kind = 'notice' and n.about_id is null and q.talk_id = ${talk}`)
  ).length;

it('the word of a person settles a disagreement, and nobody hears of it any more', async () => {
  const { talk } = await disagreement();
  await answerTalk(ctx, fx.asB, { talk, text: 'Round only the total, once.' });
  expect((await talkAt(talk)).state).toBe('open');
  await later(talk, 3);
  // The model names the messages of before that word again and again.
  await summarize(talk, disagrees);
  expect((await talkAt(talk)).state).toBe('settled');
  expect(await told(talk)).toBe(0);
  await later(talk, 60);
  expect((await talkAt(talk)).state).toBe('settled');
});

it('it answers the open questions too, and one from after it is looked after as any', async () => {
  const [a, b] = [await session(alice), await session(bob)];
  const question = await ask(b, a, 'Do you round each line?', { minutesAgo: 5 });
  const [{ talk } = { talk: '' }] = await rows<{ talk: string }>(
    sql`select talk_id as talk from agent_messages where id = ${question}`,
  );
  await answerTalk(ctx, fx.asB, { talk, text: 'Only the total' });
  await ask(a, b, 'And the VAT?', { minutesAgo: 0 });
  expect(await later(talk, 0), 'too young').toBe(0);
  // 31 minutes later: all of the talk, and what a person decided in it.
  await rows(
    sql`update agent_talks set decided_at = decided_at - interval '31 minutes' where id = ${talk}`,
  );
  expect(await later(talk, 31)).toBe(1);
  expect(await told(talk)).toBe(1);
  await summarize(talk, talkAnswer());
  expect(await talkAt(talk)).toMatchObject({ state: 'open', why: null, person: null });
});
