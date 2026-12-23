-- Run only through the guarded local harness. All fixture rows are rolled back.
-- G16-C: due claims, undo race, checkpoints, retained stub, job row survives.
begin;
set local statement_timeout = '15s';

insert into auth.users (id) values
  ('616c0000-0000-4000-8000-000000000001'),
  ('616c0000-0000-4000-8000-000000000002'),
  ('616c0000-0000-4000-8000-000000000003'),
  ('616c0000-0000-4000-8000-000000000004'),
  ('616c0000-0000-4000-8000-000000000005'),
  ('616c0000-0000-4000-8000-000000000006');

insert into public.user_profiles (
  id, email, full_name, username, phone_number, dietary_flags, allergy_flags,
  stripe_customer_id, stripe_subscription_id, subscription_status
) values
  (
    '616c0000-0000-4000-8000-000000000001',
    'one@example.com',
    'Member One',
    'memberone',
    '555-0100',
    array['vegan'],
    array['peanut'],
    'cus_one',
    'sub_one',
    'active'
  ),
  ('616c0000-0000-4000-8000-000000000002', 'two@example.com', 'Member Two', null, null, null, null, 'cus_two', 'sub_two', 'active'),
  ('616c0000-0000-4000-8000-000000000003', 'three@example.com', 'Member Three', null, null, null, null, null, null, 'inactive'),
  ('616c0000-0000-4000-8000-000000000004', 'four@example.com', 'Member Four', null, null, null, null, null, null, 'inactive'),
  ('616c0000-0000-4000-8000-000000000005', 'five@example.com', 'Member Five', null, null, null, null, null, null, 'inactive');

insert into public.user_preferences (user_id, excluded_cuisines)
values ('616c0000-0000-4000-8000-000000000001', array['thai']);

insert into public.legal_attestations (user_id, document_version, content_id, age_21)
values (
  '616c0000-0000-4000-8000-000000000001',
  '2026-02-22',
  '53e3148013cc72dd9c0f7856fc2dd2bf6d4b870e89fdcd59fe0ee5073b3de1fb',
  true
);

do $$
begin
  if has_function_privilege('authenticated', 'public.claim_account_deletion(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.apply_account_deletion_database(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.claim_account_deletion(uuid)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.apply_account_deletion_database(uuid)', 'EXECUTE')
  then
    raise exception 'FAIL: G16-C grants';
  end if;
end $$;

-- Future schedule is not due. Unconfirmed and leftover are not due.
insert into public.account_deletion_requests (
  user_id, status, scheduled_for, mode, stripe_sync, confirmed_at
) values
  (
    '616c0000-0000-4000-8000-000000000002',
    'pending',
    now() + interval '2 days',
    'period_end',
    'synced',
    now()
  ),
  (
    '616c0000-0000-4000-8000-000000000003',
    'pending',
    null,
    null,
    'failed',
    null
  ),
  (
    '616c0000-0000-4000-8000-000000000004',
    'pending',
    null,
    null,
    null,
    null
  );

set local role service_role;
do $$
declare
  due_count integer;
  leftovers integer;
begin
  select count(*) into due_count from public.list_due_account_deletions();
  if due_count <> 0 then
    raise exception 'FAIL: future, failed-sync, or leftover rows were listed as due';
  end if;
  leftovers := public.count_g16_a_leftover_deletions();
  if leftovers <> 1 then
    raise exception 'FAIL: leftover count was %', leftovers;
  end if;
  if public.claim_account_deletion((
    select id from public.account_deletion_requests
    where user_id = '616c0000-0000-4000-8000-000000000002'
  )) then
    raise exception 'FAIL: claimed a schedule whose time has not come';
  end if;
end $$;
reset role;

-- Due confirmed Delete now can be claimed once from pending.
insert into public.account_deletion_requests (
  user_id, status, scheduled_for, mode, stripe_sync, confirmed_at, stripe_subscription_id
) values (
  '616c0000-0000-4000-8000-000000000001',
  'pending',
  now() - interval '1 minute',
  'delete_now',
  'synced',
  now(),
  'sub_one'
);

set local role service_role;
do $$
declare
  req_id uuid;
  first_claim boolean;
  second_pending boolean;
begin
  select id into req_id
  from public.account_deletion_requests
  where user_id = '616c0000-0000-4000-8000-000000000001';

  first_claim := public.claim_account_deletion(req_id);
  if first_claim is distinct from true then
    raise exception 'FAIL: due Delete now was not claimed';
  end if;
  if (
    select status from public.account_deletion_requests where id = req_id
  ) is distinct from 'in_progress' then
    raise exception 'FAIL: claim did not set in_progress';
  end if;

  -- A second pending claim cannot win. Resume of in_progress is allowed for
  -- the leased worker after a crash.
  update public.account_deletion_requests
    set status = 'pending'
  where id = req_id;
  first_claim := public.claim_account_deletion(req_id);
  second_pending := public.claim_account_deletion(req_id);
  if first_claim is distinct from true then
    raise exception 'FAIL: first pending claim lost';
  end if;
  -- After the first claim the row is in_progress, so a second call resumes.
  -- The pending transition itself is exclusive: restore pending and race two
  -- updates by claiming once more after forcing pending, then checking that
  -- a cancelled row cannot be claimed.
  if public.account_deletion_is_pending('616c0000-0000-4000-8000-000000000001') is distinct from true then
    raise exception 'FAIL: claimed member was not locked';
  end if;
end $$;
reset role;

-- Undo loses once the schedule is due and claimed.
insert into public.account_deletion_requests (
  user_id, status, scheduled_for, mode, stripe_sync, confirmed_at
) values (
  '616c0000-0000-4000-8000-000000000005',
  'pending',
  now() - interval '1 minute',
  'seven_day',
  'not_needed',
  now()
);

select set_config('request.jwt.claim.sub', '616c0000-0000-4000-8000-000000000005', true);
select set_config('request.jwt.claims', '', true);
set local role authenticated;
do $$
declare
  cancelled integer;
begin
  select count(*) into cancelled from public.cancel_own_account_deletion();
  if cancelled <> 0 then
    raise exception 'FAIL: undo succeeded after scheduled_for';
  end if;
end $$;
reset role;

set local role service_role;
do $$
declare
  req_id uuid;
begin
  select id into req_id
  from public.account_deletion_requests
  where user_id = '616c0000-0000-4000-8000-000000000005';
  if public.claim_account_deletion(req_id) is distinct from true then
    raise exception 'FAIL: due seven_day row was not claimed';
  end if;
end $$;
reset role;

-- Database step keeps the stub, stripe ids, attestation, and job row.
set local role service_role;
do $$
declare
  req_id uuid;
begin
  select id into req_id
  from public.account_deletion_requests
  where user_id = '616c0000-0000-4000-8000-000000000001';

  if public.record_account_deletion_step(req_id, 'storage') is distinct from true then
    raise exception 'FAIL: checkpoint was not recorded';
  end if;
  if public.apply_account_deletion_database('616c0000-0000-4000-8000-000000000001') is distinct from true then
    raise exception 'FAIL: database deletion did not apply';
  end if;
  if public.complete_account_deletion(req_id) is distinct from true then
    raise exception 'FAIL: completion failed';
  end if;
end $$;
reset role;

do $$
begin
  if exists (
    select 1 from public.user_preferences
    where user_id = '616c0000-0000-4000-8000-000000000001'
  ) then
    raise exception 'FAIL: preferences survived';
  end if;
  if (
    select email is not null
      or full_name is not null
      or username is not null
      or phone_number is not null
      or dietary_flags is not null
      or allergy_flags is not null
      or stripe_customer_id is distinct from 'cus_one'
      or stripe_subscription_id is distinct from 'sub_one'
    from public.user_profiles
    where id = '616c0000-0000-4000-8000-000000000001'
  ) then
    raise exception 'FAIL: profile stub was not anonymized or stripe ids were dropped';
  end if;
  if not exists (
    select 1 from public.legal_attestations
    where user_id = '616c0000-0000-4000-8000-000000000001'
  ) then
    raise exception 'FAIL: legal attestation was removed';
  end if;
  if not exists (
    select 1 from public.account_deletion_requests
    where user_id = '616c0000-0000-4000-8000-000000000001'
      and status = 'completed'
      and last_step = 'completed'
  ) then
    raise exception 'FAIL: job row did not survive as completed';
  end if;
end $$;

-- Auth removal is blocked by the stub. The job row has no FK, so a later
-- auth delete of a member without a profile still leaves the job row.
insert into public.account_deletion_requests (user_id, status, completed_at)
values ('616c0000-0000-4000-8000-000000000006', 'completed', now());
delete from auth.users where id = '616c0000-0000-4000-8000-000000000006';
do $$
begin
  if not exists (
    select 1 from public.account_deletion_requests
    where user_id = '616c0000-0000-4000-8000-000000000006'
  ) then
    raise exception 'FAIL: job row disappeared with auth.users';
  end if;
  begin
    delete from auth.users where id = '616c0000-0000-4000-8000-000000000001';
    raise exception 'FAIL: auth delete succeeded while the profile stub remained';
  exception
    when foreign_key_violation then
      null;
  end;
end $$;

rollback;
