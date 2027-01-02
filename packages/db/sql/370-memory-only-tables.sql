-- DEV-32585: the access rules and the one-time links. The tables are in schema.ts (migration 0036);
-- this file holds their policies and grants. What a rule does to who sees a memory is in
-- 371-access-keys.sql. Safe to run again.
--
-- An access rule is an admin's sentence and who may see what it covers. The sentence itself says
-- that something is hidden, so a rule and the model's verdicts show to admins only, and a refused
-- read answers no rows, the same as a workspace with no rules.

select onebrain_deploy.row_security('access_rules');
select onebrain_deploy.row_security('memory_access');
select onebrain_deploy.row_security('access_rule_hits');
select onebrain_deploy.row_security('invites');

-- Whether the caller is a person who is an admin of the transaction's workspace. Not
-- is_admin_person() (21-agent-keys.sql): it trusts that no agent is ever a workspace member, which
-- no constraint holds, and an agent's admin membership would pass it. folder_map_admin()'s rule
-- (361-folder-map.sql), under its own name so that neither changes with the other. No board
-- passes either (app_board, 01-settings.sql).
create or replace function access_rules_admin() returns boolean
  language sql stable security definer set search_path = public, pg_temp as $$
  select not app_board() and exists (
    select 1
      from workspace_members m
      join principals p on p.id = m.principal_id
     where m.workspace_id = app_workspace_id()
       and m.principal_id = app_principal_id()
       and m.role = 'admin'
       and p.kind = 'user')
$$;

revoke execute on function access_rules_admin() from public;
grant execute on function access_rules_admin() to onebrain_app;

-- 0000's default privileges gave the API and the worker all four on every new table.
revoke all on access_rules, memory_access, access_rule_hits, invites
  from onebrain_app, onebrain_worker, onebrain_loop;

-- access_rules. An admin adds and changes them. Nobody deletes one: removed is a state, so the
-- history of who saw what stays. The loop and the worker read them to check memories.
select onebrain_deploy.policy('access_rules', 'access_rules_app', $ddl$
create policy access_rules_app on access_rules for all to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select access_rules_admin()))
  with check (workspace_id = (select app_workspace_id()) and (select access_rules_admin()))
$ddl$);
select onebrain_deploy.policy('access_rules', 'access_rules_loop', $ddl$
create policy access_rules_loop on access_rules for select to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('access_rules', 'access_rules_worker', $ddl$
create policy access_rules_worker on access_rules for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
-- What an admin's routes change of a rule, column by column. A preview that is asked for and a rule
-- that is switched on clear how far the look is, so these are here too. Left out is what only a function
-- of the owner writes: applied_at and preview_distance (access_rule_applied, access_rule_progress,
-- 376-access-apply.sql), or a request could say that everything the rule covers is hidden while it is
-- open; the rest is written once. The revoke of all above takes back the update on the whole table that
-- this file gave before, in the same step.
grant select, insert,
  update (state, principal_ids, group_ids, activated_at, removed_at, preview_started_at, previewed_at,
          sampled_from, walk_after, walked_at)
  on access_rules to onebrain_app;
grant select on access_rules to onebrain_loop, onebrain_worker;

-- A rule's id is a key in memories.access_keys, beside people's ids. The writer has to choose it, as
-- the sentence is encrypted under the row's id, so the choice is checked here: with a person's id a
-- rule would open what waits for that person to whomever the rule admits, and with the nil uuid,
-- which stands for nobody, what waits for nobody. A definer: an admin does not see every principal.
-- Id and workspace never change, or the same rule could take either id later. Principals get their
-- ids from the database, so none ever takes a rule's.
create or replace function access_rules_keep_id() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.id is distinct from old.id or new.workspace_id is distinct from old.workspace_id then
      raise exception 'an access rule keeps its id and its workspace' using errcode = '42501';
    end if;
  elsif new.id = '00000000-0000-0000-0000-000000000000'
        or exists (select 1 from principals p where p.id = new.id) then
    raise exception 'not an id for an access rule' using errcode = '42501';
  end if;
  return new;
end $$;
select onebrain_deploy.trigger('access_rules', 'access_rules_keep_id', $ddl$
create trigger access_rules_keep_id before insert or update of id, workspace_id on access_rules
  for each row execute function access_rules_keep_id()
$ddl$);
-- Trigger functions need no execute grant to fire; 01-settings.sql's rule still names them.
revoke execute on function access_rules_keep_id() from public;

-- memory_access. A row shows only with its memory: the subquery runs under the policy on memories,
-- so a row about a memory the caller cannot read never says that the memory exists. By the
-- memory's id, so that policy runs for that one row (as item_usage_app, 110-stier-tables.sql).
-- The loop works from the rows and counts its tries, and that is all it writes: the triggers on
-- memories and set_memory_access (371-access-keys.sql) write the rest as the owner. By hand the loop
-- could mark a waiting memory overruled, or put another person in person_id, whom an unsure memory
-- shows to.
select onebrain_deploy.policy('memory_access', 'memory_access_app', $ddl$
create policy memory_access_app on memory_access for select to onebrain_app
  using (workspace_id = (select app_workspace_id())
         and exists (select 1 from memories m where m.id = memory_access.memory_id))
$ddl$);
select onebrain_deploy.policy('memory_access', 'memory_access_loop', $ddl$
create policy memory_access_loop on memory_access for all to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('memory_access', 'memory_access_worker', $ddl$
create policy memory_access_worker on memory_access for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on memory_access to onebrain_app, onebrain_worker;
grant select, update (attempts) on memory_access to onebrain_loop;

-- access_rule_hits. The loop writes the model's verdicts and may delete them: they serve only until
-- their rule is applied or gets a new wording. An admin reads every one, for the preview's count,
-- also about a memory they cannot read themselves. So a memory in a private place must never get a
-- verdict: its row would tell the admin that it exists.
select onebrain_deploy.policy('access_rule_hits', 'access_rule_hits_app', $ddl$
create policy access_rule_hits_app on access_rule_hits for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and (select access_rules_admin()))
$ddl$);
select onebrain_deploy.policy('access_rule_hits', 'access_rule_hits_loop', $ddl$
create policy access_rule_hits_loop on access_rule_hits for all to onebrain_loop
  using (workspace_id = (select app_workspace_id()))
  with check (workspace_id = (select app_workspace_id()))
$ddl$);
select onebrain_deploy.policy('access_rule_hits', 'access_rule_hits_worker', $ddl$
create policy access_rule_hits_worker on access_rule_hits for select to onebrain_worker
  using (workspace_id = (select app_workspace_id()))
$ddl$);
grant select on access_rule_hits to onebrain_app, onebrain_worker;
grant select, insert, update, delete on access_rule_hits to onebrain_loop;

-- invites. A link is used before any principal or workspace is known, so nothing can go through a
-- policy: no role holds a privilege, and this admits no row (as web_sessions, 310-web-sessions.sql).
-- The functions that make, use and revoke a link come with the change that needs them. The wall is
-- here too, so that widening the false one day never opens another workspace's links.
select onebrain_deploy.policy('invites', 'invites_app', $ddl$
create policy invites_app on invites for select to onebrain_app
  using (workspace_id = (select app_workspace_id()) and false)
$ddl$);
