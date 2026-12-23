import { randomUUID } from 'node:crypto';
import { getStripe } from '@/lib/stripe';
import { stripePeriodEndIso } from '@/lib/stripe-subscription';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import {
  ACCOUNT_DELETION_SCHEDULE_FAILED,
  ACCOUNT_DELETION_UNDO_REFUSED,
} from '@/lib/account/deletion-copy';
import { sevenDayDeletionInstant } from '@/lib/account/deletion-date';
import { deletionRequestsEnabled } from '@/lib/account/deletion-request';

export type DeletionMode = 'period_end' | 'seven_day' | 'delete_now';

export type StripeSubscriptionSnapshot = {
  id: string;
  status: string;
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  trial_end: number | null;
  current_period_end?: number | null;
  items?: { data?: Array<{ current_period_end?: number | null }> };
};

export type DeletionStripePort = {
  retrieve: (subscriptionId: string) => Promise<StripeSubscriptionSnapshot | null>;
  update: (
    subscriptionId: string,
    params: { cancel_at_period_end?: boolean; cancel_at?: number | '' | null },
    idempotencyKey: string,
  ) => Promise<StripeSubscriptionSnapshot>;
  cancel: (subscriptionId: string, idempotencyKey: string) => Promise<void>;
};

export type OpenDeletionRow = {
  id: string;
  user_id: string;
  status: string;
  requested_at: string;
  scheduled_for: string | null;
  mode: DeletionMode | null;
  stripe_subscription_id: string | null;
  renewal_was_off_before: boolean | null;
  stripe_sync: string | null;
  confirmed_at: string | null;
  wanderbite_set_cancel_at: boolean | null;
  delete_now_requested_at: string | null;
  renewal_restore_on_undo: boolean | null;
  renewal_restore_owed: boolean | null;
  delete_now_attempt_started_at: string | null;
  delete_now_cancel_subscription_id: string | null;
  delete_now_cancel_attempted_at: string | null;
};

type AdminRpc = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  from: (table: string) => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        maybeSingle: () => PromiseLike<{
          data: { stripe_subscription_id: string | null } | null;
          error: { message: string } | null;
        }>;
      };
    };
  };
};

const DELETE_NOW_ATTEMPT_STALE_MS = 2 * 60 * 1000;
const LIVE_PERIOD_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid']);
const NO_STRIPE_CHANGE_STATUSES = new Set([
  'canceled',
  'incomplete',
  'incomplete_expired',
  'paused',
]);

export function stripeIdempotencyKey(
  requestId: string,
  action: 'schedule' | 'undo' | 'delete_now' | 'reconcile_off' | 'restore',
  nonce?: string,
): string {
  return `g16b:${requestId}:${action}:${nonce ?? randomUUID()}`;
}

function asSnapshot(value: unknown): StripeSubscriptionSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as StripeSubscriptionSnapshot;
  if (typeof row.id !== 'string' || typeof row.status !== 'string') return null;
  return row;
}

export function liveStripePort(): DeletionStripePort {
  const stripe = getStripe();
  return {
    async retrieve(subscriptionId) {
      try {
        return asSnapshot(await stripe.subscriptions.retrieve(subscriptionId));
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        if (code === 'resource_missing') return null;
        throw err;
      }
    },
    async update(subscriptionId, params, idempotencyKey) {
      const updated = await stripe.subscriptions.update(subscriptionId, params, {
        idempotencyKey,
      });
      const snapshot = asSnapshot(updated);
      if (!snapshot) throw new Error('Stripe subscription update returned no subscription');
      return snapshot;
    },
    async cancel(subscriptionId, idempotencyKey) {
      await stripe.subscriptions.cancel(subscriptionId, { idempotencyKey });
    },
  };
}

function periodEndIso(subscription: StripeSubscriptionSnapshot): string | null {
  if (subscription.status === 'trialing' && subscription.trial_end) {
    return new Date(subscription.trial_end * 1000).toISOString();
  }
  return stripePeriodEndIso(subscription);
}

function cancelAtIso(subscription: StripeSubscriptionSnapshot): string | null {
  if (subscription.cancel_at) {
    return new Date(subscription.cancel_at * 1000).toISOString();
  }
  return null;
}

function renewalAlreadyOff(subscription: StripeSubscriptionSnapshot): boolean {
  return subscription.cancel_at_period_end === true || subscription.cancel_at != null;
}

function subscriptionEnded(subscription: StripeSubscriptionSnapshot | null): boolean {
  return !subscription || subscription.status === 'canceled' || subscription.status === 'incomplete_expired';
}

function isFutureIso(iso: string | null, now: Date): iso is string {
  if (!iso) return false;
  const ms = new Date(iso).getTime();
  return !Number.isNaN(ms) && ms > now.getTime();
}

function leftoverDeleteNowIntent(row: OpenDeletionRow): boolean {
  return Boolean(row.delete_now_requested_at) && row.mode !== 'delete_now';
}

function deleteNowAttemptInProgress(row: OpenDeletionRow, now: Date): boolean {
  if (!row.delete_now_attempt_started_at) return false;
  const started = new Date(row.delete_now_attempt_started_at).getTime();
  return !Number.isNaN(started) && now.getTime() - started < DELETE_NOW_ATTEMPT_STALE_MS;
}

function hasDeleteNowCancelEvidence(row: OpenDeletionRow): boolean {
  return Boolean(row.delete_now_cancel_attempted_at && row.delete_now_cancel_subscription_id);
}

export type SchedulePlan =
  | {
      ok: true;
      mode: DeletionMode;
      scheduledFor: string;
      stripeSubscriptionId: string | null;
      renewalWasOffBefore: boolean;
      stripeSync: 'synced' | 'not_needed';
      wanderbiteSetCancelAt: boolean;
      stripeAction: 'none' | 'cancel_at_period_end' | 'cancel_now';
    }
  | { ok: false; error: string; retryable: true };

export function planScheduledDeletion(input: {
  subscription: StripeSubscriptionSnapshot | null;
  requestedAt: Date;
  now: Date;
  deleteNow: boolean;
  renewalWasOffBefore?: boolean | null;
}): SchedulePlan {
  const savedOff =
    typeof input.renewalWasOffBefore === 'boolean' ? input.renewalWasOffBefore : null;

  if (input.deleteNow) {
    const cancelNow =
      Boolean(input.subscription) &&
      input.subscription!.status !== 'canceled' &&
      input.subscription!.status !== 'incomplete_expired';
    return {
      ok: true,
      mode: 'delete_now',
      scheduledFor: input.now.toISOString(),
      stripeSubscriptionId: input.subscription?.id ?? null,
      renewalWasOffBefore:
        savedOff ?? (input.subscription ? renewalAlreadyOff(input.subscription) : false),
      stripeSync: cancelNow ? 'synced' : 'not_needed',
      wanderbiteSetCancelAt: false,
      stripeAction: cancelNow ? 'cancel_now' : 'none',
    };
  }

  const subscription = input.subscription;
  if (!subscription || NO_STRIPE_CHANGE_STATUSES.has(subscription.status)) {
    return {
      ok: true,
      mode: 'seven_day',
      scheduledFor: sevenDayDeletionInstant(input.requestedAt).toISOString(),
      stripeSubscriptionId: subscription?.id ?? null,
      renewalWasOffBefore: savedOff ?? (subscription ? renewalAlreadyOff(subscription) : false),
      stripeSync: 'not_needed',
      wanderbiteSetCancelAt: false,
      stripeAction: 'none',
    };
  }

  if (!LIVE_PERIOD_STATUSES.has(subscription.status)) {
    return {
      ok: true,
      mode: 'seven_day',
      scheduledFor: sevenDayDeletionInstant(input.requestedAt).toISOString(),
      stripeSubscriptionId: subscription.id,
      renewalWasOffBefore: savedOff ?? renewalAlreadyOff(subscription),
      stripeSync: 'not_needed',
      wanderbiteSetCancelAt: false,
      stripeAction: 'none',
    };
  }

  const liveOff = renewalAlreadyOff(subscription);
  const alreadyOff = savedOff ?? liveOff;
  const scheduledEnd = alreadyOff
    ? (cancelAtIso(subscription) ?? periodEndIso(subscription))
    : periodEndIso(subscription);

  if (!isFutureIso(scheduledEnd, input.now)) {
    console.error('[account-deletion] live period end missing or past', {
      subscriptionId: subscription.id,
      status: subscription.status,
    });
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED, retryable: true };
  }

  return {
    ok: true,
    mode: 'period_end',
    scheduledFor: scheduledEnd,
    stripeSubscriptionId: subscription.id,
    renewalWasOffBefore: alreadyOff,
    stripeSync: alreadyOff ? 'not_needed' : 'synced',
    wanderbiteSetCancelAt: false,
    stripeAction: liveOff ? 'none' : 'cancel_at_period_end',
  };
}

function parseOpenRow(data: unknown): OpenDeletionRow | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') return null;
  const record = row as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.user_id !== 'string') return null;
  return {
    id: record.id,
    user_id: record.user_id,
    status: String(record.status ?? ''),
    requested_at: String(record.requested_at ?? ''),
    scheduled_for: typeof record.scheduled_for === 'string' ? record.scheduled_for : null,
    mode:
      record.mode === 'period_end' || record.mode === 'seven_day' || record.mode === 'delete_now'
        ? record.mode
        : null,
    stripe_subscription_id:
      typeof record.stripe_subscription_id === 'string' ? record.stripe_subscription_id : null,
    renewal_was_off_before:
      typeof record.renewal_was_off_before === 'boolean' ? record.renewal_was_off_before : null,
    stripe_sync: typeof record.stripe_sync === 'string' ? record.stripe_sync : null,
    confirmed_at: typeof record.confirmed_at === 'string' ? record.confirmed_at : null,
    wanderbite_set_cancel_at:
      typeof record.wanderbite_set_cancel_at === 'boolean' ? record.wanderbite_set_cancel_at : null,
    delete_now_requested_at:
      typeof record.delete_now_requested_at === 'string' ? record.delete_now_requested_at : null,
    renewal_restore_on_undo:
      typeof record.renewal_restore_on_undo === 'boolean' ? record.renewal_restore_on_undo : null,
    renewal_restore_owed:
      typeof record.renewal_restore_owed === 'boolean' ? record.renewal_restore_owed : null,
    delete_now_attempt_started_at:
      typeof record.delete_now_attempt_started_at === 'string'
        ? record.delete_now_attempt_started_at
        : null,
    delete_now_cancel_subscription_id:
      typeof record.delete_now_cancel_subscription_id === 'string'
        ? record.delete_now_cancel_subscription_id
        : null,
    delete_now_cancel_attempted_at:
      typeof record.delete_now_cancel_attempted_at === 'string'
        ? record.delete_now_cancel_attempted_at
        : null,
  };
}

async function adminClient(): Promise<AdminRpc> {
  return getSupabaseAdmin() as unknown as AdminRpc;
}

export async function readOpenDeletionForUser(userId: string): Promise<OpenDeletionRow | null> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('read_account_deletion_for_user', { p_user_id: userId });
  if (error) throw new Error(error.message);
  return parseOpenRow(data);
}

async function readOwedRestoreForUser(userId: string): Promise<OpenDeletionRow | null> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('read_owed_account_deletion_renewal_restore', {
    p_user_id: userId,
  });
  if (error) throw new Error(error.message);
  return parseOpenRow(data);
}

async function loadSubscriptionId(userId: string): Promise<string | null> {
  const admin = await adminClient();
  const { data, error } = await admin
    .from('user_profiles')
    .select('stripe_subscription_id')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data?.stripe_subscription_id ?? null;
}

async function saveRenewalSnapshot(id: string, renewalWasOffBefore: boolean): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('record_account_deletion_renewal_before', {
    p_id: id,
    p_renewal_was_off_before: renewalWasOffBefore,
  });
  if (error) return false;
  return data === true;
}

async function confirmSchedule(
  row: OpenDeletionRow,
  plan: Extract<SchedulePlan, { ok: true }>,
): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('confirm_account_deletion_schedule', {
    p_id: row.id,
    p_mode: plan.mode,
    p_scheduled_for: plan.scheduledFor,
    p_stripe_subscription_id: plan.stripeSubscriptionId,
    p_renewal_was_off_before: plan.renewalWasOffBefore,
    p_stripe_sync: plan.stripeSync,
    p_wanderbite_set_cancel_at: plan.wanderbiteSetCancelAt,
  });
  if (error) return false;
  return data === true;
}

async function markStripeFailed(id: string, message: string): Promise<void> {
  const admin = await adminClient();
  await admin.rpc('mark_account_deletion_stripe_failed', { p_id: id, p_error: message });
}

async function clearRenewalRestore(id: string): Promise<void> {
  const admin = await adminClient();
  await admin.rpc('clear_account_deletion_renewal_restore', { p_id: id });
}

async function beginDeleteNowAttempt(id: string): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('begin_account_deletion_delete_now_attempt', { p_id: id });
  if (error) return false;
  return data === true;
}

async function recordDeleteNowCancel(id: string, subscriptionId: string): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('record_account_deletion_delete_now_cancel', {
    p_id: id,
    p_subscription_id: subscriptionId,
  });
  if (error) return false;
  return data === true;
}

async function finishDeleteNowAttempt(id: string): Promise<void> {
  const admin = await adminClient();
  await admin.rpc('finish_account_deletion_delete_now_attempt', { p_id: id });
}

async function clearDeleteNowIntent(id: string): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('clear_account_deletion_delete_now_intent', { p_id: id });
  if (error) return false;
  return data === true;
}

async function abandonUnconfirmedDeletion(id: string): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('abandon_unconfirmed_account_deletion', { p_id: id });
  if (error) return false;
  return data === true;
}

async function markRenewalRestoreOnUndo(id: string): Promise<boolean> {
  const admin = await adminClient();
  const { data, error } = await admin.rpc('mark_account_deletion_renewal_restore_on_undo', {
    p_id: id,
  });
  if (error) return false;
  return data === true;
}

async function restoreRenewalAfterScheduleFailure(input: {
  row: OpenDeletionRow;
  plan: Extract<SchedulePlan, { ok: true }>;
  stripe: DeletionStripePort;
}): Promise<void> {
  if (input.row.renewal_was_off_before === true) return;
  if (input.plan.stripeAction !== 'cancel_at_period_end' || !input.plan.stripeSubscriptionId) {
    return;
  }
  try {
    const live = await input.stripe.retrieve(input.plan.stripeSubscriptionId);
    if (subscriptionEnded(live) || !live || !renewalAlreadyOff(live)) return;
    const params: { cancel_at_period_end?: boolean; cancel_at?: '' } = {
      cancel_at_period_end: false,
    };
    if (input.row.wanderbite_set_cancel_at === true) params.cancel_at = '';
    await input.stripe.update(
      input.plan.stripeSubscriptionId,
      params,
      stripeIdempotencyKey(input.row.id, 'restore'),
    );
  } catch (err) {
    console.error('[account-deletion] renewal restore after schedule failure failed', {
      requestId: input.row.id,
      message: err instanceof Error ? err.message : 'restore failed',
    });
  }
}

async function restoreRenewalOnStripe(input: {
  row: OpenDeletionRow;
  stripe: DeletionStripePort;
}): Promise<{ restored: boolean; subscriptionEnded: boolean; pending: boolean }> {
  const subscriptionId = input.row.stripe_subscription_id;
  if (!subscriptionId) {
    await clearRenewalRestore(input.row.id);
    return { restored: false, subscriptionEnded: false, pending: false };
  }

  try {
    const live = await input.stripe.retrieve(subscriptionId);
    if (subscriptionEnded(live)) {
      await clearRenewalRestore(input.row.id);
      return { restored: false, subscriptionEnded: true, pending: false };
    }
    if (live && !renewalAlreadyOff(live)) {
      await clearRenewalRestore(input.row.id);
      return { restored: true, subscriptionEnded: false, pending: false };
    }
    const params: { cancel_at_period_end?: boolean; cancel_at?: '' } = {
      cancel_at_period_end: false,
    };
    if (input.row.wanderbite_set_cancel_at === true) params.cancel_at = '';
    await input.stripe.update(subscriptionId, params, stripeIdempotencyKey(input.row.id, 'restore'));
    await clearRenewalRestore(input.row.id);
    return { restored: true, subscriptionEnded: false, pending: false };
  } catch (err) {
    console.error('[account-deletion] renewal restore failed', {
      requestId: input.row.id,
      message: err instanceof Error ? err.message : 'restore failed',
    });
    return { restored: false, subscriptionEnded: false, pending: true };
  }
}

export async function finishDeletionRequest(input: {
  userId: string;
  deleteNow: boolean;
  stripe?: DeletionStripePort;
  now?: Date;
}): Promise<
  | { ok: true; scheduledFor: string; mode: DeletionMode; locked: boolean }
  | { ok: false; error: string }
> {
  const now = input.now ?? new Date();
  const stripe = input.stripe ?? liveStripePort();
  let row: OpenDeletionRow | null;
  try {
    row = await readOpenDeletionForUser(input.userId);
  } catch (err) {
    console.error('[account-deletion] open request lookup failed', err);
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }
  if (!row) return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };

  if (!input.deleteNow && leftoverDeleteNowIntent(row)) {
    const cleared = await clearDeleteNowIntent(row.id);
    if (!cleared) return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
    row = { ...row, delete_now_requested_at: null, mode: row.confirmed_at ? row.mode : null };
  }

  const deleteNow = input.deleteNow;
  if (row.confirmed_at && row.scheduled_for && row.mode && !(deleteNow && row.mode !== 'delete_now')) {
    return {
      ok: true,
      scheduledFor: row.scheduled_for,
      mode: row.mode,
      locked: row.mode === 'delete_now' || new Date(row.scheduled_for).getTime() <= now.getTime(),
    };
  }

  if (deleteNow) {
    const began = await beginDeleteNowAttempt(row.id);
    if (!began && row.mode !== 'delete_now') {
      return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
    }
  }

  let subscription: StripeSubscriptionSnapshot | null = null;
  try {
    const subscriptionId = row.stripe_subscription_id ?? (await loadSubscriptionId(input.userId));
    if (subscriptionId) subscription = await stripe.retrieve(subscriptionId);
  } catch (err) {
    console.error('[account-deletion] Stripe retrieve failed', err);
    await markStripeFailed(row.id, 'retrieve failed');
    if (deleteNow) await finishDeleteNowAttempt(row.id);
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }

  if (row.renewal_was_off_before == null) {
    const snapshot = subscription ? renewalAlreadyOff(subscription) : false;
    const saved = await saveRenewalSnapshot(row.id, snapshot);
    if (!saved) {
      console.error('[account-deletion] renewal snapshot write failed', { requestId: row.id });
      if (deleteNow) await finishDeleteNowAttempt(row.id);
      return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
    }
    row = { ...row, renewal_was_off_before: snapshot };
  }

  const requestedAt = new Date(row.requested_at);
  const plan = planScheduledDeletion({
    subscription,
    requestedAt: Number.isNaN(requestedAt.getTime()) ? now : requestedAt,
    now,
    deleteNow,
    renewalWasOffBefore: row.renewal_was_off_before,
  });
  if (!plan.ok) {
    if (deleteNow) await finishDeleteNowAttempt(row.id);
    return plan;
  }

  try {
    if (plan.stripeAction === 'cancel_at_period_end' && plan.stripeSubscriptionId) {
      const already =
        subscription?.cancel_at_period_end === true || subscription?.cancel_at != null;
      if (!already) {
        await stripe.update(
          plan.stripeSubscriptionId,
          { cancel_at_period_end: true },
          stripeIdempotencyKey(row.id, 'schedule'),
        );
      }
    }
    if (plan.stripeAction === 'cancel_now' && plan.stripeSubscriptionId) {
      const live = await stripe.retrieve(plan.stripeSubscriptionId);
      if (live && live.status !== 'canceled' && live.status !== 'incomplete_expired') {
        const recorded = await recordDeleteNowCancel(row.id, plan.stripeSubscriptionId);
        if (!recorded) {
          throw new Error('could not record Delete now cancellation');
        }
        await stripe.cancel(
          plan.stripeSubscriptionId,
          stripeIdempotencyKey(row.id, 'delete_now'),
        );
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'stripe failed';
    console.error('[account-deletion] Stripe change failed', { requestId: row.id, message });
    await markStripeFailed(row.id, message);
    if (!deleteNow) {
      await restoreRenewalAfterScheduleFailure({ row, plan, stripe });
    }
    if (deleteNow && plan.stripeAction === 'cancel_now' && plan.stripeSubscriptionId) {
      try {
        const again = await stripe.retrieve(plan.stripeSubscriptionId);
        if (subscriptionEnded(again)) {
          const confirmedAfterCancel = await confirmSchedule(row, plan);
          await finishDeleteNowAttempt(row.id);
          if (confirmedAfterCancel) {
            return {
              ok: true,
              scheduledFor: plan.scheduledFor,
              mode: plan.mode,
              locked: true,
            };
          }
          return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
        }
        if (row.confirmed_at) {
          await clearDeleteNowIntent(row.id);
        } else {
          await abandonUnconfirmedDeletion(row.id);
        }
      } catch (retrieveErr) {
        console.error('[account-deletion] Delete now retrieve after error failed', retrieveErr);
      }
    } else if (deleteNow) {
      await finishDeleteNowAttempt(row.id);
    }
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }

  const confirmed = await confirmSchedule(row, plan);
  if (deleteNow) await finishDeleteNowAttempt(row.id);
  if (!confirmed) {
    console.error('[account-deletion] confirmation write failed', { requestId: row.id });
    if (!deleteNow) {
      await restoreRenewalAfterScheduleFailure({ row, plan, stripe });
    }
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }

  return {
    ok: true,
    scheduledFor: plan.scheduledFor,
    mode: plan.mode,
    locked: plan.mode === 'delete_now',
  };
}

export async function undoScheduledDeletion(input: {
  userId: string;
  cancelOwn: () => PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
  stripe?: DeletionStripePort;
}): Promise<
  | {
      ok: true;
      renewalWasOffBefore: boolean;
      subscriptionEnded: boolean;
      renewalRestorePending: boolean;
    }
  | { ok: false; error: string }
> {
  const stripe = input.stripe ?? liveStripePort();
  const before = await readOpenDeletionForUser(input.userId);
  const { data, error } = await input.cancelOwn();
  if (error) return { ok: false, error: ACCOUNT_DELETION_UNDO_REFUSED };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== 'object') {
    return { ok: false, error: ACCOUNT_DELETION_UNDO_REFUSED };
  }
  const cancelled = row as {
    id?: unknown;
    renewal_was_off_before?: unknown;
    stripe_subscription_id?: unknown;
    wanderbite_set_cancel_at?: unknown;
    renewal_restore_owed?: unknown;
    renewal_restore_on_undo?: unknown;
  };
  if (typeof cancelled.id !== 'string') {
    return { ok: false, error: ACCOUNT_DELETION_UNDO_REFUSED };
  }

  const restoreOwed = cancelled.renewal_restore_owed === true;
  const restoreOnUndo = cancelled.renewal_restore_on_undo === true;
  const renewalWasOffBefore =
    cancelled.renewal_was_off_before === true && !restoreOnUndo && !restoreOwed;
  const subscriptionId =
    typeof cancelled.stripe_subscription_id === 'string'
      ? cancelled.stripe_subscription_id
      : before?.stripe_subscription_id ?? null;

  if (!restoreOwed) {
    let ended = false;
    if (subscriptionId) {
      try {
        const live = await stripe.retrieve(subscriptionId);
        ended = subscriptionEnded(live);
      } catch (err) {
        console.error('[account-deletion] undo retrieve failed', err);
      }
    }
    return {
      ok: true,
      renewalWasOffBefore,
      subscriptionEnded: ended,
      renewalRestorePending: false,
    };
  }

  const restoreRow: OpenDeletionRow = {
    id: cancelled.id,
    user_id: input.userId,
    status: 'cancelled',
    requested_at: before?.requested_at ?? '',
    scheduled_for: before?.scheduled_for ?? null,
    mode: before?.mode ?? null,
    stripe_subscription_id: subscriptionId,
    renewal_was_off_before:
      typeof cancelled.renewal_was_off_before === 'boolean'
        ? cancelled.renewal_was_off_before
        : null,
    stripe_sync: before?.stripe_sync ?? null,
    confirmed_at: before?.confirmed_at ?? null,
    wanderbite_set_cancel_at:
      cancelled.wanderbite_set_cancel_at === true
        ? true
        : before?.wanderbite_set_cancel_at ?? false,
    delete_now_requested_at: before?.delete_now_requested_at ?? null,
    renewal_restore_on_undo: restoreOnUndo,
    renewal_restore_owed: true,
    delete_now_attempt_started_at: before?.delete_now_attempt_started_at ?? null,
    delete_now_cancel_subscription_id: before?.delete_now_cancel_subscription_id ?? null,
    delete_now_cancel_attempted_at: before?.delete_now_cancel_attempted_at ?? null,
  };

  const restored = await restoreRenewalOnStripe({ row: restoreRow, stripe });
  return {
    ok: true,
    renewalWasOffBefore: false,
    subscriptionEnded: restored.subscriptionEnded,
    renewalRestorePending: restored.pending,
  };
}

async function completeDeleteNowFromEvidence(input: {
  row: OpenDeletionRow;
  stripe: DeletionStripePort;
  now: Date;
}): Promise<boolean> {
  if (!hasDeleteNowCancelEvidence(input.row) || !input.row.delete_now_cancel_subscription_id) {
    return false;
  }
  const live = await input.stripe.retrieve(input.row.delete_now_cancel_subscription_id);
  if (!subscriptionEnded(live)) return false;
  const confirmed = await confirmSchedule(input.row, {
    ok: true,
    mode: 'delete_now',
    scheduledFor: input.now.toISOString(),
    stripeSubscriptionId: input.row.delete_now_cancel_subscription_id,
    renewalWasOffBefore: input.row.renewal_was_off_before === true,
    stripeSync: 'synced',
    wanderbiteSetCancelAt: false,
    stripeAction: 'none',
  });
  return confirmed;
}

async function resolveLeftoverDeleteNowIntent(input: {
  row: OpenDeletionRow;
  stripe: DeletionStripePort;
  now: Date;
}): Promise<void> {
  if (await completeDeleteNowFromEvidence(input)) return;
  if (input.row.confirmed_at) {
    await clearDeleteNowIntent(input.row.id);
    return;
  }
  await abandonUnconfirmedDeletion(input.row.id);
}

async function retryOwedRenewalRestore(input: {
  row: OpenDeletionRow;
  stripe: DeletionStripePort;
}): Promise<void> {
  const open = await readOpenDeletionForUser(input.row.user_id);
  if (open) {
    await clearRenewalRestore(input.row.id);
    return;
  }
  const owed = await readOwedRestoreForUser(input.row.user_id);
  if (!owed || owed.id !== input.row.id || owed.renewal_restore_owed !== true) return;
  await restoreRenewalOnStripe({ row: owed, stripe: input.stripe });
}

export async function reconcileAccountDeletionStripe(input: {
  stripe?: DeletionStripePort;
  now?: Date;
  userId?: string;
}): Promise<void> {
  if (!deletionRequestsEnabled()) return;
  const stripe = input.stripe ?? liveStripePort();
  const now = input.now ?? new Date();
  const admin = await adminClient();

  const rows: OpenDeletionRow[] = [];
  if (input.userId) {
    const one = await readOpenDeletionForUser(input.userId);
    if (one) rows.push(one);
    const owed = await readOwedRestoreForUser(input.userId);
    if (owed) rows.push(owed);
  } else {
    const { data, error } = await admin.rpc('list_open_account_deletions_for_reconcile');
    if (error) {
      console.error('[account-deletion] reconcile list failed', error.message);
      return;
    }
    const list = Array.isArray(data) ? data : [];
    for (const item of list) {
      const parsed = parseOpenRow(item);
      if (parsed) rows.push(parsed);
    }
  }

  for (const listed of rows) {
    let row = listed;
    try {
      if (row.status === 'cancelled' && row.renewal_restore_owed === true) {
        await retryOwedRenewalRestore({ row, stripe });
        continue;
      }
      if (deleteNowAttemptInProgress(row, now)) {
        continue;
      }
      if (leftoverDeleteNowIntent(row)) {
        await resolveLeftoverDeleteNowIntent({ row, stripe, now });
        const after = await readOpenDeletionForUser(row.user_id);
        if (!after || after.mode === 'delete_now') continue;
        row = after;
      }
      if (!row.confirmed_at || row.stripe_sync === 'unconfirmed' || row.stripe_sync === 'failed') {
        // A failed or unfinished Delete account press must not be scheduled
        // later. The member has to press again.
        continue;
      }
      if (
        row.mode === 'delete_now' ||
        !row.stripe_subscription_id ||
        !row.scheduled_for ||
        new Date(row.scheduled_for).getTime() <= now.getTime()
      ) {
        continue;
      }
      const live = await stripe.retrieve(row.stripe_subscription_id);
      if (!live) continue;
      if (live.status === 'canceled' || live.status === 'incomplete_expired') {
        continue;
      }
      if (renewalAlreadyOff(live)) {
        continue;
      }

      const fresh = await readOpenDeletionForUser(row.user_id);
      if (
        !fresh ||
        fresh.id !== row.id ||
        fresh.status !== 'pending' ||
        !fresh.confirmed_at ||
        fresh.mode === 'delete_now' ||
        !fresh.scheduled_for ||
        new Date(fresh.scheduled_for).getTime() <= now.getTime()
      ) {
        continue;
      }

      const marked = await markRenewalRestoreOnUndo(row.id);
      if (!marked) continue;

      await stripe.update(
        row.stripe_subscription_id,
        { cancel_at_period_end: true },
        stripeIdempotencyKey(row.id, 'reconcile_off'),
      );
    } catch (err) {
      console.error('[account-deletion] reconcile row failed', {
        requestId: row.id,
        message: err instanceof Error ? err.message : 'reconcile failed',
      });
    }
  }
}
