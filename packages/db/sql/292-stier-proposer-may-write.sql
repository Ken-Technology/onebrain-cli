-- S-tier task 114: the loop applies no write an agent queued once that agent's keys are revoked,
-- holds it while the key is paused, and drops it once its proposer can no longer write it. Safe to
-- run again.
--
-- Since tasks 06 and 09 the loop's settle step applies, with no person involved, a pending write
-- nobody asked a person to review (an agent's propose: true, a person's MCP write) and an agent's
-- or an AI client's write to a skill that waited deferred. It checked the row, never the proposer:
-- a stolen or runaway key's queued writes, a SKILL.md every agent follows included, still landed
-- after an admin revoked the key.

-- Whether an agent holds a key that may write at a path now, as the API checks a key
-- (resolve_agent_key, 21-agent-keys.sql; requireScope and requirePath,
-- packages/domain/src/agents/scopes.ts): not revoked, not expired, with the write scope, and no
-- path prefix or one the path is or sits under. 'live' when one such key is not paused (the
-- large-deletion guard, 91-key-pause.sql), 'paused' when each one is, 'none' when there is none.
-- For the definer functions below only: granted to no role.
create or replace function agent_write_key(p_agent uuid, p_path text) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case when bool_or(k.paused_at is null) then 'live'
              when count(*) > 0 then 'paused'
              else 'none' end
    from agent_keys k
   where k.workspace_id = (select app_workspace_id()) and k.agent_principal_id = p_agent
     and k.revoked_at is null
     and (k.expires_at is null or k.expires_at > now())
     and 'write' = any (k.scopes)
     and (coalesce(k.path_prefix, '') = '' or p_path = k.path_prefix
          or starts_with(p_path, k.path_prefix || '/'))
$$;

revoke execute on function agent_write_key(uuid, text) from public;

-- What the loop may do with a write it did not make, by its proposer
-- (packages/domain/src/loop/gates/legacy-apply.ts, and the settle step's pick in
-- loop/tick/settle-deferred.ts):
-- - 'ok': the proposer exists and may write the improvement's node (writers_of, 95-writers-of.sql:
--   a person who is a writer there, an agent owned by a person through that person, a
--   workspace-owned agent through its own grants and role), and an agent also holds a key that may
--   write the node's path now (agent_write_key).
-- - 'paused': as 'ok', but each such key of the agent is paused. The loop drops the row as it drops
--   one of 'gone' (S-tier task 196): nothing waits for an admin to resume a key.
-- - 'gone': anything else. The proposer was deleted, is no longer a member or may only read, or is
--   an agent with no key left that may write there (revoked, expired, read only, limited to another
--   folder). Nothing brings the write back by itself, so the loop drops it.
-- A definer function: the loop's role reads no keys, members or grants. It answers for the current
-- workspace only: null for an id of another workspace, an unknown id and null.
create or replace function proposer_may_write(p_improvement uuid) returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case
           when p.id is null then 'gone'
           when p.kind::text = 'user' then
             case when p.id = any (writers_of(i.node_id)) then 'ok' else 'gone' end
           when p.kind::text = 'agent'
                and coalesce(p.owner_principal_id, p.id) = any (writers_of(i.node_id)) then
             case agent_write_key(p.id, n.path)
               when 'live' then 'ok' when 'paused' then 'paused' else 'gone'
             end
           else 'gone'
         end
    from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
    left join principals p on p.id = i.proposed_by and p.deleted_at is null
   where i.id = p_improvement and i.workspace_id = (select app_workspace_id())
$$;

revoke execute on function proposer_may_write(uuid) from public;
grant execute on function proposer_may_write(uuid) to onebrain_loop;

-- The empty file a new-file proposal leaves once the proposal will not apply: a file at version 0
-- with no proposal left pending or deferred is soft-deleted, as core's dismiss removes it
-- (packages/domain/src/improvements/dismiss.ts) and the loop's supersede does
-- (drop_superseded_targets, 99-loop-drop-deleted-targets.sql). For the loop's drop of a write whose
-- proposer is gone (loop/gates/legacy.ts) and the revoke's supersede below; the loop's role may not
-- soft-delete a node (71-loop-role.sql). False, with nothing changed, unless the improvement is of
-- the current workspace and dropped or superseded, and its file was removed.
create or replace function remove_dropped_empty_file(p_improvement uuid) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_node uuid;
begin
  select i.node_id into v_node from improvements i
   where i.id = p_improvement and i.workspace_id = v_ws and i.status in ('dropped', 'superseded');
  if v_node is null then
    return false;
  end if;
  update nodes set deleted_at = now()
   where workspace_id = v_ws and id = v_node and deleted_at is null
     and kind = 'file' and coalesce(current_version, 0) = 0
     and not exists (select 1 from improvements i
                      where i.workspace_id = v_ws and i.node_id = v_node
                        and i.status in ('pending', 'deferred'));
  return found;
end $$;

revoke execute on function remove_dropped_empty_file(uuid) from public;
grant execute on function remove_dropped_empty_file(uuid) to onebrain_loop;

-- The revoke's half (packages/domain/src/agents/keys.ts, revokeKey): the agent's open writes
-- (pending and deferred) that no key it still holds may make become superseded, the status the loop
-- gives a change that will not apply, so no review list or settle step carries them, and the empty
-- file of a new-file one goes. A paused key still counts here, and the loop drops its rows
-- (proposer_may_write answers 'paused'). A key limited to another folder does not. The agent's
-- owner or a workspace admin only (agent_key_right, 22-agent-owners.sql), as the revoke itself. A definer function, so the revoke
-- never fails on a row the revoker may read but not write (the app role's improvements policy and
-- improvements_write_update). Answers how many rows it superseded: 0 for an agent whose keys still
-- cover every one, for an id that is no agent of this workspace, and for null. A row it misses (a
-- propose that commits after it) is the loop's to drop (proposer_may_write answers 'gone').
create or replace function supersede_keyless_proposals(p_agent uuid) returns integer
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_ws uuid := app_workspace_id();
  v_ids uuid[];
  v_id uuid;
  v_count integer;
begin
  if agent_key_right(p_agent) is null then
    if exists (select 1 from principals
                where id = p_agent and kind = 'agent' and workspace_id = v_ws
                  and deleted_at is null) then
      raise exception 'the agent''s owner or a workspace admin only' using errcode = 'OB403';
    end if;
    return 0;
  end if;
  -- Two revokes of the agent's last two keys at once would each see the other key still live and
  -- supersede nothing. The second waits here until the first commits, and then sees both revoked.
  -- Not a row lock on the agent: a revoke holds its key row when it gets here, and delete_agent
  -- locks the agent and then its keys, so the two would deadlock.
  perform pg_advisory_xact_lock(hashtextextended('supersede_keyless_proposals:' || p_agent::text, 0));
  select coalesce(array_agg(i.id order by i.id), '{}') into v_ids
    from improvements i
    join nodes n on n.workspace_id = i.workspace_id and n.id = i.node_id
   where i.workspace_id = v_ws and i.proposed_by = p_agent and i.status in ('pending', 'deferred')
     and agent_write_key(p_agent, n.path) = 'none';
  if cardinality(v_ids) = 0 then
    return 0;
  end if;
  -- Their files, then the rows, as core's accept and dismiss and the loop's gates take them.
  perform 1 from nodes n
   where n.workspace_id = v_ws
     and n.id in (select i.node_id from improvements i where i.workspace_id = v_ws and i.id = any (v_ids))
   order by n.id
     for update;
  update improvements set status = 'superseded'
   where workspace_id = v_ws and id = any (v_ids) and status in ('pending', 'deferred');
  get diagnostics v_count = row_count;
  foreach v_id in array v_ids loop
    perform remove_dropped_empty_file(v_id);
  end loop;
  return v_count;
end $$;

revoke execute on function supersede_keyless_proposals(uuid) from public;
grant execute on function supersede_keyless_proposals(uuid) to onebrain_app;
