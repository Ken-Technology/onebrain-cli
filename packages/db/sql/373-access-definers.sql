-- DEV-32611: the definer functions that read memories for a caller follow the access rules. They run
-- as the owner, so memories_app and chunks_app (371-access-keys.sql) do not bind them, and each says
-- the rule itself: a row counts when its access_keys are null, or the caller holds all of them
-- (readable_access_keys(), inside a select, so it runs once and only when a row has keys). For
-- anyone else the memory does not exist: no row, no id, no count and no error of its own.
-- Safe to run again.
--
-- Every function here is the latest one of the file named above it, word for word, plus those
-- conditions. Only onebrain_app may run them, so none serves the loop, which reads
-- forgotten_memories itself (packages/domain/src/loop/forgotten.ts). The three functions both run
-- (restricted_evidence, outdated_evidence, settle_improvement) stay as they are: a member's accept
-- gives them a change it already read through improvements_app, and answers none of what they say.

-- 1. A forget keeps the keys its memory had, beside its place and its dedupe key: it outlives the
--    memory's row. Null as on memories: no rule covered it. Like the table (88-loop-forgotten.sql)
--    the column is made here, not in schema.ts, and no row needs filling: no memory had a key before
--    371. Guarded, as a bare alter table takes the exclusive lock on every migrate (DEV-14240). Here
--    for a new database: one in use has the column by now, from a step of its own in migrate.ts.
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'forgotten_memories'
                    and column_name = 'access_keys') then
    alter table forgotten_memories add column if not exists access_keys uuid[];
  end if;
end $$;

-- 346-memory-move.sql's, plus the keys.
create or replace function keep_forgotten_vector() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_principal uuid := app_principal_id();
begin
  -- A worker job or the owner sets no principal: nothing is kept. Checked first, so
  -- loop_agent_id(), which needs app.workspace_id, runs only inside a principal's transaction.
  if v_principal is null or not exists (
    select 1 from principals p where p.id = v_principal and p.kind in ('user', 'agent')
  ) then
    return null;
  end if;
  if v_principal = loop_agent_id() then
    return null;
  end if;
  -- A rewrite a restore undid (task 200): no forget.
  if coalesce(current_setting('app.undo_rewrite', true), '') = 'on' then
    return null;
  end if;
  -- A memory a move merged into the one already in its destination (DEV-20542): no forget.
  if coalesce(current_setting('app.move_merge', true), '') = 'on' then
    return null;
  end if;
  insert into forgotten_memories
    (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key,
     access_keys)
  select e.workspace_id, new.id, e.model_id, e.embedding, new.folder_node_id,
         new.owner_principal_id, new.dedupe_key, new.access_keys
    from chunks c
    join chunk_embeddings e on e.workspace_id = c.workspace_id and e.chunk_id = c.id
   where c.workspace_id = new.workspace_id and c.owner_kind = 'memory' and c.owner_id = new.id
     and e.embedding is not null
  on conflict (memory_id, model_id) do nothing;
  -- No vector to keep: the dedupe key alone, so the same words are still refused (task 82).
  if not exists (select 1 from forgotten_memories f where f.memory_id = new.id) then
    insert into forgotten_memories
      (workspace_id, memory_id, model_id, embedding, folder_node_id, owner_principal_id, dedupe_key,
       access_keys)
    values (new.workspace_id, new.id, '', null, new.folder_node_id, new.owner_principal_id,
            new.dedupe_key, new.access_keys)
    on conflict (memory_id, model_id) do nothing;
  end if;
  return null;
end $$;

-- A decision can come after the forget: the check of a save that was forgotten meanwhile, or a new
-- rule that covers old memories. The forget takes the new keys, or it would go on answering 409 with
-- its id to people the rule hides the memory from. Not one kept in a private place: its owner alone
-- can ask about it, and a rule about the shared copy is not about that. A move changes no forget:
-- each stays where the words were forgotten, with the keys they had there.
create or replace function memories_access_forgotten() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update forgotten_memories f set access_keys = new.access_keys
    from nodes n
   where f.workspace_id = new.workspace_id and f.memory_id = new.id
     and n.workspace_id = f.workspace_id and n.id = f.folder_node_id
     and n.visibility::text <> 'private'
     and f.access_keys is distinct from new.access_keys;
  return null;
end $$;
select onebrain_deploy.trigger('memories', 'memories_access_forgotten', $ddl$
create trigger memories_access_forgotten after update on memories
  for each row when (new.access_keys is distinct from old.access_keys
                     and new.folder_node_id is not distinct from old.folder_node_id)
  execute function memories_access_forgotten()
$ddl$);

-- 2. The forgets a save, a restore or a move of the caller's may restate: only those whose keys the
--    caller holds. So words somebody else forgot under a rule are saved as if nobody ever had.
--    363-forgotten-match-live-check.sql's. "Live again" asks the keys too: a caller whose forget
--    was undone by a memory hidden from them would else learn of it by the 409 that is missing.
--    p_key is one dedupe key or several with commas between: a text has one for each set of access
--    keys it may have been forgotten under (readableKeySets, packages/domain/src/memories/keys.ts).
--    The forgotten memory itself is live again when it is live in this place, whatever its dedupe key:
--    a rule that covers it after its restore changes that key, and the forget keeps the old one.
create or replace function forgotten_match(
  p_folder uuid, p_owner uuid, p_key text, p_model text, p_vector text, p_min double precision,
  p_limit integer
) returns table (memory_id uuid, similarity double precision, same_key boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_vector halfvec(1024);
begin
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner checks a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'checking a folder needs write access to it' using errcode = 'OB403';
  end if;
  v_vector := p_vector::halfvec(1024);
  return query
    with here as materialized (
      select f.id, f.memory_id, f.dedupe_key,
             case when v_vector is not null and f.model_id = p_model and f.embedding is not null
                  then f.embedding <=> v_vector end as distance
        from forgotten_memories f
       where f.workspace_id = app_workspace_id()
         and (case when p_folder is not null then f.folder_node_id = p_folder
                   else f.folder_node_id is null and f.owner_principal_id = p_owner end)
         and (f.access_keys is null or f.access_keys <@ (select readable_access_keys()))
    ), near as (
      select s.memory_id, 1 - s.distance as similarity
        from (select h.id, h.memory_id, h.dedupe_key, h.distance
                from here h
               where h.distance <= 1 - p_min
               order by h.distance, h.id) s
       where not (exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.dedupe_key = s.dedupe_key
                       and l.valid_to is null and l.status <> 'archived'
                       and (l.access_keys is null or l.access_keys <@ (select readable_access_keys()))
                    offset 0)
                  or exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.id = s.memory_id
                       and l.folder_node_id is not distinct from p_folder
                       and (p_folder is not null or l.owner_principal_id = p_owner)
                       and l.valid_to is null
                       and (l.access_keys is null or l.access_keys <@ (select readable_access_keys()))
                    offset 0))
       order by s.distance, s.id
       limit p_limit
    ), keyed as (
      select distinct h.memory_id
        from here h
       where h.dedupe_key = any (string_to_array(p_key, ','))
         and not (exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.dedupe_key = h.dedupe_key
                       and l.valid_to is null and l.status <> 'archived'
                       and (l.access_keys is null or l.access_keys <@ (select readable_access_keys()))
                    offset 0)
                  or exists (
                    select 1 from memories l
                     where l.workspace_id = app_workspace_id() and l.id = h.memory_id
                       and l.folder_node_id is not distinct from p_folder
                       and (p_folder is not null or l.owner_principal_id = p_owner)
                       and l.valid_to is null
                       and (l.access_keys is null or l.access_keys <@ (select readable_access_keys()))
                    offset 0))
    )
    select coalesce(n.memory_id, k.memory_id), n.similarity, k.memory_id is not null
      from near n full join keyed k on k.memory_id = n.memory_id
     order by k.memory_id is not null desc, n.similarity desc nulls last;
end $$;

-- 314-stier-save-check-reads-kept-text.sql's.
create or replace function forgotten_kept_texts(p_folder uuid, p_owner uuid, p_ids uuid[])
returns table (memory_id uuid, id uuid, text_enc bytea)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner checks a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'checking a folder needs write access to it' using errcode = 'OB403';
  end if;
  return query
    select distinct on (f.memory_id) f.memory_id, f.id, f.text_enc
      from forgotten_memories f
     where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
       and f.text_enc is not null
       and (case when p_folder is not null then f.folder_node_id = p_folder
                 else f.folder_node_id is null and f.owner_principal_id = p_owner end)
       and (f.access_keys is null or f.access_keys <@ (select readable_access_keys()))
       and not exists (select 1 from memories m
                        where m.workspace_id = f.workspace_id and m.id = f.memory_id)
     order by f.memory_id, f.id;
end $$;

-- 220-stier-forget-sticks.sql's.
create or replace function lift_forgotten(p_folder uuid, p_owner uuid, p_ids uuid[])
returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_count integer;
begin
  if not exists (
    select 1 from principals p where p.id = app_principal_id() and p.kind = 'user'
  ) then
    raise exception 'only a person lifts a forget' using errcode = 'OB403';
  end if;
  if p_folder is null then
    if p_owner is null or p_owner is distinct from app_acts_as() then
      raise exception 'only its owner lifts a forget in a private place' using errcode = 'OB403';
    end if;
  elsif not can_write(p_folder) then
    raise exception 'lifting a forget needs write access to the folder' using errcode = 'OB403';
  end if;
  with gone as (
    delete from forgotten_memories f
     where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
       and (case when p_folder is not null then f.folder_node_id = p_folder
                 else f.folder_node_id is null and f.owner_principal_id = p_owner end)
       and (f.access_keys is null or f.access_keys <@ (select readable_access_keys()))
    returning 1
  )
  select count(*)::integer into v_count from gone;
  return v_count;
end $$;

-- 312-stier-erasure-forgotten.sql's two: a forget fills the rows it just kept with their text. Its
-- caller holds the keys of the memory it forgets, so only a call with another id finds less.
create or replace function forgotten_without_text(p_memory uuid) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select f.id from forgotten_memories f
   where f.workspace_id = app_workspace_id() and f.memory_id = p_memory and f.text_enc is null
     and case when f.folder_node_id is not null then can_write(f.folder_node_id)
              else f.owner_principal_id = app_acts_as() end
     and (f.access_keys is null or f.access_keys <@ (select readable_access_keys()))
   order by f.id
$$;

create or replace function set_forgotten_text(p_id uuid, p_text bytea) returns void
language sql volatile security definer set search_path = public, pg_temp as $$
  update forgotten_memories f set text_enc = p_text
   where f.workspace_id = app_workspace_id() and f.id = p_id and f.text_enc is null
     and case when f.folder_node_id is not null then can_write(f.folder_node_id)
              else f.owner_principal_id = app_acts_as() end
     and (f.access_keys is null or f.access_keys <@ (select readable_access_keys()))
$$;

-- 3. Search's words half: 304-search-words-ranked.sql's, whose comment says how it ranks. A hidden
--    chunk is left out before the ranking, by the copy of its memory's keys on the chunk, so it takes
--    none of the p_limit places: 600 hidden ones left a person none of their own matches. Written
--    as chunks_app writes it, so the planner still expects to keep nearly every row.
create or replace function chunks_matching(
  p_query tsquery, p_limit integer, p_kinds text[], p_under text[], p_scope text[],
  p_tags text[], p_sensitivity text[], p_archived boolean, p_from timestamptz,
  p_to timestamptz, p_memory_kinds text[]
) returns setof uuid
language sql stable security definer set search_path = public, pg_temp
rows 500 as $$
  with readable as (select unnest((select readable_node_ids())) as id),
  -- The nodes under a skill the caller may read: search reads the skill as the caller.
  in_skill as (
    select n.id from nodes n
     where n.workspace_id = (select app_workspace_id())
       and n.ancestors && array(select s.id from nodes s
                                 where s.workspace_id = (select app_workspace_id()) and s.kind = 'skill'
                                   and s.id in (select id from readable))
  )
  -- Every match that the chunk and its node let through (chunks_app and the filters they decide),
  -- ranked in full. offset 0 keeps the checks below out of this subquery. The list of nodes is written
  -- out here: through readable it costs 2 ms more at 20,000, written down and read back (DEV-35179).
  select r.id from (
    select c.id, c.owner_kind, c.owner_id, c.node_id, ts_rank(c.search, p_query) as rank
      from chunks c
     where c.workspace_id = (select app_workspace_id()) and c.search @@ p_query
       and (c.node_id in (select unnest((select readable_node_ids())))
            or (c.node_id is null and c.owner_principal_id = (select app_acts_as())))
       and case when c.access_keys is null or c.access_keys <@ (select readable_access_keys())
                then 0 else 1 end <> 1
       and case
             when c.owner_kind = 'memory' then 'memory' = any (p_kinds)
             when 'file' = any (p_kinds) and 'skill' = any (p_kinds) then true
             when 'file' = any (p_kinds) then c.node_id not in (select id from in_skill)
             when 'skill' = any (p_kinds) then c.node_id in (select id from in_skill)
             else false
           end
       and (cardinality(p_under) = 0 and (cardinality(p_scope) = 0 or c.node_id is null)
            or c.node_id in (
              select n.id from nodes n
               where n.workspace_id = (select app_workspace_id())
                 and not exists (select 1 from unnest(p_under) as p(path)
                                  where not (n.path = p.path or starts_with(n.path, p.path || '/')))
                 and (cardinality(p_scope) = 0
                      or exists (select 1 from unnest(p_scope) as p(path)
                                  where n.path = p.path or starts_with(n.path, p.path || '/')))))
       and (cardinality(p_tags) = 0 and cardinality(p_sensitivity) = 0
            or c.owner_kind = 'file_version' and c.node_id in (
              select nm.node_id from node_meta nm
               where nm.workspace_id = (select app_workspace_id())
                 and nm.tags @> p_tags
                 and (cardinality(p_sensitivity) = 0 or nm.sensitivity = any (p_sensitivity))))
     order by rank desc, c.id
    offset 0
  ) r
  -- Then, best first, what the file version or the memory decides, looked up by its id, until
  -- p_limit pass: a broad question reads a few more than p_limit, a narrow one more. Joined to
  -- every memory before the ranking instead, it took seconds when most memories matched. Each check is
  -- what search's own join gives: file_versions_app or memories_app, then what counts. The version's
  -- file is looked up in readable out here, where Postgres hashes the list once: inside the subquery
  -- it read the list again for every file chunk, every node for an admin (DEV-16936). A memory's
  -- folder is its chunk's, which passed above: only another one is looked up, so the list is hashed
  -- once (DEV-35179).
   where (r.owner_kind = 'file_version' and (
            select fv.node_id from file_versions fv, nodes n
             where fv.id = r.owner_id and fv.workspace_id = (select app_workspace_id())
               and n.id = r.node_id and n.deleted_at is null and fv.version = n.current_version)
          in (select id from readable))
      or (r.owner_kind = 'memory'
          and exists (
            select 1 from memories m
             where m.id = r.owner_id and m.workspace_id = (select app_workspace_id())
               and (m.folder_node_id = r.node_id or m.folder_node_id in (select id from readable)
                    or (m.folder_node_id is null and m.owner_principal_id = (select app_acts_as())))
               and m.status = any (case when p_archived then array['unreviewed', 'accepted', 'archived']
                                        else array['unreviewed', 'accepted'] end)
               and (m.valid_to is null or m.valid_to > now())
               and (p_from is null or m.valid_from >= p_from)
               and (p_to is null or m.valid_from < p_to)
               and (cardinality(p_memory_kinds) = 0 or coalesce(m.kind, 'fact') = any (p_memory_kinds)))
          and (r.node_id is null
               or exists (select 1 from nodes n where n.id = r.node_id and n.deleted_at is null)))
   order by r.rank desc, r.id
   limit p_limit
$$;

--    102-search-words.sql's form with one argument goes: it gave the ids of hidden chunks too, and no
--    image since DEV-16063 calls it. 102 makes it again on every run, in the same
--    transaction, so no request meets it. A rollback further back runs its own 102, which keeps it.
drop function if exists chunks_matching(tsquery);

-- 4. The memories a file's changes cited: 251-file-read.sql's, in both places it reads memories.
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
                                else node_access(cm.folder_node_id) is not null end
                       and (cm.access_keys is null
                            or cm.access_keys <@ (select readable_access_keys()))))
           end
  )
  select m.id, m.created_at, f.path
    from me
    cross join cited c
    join memories m on m.workspace_id = me.ws and m.id = c.memory_id
    left join nodes f on f.workspace_id = me.ws and f.id = m.folder_node_id
   where case when m.folder_node_id is null then m.owner_principal_id = me.who
              else node_access(m.folder_node_id) is not null end
     and (m.access_keys is null or m.access_keys <@ (select readable_access_keys()))
     and ((m.folder_node_id is null and m.owner_principal_id = me.who)
          or (m.folder_node_id is not null
              and (f.visibility = 'workspace' or f.owner_principal_id = me.who)))
     and (coalesce(p_prefix, '') = ''
          or (m.folder_node_id is not null
              and (f.path = p_prefix or starts_with(f.path, p_prefix || '/'))))
   order by m.created_at, m.id
   limit p_limit
$$;

--    A change its owner shared shows while every memory it cites is there (improvements_app,
--    250-improvement-probe.sql). One hidden from the caller counts as gone: the text of a change
--    drawn from it says what the rule hides, and an id that answers "there" says that it exists.
--    98-loop-orphan-visibility.sql's.
create or replace function cites_missing_memory(p_citations jsonb) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1 from unnest(cited_memory_ids(p_citations)) as c(id)
     where not exists (select 1 from memories m
                        where m.workspace_id = app_workspace_id() and m.id = c.id
                          and (m.access_keys is null
                               or m.access_keys <@ (select readable_access_keys()))))
$$;

-- 5. The digest's uses of a week: 318-stier-digest-week-uses.sql's.
create or replace function digest_week_uses(p_from timestamptz, p_to timestamptz)
returns table (item_kind text, item_id uuid, uses integer)
language sql stable security definer set search_path = public, pg_temp as $$
  select e.item_kind, e.item_id, count(*)::int
    from usage_events e
   where e.workspace_id = app_workspace_id()
     and e.at >= p_from and e.at < p_to
     and e.event in ('read', 'cited', 'acted_ok', 'feedback_useful')
     and case when e.item_kind = 'memory'
              then exists (select 1 from memories m
                            where m.workspace_id = e.workspace_id and m.id = e.item_id
                              and (m.folder_node_id in (select unnest((select readable_node_ids())))
                                   or (m.folder_node_id is null
                                       and m.owner_principal_id = app_acts_as()))
                              and (m.access_keys is null
                                   or m.access_keys <@ (select readable_access_keys())))
              else e.item_id in (select unnest((select readable_node_ids())))
         end
   group by e.item_kind, e.item_id
$$;

-- 6. After a move: 346-memory-move.sql's. Whoever moved a memory sees it, so only a call with
--    another id finds less; it could learn that a hidden memory is there and rewrite its search text.
create or replace function memories_moved(p_ids uuid[], p_chunks uuid[], p_documents text[])
returns setof uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_workspace uuid := app_workspace_id();
  v_ids uuid[];
  v_id uuid;
begin
  if v_workspace is null then
    raise exception 'no workspace' using errcode = 'OB403';
  end if;
  if coalesce(cardinality(p_chunks), 0) <> coalesce(cardinality(p_documents), 0) then
    raise exception 'one document for each chunk' using errcode = '22023';
  end if;
  select coalesce(array_agg(m.id order by m.id), '{}'::uuid[]) into v_ids
    from memories m
   where m.workspace_id = v_workspace and m.id = any (p_ids)
     and m.folder_node_id is not null and can_write(m.folder_node_id)
     and (m.access_keys is null or m.access_keys <@ (select readable_access_keys()));

  foreach v_id in array v_ids loop
    perform pg_advisory_xact_lock(hashtextextended(v_id::text, 0));
  end loop;
  perform 1 from chunks c
    where c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = any (v_ids)
    order by c.id
    for update;

  update chunks c
     set node_id = m.folder_node_id,
         owner_principal_id = null,
         search = coalesce(
           (select to_tsvector('english', d.document)
              from unnest(p_chunks, p_documents) as d(chunk_id, document)
             where d.chunk_id = c.id and d.document is not null and octet_length(c.text_enc) > 31
             limit 1),
           c.search)
    from memories m
   where c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = m.id
     and m.workspace_id = v_workspace and m.id = any (v_ids);

  update chunk_embeddings e
     set node_id = c.node_id, owner_principal_id = c.owner_principal_id
    from chunks c
   where e.workspace_id = v_workspace and e.chunk_id = c.id
     and c.workspace_id = v_workspace and c.owner_kind = 'memory' and c.owner_id = any (v_ids)
     and (e.node_id is distinct from c.node_id
          or e.owner_principal_id is distinct from c.owner_principal_id);

  with gone as (
    delete from memory_targets t
     where t.workspace_id = v_workspace and t.memory_id = any (v_ids) and t.state = 'waiting'
    returning t.memory_id
  )
  update memories m set targeted_at = null
    from (select distinct g.memory_id from gone g) w
   where m.workspace_id = v_workspace and m.id = w.memory_id and m.targeted_at is not null;

  return query
    select i.id from unnest(v_ids) as i(id)
     where not exists (select 1 from chunks c
                        where c.workspace_id = v_workspace and c.owner_kind = 'memory'
                          and c.owner_id = i.id)
        or exists (select 1 from chunks c
                    where c.workspace_id = v_workspace and c.owner_kind = 'memory'
                      and c.owner_id = i.id and octet_length(c.text_enc) > 31
                      and c.id <> all (coalesce(p_chunks, '{}'::uuid[])));
end $$;

-- 7. Which of these memories a rule hides from the caller, by the memory or, once its row is gone, by
--    the forget it left. For an agent's restore, which reads what a memory was merged into from the
--    audit log, where a hidden memory looks like a deleted one (packages/domain/src/memories/restore.ts).
--    The answer is itself a secret: nothing a caller is told may rest on an id being in it.
create or replace function memories_hidden(p_ids uuid[]) returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select m.id from memories m
   where m.workspace_id = app_workspace_id() and m.id = any (p_ids)
     and not (coalesce(m.access_keys, '{}'::uuid[]) <@ (select readable_access_keys()))
  union
  select f.memory_id from forgotten_memories f
   where f.workspace_id = app_workspace_id() and f.memory_id = any (p_ids)
     and not (coalesce(f.access_keys, '{}'::uuid[]) <@ (select readable_access_keys()))
$$;

-- 8. Which of the keys in readable_access_keys() are removed rules. Everyone holds those, and they only
--    grow in number, so a save looks for its words under fewer mixes of them
--    (packages/domain/src/memories/keys.ts). It names nothing the caller does not hold already.
create or replace function removed_access_rules() returns uuid[]
language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(array_agg(r.id), '{}'::uuid[]) from access_rules r
   where r.workspace_id = app_workspace_id() and r.state = 'removed'
$$;

-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function keep_forgotten_vector(), memories_access_forgotten() from public;
revoke execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer),
  forgotten_kept_texts(uuid, uuid, uuid[]), lift_forgotten(uuid, uuid, uuid[]),
  forgotten_without_text(uuid), set_forgotten_text(uuid, bytea),
  chunks_matching(tsquery, integer, text[], text[], text[], text[], text[], boolean, timestamptz,
                  timestamptz, text[]),
  file_cited_memories(uuid, text, integer), cites_missing_memory(jsonb),
  digest_week_uses(timestamptz, timestamptz), memories_moved(uuid[], uuid[], text[]),
  memories_hidden(uuid[]), removed_access_rules()
  from public;
grant execute on function
  forgotten_match(uuid, uuid, text, text, text, double precision, integer),
  forgotten_kept_texts(uuid, uuid, uuid[]), lift_forgotten(uuid, uuid, uuid[]),
  forgotten_without_text(uuid), set_forgotten_text(uuid, bytea),
  chunks_matching(tsquery, integer, text[], text[], text[], text[], text[], boolean, timestamptz,
                  timestamptz, text[]),
  file_cited_memories(uuid, text, integer), cites_missing_memory(jsonb),
  digest_week_uses(timestamptz, timestamptz), memories_moved(uuid[], uuid[], text[]),
  memories_hidden(uuid[]), removed_access_rules()
  to onebrain_app;
