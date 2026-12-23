-- Run only through the guarded local harness. All fixture rows are rolled back.
-- G16-B: lock rule, conditional undo vs lock, RLS, one open request, cancelled allows a new one.
begin;
set local statement_timeout = '15s';

insert into auth.users (id) values
  ('616b0000-0000-4000-8000-000000000001'),
  ('616b0000-0000-4000-8000-000000000002'),
  ('616b0000-0000-4000-8000-000000000003');

do $$
begin
  if not has_table_privilege('authenticated', 'public.account_deletion_requests', 'SELECT')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'INSERT')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'UPDATE')
     or has_table_privilege('authenticated', 'public.account_deletion_requests', 'DELETE')
     or has_function_privilege('anon', 'public.request_account_deletion()', 'EXECUTE')
     or has_function_privilege('anon', 'public.cancel_own_account_deletion()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.account_deletion_is_pending(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.confirm_account_deletion_schedule(uuid, text, timestamptz, text, boolean, text, boolean)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.lock_due_account_deletion(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.record_account_deletion_renewal_before(uuid, boolean)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.mark_account_deletion_renewal_restore_on_undo(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.clear_account_deletion_renewal_restore(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.read_owed_account_deletion_renewal_restore(uuid)', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.cancel_own_account_deletion()', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.confirm_account_deletion_schedule(uuid, text, timestamptz, text, boolean, text, boolean)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.record_account_deletion_renewal_before(uuid, boolean)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.clear_account_deletion_renewal_restore(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.begin_account_deletion_delete_now_attempt(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.record_account_deletion_delete_now_cancel(uuid, text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.clear_account_deletion_delete_now_intent(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.abandon_unconfirmed_account_deletion(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.begin_account_deletion_delete_now_attempt(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.abandon_unconfirmed_account_deletion(uuid)', 'EXECUTE')
     or to_regprocedure('public.mark_account_deletion_renewal_off(uuid)') is not null
  then
    raise exception 'FAIL: G16-B grants';
  end if;
end $$;

-- G16-A leftover: pending, no schedule, stripe_sync null. Locked, as today.
insert into public.account_deletion_requests (user_id, status)
values ('616b0000-0000-4000-8000-000000000003', 'pending');

set local role service_role;
do $$
begin
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000003') is distinct from true then
    raise exception 'FAIL: G16-A leftover was not locked';
  end if;
end $$;
reset role;

select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000001', true);
select set_config('request.jwt.claims', '', true);
set local role authenticated;

do $$
declare
  first_id uuid;
  second_id uuid;
  visible integer;
  scheduled timestamptz;
  req_mode text;
begin
  first_id := public.request_account_deletion();
  second_id := public.request_account_deletion();
  if first_id is null or second_id is distinct from first_id then
    raise exception 'FAIL: second request did not return the same row';
  end if;
  select count(*) into visible from public.read_own_pending_account_deletion();
  if visible is distinct from 1 then
    raise exception 'FAIL: owner cannot read the pending row';
  end if;
  select scheduled_for, mode into scheduled, req_mode
  from public.read_own_pending_account_deletion();
  if scheduled is not null or req_mode is not null then
    raise exception 'FAIL: unconfirmed row already had a schedule';
  end if;
end $$;

reset role;
set local role service_role;

do $$
declare
  req_id uuid;
  confirmed boolean;
begin
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000001') is distinct from false then
    raise exception 'FAIL: unconfirmed request locked the member';
  end if;

  select id into req_id
  from public.account_deletion_requests
  where user_id = '616b0000-0000-4000-8000-000000000001';

  perform public.mark_account_deletion_stripe_failed(req_id, 'stripe failed');
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000001') is distinct from false then
    raise exception 'FAIL: failed unconfirmed request locked the member';
  end if;
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000003') is distinct from true then
    raise exception 'FAIL: G16-A leftover was not still locked';
  end if;

  confirmed := public.confirm_account_deletion_schedule(
    req_id,
    'seven_day',
    now() + interval '7 days',
    null,
    false,
    'not_needed',
    false
  );
  if confirmed is distinct from true then
    raise exception 'FAIL: confirm schedule';
  end if;
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000001') is distinct from false then
    raise exception 'FAIL: future schedule locked the member';
  end if;
end $$;

reset role;
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000002', true);
set local role authenticated;

do $$
begin
  if (select count(*) from public.account_deletion_requests) is distinct from 0 then
    raise exception 'FAIL: other member can read the scheduled row';
  end if;
  if (select count(*) from public.read_own_pending_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: other member read function returned a row';
  end if;
  if (select count(*) from public.cancel_own_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: other member cancelled someone else''s request';
  end if;
end $$;

reset role;
select set_config('request.jwt.claims', '{"is_anonymous":"true"}', true);
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
begin
  begin
    perform public.cancel_own_account_deletion();
    raise exception 'FAIL: anonymous session cancelled a request';
  exception when insufficient_privilege then null; end;
  begin
    perform public.request_account_deletion();
    raise exception 'FAIL: anonymous session created a request';
  exception when insufficient_privilege then null; end;
end $$;

reset role;
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
declare
  cancelled integer;
begin
  select count(*) into cancelled from public.cancel_own_account_deletion();
  if cancelled is distinct from 1 then
    raise exception 'FAIL: owner could not undo a future schedule';
  end if;
  if (select count(*) from public.read_own_pending_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: cancelled row still readable as pending';
  end if;
end $$;

reset role;

do $$
declare
  new_id uuid;
begin
  if (
    select status from public.account_deletion_requests
    where user_id = '616b0000-0000-4000-8000-000000000001'
    order by requested_at desc
    limit 1
  ) is distinct from 'cancelled' then
    raise exception 'FAIL: undo did not mark cancelled';
  end if;

  set local role authenticated;
  new_id := public.request_account_deletion();
  reset role;
  if new_id is null then
    raise exception 'FAIL: cancelled request blocked a new one';
  end if;
  if (
    select count(*)
    from public.account_deletion_requests
    where user_id = '616b0000-0000-4000-8000-000000000001'
      and status in ('pending', 'in_progress', 'failed')
  ) is distinct from 1 then
    raise exception 'FAIL: more than one open request after re-ask';
  end if;
end $$;

-- Due schedule: lock wins, undo refused.
update public.account_deletion_requests
  set
    scheduled_for = now() - interval '1 minute',
    mode = 'seven_day',
    confirmed_at = now() - interval '7 days',
    stripe_sync = 'not_needed'
where user_id = '616b0000-0000-4000-8000-000000000001'
  and status = 'pending';

set local role service_role;
do $$
begin
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000001') is distinct from true then
    raise exception 'FAIL: due schedule was not locked';
  end if;
end $$;
reset role;

select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
begin
  if (select count(*) from public.cancel_own_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: undo succeeded after the deletion time';
  end if;
end $$;
reset role;

set local role service_role;
do $$
begin
  if public.lock_due_account_deletion('616b0000-0000-4000-8000-000000000001') is distinct from true then
    raise exception 'FAIL: due schedule was not claimed';
  end if;
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000001') is distinct from true then
    raise exception 'FAIL: in_progress was not locked';
  end if;
end $$;
reset role;

select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
begin
  if (select count(*) from public.cancel_own_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: undo succeeded after the worker claimed the row';
  end if;
end $$;
reset role;

-- Undo wins when the schedule is still in the future: lock refuses.
insert into auth.users (id) values ('616b0000-0000-4000-8000-000000000004');
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000004', true);
set local role authenticated;
do $$
declare
  req_id uuid;
begin
  req_id := public.request_account_deletion();
  reset role;
  set local role service_role;
  perform public.confirm_account_deletion_schedule(
    req_id,
    'period_end',
    now() + interval '2 days',
    'sub_test',
    false,
    'synced',
    false
  );
  reset role;
  set local role authenticated;
  if (select count(*) from public.cancel_own_account_deletion()) is distinct from 1 then
    raise exception 'FAIL: undo lost a future schedule';
  end if;
  reset role;
  set local role service_role;
  if public.lock_due_account_deletion('616b0000-0000-4000-8000-000000000004') is distinct from false then
    raise exception 'FAIL: lock claimed a cancelled future schedule';
  end if;
end $$;
reset role;

-- Delete now locks once confirmed, and undo is refused.
insert into auth.users (id) values ('616b0000-0000-4000-8000-000000000005');
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000005', true);
set local role authenticated;
do $$
declare
  req_id uuid;
begin
  req_id := public.request_account_deletion();
  reset role;
  set local role service_role;
  perform public.confirm_account_deletion_schedule(
    req_id,
    'delete_now',
    now(),
    null,
    false,
    'not_needed',
    false
  );
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000005') is distinct from true then
    raise exception 'FAIL: delete now did not lock';
  end if;
  reset role;
  set local role authenticated;
  if (select count(*) from public.cancel_own_account_deletion()) is distinct from 0 then
    raise exception 'FAIL: undo offered after delete now';
  end if;
end $$;
reset role;

do $$
begin
  begin
    insert into public.account_deletion_requests (user_id, status, stripe_sync)
    values ('616b0000-0000-4000-8000-000000000005', 'pending', 'unconfirmed');
    raise exception 'FAIL: second open request inserted';
  exception when unique_violation then null; end;
end $$;

-- Delete now intent on a confirmed schedule does not lock until confirmation.
insert into auth.users (id) values ('616b0000-0000-4000-8000-000000000006');
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000006', true);
set local role authenticated;
do $$
declare
  req_id uuid;
  kept_mode text;
  intent_at timestamptz;
begin
  req_id := public.request_account_deletion();
  reset role;
  set local role service_role;
  perform public.confirm_account_deletion_schedule(
    req_id,
    'period_end',
    now() + interval '10 days',
    'sub_lock',
    false,
    'synced',
    false
  );
  reset role;
  set local role authenticated;
  perform public.mark_own_deletion_delete_now();
  reset role;
  select mode, delete_now_requested_at
    into kept_mode, intent_at
  from public.account_deletion_requests
  where id = req_id;
  if kept_mode is distinct from 'period_end' or intent_at is null then
    raise exception 'FAIL: Delete now intent changed mode or was not recorded';
  end if;
  set local role service_role;
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000006') is distinct from false then
    raise exception 'FAIL: Delete now intent locked a still-open schedule';
  end if;
  perform public.confirm_account_deletion_schedule(
    req_id,
    'delete_now',
    now(),
    'sub_lock',
    false,
    'synced',
    false
  );
  if public.account_deletion_is_pending('616b0000-0000-4000-8000-000000000006') is distinct from true then
    raise exception 'FAIL: confirmed Delete now did not lock';
  end if;
end $$;
reset role;

-- Undo records an owed restore in the same write, and a new request clears it.
insert into auth.users (id) values ('616b0000-0000-4000-8000-000000000007');
select set_config('request.jwt.claim.sub', '616b0000-0000-4000-8000-000000000007', true);
set local role authenticated;
do $$
declare
  req_id uuid;
  owed boolean;
  new_id uuid;
  saved_off boolean;
begin
  req_id := public.request_account_deletion();
  reset role;
  set local role service_role;
  perform public.record_account_deletion_renewal_before(req_id, false);
  perform public.confirm_account_deletion_schedule(
    req_id,
    'period_end',
    now() + interval '4 days',
    'sub_restore',
    false,
    'synced',
    false
  );
  reset role;
  set local role authenticated;
  select renewal_restore_owed into owed from public.cancel_own_account_deletion();
  if owed is distinct from true then
    raise exception 'FAIL: undo did not record an owed renewal restore';
  end if;
  reset role;
  if (
    select renewal_restore_owed
    from public.account_deletion_requests
    where id = req_id
  ) is distinct from true then
    raise exception 'FAIL: owed restore was not stored on the cancelled row';
  end if;
  set local role authenticated;
  new_id := public.request_account_deletion();
  reset role;
  if (
    select renewal_restore_owed
    from public.account_deletion_requests
    where id = req_id
  ) is distinct from false then
    raise exception 'FAIL: new request left the old restore owed';
  end if;
  select renewal_was_off_before into saved_off
  from public.account_deletion_requests
  where id = new_id;
  if saved_off is distinct from false then
    raise exception 'FAIL: new request did not treat renewal as on';
  end if;
end $$;
reset role;
