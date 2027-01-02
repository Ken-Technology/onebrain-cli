-- DEV-32571: the numbers an admin page shows on each opening, without reading a big table for them.
-- At 2 million memories a page that counted them took seconds. Safe to run again.
--
-- Such a count takes its rows from a small table (memory_access, access_rule_hits, the queue) in the
-- order of their random ids, asks the big one about each in turn, and stops once exact_below() of them
-- count. Fewer than that: every row was asked about, and the number is exact. From there on it is the
-- share of those asked about that counted, of all rows: an estimate, which is never below exact_below(),
-- so whoever shows one can tell by the number alone. The domain's EXACT_BELOW says the same
-- (packages/domain/src/count.ts), and a test keeps the two equal.
create or replace function exact_below() returns integer
  language sql immutable parallel safe as $$ select 1000 $$;

-- p_found of the first p_asked rows count, and there are p_rows.
create or replace function counted(p_found bigint, p_asked bigint, p_rows bigint) returns integer
  language sql immutable parallel safe as $$
  select (case when p_found < exact_below() then p_found
               else round(p_rows::numeric * p_found / p_asked) end)::integer
$$;

revoke execute on function exact_below(), counted(bigint, bigint, bigint) from public;
