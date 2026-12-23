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

const LIVE_PERIOD_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid']);
const NO_STRIPE_CHANGE_STATUSES = new Set([
  'canceled',
  'incomplete',
  'incomplete_expired',
  'paused',
]);

export function stripeIdempotencyKey(
  requestId: string,
  action: 'schedule' | 'undo' | 'delete_now' | 'reconcile_off',
): string {
  return `g16b:${requestId}:${action}`;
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

function isFutureIso(iso: string | null, now: Date): iso is string {
  if (!iso) return false;
  const ms = new Date(iso).getTime();
  return !Number.isNaN(ms) && ms > now.getTime();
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
}): SchedulePlan {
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
      renewalWasOffBefore: input.subscription ? renewalAlreadyOff(input.subscription) : false,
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
      renewalWasOffBefore: subscription ? renewalAlreadyOff(subscription) : false,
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
      renewalWasOffBefore: renewalAlreadyOff(subscription),
      stripeSync: 'not_needed',
      wanderbiteSetCancelAt: false,
      stripeAction: 'none',
    };
  }

  const alreadyOff = renewalAlreadyOff(subscription);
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
    stripeAction: alreadyOff ? 'none' : 'cancel_at_period_end',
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

  const deleteNow = input.deleteNow || row.mode === 'delete_now';
  if (row.confirmed_at && row.scheduled_for && row.mode && !(deleteNow && row.mode !== 'delete_now')) {
    return {
      ok: true,
      scheduledFor: row.scheduled_for,
      mode: row.mode,
      locked: row.mode === 'delete_now' || new Date(row.scheduled_for).getTime() <= now.getTime(),
    };
  }

  let subscription: StripeSubscriptionSnapshot | null = null;
  try {
    const subscriptionId = row.stripe_subscription_id ?? (await loadSubscriptionId(input.userId));
    if (subscriptionId) subscription = await stripe.retrieve(subscriptionId);
  } catch (err) {
    console.error('[account-deletion] Stripe retrieve failed', err);
    await markStripeFailed(row.id, 'retrieve failed');
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }

  const requestedAt = new Date(row.requested_at);
  const plan = planScheduledDeletion({
    subscription,
    requestedAt: Number.isNaN(requestedAt.getTime()) ? now : requestedAt,
    now,
    deleteNow,
  });
  if (!plan.ok) return plan;

  try {
    if (plan.stripeAction === 'cancel_at_period_end' && plan.stripeSubscriptionId) {
      const already =
        subscription?.cancel_at_period_end === true || subscription?.cancel_at != null;
      if (!already) {
        await stripe.update(
          plan.stripeSubscriptionId,
          { cancel_at_period_end: true },
          stripeIdempotencyKey(row.id, input.deleteNow ? 'delete_now' : 'schedule'),
        );
      }
    }
    if (plan.stripeAction === 'cancel_now' && plan.stripeSubscriptionId) {
      if (subscription && subscription.status !== 'canceled') {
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
    return { ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED };
  }

  const confirmed = await confirmSchedule(row, plan);
  if (!confirmed) {
    console.error('[account-deletion] confirmation write failed', { requestId: row.id });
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
  };
  if (typeof cancelled.id !== 'string') {
    return { ok: false, error: ACCOUNT_DELETION_UNDO_REFUSED };
  }

  const renewalWasOffBefore = cancelled.renewal_was_off_before === true;
  const subscriptionId =
    typeof cancelled.stripe_subscription_id === 'string'
      ? cancelled.stripe_subscription_id
      : before?.stripe_subscription_id ?? null;

  let subscriptionEnded = false;
  if (subscriptionId) {
    const live = await stripe.retrieve(subscriptionId);
    if (!live || live.status === 'canceled' || live.status === 'incomplete_expired') {
      subscriptionEnded = true;
    } else if (!renewalWasOffBefore) {
      const params: { cancel_at_period_end?: boolean; cancel_at?: '' } = {
        cancel_at_period_end: false,
      };
      if (cancelled.wanderbite_set_cancel_at === true) params.cancel_at = '';
      await stripe.update(subscriptionId, params, stripeIdempotencyKey(cancelled.id, 'undo'));
    }
  }

  return { ok: true, renewalWasOffBefore, subscriptionEnded };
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

  for (const row of rows) {
    try {
      if (!row.confirmed_at || row.stripe_sync === 'unconfirmed' || row.stripe_sync === 'failed') {
        await finishDeletionRequest({
          userId: row.user_id,
          deleteNow: row.mode === 'delete_now',
          stripe,
          now,
        });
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
        if (row.renewal_was_off_before !== true) {
          await admin.rpc('mark_account_deletion_renewal_off', { p_id: row.id });
        }
        continue;
      }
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
