-- G16-A: durable account-deletion request.
-- Not applied to hosted. Forward-only. Do not run supabase db push for this file.
-- Records that a member asked to be deleted. Does not delete or anonymize anything.
-- user_id is not a foreign key. The row has to survive removal of auth.users.
-- One open request per user: pending, in_progress, or failed.
-- completed and cancelled are closed and do not block a later request.
-- Members insert and read only their own pending row. No member update or delete.
-- service_role does the rest. G16_DELETION_REQUESTS_ENABLED stays unset here.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.account_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  status text not null default 'pending',
  requested_at timestamptz not null default now(),
  last_step text,
  attempts integer not null default 0,
  last_error text,
  completed_at timestamptz,
  constraint account_deletion_requests_status_check
    check (status in ('pending', 'in_progress', 'completed', 'failed', 'cancelled')),
  constraint account_deletion_requests_attempts_check
    check (attempts >= 0),
  constraint account_deletion_requests_last_step_len
    check (last_step is null or char_length(last_step) between 1 and 120),
  constraint account_deletion_requests_last_error_len
    check (last_error is null or char_length(last_error) between 1 and 2000),
  constraint account_deletion_requests_completed_at_check
    check (status = 'completed' or completed_at is null)
);

comment on table public.account_deletion_requests is
  'One open account-deletion job per member. user_id is not a foreign key, so the row survives auth.users. This slice only inserts pending. It does not delete member data.';

comment on column public.account_deletion_requests.user_id is
  'Auth user id with no foreign key. Deleting auth.users must not cascade, null, or block on this row.';

create unique index account_deletion_requests_one_open_user_idx
  on public.account_deletion_requests (user_id)
  where status in ('pending', 'in_progress', 'failed');

create index account_deletion_requests_user_id_idx
  on public.account_deletion_requests (user_id);

alter table public.account_deletion_requests enable row level security;

create policy account_deletion_requests_select_own_pending
  on public.account_deletion_requests
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and status = 'pending'
    and (select auth.jwt() ->> 'is_anonymous') is distinct from 'true'
  );

create policy account_deletion_requests_insert_own_pending
  on public.account_deletion_requests
  for insert
  to authenticated
  with check (
    user_id = (select auth.uid())
    and status = 'pending'
    and attempts = 0
    and last_step is null
    and last_error is null
    and completed_at is null
    and (select auth.jwt() ->> 'is_anonymous') is distinct from 'true'
  );

revoke all on table public.account_deletion_requests
  from public, anon, authenticated, service_role;

-- No member insert, update, or delete grant. request_account_deletion() writes.
-- Select stays so a member can read their own pending row under the policy.
grant select on table public.account_deletion_requests to authenticated;
grant select, insert, update, delete on table public.account_deletion_requests to service_role;

-- Member insert/read. Identity is auth.uid() only. No caller-supplied user id.
-- Security definer so a second confirm can see an in_progress or failed row
-- the member is not allowed to select, and still return that same id.
create or replace function public.request_account_deletion()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
begin
  if v_uid is null
    or (select auth.jwt() ->> 'is_anonymous') = 'true'
  then
    raise exception 'account deletion rejected' using errcode = '42501';
  end if;

  select id
    into v_id
  from public.account_deletion_requests
  where user_id = v_uid
    and status in ('pending', 'in_progress', 'failed')
  order by requested_at
  limit 1;

  if v_id is not null then
    return v_id;
  end if;

  insert into public.account_deletion_requests (user_id, status)
  values (v_uid, 'pending')
  returning id into v_id;

  return v_id;
exception
  when unique_violation then
    select id
      into v_id
    from public.account_deletion_requests
    where user_id = v_uid
      and status in ('pending', 'in_progress', 'failed')
    limit 1;
    if v_id is null then
      raise;
    end if;
    return v_id;
end;
$$;

comment on function public.request_account_deletion() is
  'Inserts one pending account_deletion_requests row for auth.uid(), or returns the open row. Rejects null and anonymous sessions. Does not delete data.';

revoke all on function public.request_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function public.request_account_deletion() to authenticated;

create or replace function public.read_own_pending_account_deletion()
returns table (
  id uuid,
  status text,
  requested_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select r.id, r.status, r.requested_at
  from public.account_deletion_requests as r
  where r.user_id = (select auth.uid())
    and r.status = 'pending'
    and (select auth.jwt() ->> 'is_anonymous') is distinct from 'true';
$$;

comment on function public.read_own_pending_account_deletion() is
  'The caller''s pending account-deletion row, if they have one. RLS still applies.';

revoke all on function public.read_own_pending_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function public.read_own_pending_account_deletion() to authenticated;

create or replace function public.account_deletion_is_pending(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.account_deletion_requests
    where user_id = p_user_id
      and status in ('pending', 'in_progress', 'failed')
  );
$$;

comment on function public.account_deletion_is_pending(uuid) is
  'True when that member has an open deletion request. Service role only. Open means pending, in_progress, or failed.';

revoke all on function public.account_deletion_is_pending(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.account_deletion_is_pending(uuid) to service_role;
