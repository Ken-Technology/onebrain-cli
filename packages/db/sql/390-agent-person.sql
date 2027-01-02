-- DEV-32640: the person of a workspace-owned agent, who answers for it
-- (principals.person_principal_id). The access rules show them what the model could not decide about
-- its saves (377-agent-person-keys.sql), and they decide about its saves as people do about their own
-- (375-overrule.sql). It gives the agent nothing: owner_principal_id stays null, so its keys never
-- act as that person. Safe to run again.

-- principals_app is select only, so a definer function writes it. p_person null: nobody. False when
-- the workspace has no agent of its own with this id; 22023 when the person is not in it. A deleted
-- agent too: what it saved is still there, for its person to see or for nobody.
create or replace function set_agent_person(p_agent uuid, p_person uuid) returns boolean
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not is_admin_person() then
    raise exception 'workspace admins only' using errcode = 'OB403';
  end if;
  if p_person is not null then
    -- Locked: a removal of the person waits for this, and the trigger below then clears it.
    perform 1 from workspace_members m join principals p on p.id = m.principal_id
      where m.workspace_id = app_workspace_id() and m.principal_id = p_person
        and p.kind = 'user' and p.deleted_at is null
        for share of m;
    if not found then
      raise exception 'the person is not a member of this workspace' using errcode = '22023';
    end if;
  end if;
  update principals set person_principal_id = p_person
   where id = p_agent and kind = 'agent' and workspace_id = app_workspace_id()
     and owner_kind = 'workspace';
  return found;
end $$;

-- Who leaves or is removed is no agent's person any more, and is not again when they come back: as
-- their groups, grants and keys (101-members.sql). A definer: the role that removes may not write
-- principals.
create or replace function forget_agent_person() returns trigger
  language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update principals set person_principal_id = null
   where workspace_id = old.workspace_id and kind = 'agent'
     and person_principal_id = old.principal_id;
  return null;
end $$;
select onebrain_deploy.trigger('workspace_members', 'workspace_members_agent_person', $ddl$
create trigger workspace_members_agent_person after delete on workspace_members
  for each row execute function forget_agent_person()
$ddl$);

revoke execute on function set_agent_person(uuid, uuid), forget_agent_person() from public;
grant execute on function set_agent_person(uuid, uuid) to onebrain_app;
