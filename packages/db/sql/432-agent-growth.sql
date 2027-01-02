-- DEV-33602: what agent messages cost after a year, and while they are off. Safe to run again.

-- Which agents changed one file is asked at each edit, under a lock (touchFile), and only of sessions
-- that run. So the daily purge-deleted job takes the files of a session that ended, and the pairs that
-- were told of it, a day after its end: a session that nobody saw for 11 minutes counts as ended, and a
-- laptop that was closed overnight goes on in the morning. One that comes back later says its next change
-- anew. A page is the next p_limit sessions with files after p_after, over all workspaces: one look into
-- the key for each. Answers the last of them, null at the end, and how many files went. A definer, as the
-- worker sees no workspace until it names one. Ids and hashes only.
create or replace function purge_agent_files(p_after uuid, p_limit integer, out last uuid, out files integer)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_page uuid[];
  v_gone uuid[];
begin
  with recursive page(id, n) as (
    (select f.session_id, 1 from agent_files f
      where p_after is null or f.session_id > p_after order by f.session_id limit 1)
    union all
    select (select f.session_id from agent_files f where f.session_id > p.id order by f.session_id limit 1), p.n + 1
      from page p where p.id is not null and p.n < p_limit)
  select array_agg(id order by id) filter (where id is not null) into v_page from page;
  last := case when cardinality(v_page) = p_limit then v_page[p_limit] end;
  select array_agg(s.id) into v_gone
    from agent_sessions s join agent_sessions r on r.id = s.root_id
   where s.id = any (v_page) and agent_ended_at(s, r) < now() - interval '1 day';
  delete from agent_overlaps o where o.first_id = any (v_gone);
  delete from agent_overlaps o using agent_sessions s
   where s.id = any (v_gone) and o.workspace_id = s.workspace_id and o.second_id = s.id;
  delete from agent_files f where f.session_id = any (v_gone);
  get diagnostics files = row_count;
end $$;

-- Whether a person signs in to a workspace, as resolve_membership (10-sign-in.sql) says it, and with it
-- whether agent messages are on there, as sign_in_agent_key (431) says for a key: so /mcp asks nothing
-- more of a person where they are off. That one stays for the API that still runs while a deploy migrates.
create or replace function sign_in_member(p_principal uuid, p_slug text)
  returns table (workspace_id uuid, slug text, role text, agent_messages boolean)
  language sql stable security definer set search_path = public, pg_temp as $$
  select r.workspace_id, r.slug, r.role, w.agent_messages
    from resolve_membership(p_principal, p_slug) r join workspaces w on w.id = r.workspace_id
$$;

-- One page of what agents wrote to each other, before the rest of a workspace goes in one statement
-- (delete_requested_workspace, 41-lifecycle.sql, whose checks these are): each message costs three
-- triggers, so a year of them does not fit into the time that one has. Each page is a transaction of its
-- own (runWorkspaceDelete), so a delete that was cut off goes on where it was. Answers how many rows went,
-- 0 when nothing is left. A table stands before the ones its rows point at.
create or replace function delete_agent_rows(p_workspace uuid, p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  t text;
  v_gone integer;
begin
  if p_workspace is null or p_workspace is distinct from app_workspace_id() then
    raise exception 'not the current workspace' using errcode = 'OB403';
  end if;
  perform 1 from workspaces where id = p_workspace and delete_requested_at is not null for no key update;
  if not found then
    return 0;
  end if;
  foreach t in array array['agent_message_words', 'agent_messages', 'agent_talk_marks', 'agent_talk_jobs',
                           'agent_talks', 'agent_overlaps', 'agent_files', 'agent_board_visits',
                           'agent_jobs', 'agent_sessions'] loop
    execute format('delete from %1$I where ctid = any (array(
                      select ctid from %1$I where workspace_id = $1 limit $2))', t) using p_workspace, p_limit;
    get diagnostics v_gone = row_count;
    if v_gone > 0 then
      return v_gone;
    end if;
  end loop;
  return 0;
end $$;

revoke execute on function purge_agent_files(uuid, integer), sign_in_member(uuid, text),
  delete_agent_rows(uuid, integer) from public;
grant execute on function purge_agent_files(uuid, integer), delete_agent_rows(uuid, integer) to onebrain_worker;
grant execute on function sign_in_member(uuid, text) to onebrain_app;
