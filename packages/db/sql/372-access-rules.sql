-- DEV-32617: what the routes of the access rules need beside their policies
-- (370-memory-only-tables.sql) and the keys (371-access-keys.sql). Safe to run again.

-- A removed rule never comes back. Everyone holds its id (readable_access_keys), which is what opened
-- its memories: active again it would hide, without a word, what everybody could read since, also from
-- people who were never told. Draft is refused too, or it would be one step on the way. Whoever writes
-- it, so no later function and no repair by hand does it either.
create or replace function access_rules_stay_removed() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  raise exception 'a removed access rule never comes back' using errcode = '42501';
end $$;
select onebrain_deploy.trigger('access_rules', 'access_rules_stay_removed', $ddl$
create trigger access_rules_stay_removed before update of state on access_rules
  for each row when (old.state = 'removed' and new.state in ('draft', 'active'))
  execute function access_rules_stay_removed()
$ddl$);

-- The live memories one rule alone hides: they open when it is removed. By the keys of each memory,
-- not by its memory_access row, as the keys are what a read goes by; a key that is a removed rule's
-- hides nothing. For an admin only, none for anyone else, and a definer, as access_rules_covered(): an
-- admin the rule does not admit sees none of these memories. So no role may ask for the ids: the
-- number, from access_rule_opens, is all it tells them. It reads each of them, for the event of a removal,
-- which stays for good; the page that asks before it (access_rule_preview, 376-access-apply.sql) counts
-- by the same rule and estimates a big number.
create or replace function access_rule_alone(p_rule uuid) returns setof uuid
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.memory_id
    from memory_access a
    join memories m on m.id = a.memory_id
                   and m.status in ('unreviewed', 'accepted')
                   and (m.valid_to is null or m.valid_to > now())
   where a.workspace_id = (select app_workspace_id()) and (select access_rules_admin())
     and a.state in ('ruled', 'overruled')
     and p_rule = any (m.access_keys)
     and not exists (select 1 from unnest(m.access_keys) as k
                      where k <> p_rule
                        and not exists (select 1 from access_rules r
                                         where r.workspace_id = a.workspace_id and r.id = k
                                           and r.state = 'removed'))
$$;
create or replace function access_rule_opens(p_rule uuid) returns integer
  language sql stable security definer set search_path = public, pg_temp as $$
  select count(*)::integer from access_rule_alone(p_rule)
$$;

-- The memories that wait for the check, or that the model could not tell about, a page at a time by
-- id, from the nil uuid on: the job of a removed rule sends each to the check again (openWaiting,
-- packages/domain/src/access-rules/apply.ts), or it would stay with one person for a rule that is
-- gone. An overruled one waits too while it holds the key of a person: the model was unsure about a
-- rule that came after the overrule (set_memory_access). For the loop alone: the ids go into the jobs
-- and nowhere else.
--
-- By the primary key, so all pages together read memory_access once. A memory is read for an overruled
-- row only: joined for every row, each page walked memories from its first id to where the page starts.
create or replace function access_checks_waiting(p_after uuid, p_limit integer)
  returns table (memory_id uuid)
  language sql stable security definer set search_path = public, pg_temp as $$
  select a.memory_id
    from memory_access a
   where a.workspace_id = (select app_workspace_id()) and a.memory_id > p_after
     and (a.state in ('pending', 'unsure')
          or a.state = 'overruled'
             and exists (select 1 from memories m cross join unnest(m.access_keys) as k
                          where m.id = a.memory_id
                            and not exists (select 1 from access_rules r
                                             where r.workspace_id = a.workspace_id and r.id = k)))
   order by a.memory_id
   limit p_limit
$$;

-- Takes a person who leaves the workspace, or is removed from it, out of every rule that names them,
-- drafts too, so coming back gives them nothing back. removeMember and leaveWorkspace
-- (packages/domain/src/identity/members.ts) call it in the transaction that takes their groups and
-- grants, once they hold the person's membership row. Answers the ids of the rules it changed, for
-- the audit event. A definer, as someone who leaves is mostly no admin; for that person, or for an
-- admin. A rule that then admits nobody stays active: it hides, and never opens. A removed rule keeps
-- its names: it opens to everyone, and its row is the history of who saw what.
--
-- The lock is the one every write of a rule takes first (lockRules, rules.ts). So a rule being
-- written with this person in it is committed and found here, or it waits and then finds no member.
create or replace function access_rules_forget(p_principal uuid) returns uuid[]
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_rules uuid[];
begin
  if p_principal is distinct from app_principal_id() and not access_rules_admin() then
    raise exception 'only a workspace admin takes someone else out of the access rules'
      using errcode = 'OB403';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('access-rules:' || v_ws::text, 0));
  with changed as (
    update access_rules r set principal_ids = array_remove(r.principal_ids, p_principal)
     where r.workspace_id = v_ws and r.state <> 'removed' and p_principal = any (r.principal_ids)
    returning r.id
  )
  select coalesce(array_agg(c.id order by c.id), '{}'::uuid[]) into v_rules from changed c;
  return v_rules;
end $$;

-- An erasure masks its term in a rule's sentence, whatever the rule's state
-- (packages/domain/src/erasure/files.ts), as erase_set_map_line does in a folder map's line
-- (361-folder-map.sql): the write names the ciphertext the job read, and is skipped when the row holds
-- another by then. The version stays: the admin changed no wording, and what was decided holds.
-- Answers whether it wrote.
create or replace function erase_set_rule_sentence(
  p_erasure uuid, p_rule uuid, p_old bytea, p_sentence bytea
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform erasure_running(p_erasure);
  update access_rules r set sentence_enc = p_sentence
   where r.workspace_id = app_workspace_id() and r.id = p_rule and r.sentence_enc = p_old;
  return found;
end $$;

revoke execute on function access_rules_stay_removed(), access_rule_alone(uuid),
  access_rule_opens(uuid), access_checks_waiting(uuid, integer), access_rules_forget(uuid),
  erase_set_rule_sentence(uuid, uuid, bytea, bytea) from public;
grant execute on function access_rule_opens(uuid), access_rules_forget(uuid) to onebrain_app;
-- An admin's removal called it before the job did.
revoke execute on function access_checks_waiting(uuid, integer) from onebrain_app;
grant execute on function access_checks_waiting(uuid, integer) to onebrain_loop;
grant execute on function erase_set_rule_sentence(uuid, uuid, bytea, bytea) to onebrain_worker;
