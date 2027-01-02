-- A private proposal: an improvement the loop drafted from one person's private memories
-- (improvements.private_to). Its title, why and body come from text only that person may read, so
-- only that person sees the row until they accept it. Accepting is consent to share the change, not
-- the memories: private_to is cleared, shared_by names them, and the row is then an ordinary
-- proposal. Replaces the improvements_app policy of 32-access-fast.sql. Safe to run again.

-- 32's rule, word for word, plus one clause in both halves: a row with private_to set passes only
-- for the person the caller acts for. A workspace admin is not that person. An agent owned by them
-- acts as them, so it reads the row. One policy for all, so select, update and delete take the
-- same rule (the API role has no delete on this table at all). The worker's and the loop's
-- policies are not touched: both are the workspace wall alone.
select onebrain_deploy.policy('improvements', 'improvements_app', $ddl$
create policy improvements_app on improvements for all to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and node_id in (select unnest((select readable_node_ids())))
         and (private_to is null or private_to = (select app_acts_as())))
  with check (workspace_id = (select app_workspace_id())
              and can_write(node_id)
              and (private_to is null or private_to = (select app_acts_as())))
$ddl$);

-- The API role never writes the two columns itself. The loop role sets private_to when it creates
-- the proposal, and the two functions below change them as the owner: task 19's evidence check
-- trusts shared_by, so nothing else may set it. Like the triggers of 30-access.sql this acts only
-- when current_user is onebrain_app, so the loop role and a definer function pass.
create or replace function refuse_private_change() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user = 'onebrain_app' then
    if tg_op = 'INSERT' then
      if new.private_to is not null or new.shared_by is not null then
        raise exception 'a proposal is made private by the loop only' using errcode = 'OB403';
      end if;
    elsif new.private_to is distinct from old.private_to or new.shared_by is distinct from old.shared_by then
      raise exception 'only its owner can share a private proposal, by accepting it' using errcode = 'OB403';
    end if;
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('improvements', 'improvements_private_guard', $ddl$
create trigger improvements_private_guard before insert or update on improvements
  for each row execute function refuse_private_change()
$ddl$);

-- Accepting a private proposal is its owner's consent: one statement clears private_to and names
-- them in shared_by. A definer function, because the owner may only read the file, and the update
-- trigger and the policy's with check both ask for write on it. It checks the caller itself: the
-- current workspace, a pending proposal, private to the person the caller acts for, and the caller
-- is that person and not an agent of theirs. Anything else is refused, with no word on why.
create or replace function share_private_improvement(p_improvement uuid) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  update improvements
     set private_to = null, shared_by = app_acts_as()
   where id = p_improvement and workspace_id = app_workspace_id()
     and status = 'pending' and private_to = app_acts_as()
     and app_principal_id() = app_acts_as();
  if not found then
    raise exception 'only its owner can share a private proposal' using errcode = 'OB403';
  end if;
end $$;

-- Dismissing a private proposal, by the same person under the same checks. It stays private. The
-- memory_targets rows of its cited memories on that node become considered at the node's current
-- version, so they are not drafted again until the file changes or more arrive: the same values
-- settle_improvement (77-settle-improvement.sql, task 19) writes for an ordinary dismiss. Only
-- rows that are this proposal's or nobody's. Returns the number of rows. No memory becomes
-- readable to anyone.
create or replace function dismiss_private_improvement(p_improvement uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_node uuid;
  v_citations jsonb;
  v_rows integer;
begin
  update improvements
     set status = 'dismissed', decided_by = app_principal_id(), decided_at = now()
   where id = p_improvement and workspace_id = app_workspace_id()
     and status = 'pending' and private_to = app_acts_as()
     and app_principal_id() = app_acts_as()
  returning node_id, citations into v_node, v_citations;
  if not found then
    raise exception 'only its owner can dismiss a private proposal' using errcode = 'OB403';
  end if;
  update memory_targets t
     set state = 'considered', improvement_id = null, updated_at = now(),
         considered_version = (select coalesce(n.current_version, 0) from nodes n
                                where n.workspace_id = t.workspace_id and n.id = v_node)
   where t.workspace_id = app_workspace_id() and t.node_id = v_node
     and (t.improvement_id = p_improvement or t.improvement_id is null)
     and t.memory_id in (
       -- The case keeps the cast behind the pattern test, whatever order the planner picks.
       select case when c ->> 'ref' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then (c ->> 'ref')::uuid end
         from jsonb_array_elements(coalesce(v_citations, '[]'::jsonb)) as c
        where c ->> 'kind' = 'memory');
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;

revoke execute on function refuse_private_change(), share_private_improvement(uuid),
  dismiss_private_improvement(uuid) from public;
grant execute on function share_private_improvement(uuid), dismiss_private_improvement(uuid) to onebrain_app;
