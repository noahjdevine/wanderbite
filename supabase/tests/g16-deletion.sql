-- Run only through the guarded local harness. All fixture rows are rolled back.
-- G16-A: own-row RLS, one open request, and user_id survives auth.users removal.
begin;
set local statement_timeout = '15s';

insert into auth.users (id) values
  ('616a0000-0000-4000-8000-000000000001'),
  ('616a0000-0000-4000-8000-000000000002');

do $$
declare
  fk_count integer;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.account_deletion_requests'::regclass) then
    raise exception 'FAIL: deletion request RLS disabled';
  end if;

  select count(*)
    into fk_count
  from pg_constraint
  where conrelid = 'public.account_deletion_requests'::regclass
    and contype = 'f';
  if fk_count <> 0 then
    raise exception 'FAIL: deletion request has a foreign key';
  end if;

  if exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'account_deletion_requests'
      and policyname = 'account_deletion_requests_insert_own_pending'
  ) then
    raise exception 'FAIL: unused insert policy remains';
  end if;
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'account_deletion_requests'
      and policyname = 'account_deletion_requests_select_own_pending'
  ) then
    raise exception 'FAIL: own pending select policy missing';
  end if;

  if not has_table_privilege('authenticated', 'public.account_deletion_requests', 'SELECT')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'INSERT')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'UPDATE')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'DELETE')
     or has_table_privilege('anon', 'public.account_deletion_requests', 'SELECT')
     or has_table_privilege('anon', 'public.account_deletion_requests', 'INSERT')
     or not has_table_privilege('service_role', 'public.account_deletion_requests', 'SELECT')
     or not has_table_privilege('service_role', 'public.account_deletion_requests', 'UPDATE')
     or not has_function_privilege('authenticated', 'public.request_account_deletion()', 'EXECUTE')
     or has_function_privilege('anon', 'public.request_account_deletion()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.account_deletion_is_pending(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.account_deletion_is_pending(uuid)', 'EXECUTE')
  then
    raise exception 'FAIL: deletion request grants';
  end if;
end $$;

select set_config('request.jwt.claim.sub', '616a0000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claims', '', true);
set local role authenticated;

do $$
declare
  first_id uuid;
  second_id uuid;
  visible integer;
begin
  first_id := public.request_account_deletion();
  second_id := public.request_account_deletion();
  if first_id is null or second_id is distinct from first_id then
    raise exception 'FAIL: second confirm did not return the same request';
  end if;
  if (select count(*) from public.account_deletion_requests) is distinct from 1 then
    raise exception 'FAIL: second confirm inserted another row';
  end if;
  select count(*) into visible from public.read_own_pending_account_deletion();
  if visible is distinct from 1 then
    raise exception 'FAIL: owner cannot read the pending row';
  end if;

  begin
    update public.account_deletion_requests set status = 'cancelled';
    raise exception 'FAIL: member update';
  exception when insufficient_privilege then null; end;

  begin
    delete from public.account_deletion_requests;
    raise exception 'FAIL: member delete';
  exception when insufficient_privilege then null; end;
end $$;

select set_config('request.jwt.claim.sub', '616a0000-0000-4000-8000-000000000002', true);
set local role authenticated;

do $$
declare
  other_id uuid;
begin
  if (select count(*) from public.account_deletion_requests) is distinct from 0 then
    raise exception 'FAIL: other member can read the pending row';
  end if;
  if (select count(*) from public.read_own_pending_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: other member read function returned a row';
  end if;

  begin
    insert into public.account_deletion_requests (user_id, status)
    values ('616a0000-0000-4000-8000-000000000001', 'pending');
    raise exception 'FAIL: other member inserted a request';
  exception when insufficient_privilege then null; end;

  other_id := public.request_account_deletion();
  if other_id is null then
    raise exception 'FAIL: second member did not get a request';
  end if;
  if (select count(*) from public.read_own_pending_account_deletion()) is distinct from 1 then
    raise exception 'FAIL: second member cannot read their own row';
  end if;
end $$;

select set_config('request.jwt.claim.sub', '616a0000-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
begin
  begin
    insert into public.account_deletion_requests (user_id, status)
    values ('616a0000-0000-4000-8000-000000000001', 'pending');
    raise exception 'FAIL: member inserted a second row directly';
  exception when insufficient_privilege then null; end;
end $$;

select set_config('request.jwt.claims', '{"is_anonymous":"true"}', true);
set local role authenticated;

do $$
begin
  begin
    perform public.request_account_deletion();
    raise exception 'FAIL: anonymous session created a request';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
select set_config('request.jwt.claims', '', true);

do $$
declare
  kept uuid := '616a0000-0000-4000-8000-000000000001';
begin
  if (select count(*) from public.account_deletion_requests where user_id = kept) is distinct from 1 then
    raise exception 'FAIL: owner row missing before auth delete';
  end if;
  delete from auth.users where id = kept;
  if (select user_id from public.account_deletion_requests where user_id = kept) is distinct from kept then
    raise exception 'FAIL: user_id did not survive auth.users removal';
  end if;
end $$;

set local role service_role;
do $$
begin
  -- G16-B: a new request_account_deletion() row is unconfirmed and not locked.
  -- A G16-A leftover (pending, no deletion time, stripe_sync null) stays locked.
  if public.account_deletion_is_pending('616a0000-0000-4000-8000-000000000001') is distinct from false then
    raise exception 'FAIL: unconfirmed G16-B request was locked';
  end if;
  if public.account_deletion_is_pending('616a0000-0000-4000-8000-000000000099') is distinct from false then
    raise exception 'FAIL: missing member was pending';
  end if;
end $$;

set local role authenticated;
do $$
begin
  begin
    perform public.account_deletion_is_pending('616a0000-0000-4000-8000-000000000001');
    raise exception 'FAIL: member called the service probe';
  exception when insufficient_privilege then null; end;
end $$;

reset role;

do $$
begin
  begin
    insert into public.account_deletion_requests (user_id, status)
    values ('616a0000-0000-4000-8000-000000000001', 'pending');
    raise exception 'FAIL: second open request inserted';
  exception when unique_violation then null; end;
end $$;

do $$
declare
  closed_id uuid;
begin
  update public.account_deletion_requests
    set status = 'completed', completed_at = now()
  where user_id = '616a0000-0000-4000-8000-000000000002';

  insert into public.account_deletion_requests (user_id, status)
  values ('616a0000-0000-4000-8000-000000000002', 'pending')
  returning id into closed_id;

  if closed_id is null then
    raise exception 'FAIL: completed request blocked a new pending row';
  end if;
  if (
    select count(*)
    from public.account_deletion_requests
    where user_id = '616a0000-0000-4000-8000-000000000002'
      and status in ('pending', 'in_progress', 'failed')
  ) is distinct from 1 then
    raise exception 'FAIL: closed member has more than one open request';
  end if;
end $$;
