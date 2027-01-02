// DEV-34938: the summary of a team agent's own job is written from what that agent reads, and the worker
// says for itself which messages those are (teamReads in summaries.ts): it reads every message of a
// workspace, so no policy says it for it. The API's policy agent_messages_app (sql/421-agent-talks.sql)
// says the same of the agent's key. This test takes both through made-up worlds, with no rule, a rule, a
// rule added later, removed rules, private sessions and several keys, and fails when they disagree about
// one message for one team agent. Whoever changes one changes both. Seven changes to the copy, each of
// one clause, were tried by hand: each turned this test red.
//
// A job that a team agent started before it was picked for another person is still its first person's
// (agent_jobs.person_id). The copy reads for that job with the person it had, and the policy goes by the
// agent's person of today, so the two say different things about that job in every world: with no
// rule the summary reads 8 messages that the policy does not hand out, and the policy 9 that the summary
// does not read. Nothing is shown wrongly by that, as the agent is told nothing that was written for
// such a job's own person: the second test pins it, and whoever lets the agent read that changes the
// copy with it.
import { type Caller, withPrincipal, withWorkspaceWorker } from '@onebrain/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { getJob, listJobs, searchMessages } from '../../src/messages/index.ts';
import { teamReads } from '../../src/messages/summaries.ts';
import {
  type Agent,
  alice,
  bob,
  ctx,
  describeJob,
  fx,
  inKenso,
  jobAnswer,
  jobAt,
  judge,
  lastRequest,
  row,
  rows,
  rule,
  say,
  session,
  useSummaries,
} from './summaries-fixture.ts';

useSummaries();

/** The caller that is this key of the workspace, which works for the person of `of`. */
const teamAgentOf = (id: string, of: Caller): Caller =>
  ({ ...of, principalId: id, ownerPrincipalId: null, actsAs: id }) as Caller;
/** An agent of the workspace that works for this person: none of that person's own agents. */
const teamAgent = async (name: string, of: Caller): Promise<Caller> => {
  const { id } = await row<{ id: string }>(sql`
    insert into principals (kind, display_name, workspace_id, owner_kind, person_principal_id)
    values ('agent', ${name}, ${fx.kenso}, 'workspace', ${of.actsAs}) returning id`);
  return teamAgentOf(id, of);
};

/** The messages that are ready or delivered, as the policy hands them to this agent's key. */
const byPolicy = async (agent: Caller): Promise<string[]> =>
  (
    await withPrincipal(ctx.db, agent, (tx) =>
      tx.execute<{ id: string }>(sql`
        select id from agent_messages where state in ('ready', 'delivered') order by id`),
    )
  ).map(({ id }) => id);

/** The same as the worker says it for the summary of a job of that agent's key. */
const byCopy = async (agent: Caller, person: string): Promise<string[]> =>
  (
    await withWorkspaceWorker(fx.worker, fx.kenso, async (tx) => {
      const [{ since } = { since: null }] = await tx.execute<{ since: string | null }>(
        sql`select agent_rules_since()::text as since`,
      );
      const job = { person, key: agent.principalId, reader: agent.principalId, rules: since };
      return tx.execute<{ id: string }>(sql`
        select m.id from agent_messages m
         where m.workspace_id = app_workspace_id() and m.state in ('ready', 'delivered')
           and ${teamReads(sql`m`, job)} order by m.id`);
    })
  ).map(({ id }) => id);

it('reads for the summary of a team agent’s job the messages that the policy hands its key, and no other, in every world', async () => {
  // Two team agents work for Bob and one for Alice. Each person has an agent of their own too.
  const [desk, front, hers] = [
    await teamAgent('help desk', bob),
    await teamAgent('front desk', bob),
    await teamAgent('back office', alice),
  ];
  // And one that worked for Alice and was picked for Bob since: its session from then is still hers.
  const once = await teamAgent('night desk', alice);
  const before = await session(once);
  await rows(sql`
    update principals set person_principal_id = ${bob.actsAs} where id = ${once.principalId}`);
  const night = teamAgentOf(once.principalId, bob);
  const team = [
    { name: 'desk', agent: desk, person: bob.actsAs },
    { name: 'front', agent: front, person: bob.actsAs },
    { name: 'hers', agent: hers, person: alice.actsAs },
    { name: 'night', agent: night, person: bob.actsAs },
  ];
  const open = {
    bob: await session(bob),
    desk: await session(desk),
    front: await session(front),
    alice: await session(alice),
    hers: await session(hers),
    before,
    night: await session(night),
  };
  expect([before.personId, open.night.personId]).toEqual([alice.actsAs, bob.actsAs]);
  // Private from the start: each writes with its person's own agents alone, a team agent's with its own key.
  const shut: [Agent, Agent][] = [
    [await session(bob, { private: true }), open.bob],
    [await session(desk, { private: true }), open.desk],
    [await session(alice, { private: true }), open.alice],
  ];
  // And sessions that turn private later, after everybody wrote with them.
  const later = { bob: await session(bob), desk: await session(desk), alice: await session(alice) };
  const everybody = [...Object.values(open), ...Object.values(later)];
  const pairs: [Agent, Agent][] = [
    ...everybody.flatMap((from) =>
      everybody.filter((to) => to !== from).map((to): [Agent, Agent] => [from, to]),
    ),
    ...shut,
    ...shut.map(([from, to]): [Agent, Agent] => [to, from]),
  ];

  /** The worlds so far: for each team agent how many messages it reads, of how many there are. */
  const seen: Record<string, number[]> = { desk: [], front: [], hers: [], night: [], all: [] };
  const compared = async (world: string) => {
    const { n } = await row<{ n: number }>(sql`
      select count(*)::int as n from agent_messages
       where workspace_id = ${fx.kenso} and state in ('ready', 'delivered')`);
    seen.all?.push(n);
    for (const { name, agent, person } of team) {
      const [policy, copy] = [await byPolicy(agent), await byCopy(agent, person)];
      expect(
        {
          'only the policy hands it out': policy.filter((id) => !copy.includes(id)),
          'only the summary reads it': copy.filter((id) => !policy.includes(id)),
        },
        `${world}: ${name}`,
      ).toEqual({ 'only the policy hands it out': [], 'only the summary reads it': [] });
      // Each reads something, and not everything: the world compares something.
      expect(policy.length, `${world}: ${name}`).toBeGreaterThan(0);
      expect(policy.length, `${world}: ${name}`).toBeLessThan(n);
      seen[name]?.push(policy.length);
    }
  };
  /** One round of messages between every pair: a note, a question, a notice, with these keys or none. */
  let round = 0;
  const written = async (covers: (string[] | undefined)[], checked?: boolean) => {
    for (const [i, [from, to]] of pairs.entries()) {
      const keys = covers[(i + round) % covers.length];
      const kind = (['note', 'question', 'notice'] as const)[(i + round) % 3];
      const more = { kind, ...(keys ? { keys } : {}), ...(checked === false ? { checked } : {}) };
      // A person's own words too, which no session sent: a note, as a person writes only that.
      const own = { ...more, kind: 'note' as const, byPerson: true };
      await say(from, to, `words ${round} ${i}`, i % 7 === 3 ? own : more);
    }
    round += 1;
    // Some were taken by their agent, some wait for a check or were held back.
    await rows(sql`
      update agent_messages set state = (array['delivered', 'checking', 'refused'])[1 + get_byte(uuid_send(id), 0) % 3]
       where workspace_id = ${fx.kenso} and state = 'ready' and get_byte(uuid_send(id), 1) % 4 = 0`);
    // And some are from before a message had an audience: those are their two people's alone.
    await rows(sql`
      update agent_messages set audience_id = null
       where workspace_id = ${fx.kenso} and audience_id is not null and get_byte(uuid_send(id), 3) % 6 = 0`);
  };

  // No rule. A key on a message is its sender's person then, as on one that waits for a check.
  await written([undefined, undefined, [bob.actsAs], [alice.actsAs]]);
  await written([undefined], false);
  await compared('no rule');

  // A rule: nobody asked it about what was written before.
  const forBob = await rule('Salaries');
  await compared('a rule, and everything from before it');
  // Written under it: judged and open, not judged, and covered by a rule that admits Bob, the agent
  // itself, or nobody.
  const [forDesk, forNobody] = [
    await row<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, state, principal_ids, created_by, activated_at)
      select workspace_id, '\\x00', 'active', array[${desk.principalId}::uuid], created_by, activated_at
        from access_rules where id = ${forBob} returning id`),
    await row<{ id: string }>(sql`
      insert into access_rules (workspace_id, sentence_enc, state, created_by, activated_at)
      select workspace_id, '\\x00', 'active', created_by, activated_at
        from access_rules where id = ${forBob} returning id`),
  ];
  await written([undefined, [forBob], [forDesk.id], [forNobody.id], [forBob, forDesk.id]]);
  await written([undefined, [bob.actsAs]], false);
  await compared('written under the rules');

  // A rule added later: what was judged by the ones before it is not judged by this one.
  await rule('Bonuses');
  await compared('a rule added later');
  // A part of it is judged again, some of it hidden by that.
  const some = await rows<{ id: string }>(sql`
    select id from agent_messages where workspace_id = ${fx.kenso} and get_byte(uuid_send(id), 2) % 3 = 0`);
  await judge(
    some.filter((_, i) => i % 5 === 0).map(({ id }) => id),
    sql`get_byte(uuid_send(m.id), 2) % 3 = 0`,
  );
  await compared('judged in part by the newest rule');

  // Sessions turn private: one of Bob's own agent, one of a team agent's key, one of Alice's agent.
  for (const one of Object.values(later)) {
    await session(one.by, { inside: one.client, private: true });
  }
  await compared('sessions that turned private');
  await written([undefined, [forBob], [forDesk.id]]);
  await compared('written after they turned');

  // The newest rule goes, then every rule.
  await rows(sql`
    update access_rules set state = 'removed', removed_at = now()
     where workspace_id = ${fx.kenso} and state = 'active'
       and activated_at = (select max(activated_at) from access_rules
                            where workspace_id = ${fx.kenso} and state = 'active')`);
  await compared('the newest rule removed');
  await rows(sql`
    update access_rules set state = 'removed', removed_at = now()
     where workspace_id = ${fx.kenso} and state = 'active'`);
  await compared('every rule removed');

  // The worlds differ for each of them, and the three agents from each other.
  for (const { name } of team) expect(new Set(seen[name]).size, name).toBeGreaterThan(3);
  expect(new Set(team.map(({ name }) => String(seen[name]))).size).toBe(team.length);
}, 240_000);

it('tells a team agent nothing that was written for the person of a job it started before it was picked for another', async () => {
  // It worked for Alice, started a job for her, and was picked for Bob since. It starts one for him too.
  const once = await teamAgent('dusk desk', alice);
  const old = await session(once);
  await say(await session(once, { inside: old.client, agent: 'one' }), old, 'The okapi is fed', {
    checked: false,
  });
  await rows(sql`
    update principals set person_principal_id = ${bob.actsAs} where id = ${once.principalId}`);
  const dusk = teamAgentOf(once.principalId, bob);
  const now = await session(dusk);
  await say(await session(dusk, { inside: now.client, agent: 'one' }), now, 'The quokka is fed', {
    checked: false,
  });
  const [was, is] = await inKenso((tx) =>
    tx.execute<{ person: string; reader: string }>(sql`
      select j.person_id as person, agent_session_reader(j.id) as reader from agent_jobs j
       where j.id in (${old.jobId}, ${now.jobId}) order by j.id = ${now.jobId}`),
  );
  expect([was, is]).toEqual([
    { person: alice.actsAs, reader: dusk.principalId },
    { person: bob.actsAs, reader: dusk.principalId },
  ]);
  // The world of this file's first test: the copy, asked for the old job with the person it has, and
  // the policy, which knows the agent's person of today alone, are not the same list here.
  expect(await byCopy(dusk, alice.actsAs)).not.toEqual(await byPolicy(dusk));
  expect(await byCopy(dusk, bob.actsAs)).toEqual(await byPolicy(dusk));

  /** What this reader is told of what a model wrote about a job, on its page and by a search. */
  const told = async (who: Caller, job: string, name: string) => {
    const page = await getJob(ctx, who, job).catch(() => null);
    const { found } = await searchMessages(ctx, who, { q: name, limit: 9 });
    return {
      page: page?.job.label === name || page?.job.now != null || (page?.summary.length ?? 0) > 0,
      found: found.jobs.data.some(({ job: id }) => id === job),
    };
  };
  /** Whether the list of jobs names it to this reader by what a model wrote. */
  const listed = async (who: Caller, job: string, name: string) => {
    const line = (await listJobs(ctx, who, { limit: 100 })).jobs.find(({ id }) => id === job);
    return line?.label === name || line?.now != null;
  };
  const all = { page: true, found: true };
  const none = { page: false, found: false };
  /** A summary for the job's own reader alone, as its messages are not judged: both jobs are due. */
  const written = async () => {
    await rows(sql`
      update agent_jobs set unsummarized = greatest(unsummarized, 1), summarized_at = null
       where id in (${old.jobId}, ${now.jobId})`);
    await describeJob(old, jobAnswer({ label: 'Zorilla' }));
    // It is written as a team agent's job is: from what the copy reads for the person it has.
    expect(lastRequest()).toContain('The okapi is fed');
    await describeJob(now, jobAnswer({ label: 'Wombat' }));
    expect([await jobAt(old), await jobAt(now)]).toMatchObject([
      { label: 'Zorilla', open: false },
      { label: 'Wombat', open: false },
    ]);
  };

  // Under a rule that nobody asked about these messages, and under the next one once it is written anew.
  for (const sentence of ['Wages', 'Bonuses']) {
    await rule(sentence);
    await written();
    // Its job of today it is told, as its person and his own agent are.
    expect([await told(dusk, now.jobId, 'Wombat'), await told(bob, now.jobId, 'Wombat')]).toEqual([
      all,
      all,
    ]);
    // The old one is Alice's: she and her own agent are told its words, and the agent none of them,
    // nor is Bob, whom it works for now.
    expect(await told(alice, old.jobId, 'Zorilla'), sentence).toEqual(all);
    expect(await told(dusk, old.jobId, 'Zorilla'), sentence).toEqual(none);
    expect(await told(bob, old.jobId, 'Zorilla'), sentence).toEqual(none);
    expect(await listed(alice, old.jobId, 'Zorilla'), sentence).toBe(true);
    expect(await listed(dusk, old.jobId, 'Zorilla'), sentence).toBe(false);
  }
  // With no rule the summary of the old job is for everybody, written from what every member may read:
  // the agent is told that one as everybody is, Bob too, and by nothing that is its own.
  await rows(sql`
    update access_rules set state = 'removed', removed_at = now()
     where workspace_id = ${fx.kenso} and state = 'active'`);
  await rows(sql`
    update agent_jobs set unsummarized = greatest(unsummarized, 1), summarized_at = null
     where id = ${old.jobId}`);
  await describeJob(old, jobAnswer({ label: 'Zorilla' }));
  expect(await jobAt(old)).toMatchObject({ label: 'Zorilla', open: true });
  for (const who of [alice, dusk, bob]) expect(await told(who, old.jobId, 'Zorilla')).toEqual(all);
}, 120_000);
