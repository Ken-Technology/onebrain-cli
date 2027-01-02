-- S-tier task 220 (DEV-17495): whom a shared session was captured for (source_items.captured_by),
-- from its source.create events. A new source gets
-- it at create (packages/domain/src/sources/create.ts): the caller's actsAs, which the event names
-- as on_behalf_of (an agent a person owns) or else as its actor.
--
-- DEV-20542: a shared session or upload two people posted is nobody's own. create.ts clears its
-- captured_by when a second person posts it, so a move into a private folder counts its memories
-- as someone else's (memories/move.ts). Before that deploy,
-- create.ts kept the first poster's. So this file:
-- - clears captured_by on each shared session and upload whose events name more than one person;
-- - gives a shared session that has none, and whose outcomes the loop may still read (outcomes_at
--   null), the one person its events name: one stored before task 220. A session whose events
--   name more than one person, or none, gets none.
--
-- It runs once: on the run that first makes the memory count triggers (345-memory-counts.sql),
-- which is the deploy that brought DEV-20542's create.ts, as 345 seeds its first fill on that run.
-- A later run reads nothing: audit_events has no index on resource_id for source.create, and
-- since that deploy create.ts keeps captured_by right on its own. The file runs before 345, so
-- the scan holds no lock 345 takes. A database made new runs it once over no rows. Safe to run
-- again: it gives a row only the one person all its events name, and clears only a row whose
-- events name more than one, which nothing gives a person back.
do $$
begin
  if exists (select 1 from pg_trigger
              where tgrelid = 'memories'::regclass and tgname = 'memories_count_insert'
                and not tgisinternal) then
    return;
  end if;

  -- The log is read once, joined to the rows this can change, as 223-stier-trust-tiers.sql reads it.
  with need as (
    select s.workspace_id, s.id
    from source_items s
    where s.owner_principal_id is null
      and ((s.kind in ('session', 'upload') and s.captured_by is not null)
           or (s.kind = 'session' and s.captured_by is null and s.outcomes_at is null))
  ),
  posted as (
    select e.workspace_id, e.resource_id as id,
           count(distinct coalesce(e.on_behalf_of, e.actor_principal_id)) as people,
           (array_agg(coalesce(e.on_behalf_of, e.actor_principal_id)))[1] as person
    from audit_events e
    join need n on n.workspace_id = e.workspace_id and n.id = e.resource_id
    where e.action = 'source.create' and e.resource_kind = 'source'
    group by e.workspace_id, e.resource_id
  )
  update source_items s
  set captured_by = case when p.people = 1 then p.person end
  from posted p
  where s.workspace_id = p.workspace_id and s.id = p.id
    and ((p.people > 1 and s.captured_by is not null)
         or (p.people = 1 and s.captured_by is null));
end $$;
