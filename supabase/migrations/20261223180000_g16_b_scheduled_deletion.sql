-- G16-B: scheduled account deletion, undo, and Delete now.
-- Not applied to hosted. Forward-only. Do not edit 20261130224700_g16_a_deletion_requests.sql.
-- Does not delete or anonymize member data. G16-C is the worker.
-- G16_DELETION_REQUESTS_ENABLED stays unset.
--
-- Lock means deletion has started: in_progress, failed, a confirmed Delete now
-- request, a confirmed schedule whose time has passed, or a G16-A leftover
-- pending row with no deletion time. A confirmed schedule before that time is
-- not locked. An unconfirmed row (stripe_sync unconfirmed or failed) is not
-- locked. Only a G16-A leftover has stripe_sync null with no schedule.
-- Delete now intent on a still-open schedule does not lock. Mode becomes
-- delete_now only in the confirmation write after Stripe cancel succeeds or
-- is not needed, together with scheduled_for = now.
--
-- Statuses stay pending, in_progress, completed, failed, cancelled.
-- Unconfirmed work stays pending so the existing one-open-request index still
-- holds. stripe_sync distinguishes unconfirmed from a G16-A leftover.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.account_deletion_requests
  add column if not exists scheduled_for timestamptz,
  add column if not exists mode text,
  add column if not exists stripe_subscription_id text,
  add column if not exists renewal_was_off_before boolean,
  add column if not exists stripe_sync text,
  add column if not exists confirmed_at timestamptz,
  add column if not exists cancelled_at timestamptz,
  add column if not exists wanderbite_set_cancel_at boolean not null default false,
  add column if not exists delete_now_requested_at timestamptz,
  add column if not exists renewal_restore_on_undo boolean not null default false,
  add column if not exists renewal_restore_owed boolean not null default false,
  add column if not exists delete_now_attempt_started_at timestamptz,
  add column if not exists delete_now_cancel_subscription_id text,
  add column if not exists delete_now_cancel_attempted_at timestamptz;

alter table public.account_deletion_requests
  drop constraint if exists account_deletion_requests_mode_check;
alter table public.account_deletion_requests
  add constraint account_deletion_requests_mode_check
  check (mode is null or mode in ('period_end', 'seven_day', 'delete_now'));

alter table public.account_deletion_requests
  drop constraint if exists account_deletion_requests_stripe_sync_check;
alter table public.account_deletion_requests
  add constraint account_deletion_requests_stripe_sync_check
  check (
    stripe_sync is null
    or stripe_sync in ('unconfirmed', 'synced', 'not_needed', 'failed')
  );

alter table public.account_deletion_requests
  drop constraint if exists account_deletion_requests_stripe_subscription_id_len;
alter table public.account_deletion_requests
  add constraint account_deletion_requests_stripe_subscription_id_len
  check (
    stripe_subscription_id is null
    or char_length(stripe_subscription_id) between 1 and 255
  );

alter table public.account_deletion_requests
  drop constraint if exists account_deletion_requests_delete_now_cancel_subscription_id_len;
alter table public.account_deletion_requests
  add constraint account_deletion_requests_delete_now_cancel_subscription_id_len
  check (
    delete_now_cancel_subscription_id is null
    or char_length(delete_now_cancel_subscription_id) between 1 and 255
  );

comment on column public.account_deletion_requests.scheduled_for is
  'Exact deletion instant. G16-C must not act before this. Null on a G16-A leftover pending row, which stays locked.';
comment on column public.account_deletion_requests.mode is
  'period_end, seven_day, or delete_now. Null on a G16-A leftover. Delete now intent is stored separately until confirmation.';
comment on column public.account_deletion_requests.stripe_sync is
  'unconfirmed until Stripe and the confirmation write finish. Null on a G16-A leftover.';
comment on column public.account_deletion_requests.renewal_was_off_before is
  'True when cancel_at_period_end or cancel_at was already set before this request. Saved once before the first Stripe change. Undo must not turn renewal back on unless a later portal resume was turned off again.';
comment on column public.account_deletion_requests.wanderbite_set_cancel_at is
  'True only if this request set cancel_at. Undo clears cancel_at only in that case.';
comment on column public.account_deletion_requests.delete_now_requested_at is
  'Durable Delete now intent. Does not lock. Confirmation sets mode and scheduled_for together.';
comment on column public.account_deletion_requests.renewal_restore_on_undo is
  'True when undo must turn renewal back on, including after a portal resume that reconcile turned off again.';
comment on column public.account_deletion_requests.renewal_restore_owed is
  'True after undo when Stripe renewal restore is still owed. Cleared after Stripe succeeds, the subscription has ended, no restore is needed, or a new deletion request starts.';
comment on column public.account_deletion_requests.delete_now_attempt_started_at is
  'Set while an explicit Delete now press is in progress. Reconcile must not clear or complete that attempt.';
comment on column public.account_deletion_requests.delete_now_cancel_subscription_id is
  'Live subscription id saved before this request''s immediate Stripe cancellation.';
comment on column public.account_deletion_requests.delete_now_cancel_attempted_at is
  'Saved before the immediate Stripe cancellation. Reconcile may complete Delete now only with this evidence and an ended subscription.';

drop index if exists account_deletion_requests_unconfirmed_idx;
create index account_deletion_requests_unconfirmed_idx
  on public.account_deletion_requests (requested_at)
  where status = 'pending' and stripe_sync in ('unconfirmed', 'failed');

create index if not exists account_deletion_requests_scheduled_open_idx
  on public.account_deletion_requests (scheduled_for)
  where status = 'pending' and confirmed_at is not null;

create index if not exists account_deletion_requests_restore_owed_idx
  on public.account_deletion_requests (cancelled_at)
  where status = 'cancelled' and renewal_restore_owed;

-- Members still select only their own pending row. Unconfirmed and scheduled
-- rows stay pending, so the G16-A policy still covers them. No new member grants.

create or replace function public.account_deletion_is_locked_row(
  p_status text,
  p_mode text,
  p_scheduled_for timestamptz,
  p_confirmed_at timestamptz,
  p_stripe_sync text
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    p_status in ('in_progress', 'failed')
    or (
      p_status = 'pending'
      and (
        (
          p_scheduled_for is null
          and p_confirmed_at is null
          and p_stripe_sync is null
        )
        or (
          p_confirmed_at is not null
          and p_mode = 'delete_now'
        )
        or (
          p_confirmed_at is not null
          and p_scheduled_for is not null
          and p_scheduled_for <= now()
        )
      )
    );
$$;

comment on function public.account_deletion_is_locked_row(text, text, timestamptz, timestamptz, text) is
  'Lock rule for one deletion row. Not granted to members.';

revoke all on function public.account_deletion_is_locked_row(text, text, timestamptz, timestamptz, text)
  from public, anon, authenticated, service_role;

create or replace function public.account_deletion_is_pending(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.account_deletion_requests as r
    where r.user_id = p_user_id
      and public.account_deletion_is_locked_row(
        r.status,
        r.mode,
        r.scheduled_for,
        r.confirmed_at,
        r.stripe_sync
      )
  );
$$;

comment on function public.account_deletion_is_pending(uuid) is
  'True when that member is locked for deletion. Service role only. A confirmed schedule before scheduled_for is not locked. A lookup error is not this function.';

revoke all on function public.account_deletion_is_pending(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.account_deletion_is_pending(uuid) to service_role;

create or replace function public.request_account_deletion()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_restore_was_owed boolean := false;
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

  update public.account_deletion_requests
    set renewal_restore_owed = false
  where user_id = v_uid
    and status = 'cancelled'
    and renewal_restore_owed;
  if found then
    v_restore_was_owed := true;
  end if;

  insert into public.account_deletion_requests (
    user_id,
    status,
    stripe_sync,
    renewal_was_off_before
  )
  values (
    v_uid,
    'pending',
    'unconfirmed',
    case when v_restore_was_owed then false else null end
  )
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
  'Inserts one unconfirmed pending row for auth.uid(), or returns the open row. Clears any owed renewal restore from a prior undo. Does not lock. Rejects null and anonymous sessions.';

revoke all on function public.request_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function public.request_account_deletion() to authenticated;

create or replace function public.mark_own_deletion_delete_now()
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

  update public.account_deletion_requests
    set delete_now_requested_at = coalesce(delete_now_requested_at, now())
  where user_id = v_uid
    and status = 'pending'
    and (
      confirmed_at is null
      or (
        scheduled_for is not null
        and scheduled_for > now()
        and mode is distinct from 'delete_now'
      )
      or mode = 'delete_now'
    )
  returning id into v_id;

  if v_id is not null then
    return v_id;
  end if;

  v_id := public.request_account_deletion();
  update public.account_deletion_requests
    set delete_now_requested_at = coalesce(delete_now_requested_at, now())
  where id = v_id
    and user_id = v_uid
    and status = 'pending'
    and confirmed_at is null;
  return v_id;
end;
$$;

comment on function public.mark_own_deletion_delete_now() is
  'Records Delete now intent on the caller''s open request, or starts one. Does not lock and does not change mode. Rejects anonymous sessions.';

revoke all on function public.mark_own_deletion_delete_now()
  from public, anon, authenticated, service_role;
grant execute on function public.mark_own_deletion_delete_now() to authenticated;

drop function if exists public.read_own_pending_account_deletion();

create function public.read_own_pending_account_deletion()
returns table (
  id uuid,
  status text,
  requested_at timestamptz,
  scheduled_for timestamptz,
  mode text,
  renewal_was_off_before boolean,
  stripe_sync text,
  confirmed_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    r.id,
    r.status,
    r.requested_at,
    r.scheduled_for,
    r.mode,
    r.renewal_was_off_before,
    r.stripe_sync,
    r.confirmed_at
  from public.account_deletion_requests as r
  where r.user_id = (select auth.uid())
    and r.status = 'pending'
    and (select auth.jwt() ->> 'is_anonymous') is distinct from 'true';
$$;

comment on function public.read_own_pending_account_deletion() is
  'The caller''s pending account-deletion row, including schedule fields. RLS still applies.';

revoke all on function public.read_own_pending_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function public.read_own_pending_account_deletion() to authenticated;

drop function if exists public.cancel_own_account_deletion();

create function public.cancel_own_account_deletion()
returns table (
  id uuid,
  renewal_was_off_before boolean,
  stripe_subscription_id text,
  wanderbite_set_cancel_at boolean,
  mode text,
  renewal_restore_owed boolean,
  renewal_restore_on_undo boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null
    or (select auth.jwt() ->> 'is_anonymous') = 'true'
  then
    raise exception 'account deletion rejected' using errcode = '42501';
  end if;

  return query
  update public.account_deletion_requests as r
    set
      status = 'cancelled',
      cancelled_at = now(),
      renewal_restore_owed = (
        r.stripe_subscription_id is not null
        and (
          r.renewal_restore_on_undo
          or r.renewal_was_off_before is distinct from true
        )
      )
  where r.user_id = v_uid
    and r.status = 'pending'
    and r.confirmed_at is not null
    and r.mode is distinct from 'delete_now'
    and r.scheduled_for is not null
    and r.scheduled_for > now()
  returning
    r.id,
    r.renewal_was_off_before,
    r.stripe_subscription_id,
    r.wanderbite_set_cancel_at,
    r.mode,
    r.renewal_restore_owed,
    r.renewal_restore_on_undo;
end;
$$;

comment on function public.cancel_own_account_deletion() is
  'Cancels the caller''s confirmed schedule if the deletion time has not passed. Records an owed renewal restore in the same write when one is needed. Conditional on status and scheduled_for. Rejects anonymous sessions.';

revoke all on function public.cancel_own_account_deletion()
  from public, anon, authenticated, service_role;
grant execute on function public.cancel_own_account_deletion() to authenticated;

create or replace function public.confirm_account_deletion_schedule(
  p_id uuid,
  p_mode text,
  p_scheduled_for timestamptz,
  p_stripe_subscription_id text,
  p_renewal_was_off_before boolean,
  p_stripe_sync text,
  p_wanderbite_set_cancel_at boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_id is null
    or p_mode is null
    or p_mode not in ('period_end', 'seven_day', 'delete_now')
    or p_scheduled_for is null
    or p_stripe_sync is null
    or p_stripe_sync not in ('synced', 'not_needed')
  then
    return false;
  end if;

  update public.account_deletion_requests
    set
      mode = p_mode,
      scheduled_for = p_scheduled_for,
      stripe_subscription_id = p_stripe_subscription_id,
      renewal_was_off_before = coalesce(renewal_was_off_before, p_renewal_was_off_before, false),
      stripe_sync = p_stripe_sync,
      wanderbite_set_cancel_at = coalesce(p_wanderbite_set_cancel_at, false),
      renewal_restore_on_undo = case
        when p_mode = 'delete_now' then renewal_restore_on_undo
        when coalesce(renewal_was_off_before, p_renewal_was_off_before, false) then false
        else true
      end,
      confirmed_at = coalesce(confirmed_at, now()),
      delete_now_attempt_started_at = case
        when p_mode = 'delete_now' then null
        else delete_now_attempt_started_at
      end,
      last_error = null
  where id = p_id
    and status = 'pending'
    and (
      stripe_sync = 'unconfirmed'
      or confirmed_at is null
      or stripe_sync = 'failed'
      or (
        p_mode = 'delete_now'
        and confirmed_at is not null
        and scheduled_for is not null
        and scheduled_for > now()
      )
    );

  get diagnostics v_updated = row_count;
  if v_updated = 1 then
    return true;
  end if;

  return exists (
    select 1
    from public.account_deletion_requests
    where id = p_id
      and status = 'pending'
      and confirmed_at is not null
      and mode = p_mode
  );
end;
$$;

comment on function public.confirm_account_deletion_schedule(uuid, text, timestamptz, text, boolean, text, boolean) is
  'Marks an unconfirmed pending row scheduled, or completes Delete now on a still-open schedule. Does not overwrite a saved renewal_was_off_before. Service role only. Idempotent when already confirmed.';

revoke all on function public.confirm_account_deletion_schedule(uuid, text, timestamptz, text, boolean, text, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.confirm_account_deletion_schedule(uuid, text, timestamptz, text, boolean, text, boolean)
  to service_role;

create or replace function public.record_account_deletion_renewal_before(
  p_id uuid,
  p_renewal_was_off_before boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_id is null or p_renewal_was_off_before is null then
    return false;
  end if;

  update public.account_deletion_requests
    set renewal_was_off_before = p_renewal_was_off_before
  where id = p_id
    and status = 'pending'
    and renewal_was_off_before is null;
  get diagnostics v_updated = row_count;
  if v_updated = 1 then
    return true;
  end if;

  return exists (
    select 1
    from public.account_deletion_requests
    where id = p_id
      and status = 'pending'
      and renewal_was_off_before is not null
  );
end;
$$;

comment on function public.record_account_deletion_renewal_before(uuid, boolean) is
  'Saves whether renewal was already off, once, before the first Stripe change. Later calls keep the saved value. Service role only.';

revoke all on function public.record_account_deletion_renewal_before(uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.record_account_deletion_renewal_before(uuid, boolean) to service_role;

create or replace function public.mark_account_deletion_renewal_restore_on_undo(
  p_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set renewal_restore_on_undo = true
  where id = p_id
    and status = 'pending'
    and confirmed_at is not null
    and scheduled_for is not null
    and scheduled_for > now()
    and mode is distinct from 'delete_now';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.mark_account_deletion_renewal_restore_on_undo(uuid) is
  'Records that reconcile turned renewal off again after a portal resume. Undo must restore renewal. Service role only.';

revoke all on function public.mark_account_deletion_renewal_restore_on_undo(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.mark_account_deletion_renewal_restore_on_undo(uuid) to service_role;

create or replace function public.clear_account_deletion_renewal_restore(
  p_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set renewal_restore_owed = false
  where id = p_id
    and status = 'cancelled'
    and renewal_restore_owed;
  get diagnostics v_updated = row_count;
  if v_updated = 1 then
    return true;
  end if;

  return exists (
    select 1
    from public.account_deletion_requests
    where id = p_id
      and status = 'cancelled'
      and renewal_restore_owed = false
  );
end;
$$;

comment on function public.clear_account_deletion_renewal_restore(uuid) is
  'Clears an owed renewal restore after Stripe succeeds, the subscription has ended, or no restore is needed. Service role only.';

revoke all on function public.clear_account_deletion_renewal_restore(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.clear_account_deletion_renewal_restore(uuid) to service_role;

create or replace function public.mark_account_deletion_stripe_failed(
  p_id uuid,
  p_error text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set
      stripe_sync = 'failed',
      last_error = left(coalesce(p_error, 'stripe failed'), 2000)
  where id = p_id
    and status = 'pending'
    and confirmed_at is null
    and stripe_sync in ('unconfirmed', 'failed');
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.mark_account_deletion_stripe_failed(uuid, text) is
  'Records a retryable Stripe failure on an unconfirmed row. Does not lock. Service role only.';

revoke all on function public.mark_account_deletion_stripe_failed(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.mark_account_deletion_stripe_failed(uuid, text) to service_role;

create or replace function public.begin_account_deletion_delete_now_attempt(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set delete_now_attempt_started_at = now()
  where id = p_id
    and status = 'pending'
    and (
      confirmed_at is null
      or (
        scheduled_for is not null
        and scheduled_for > now()
        and mode is distinct from 'delete_now'
      )
    );
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.begin_account_deletion_delete_now_attempt(uuid) is
  'Marks an explicit Delete now attempt in progress. Service role only.';

revoke all on function public.begin_account_deletion_delete_now_attempt(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.begin_account_deletion_delete_now_attempt(uuid) to service_role;

create or replace function public.record_account_deletion_delete_now_cancel(
  p_id uuid,
  p_subscription_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_id is null
    or p_subscription_id is null
    or char_length(p_subscription_id) not between 1 and 255
  then
    return false;
  end if;

  update public.account_deletion_requests
    set
      stripe_subscription_id = coalesce(stripe_subscription_id, p_subscription_id),
      delete_now_cancel_subscription_id = p_subscription_id,
      delete_now_cancel_attempted_at = coalesce(delete_now_cancel_attempted_at, now()),
      delete_now_requested_at = coalesce(delete_now_requested_at, now())
  where id = p_id
    and status = 'pending';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.record_account_deletion_delete_now_cancel(uuid, text) is
  'Saves the live subscription id before this request''s immediate cancellation. Service role only.';

revoke all on function public.record_account_deletion_delete_now_cancel(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_account_deletion_delete_now_cancel(uuid, text) to service_role;

create or replace function public.finish_account_deletion_delete_now_attempt(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set delete_now_attempt_started_at = null
  where id = p_id
    and status = 'pending';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.finish_account_deletion_delete_now_attempt(uuid) is
  'Clears the in-progress Delete now marker. Service role only.';

revoke all on function public.finish_account_deletion_delete_now_attempt(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.finish_account_deletion_delete_now_attempt(uuid) to service_role;

create or replace function public.clear_account_deletion_delete_now_intent(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set
      delete_now_requested_at = null,
      delete_now_attempt_started_at = null,
      delete_now_cancel_subscription_id = null,
      delete_now_cancel_attempted_at = null,
      mode = case when confirmed_at is null then null else mode end
  where id = p_id
    and status = 'pending'
    and mode is distinct from 'delete_now';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.clear_account_deletion_delete_now_intent(uuid) is
  'Clears leftover Delete now intent without changing a confirmed schedule. Service role only.';

revoke all on function public.clear_account_deletion_delete_now_intent(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.clear_account_deletion_delete_now_intent(uuid) to service_role;

create or replace function public.abandon_unconfirmed_account_deletion(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set
      status = 'cancelled',
      cancelled_at = now(),
      delete_now_requested_at = null,
      delete_now_attempt_started_at = null,
      delete_now_cancel_subscription_id = null,
      delete_now_cancel_attempted_at = null,
      mode = null
  where id = p_id
    and status = 'pending'
    and confirmed_at is null;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.abandon_unconfirmed_account_deletion(uuid) is
  'Cancels an unconfirmed first request so a failed Delete now leaves no open deletion. Service role only.';

revoke all on function public.abandon_unconfirmed_account_deletion(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.abandon_unconfirmed_account_deletion(uuid) to service_role;

drop function if exists public.mark_account_deletion_renewal_off(uuid);

create or replace function public.lock_due_account_deletion(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  update public.account_deletion_requests
    set status = 'in_progress'
  where user_id = p_user_id
    and status = 'pending'
    and confirmed_at is not null
    and scheduled_for is not null
    and scheduled_for <= now();
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.lock_due_account_deletion(uuid) is
  'Claims a due confirmed schedule. Conditional on status and scheduled_for. Service role only. G16-C is the worker; this is the lock half of the undo race.';

revoke all on function public.lock_due_account_deletion(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.lock_due_account_deletion(uuid) to service_role;

drop function if exists public.list_open_account_deletions_for_reconcile();

create function public.list_open_account_deletions_for_reconcile()
returns table (
  id uuid,
  user_id uuid,
  status text,
  requested_at timestamptz,
  scheduled_for timestamptz,
  mode text,
  stripe_subscription_id text,
  renewal_was_off_before boolean,
  stripe_sync text,
  confirmed_at timestamptz,
  wanderbite_set_cancel_at boolean,
  delete_now_requested_at timestamptz,
  renewal_restore_on_undo boolean,
  renewal_restore_owed boolean,
  delete_now_attempt_started_at timestamptz,
  delete_now_cancel_subscription_id text,
  delete_now_cancel_attempted_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    r.id,
    r.user_id,
    r.status,
    r.requested_at,
    r.scheduled_for,
    r.mode,
    r.stripe_subscription_id,
    r.renewal_was_off_before,
    r.stripe_sync,
    r.confirmed_at,
    r.wanderbite_set_cancel_at,
    r.delete_now_requested_at,
    r.renewal_restore_on_undo,
    r.renewal_restore_owed,
    r.delete_now_attempt_started_at,
    r.delete_now_cancel_subscription_id,
    r.delete_now_cancel_attempted_at
  from public.account_deletion_requests as r
  where (
      r.status = 'pending'
      and (
        r.stripe_sync in ('unconfirmed', 'failed')
        or (
          r.confirmed_at is not null
          and r.scheduled_for is not null
          and r.scheduled_for > now()
          and r.mode is distinct from 'delete_now'
        )
      )
    )
    or (
      r.status = 'cancelled'
      and r.renewal_restore_owed
    );
$$;

comment on function public.list_open_account_deletions_for_reconcile() is
  'Unconfirmed rows, still-open schedules, and cancelled rows with an owed renewal restore. Service role only.';

revoke all on function public.list_open_account_deletions_for_reconcile()
  from public, anon, authenticated, service_role;
grant execute on function public.list_open_account_deletions_for_reconcile() to service_role;

drop function if exists public.read_account_deletion_for_user(uuid);

create function public.read_account_deletion_for_user(p_user_id uuid)
returns table (
  id uuid,
  user_id uuid,
  status text,
  requested_at timestamptz,
  scheduled_for timestamptz,
  mode text,
  stripe_subscription_id text,
  renewal_was_off_before boolean,
  stripe_sync text,
  confirmed_at timestamptz,
  wanderbite_set_cancel_at boolean,
  delete_now_requested_at timestamptz,
  renewal_restore_on_undo boolean,
  renewal_restore_owed boolean,
  delete_now_attempt_started_at timestamptz,
  delete_now_cancel_subscription_id text,
  delete_now_cancel_attempted_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    r.id,
    r.user_id,
    r.status,
    r.requested_at,
    r.scheduled_for,
    r.mode,
    r.stripe_subscription_id,
    r.renewal_was_off_before,
    r.stripe_sync,
    r.confirmed_at,
    r.wanderbite_set_cancel_at,
    r.delete_now_requested_at,
    r.renewal_restore_on_undo,
    r.renewal_restore_owed,
    r.delete_now_attempt_started_at,
    r.delete_now_cancel_subscription_id,
    r.delete_now_cancel_attempted_at
  from public.account_deletion_requests as r
  where r.user_id = p_user_id
    and r.status in ('pending', 'in_progress', 'failed')
  order by r.requested_at
  limit 1;
$$;

comment on function public.read_account_deletion_for_user(uuid) is
  'Open deletion row for one member. Service role only.';

revoke all on function public.read_account_deletion_for_user(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.read_account_deletion_for_user(uuid) to service_role;

create or replace function public.read_owed_account_deletion_renewal_restore(p_user_id uuid)
returns table (
  id uuid,
  user_id uuid,
  status text,
  requested_at timestamptz,
  scheduled_for timestamptz,
  mode text,
  stripe_subscription_id text,
  renewal_was_off_before boolean,
  stripe_sync text,
  confirmed_at timestamptz,
  wanderbite_set_cancel_at boolean,
  delete_now_requested_at timestamptz,
  renewal_restore_on_undo boolean,
  renewal_restore_owed boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    r.id,
    r.user_id,
    r.status,
    r.requested_at,
    r.scheduled_for,
    r.mode,
    r.stripe_subscription_id,
    r.renewal_was_off_before,
    r.stripe_sync,
    r.confirmed_at,
    r.wanderbite_set_cancel_at,
    r.delete_now_requested_at,
    r.renewal_restore_on_undo,
    r.renewal_restore_owed
  from public.account_deletion_requests as r
  where r.user_id = p_user_id
    and r.status = 'cancelled'
    and r.renewal_restore_owed
  order by r.cancelled_at desc
  limit 1;
$$;

comment on function public.read_owed_account_deletion_renewal_restore(uuid) is
  'Cancelled deletion row whose renewal restore is still owed. Service role only.';

revoke all on function public.read_owed_account_deletion_renewal_restore(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.read_owed_account_deletion_renewal_restore(uuid) to service_role;
