-- S-tier task 23 (D6, D33): the trust tier of every memory written without one, from what can still
-- be shown about it. Safe to run again: it touches only rows whose source_tier is null, and a run
-- with none of those reads nothing more.
--   upload 1, session 3 (a quote in tool output cannot be told apart any more), import 5;
--   agent_save: 1 when its author is a person and its first memory.create event came through the
--   web app (via rest), else 4: a CLI, MCP, Mac app (desktop) or other token (api) save is an
--   agent's save. An event older than audit_events.via, with no channel, gives 4; anything else 4.
-- audit_events has no index on resource_id: it is read once, joined to the rows that need a tier.
do $$
begin
  if not exists (select 1 from memories where source_tier is null) then
    return;
  end if;

  with need as (
    select m.workspace_id, m.id, m.source_item_id, m.author_principal_id
    from memories m
    where m.source_tier is null
  ),
  created as (
    select distinct on (e.workspace_id, e.resource_id) e.workspace_id, e.resource_id as id, e.via
    from audit_events e
    join need n on n.workspace_id = e.workspace_id and n.id = e.resource_id
    where e.action = 'memory.create' and e.resource_kind = 'memory'
    order by e.workspace_id, e.resource_id, e.seq
  ),
  tiers as (
    select n.workspace_id, n.id,
           case
             when s.kind = 'upload' then 1
             when s.kind = 'session' then 3
             when s.kind = 'import' then 5
             when s.kind = 'agent_save' and p.kind = 'user'
                  and c.via = 'rest' then 1
             else 4
           end as tier
    from need n
    left join source_items s on s.workspace_id = n.workspace_id and s.id = n.source_item_id
    left join principals p on p.id = n.author_principal_id
    left join created c on c.workspace_id = n.workspace_id and c.id = n.id
  )
  update memories m
     set source_tier = t.tier
    from tiers t
   where m.workspace_id = t.workspace_id and m.id = t.id and m.source_tier is null;
end $$;

-- S-tier task 122 (D7): a memory of tier 1 to 3 gets no check. One the verifier checked or queued
-- before the backfill above gave it a tier (read as 4), or before a stronger source lifted it, kept
-- that state: unsupported held its confidence at 0.3 for good, as the verifier re-checks only tier
-- 4 and higher, and capped or waiting still had it checked. Clear the state and the confidence the
-- check wrote. Safe to run again: a run with no such row reads nothing more.
do $$
begin
  if not exists (
    select 1 from memories
    where source_tier between 1 and 3 and verify_state in ('unsupported', 'capped', 'waiting')
  ) then
    return;
  end if;

  update memories
     set verify_state = null, verifier_confidence = null
   where source_tier between 1 and 3 and verify_state in ('unsupported', 'capped', 'waiting');
end $$;

-- S-tier task 145: the tier of every save's source written before source_items.source_tier, which
-- delete_source (236-stier-source-delete.sql) gives a memory again when another of its sources
-- goes. The rule of the first block: an import 5; an agent_save 1 when a person wrote it through
-- the web app (via rest), else 4, from the event of the save that wrote it: memory.create or
-- memory.forget (detail.sourceItemId) and memory.merge (detail.sourceId). The strongest when two
-- saves share it, as insertSource keeps it; none found, or no channel, gives 4. A session or an
-- upload keeps none. Safe to run again: it touches only saves with no tier, and a run with none
-- of those reads nothing more. audit_events is read once, joined to the sources that need a tier.
do $$
begin
  if not exists (
    select 1 from source_items where kind in ('agent_save', 'import') and source_tier is null
  ) then
    return;
  end if;

  with saves as (
    select e.workspace_id, e.source_id,
           min(case when p.kind = 'user' and e.via = 'rest' then 1 else 4 end) as tier
    from (select workspace_id, actor_principal_id, via,
                 case when action = 'memory.merge' then detail ->> 'sourceId'
                      else detail ->> 'sourceItemId' end as source_id
            from audit_events
           where action in ('memory.create', 'memory.forget', 'memory.merge')) e
    left join principals p on p.id = e.actor_principal_id
    where e.source_id is not null
    group by e.workspace_id, e.source_id
  ),
  tiers as (
    select s.workspace_id, s.id,
           case when s.kind = 'import' then 5 else coalesce(w.tier, 4) end as tier
    from source_items s
    left join saves w on w.workspace_id = s.workspace_id and w.source_id = s.id::text
    where s.kind in ('agent_save', 'import') and s.source_tier is null
  )
  update source_items s
     set source_tier = t.tier
    from tiers t
   where s.workspace_id = t.workspace_id and s.id = t.id and s.source_tier is null;
end $$;
