-- Opening one file without the caller's whole readable set (DEV-15110). Safe to run again.
--
-- GET files (getFile, packages/domain/src/files/get.ts) finds its node through node_at
-- (102-readable-once.sql) and then read five more things through the policies: the version's row,
-- the original, the use it records, the why block's facts and the memories its accepted changes
-- cited. Each policy asks readable_node_ids(), the caller's whole readable set, which is one pass
-- over every node of the workspace: 70 to 110 ms each at 20,000 nodes, five times a read, and
-- growing with the workspace. Once the read records its use the transaction has written, and from
-- then on every statement computes the set again (102-readable-once.sql keeps it only for a
-- transaction that has written nothing).
--
-- These functions ask the access rule for the rows at hand instead, the way node_at does for one
-- path: node_access and access_level (30-access.sql), which the set agrees with
-- (db/test/access.test.ts holds them to it). Each one answers exactly what the policies let the
-- statement it replaces see: packages/db/test/file-read.test.ts compares each with that
-- statement for every caller, and packages/domain/test/files/get-file-read.test.ts compares
-- getFile with the read as it was. Nothing here changes who reads what.
--
-- 251 and not 250: an open change (DEV-15109) adds 250-improvement-probe.sql.

-- 1. One version of a file. file_versions_app shows a row whose node is in the caller's set, that
--    is, whose node_access is not null.
create or replace function file_version_at(p_node uuid, p_version integer) returns setof file_versions
language sql stable security definer set search_path = public, pg_temp as $$
  select v.* from file_versions v
   where v.workspace_id = app_workspace_id() and v.node_id = p_node and v.version = p_version
     and node_access(p_node) is not null
$$;

-- 2. The original a version has, as loadOriginal reads it (packages/domain/src/files/shape.ts):
--    the file_blobs row of the node with the greatest version at or below this one. file_blobs_app
--    shows a node's rows when the node is in the set.
create or replace function file_original_at(p_node uuid, p_version integer)
returns table (version integer, media_type text, size_bytes integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select b.version, b.media_type, b.size_bytes
    from file_blobs b
   where b.workspace_id = app_workspace_id() and b.node_id = p_node and b.version <= p_version
     and node_access(p_node) is not null
   order by b.version desc
   limit 1
$$;

-- 3. The kind a read of the file is used and rated under (getFile): `skill` when a skill the
--    caller reads holds it, as search shows it (DEV-15055), else `file`. Through the policies
--    that was a read of nodes, which asked the set; this is file_why's in_skill test, for a node
--    the caller reads (the policy showed no other).
create or replace function file_item_kind(p_node uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case when exists (
           select 1
             from nodes n
             join nodes s on s.workspace_id = n.workspace_id and s.id = any (n.ancestors)
                         and s.kind = 'skill'
            where n.id = p_node and n.workspace_id = app_workspace_id()
              and node_access(n.id) is not null
              and access_level(s.id, s.ancestors, s.visibility::text, s.owner_principal_id,
                               s.access::text, s.deleted_at is not null) is not null)
         then 'skill' else 'file' end
$$;

-- 3b. The read a file read records (recordUse, packages/domain/src/usage/record.ts): one
--    usage_events row, as usage_events_app_insert lets the caller write it: in the caller's
--    workspace, under its own principal, about a file it reads, under file_item_kind. That
--    policy asks the set for a file; this asks node_access for the one node, and refuses what
--    the policy refuses with the error the policy raises.
create or replace function record_file_read(p_node uuid, p_request uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  if p_node is null or app_principal_id() is null or node_access(p_node) is null then
    raise exception 'new row violates row-level security policy for table "usage_events"'
      using errcode = '42501';
  end if;
  insert into usage_events (workspace_id, item_kind, item_id, principal_id, event, request_id)
  values (app_workspace_id(), file_item_kind(p_node), p_node, app_principal_id(), 'read',
          p_request);
end
$$;

-- 4. What the why block of a file reads (fileWhy, packages/domain/src/why/file.ts), in one
--    statement: whether a skill the caller reads holds it, the facts loadFactors reads for a file
--    or a skill (packages/domain/src/salience/factors.ts), and the counts whyCore reads
--    (packages/domain/src/why/memory.ts), each word for word: wrong counts each reader who marked
--    it wrong once, as loadFactors does since task 81, and an agent of the workspace as the person
--    it acts for, as loadFactors and the revert count it since task 221. acted_ok is 0 since 0.4.0,
--    kept because an API of the release before reads it during a deploy. No row for a node that is
--    not a live file the caller reads. Through the policies those were three statements, and
--    nodes, node_meta and item_usage each asked the set. Every row here hangs off the one node,
--    which access_level answers for, and a skill above it counts only when the caller reads that
--    skill too, as the nodes policy showed it.
--    overdue is overdueFile's rule (packages/domain/src/salience/factors.ts), the one the loop
--    picks files to check by: the review date passed (UTC), or the file was last reviewed, else
--    created, p_reverify_days or more ago (the loop's reverifyDays, which getFile passes). The
--    drop is for a database that ran this file when the function had no p_reverify_days.
drop function if exists file_why(uuid);

create or replace function file_why(p_node uuid, p_reverify_days integer)
returns table (in_skill boolean, created_at timestamptz, overdue boolean, uses integer,
               last_used_at timestamptz, reach integer, acted_ok integer, wrong integer,
               shown integer, reads integer, cited integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select k.in_skill, n.created_at,
         (n.kind = 'file'
          and (coalesce(nm.review_by < (now() at time zone 'utc')::date, false)
               or coalesce(nm.reviewed_at, n.created_at)
                  <= now() - make_interval(days => p_reverify_days))),
         coalesce(u.reads + u.cited + u.useful, 0)::int, u.last_used_at,
         coalesce(u.reach, 0)::int, 0,
         (select count(distinct coalesce(p.owner_principal_id, w))
            from unnest(u.wrong_principals) w
            left join principals p on p.id = w and p.workspace_id = n.workspace_id)::int,
         coalesce(u.shown, 0), coalesce(u.reads, 0), coalesce(u.cited, 0)
    from nodes n
    cross join lateral (
      select exists (
        select 1 from nodes s
         where s.workspace_id = n.workspace_id and s.id = any (n.ancestors) and s.kind = 'skill'
           and access_level(s.id, s.ancestors, s.visibility::text, s.owner_principal_id,
                            s.access::text, s.deleted_at is not null) is not null) as in_skill
    ) k
    left join node_meta nm on nm.workspace_id = n.workspace_id and nm.node_id = n.id
    left join item_usage u
      on u.workspace_id = n.workspace_id and u.item_id = n.id
     and u.item_kind = case when k.in_skill then 'skill' else 'file' end
   where n.id = p_node and n.workspace_id = app_workspace_id()
     and n.kind = 'file' and n.deleted_at is null
     and access_level(n.id, n.ancestors, n.visibility::text, n.owner_principal_id,
                      n.access::text, false) is not null
$$;

-- 5. The memories that accepted, not reverted changes to a file cited (fileWhy's sources), those
--    the caller may see inside its key's path prefix, oldest first, at most p_limit. Through the
--    policies four tables asked the set: memory_targets_app, improvements_app, memories_app, and
--    nodes_app for the folder. Here each rule is stated for the rows at hand:
--    - a target: its memory as below, and its node one the caller reads;
--    - an improvement: improvements_app's rule (98-loop-orphan-visibility.sql): its node one the
--      caller reads, private to nobody or to the caller, and for the loop's own proposals the
--      citations rule: one its owner shared shows while every memory it cites exists
--      (cites_missing_memory), any other while the caller can see every memory it cites. When
--      improvements_app changes who sees a row, this changes with it: file-read.test.ts compares
--      the two;
--    - a memory: memories_app's rule, in a folder the caller reads or with no folder and private
--      to the caller, and visibleTo (packages/domain/src/memories/shape.ts) on top, as the
--      statement had it;
--    - the key's path prefix (p_prefix, null or '' for none), as requirePath
--      (packages/domain/src/agents/scopes.ts) decides for a path: the memory's folder is the
--      prefix or under it. A private memory has no folder, so it is outside every prefix. It
--      filters before p_limit, so a key gets the sources inside its prefix up to the limit, not
--      what is left of the limit after the rows outside it.
--    The policy found the rows by scanning every memory the caller reads; this starts from the
--    file's targets (memory_targets_node_state_idx) and reads each memory by its id.
--    The drop is for a database that ran this file when the function had no p_prefix: create or
--    replace cannot change the arguments, and the old one would stay beside it.
drop function if exists file_cited_memories(uuid, integer);

create or replace function file_cited_memories(p_node uuid, p_prefix text, p_limit integer)
returns table (id uuid, at timestamptz, folder text)
language sql stable security definer set search_path = public, pg_temp as $$
  with me as materialized (
    select app_workspace_id() as ws, app_acts_as() as who, loop_agent_id() as loop_agent
  ),
  cited as (
    select distinct t.memory_id
      from me
      join memory_targets t on t.workspace_id = me.ws
      join improvements i on i.workspace_id = t.workspace_id and i.id = t.improvement_id
     where t.node_id = p_node and t.state = 'cited'
       and i.status = 'accepted' and i.reverted_at is null
       and node_access(p_node) is not null
       and node_access(i.node_id) is not null
       and (i.private_to is null or i.private_to = me.who)
       and case
             when i.proposed_by is distinct from me.loop_agent then true
             when i.shared_by is not null then not cites_missing_memory(i.citations)
             else not exists (
               select 1
                 from jsonb_array_elements(case when jsonb_typeof(i.citations) = 'array'
                                                then i.citations else '[]'::jsonb end) as c
                where c ->> 'kind' = 'memory'
                  and not exists (
                    select 1 from memories cm
                     where cm.workspace_id = me.ws
                       and cm.id = case
                                     when c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                                       then (c ->> 'ref')::uuid
                                   end
                       and case when cm.folder_node_id is null then cm.owner_principal_id = me.who
                                else node_access(cm.folder_node_id) is not null end))
           end
  )
  select m.id, m.created_at, f.path
    from me
    cross join cited c
    join memories m on m.workspace_id = me.ws and m.id = c.memory_id
    left join nodes f on f.workspace_id = me.ws and f.id = m.folder_node_id
   where case when m.folder_node_id is null then m.owner_principal_id = me.who
              else node_access(m.folder_node_id) is not null end
     and ((m.folder_node_id is null and m.owner_principal_id = me.who)
          or (m.folder_node_id is not null
              and (f.visibility = 'workspace' or f.owner_principal_id = me.who)))
     and (coalesce(p_prefix, '') = ''
          or (m.folder_node_id is not null
              and (f.path = p_prefix or starts_with(f.path, p_prefix || '/'))))
   order by m.created_at, m.id
   limit p_limit
$$;

revoke execute on function file_version_at(uuid, integer), file_original_at(uuid, integer),
  file_item_kind(uuid), record_file_read(uuid, uuid), file_why(uuid, integer),
  file_cited_memories(uuid, text, integer)
  from public;
grant execute on function file_version_at(uuid, integer), file_original_at(uuid, integer),
  file_item_kind(uuid), record_file_read(uuid, uuid), file_why(uuid, integer),
  file_cited_memories(uuid, text, integer)
  to onebrain_app;
