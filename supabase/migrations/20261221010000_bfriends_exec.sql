-- Run one CMS statement over the Supabase API.
--
-- The BFriends app keeps its mysql2-style SQL (lib/db.ts) but no longer opens
-- direct Postgres connections from Vercel functions: it sends each statement,
-- with its parameters already quoted, to this function through supabase-js.
-- Only the service role may call it, and only plain DML is accepted.
create or replace function public.bfriends_exec(query text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  head text := lower(substring(query from '^\s*([A-Za-z]+)'));
  result jsonb;
  affected bigint;
begin
  if head is null or head not in ('select', 'with', 'insert', 'update', 'delete') then
    raise exception 'bfriends_exec: only SELECT, INSERT, UPDATE and DELETE are allowed'
      using errcode = '42501';
  end if;

  if head in ('select', 'with') or query ~* '\mreturning\M' then
    execute format(
      'with _q as (%s) select coalesce(jsonb_agg(to_jsonb(_q)), ''[]''::jsonb) from _q',
      query
    ) into result;
    return jsonb_build_object('rows', result, 'count', jsonb_array_length(result));
  end if;

  execute query;
  get diagnostics affected = row_count;
  return jsonb_build_object('rows', '[]'::jsonb, 'count', affected);
end;
$$;

revoke all on function public.bfriends_exec(text) from public, anon, authenticated;
grant execute on function public.bfriends_exec(text) to service_role;
