-- G16-C: deletion worker claims, checkpoints, and database anonymize/delete.
-- Not applied to hosted. Forward-only. Do not edit 20261130224700 or 20261223180000.
-- Does not apply itself. G16_DELETION_REQUESTS_ENABLED stays unset.
-- user_profiles stays as an anonymized stub so retained RESTRICT rows remain valid.
-- auth.users is not removed: the stub still references it with NO ACTION, and
-- admin_audit_log.actor_user_id is ON DELETE RESTRICT. Sign-in is made impossible
-- by revoking sessions and scrambling the auth identity.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Proof of 21+ and Terms must survive removal of auth.users. The user_id value
-- stays; it is no longer a foreign key, so a later auth delete cannot cascade.
alter table public.legal_attestations
  drop constraint if exists legal_attestations_user_id_fkey;

comment on table public.legal_attestations is
  'Explicit 21+ and terms attestation. user_id is not a foreign key, so the proof survives auth.users removal. Absence of the current version is the map. No backfill.';

-- Winner user_id is cleared after fulfillment. Null is allowed so the unique
-- (selection_id, user_id) key still holds for remaining winners.
alter table public.drawing_selection_winners
  alter column user_id drop not null;

create or replace function public.drawing_selections_guard()
returns trigger
language plpgsql
set search_path to pg_catalog, public
as $$
declare
  via text;
begin
  if tg_op = 'DELETE' then
    raise exception 'selection_immutable' using errcode = 'P0001';
  end if;

  if tg_op = 'UPDATE' then
    if pg_catalog.current_setting('wanderbite.account_deletion', true) is distinct from 'on' then
      raise exception 'selection_immutable' using errcode = 'P0001';
    end if;
    if tg_table_name = 'drawing_selections' then
      if new.id is distinct from old.id
        or new.campaign_id is distinct from old.campaign_id
        or new.algorithm_version is distinct from old.algorithm_version
        or new.seed is distinct from old.seed
        or new.eligible_entry_count is distinct from old.eligible_entry_count
        or new.eligible_member_count is distinct from old.eligible_member_count
        or new.eligible_entry_ids is distinct from old.eligible_entry_ids
        or new.prize_unit_count is distinct from old.prize_unit_count
        or new.unfilled_unit_count is distinct from old.unfilled_unit_count
        or new.simulated is distinct from old.simulated
        or new.run_by is distinct from old.run_by
        or new.created_at is distinct from old.created_at
      then
        raise exception 'selection_immutable' using errcode = 'P0001';
      end if;
      return new;
    end if;
    if tg_table_name = 'drawing_selection_winners' then
      if new.id is distinct from old.id
        or new.selection_id is distinct from old.selection_id
        or new.campaign_id is distinct from old.campaign_id
        or new.prize_id is distinct from old.prize_id
        or new.unit_index is distinct from old.unit_index
        or new.entry_id is distinct from old.entry_id
        or new.rank is distinct from old.rank
        or new.created_at is distinct from old.created_at
      then
        raise exception 'selection_immutable' using errcode = 'P0001';
      end if;
      return new;
    end if;
    raise exception 'selection_immutable' using errcode = 'P0001';
  end if;

  via := pg_catalog.current_setting('wanderbite.drawing_selection', true);
  if via is distinct from new.campaign_id::text then
    raise exception 'selection_immutable' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

comment on function public.drawing_selections_guard() is
  'Append-only guard. DELETE stays forbidden. UPDATE is forbidden unless wanderbite.account_deletion is on, and then only eligible_user_ids or winner user_id may change. INSERT still requires wanderbite.drawing_selection.';

create or replace function public.account_deletion_due_row(
  p_status text,
  p_confirmed_at timestamptz,
  p_scheduled_for timestamptz,
  p_stripe_sync text
)
returns boolean
language sql
stable
set search_path = ''
as $$
  select
    p_confirmed_at is not null
    and p_scheduled_for is not null
    and p_scheduled_for <= now()
    and p_stripe_sync in ('synced', 'not_needed')
    and p_status in ('pending', 'in_progress', 'failed');
$$;

comment on function public.account_deletion_due_row(text, timestamptz, timestamptz, text) is
  'True when the worker may claim or resume this row. Unconfirmed, stripe_sync failed, G16-A leftovers, and future schedules are excluded.';

revoke all on function public.account_deletion_due_row(text, timestamptz, timestamptz, text)
  from public, anon, authenticated, service_role;

create or replace function public.list_due_account_deletions()
returns table (
  id uuid,
  user_id uuid,
  status text,
  last_step text,
  attempts integer,
  scheduled_for timestamptz,
  stripe_subscription_id text,
  stripe_sync text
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
    r.last_step,
    r.attempts,
    r.scheduled_for,
    r.stripe_subscription_id,
    r.stripe_sync
  from public.account_deletion_requests as r
  where public.account_deletion_due_row(
    r.status,
    r.confirmed_at,
    r.scheduled_for,
    r.stripe_sync
  )
  order by r.scheduled_for, r.id;
$$;

comment on function public.list_due_account_deletions() is
  'Confirmed due deletions, including failed retries and in-progress resumes. Service role only.';

revoke all on function public.list_due_account_deletions()
  from public, anon, authenticated, service_role;
grant execute on function public.list_due_account_deletions() to service_role;

create or replace function public.claim_account_deletion(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_id is null then
    return false;
  end if;

  update public.account_deletion_requests as r
    set
      status = 'in_progress',
      attempts = r.attempts + 1,
      last_error = null
  where r.id = p_id
    and public.account_deletion_due_row(
      r.status,
      r.confirmed_at,
      r.scheduled_for,
      r.stripe_sync
    )
    and r.status in ('pending', 'failed');

  get diagnostics v_updated = row_count;
  if v_updated = 1 then
    return true;
  end if;

  -- Resume a crashed in_progress row. A second concurrent claim of pending
  -- loses the conditional update above.
  update public.account_deletion_requests as r
    set attempts = r.attempts + 1
  where r.id = p_id
    and r.status = 'in_progress'
    and public.account_deletion_due_row(
      r.status,
      r.confirmed_at,
      r.scheduled_for,
      r.stripe_sync
    );
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.claim_account_deletion(uuid) is
  'Claims a due pending or failed deletion, or resumes in_progress. Conditional so undo that already won is respected. Service role only.';

revoke all on function public.claim_account_deletion(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_account_deletion(uuid) to service_role;

create or replace function public.record_account_deletion_step(
  p_id uuid,
  p_step text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_id is null or p_step is null or char_length(p_step) not between 1 and 120 then
    return false;
  end if;

  update public.account_deletion_requests
    set last_step = p_step
  where id = p_id
    and status = 'in_progress';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.record_account_deletion_step(uuid, text) is
  'Records the last finished worker step. Service role only.';

revoke all on function public.record_account_deletion_step(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_account_deletion_step(uuid, text) to service_role;

create or replace function public.fail_account_deletion(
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
      status = 'failed',
      last_error = left(coalesce(nullif(btrim(p_error), ''), 'deletion failed'), 2000)
  where id = p_id
    and status = 'in_progress';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

comment on function public.fail_account_deletion(uuid, text) is
  'Marks a claimed deletion failed. The member stays locked. Service role only.';

revoke all on function public.fail_account_deletion(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.fail_account_deletion(uuid, text) to service_role;

create or replace function public.complete_account_deletion(p_id uuid)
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
      status = 'completed',
      completed_at = now(),
      last_error = null,
      last_step = 'completed'
  where id = p_id
    and status = 'in_progress';
  get diagnostics v_updated = row_count;
  if v_updated = 1 then
    return true;
  end if;

  return exists (
    select 1
    from public.account_deletion_requests
    where id = p_id
      and status = 'completed'
  );
end;
$$;

comment on function public.complete_account_deletion(uuid) is
  'Marks a deletion completed after every step succeeded. Does not delete the job row. Service role only.';

revoke all on function public.complete_account_deletion(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.complete_account_deletion(uuid) to service_role;

create or replace function public.count_g16_a_leftover_deletions()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
  from public.account_deletion_requests
  where status = 'pending'
    and confirmed_at is null
    and scheduled_for is null
    and stripe_sync is null;
$$;

comment on function public.count_g16_a_leftover_deletions() is
  'G16-A leftover pending rows with no schedule. The worker does not delete these. Service role only.';

revoke all on function public.count_g16_a_leftover_deletions()
  from public, anon, authenticated, service_role;
grant execute on function public.count_g16_a_leftover_deletions() to service_role;

create or replace function public.revoke_account_deletion_sessions(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    return false;
  end if;

  if to_regclass('auth.sessions') is not null then
    delete from auth.sessions where user_id = p_user_id;
  end if;
  if to_regclass('auth.refresh_tokens') is not null then
    delete from auth.refresh_tokens where user_id = p_user_id::text;
  end if;
  return true;
end;
$$;

comment on function public.revoke_account_deletion_sessions(uuid) is
  'Deletes auth sessions and refresh tokens for a claimed deletion. Service role only.';

revoke all on function public.revoke_account_deletion_sessions(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.revoke_account_deletion_sessions(uuid) to service_role;

create or replace function public.scrub_stripe_event_payload(p_payload jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_key text;
  v_value jsonb;
  v_out jsonb;
  v_scrub text[] := array[
    'email',
    'customer_email',
    'receipt_email',
    'name',
    'phone',
    'address',
    'shipping',
    'billing_details',
    'customer_details',
    'customer_name',
    'customer_phone',
    'customer_address'
  ];
begin
  if p_payload is null then
    return '{}'::jsonb;
  end if;
  if jsonb_typeof(p_payload) = 'array' then
    select coalesce(jsonb_agg(public.scrub_stripe_event_payload(value)), '[]'::jsonb)
      into v_out
    from jsonb_array_elements(p_payload);
    return v_out;
  end if;
  if jsonb_typeof(p_payload) <> 'object' then
    return p_payload;
  end if;

  v_out := '{}'::jsonb;
  for v_key, v_value in
    select key, value from jsonb_each(p_payload)
  loop
    if v_key = any (v_scrub) then
      v_out := v_out || jsonb_build_object(v_key, null);
    else
      v_out := v_out || jsonb_build_object(v_key, public.scrub_stripe_event_payload(v_value));
    end if;
  end loop;
  return v_out;
end;
$$;

comment on function public.scrub_stripe_event_payload(jsonb) is
  'Clears personal fields in a Stripe event payload. Event ids stay so webhook deduplication still works.';

revoke all on function public.scrub_stripe_event_payload(jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.drawing_prize_still_open(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.drawing_selection_winners as w
    left join public.drawing_fulfillments as f
      on f.winner_id = w.id
    where w.user_id = p_user_id
      and (f.id is null or f.status not in ('fulfilled', 'forfeited'))
  );
$$;

comment on function public.drawing_prize_still_open(uuid) is
  'True when this member still has a winner row whose prize is not fulfilled or forfeited.';

revoke all on function public.drawing_prize_still_open(uuid)
  from public, anon, authenticated, service_role;

create or replace function public.clear_fulfilled_drawing_member_ids(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_nil uuid := '00000000-0000-0000-0000-000000000000';
begin
  if p_user_id is null then
    return false;
  end if;
  if public.drawing_prize_still_open(p_user_id) then
    return true;
  end if;

  perform set_config('wanderbite.account_deletion', 'on', true);

  update public.drawing_selection_winners
    set user_id = null
  where user_id = p_user_id;

  update public.drawing_selections as s
    set eligible_user_ids = (
      select coalesce(array_agg(case when uid = p_user_id then v_nil else uid end), '{}'::uuid[])
      from unnest(s.eligible_user_ids) as uid
    )
  where p_user_id = any (s.eligible_user_ids);

  return true;
end;
$$;

comment on function public.clear_fulfilled_drawing_member_ids(uuid) is
  'Clears drawing member ids after every prize for that member is fulfilled or forfeited. If a prize is still open, leaves the ids and returns true so a later worker run can finish.';

revoke all on function public.clear_fulfilled_drawing_member_ids(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.clear_fulfilled_drawing_member_ids(uuid) to service_role;

create or replace function public.sweep_completed_deletion_drawings()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_count integer := 0;
begin
  for v_user in
    select distinct r.user_id
    from public.account_deletion_requests as r
    where r.status = 'completed'
  loop
    perform public.clear_fulfilled_drawing_member_ids(v_user);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

comment on function public.sweep_completed_deletion_drawings() is
  'After deletion, clears drawing member ids once those prizes are fulfilled or forfeited. Service role only.';

revoke all on function public.sweep_completed_deletion_drawings()
  from public, anon, authenticated, service_role;
grant execute on function public.sweep_completed_deletion_drawings() to service_role;

create or replace function public.apply_account_deletion_database(p_user_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text;
  v_customer text;
  v_normalized text;
begin
  if p_user_id is null then
    return false;
  end if;
  if not exists (
    select 1
    from public.account_deletion_requests
    where user_id = p_user_id
      and status = 'in_progress'
  ) then
    return false;
  end if;

  select email, stripe_customer_id
    into v_email, v_customer
  from public.user_profiles
  where id = p_user_id;

  v_normalized := lower(btrim(coalesce(v_email, '')));

  delete from public.user_preferences where user_id = p_user_id;
  delete from public.bite_notes where user_id = p_user_id;
  delete from public.journal_reflections where user_id = p_user_id;
  delete from public.saved_recipes where user_id = p_user_id;
  delete from public.challenge_reveals where user_id = p_user_id;
  delete from public.reveal_pick_reminders where user_id = p_user_id;
  delete from public.email_topic_preferences where user_id = p_user_id;
  delete from public.user_badges where user_id = p_user_id;
  delete from public.progression_drawing_entries where user_id = p_user_id;
  delete from public.progression_milestones where user_id = p_user_id;
  delete from public.progression_events where user_id = p_user_id;
  delete from public.ai_guest_transfers where user_id = p_user_id;
  delete from public.bill_scan_proposals where user_id = p_user_id;
  delete from public.email_reminder_deliveries where user_id = p_user_id;

  update public.ai_requests
    set result_payload = null
  where user_id = p_user_id;

  update public.redemptions
    set
      token_hash = null,
      encrypted_code = null,
      code_iv = null
  where user_id = p_user_id;

  -- member_geo rows must keep created_by_user_id. The creator check requires
  -- it, and boost_quotes restrict-delete the session. The id now points at
  -- the anonymized profile stub.
  update public.visit_problem_cases
    set
      explanation = '[redacted]',
      member_response = case
        when member_response is null then null
        else '[redacted]'
      end
  where user_id = p_user_id;

  if v_normalized <> '' then
    update public.email_webhook_deliveries
      set normalized_address = 'deleted@invalid.invalid'
    where normalized_address = v_normalized;
  end if;

  update public.site_problem_reports
    set
      contact_email = null,
      what_happened = '[redacted]',
      trying_to_do = null,
      page_path = null,
      user_agent = null
  where user_id = p_user_id
     or (
       v_normalized <> ''
       and contact_email is not null
       and lower(btrim(contact_email)) = v_normalized
     );

  update public.stripe_events
    set payload = public.scrub_stripe_event_payload(payload)
  where
    (v_customer is not null and payload::text like '%' || v_customer || '%')
    or payload::text like '%' || p_user_id::text || '%'
    or (
      v_normalized <> ''
      and payload::text ilike '%' || v_normalized || '%'
    );

  update public.user_profiles
    set
      email = null,
      full_name = null,
      username = null,
      phone_number = null,
      address = null,
      address_street = null,
      address_city = null,
      address_state = null,
      address_zip = null,
      dietary_flags = null,
      allergy_flags = null,
      distance_preference = null,
      wants_cocktail_experience = null,
      is_admin = false
  where id = p_user_id;

  perform public.clear_fulfilled_drawing_member_ids(p_user_id);
  return true;
end;
$$;

comment on function public.apply_account_deletion_database(uuid) is
  'Deletes or anonymizes one claimed member. Keeps billing, visit, credit, and attestation records. Leaves boost_arrival_sessions.created_by_user_id on the stub. Service role only.';

revoke all on function public.apply_account_deletion_database(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.apply_account_deletion_database(uuid) to service_role;

create or replace function public.account_deletion_completed_for_user(p_user_id uuid)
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
      and status in ('in_progress', 'failed', 'completed')
  );
$$;

comment on function public.account_deletion_completed_for_user(uuid) is
  'True when deletion has started or finished for that user id. Service role only. Used so Stripe webhooks do not retry forever after anonymize.';

revoke all on function public.account_deletion_completed_for_user(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.account_deletion_completed_for_user(uuid) to service_role;
