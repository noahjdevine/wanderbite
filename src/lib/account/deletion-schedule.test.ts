import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_SCHEDULE_FAILED } from '@/lib/account/deletion-copy';
import {
  finishDeletionRequest,
  planScheduledDeletion,
  reconcileAccountDeletionStripe,
  undoScheduledDeletion,
  type DeletionStripePort,
  type OpenDeletionRow,
  type StripeSubscriptionSnapshot,
} from '@/lib/account/deletion-schedule';

const USER = '616b0000-0000-4000-8000-000000000001';
const REQUEST = '616b0000-0000-4000-8000-000000000099';
const NOW = new Date('2026-12-23T18:00:00.000Z');
const PERIOD_END = Math.floor(new Date('2027-01-15T03:00:00.000Z').getTime() / 1000);

const rpc = vi.hoisted(() => vi.fn());
const maybeSingle = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    rpc,
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle }),
      }),
    }),
  }),
}));

vi.mock('@/lib/stripe', () => ({
  getStripe: () => {
    throw new Error('live Stripe must not be called');
  },
}));

function sub(overrides: Partial<StripeSubscriptionSnapshot> = {}): StripeSubscriptionSnapshot {
  return {
    id: 'sub_1',
    status: 'active',
    cancel_at_period_end: false,
    cancel_at: null,
    trial_end: null,
    items: { data: [{ current_period_end: PERIOD_END }] },
    ...overrides,
  };
}

function row(overrides: Partial<OpenDeletionRow> = {}): OpenDeletionRow {
  return {
    id: REQUEST,
    user_id: USER,
    status: 'pending',
    requested_at: NOW.toISOString(),
    scheduled_for: null,
    mode: null,
    stripe_subscription_id: null,
    renewal_was_off_before: null,
    stripe_sync: 'unconfirmed',
    confirmed_at: null,
    wanderbite_set_cancel_at: false,
    delete_now_requested_at: null,
    renewal_restore_on_undo: false,
    renewal_restore_owed: false,
    delete_now_attempt_started_at: null,
    delete_now_cancel_subscription_id: null,
    delete_now_cancel_attempted_at: null,
    ...overrides,
  };
}

function rpcWithSnapshot(handler: (fn: string, args?: Record<string, unknown>) => unknown) {
  rpc.mockImplementation(async (fn: string, args?: Record<string, unknown>) => {
    const result = handler(fn, args);
    if (result && typeof result === 'object' && 'data' in (result as object)) {
      const data = (result as { data: unknown }).data;
      if (
        data == null &&
        (fn === 'record_account_deletion_renewal_before' ||
          fn === 'clear_account_deletion_renewal_restore' ||
          fn === 'mark_account_deletion_renewal_restore_on_undo')
      ) {
        return { data: true, error: null };
      }
      return result;
    }
    return { data: result ?? true, error: null };
  });
}

function fakeStripe(current: StripeSubscriptionSnapshot | null): DeletionStripePort & {
  updates: Array<{ id: string; params: unknown; key: string }>;
  cancels: Array<{ id: string; key: string }>;
} {
  const updates: Array<{ id: string; params: unknown; key: string }> = [];
  const cancels: Array<{ id: string; key: string }> = [];
  let live = current;
  return {
    updates,
    cancels,
    async retrieve() {
      return live;
    },
    async update(id, params, key) {
      updates.push({ id, params, key });
      live = live
        ? {
            ...live,
            cancel_at_period_end:
              params.cancel_at_period_end ?? live.cancel_at_period_end,
            cancel_at:
              params.cancel_at === '' ? null : (params.cancel_at as number | null) ?? live.cancel_at,
          }
        : live;
      if (!live) throw new Error('missing');
      return live;
    },
    async cancel(id, key) {
      cancels.push({ id, key });
      if (live) live = { ...live, status: 'canceled' };
    },
  };
}

afterEach(() => {
  rpc.mockReset();
  maybeSingle.mockReset();
  delete process.env.G16_DELETION_REQUESTS_ENABLED;
});

describe('planScheduledDeletion', () => {
  it('uses the live period end and turns renewal off for active', () => {
    expect(
      planScheduledDeletion({
        subscription: sub(),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toMatchObject({
      ok: true,
      mode: 'period_end',
      scheduledFor: '2027-01-15T03:00:00.000Z',
      stripeAction: 'cancel_at_period_end',
      renewalWasOffBefore: false,
    });
  });

  it('uses trial_end for trialing', () => {
    const trialEnd = Math.floor(new Date('2027-01-10T12:00:00.000Z').getTime() / 1000);
    expect(
      planScheduledDeletion({
        subscription: sub({ status: 'trialing', trial_end: trialEnd }),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toMatchObject({
      ok: true,
      scheduledFor: '2027-01-10T12:00:00.000Z',
      stripeAction: 'cancel_at_period_end',
    });
  });

  it('turns renewal off for past_due and unpaid', () => {
    for (const status of ['past_due', 'unpaid']) {
      expect(
        planScheduledDeletion({
          subscription: sub({ status }),
          requestedAt: NOW,
          now: NOW,
          deleteNow: false,
        }),
      ).toMatchObject({ ok: true, mode: 'period_end', stripeAction: 'cancel_at_period_end' });
    }
  });

  it('does not change Stripe when renewal is already off', () => {
    expect(
      planScheduledDeletion({
        subscription: sub({ cancel_at_period_end: true }),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toMatchObject({
      ok: true,
      renewalWasOffBefore: true,
      stripeAction: 'none',
      stripeSync: 'not_needed',
    });
  });

  it('uses cancel_at when that scheduled end is set', () => {
    const cancelAt = Math.floor(new Date('2027-01-20T00:00:00.000Z').getTime() / 1000);
    expect(
      planScheduledDeletion({
        subscription: sub({ cancel_at: cancelAt, cancel_at_period_end: false }),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toMatchObject({
      scheduledFor: '2027-01-20T00:00:00.000Z',
      renewalWasOffBefore: true,
      stripeAction: 'none',
    });
  });

  it('uses 7 days and no Stripe change with no live subscription, canceled, incomplete, or paused', () => {
    for (const subscription of [
      null,
      sub({ status: 'canceled' }),
      sub({ status: 'incomplete' }),
      sub({ status: 'incomplete_expired' }),
      sub({ status: 'paused' }),
    ]) {
      expect(
        planScheduledDeletion({
          subscription,
          requestedAt: NOW,
          now: NOW,
          deleteNow: false,
        }),
      ).toMatchObject({
        ok: true,
        mode: 'seven_day',
        scheduledFor: '2026-12-30T18:00:00.000Z',
        stripeAction: 'none',
      });
    }
  });

  it('refuses a live subscription with a missing or past period end', () => {
    expect(
      planScheduledDeletion({
        subscription: sub({ items: { data: [{}] } }),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED, retryable: true });
    expect(
      planScheduledDeletion({
        subscription: sub({
          items: { data: [{ current_period_end: Math.floor(NOW.getTime() / 1000) - 10 }] },
        }),
        requestedAt: NOW,
        now: NOW,
        deleteNow: false,
      }),
    ).toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED, retryable: true });
  });

  it('cancels immediately for Delete now when a subscription is live', () => {
    expect(
      planScheduledDeletion({
        subscription: sub(),
        requestedAt: NOW,
        now: NOW,
        deleteNow: true,
      }),
    ).toMatchObject({ mode: 'delete_now', stripeAction: 'cancel_now' });
  });
});

describe('finishDeletionRequest', () => {
  it('writes the row path, calls Stripe once, and confirms', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [row()], error: null };
      if (fn === 'confirm_account_deletion_schedule') return { data: true, error: null };
      return { data: null, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toMatchObject({ ok: true, mode: 'period_end', locked: false });
    expect(stripe.updates).toHaveLength(1);
    expect(stripe.updates[0]?.key.startsWith(`g16b:${REQUEST}:schedule:`)).toBe(true);
  });

  it('retries the same request after a Stripe failure without a second row', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: [row({ stripe_sync: 'failed' })], error: null };
      }
      if (fn === 'confirm_account_deletion_schedule') return { data: true, error: null };
      if (fn === 'mark_account_deletion_stripe_failed') return { data: true, error: null };
      return { data: null, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    stripe.update = async () => {
      throw new Error('stripe down');
    };
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED });

    const retry = fakeStripe(sub());
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe: retry, now: NOW }),
    ).resolves.toMatchObject({ ok: true });
    expect(retry.updates).toHaveLength(1);
  });

  it('confirms without a second Stripe change when renewal is already off', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [row()], error: null };
      if (fn === 'confirm_account_deletion_schedule') return { data: true, error: null };
      return { data: null, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toMatchObject({ ok: true });
    expect(stripe.updates).toHaveLength(0);
  });

  it('returns the same confirmed date on a second ask', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return {
          data: [
            row({
              confirmed_at: NOW.toISOString(),
              scheduled_for: '2027-01-15T03:00:00.000Z',
              mode: 'period_end',
              stripe_sync: 'synced',
            }),
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const stripe = fakeStripe(sub());
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toEqual({
      ok: true,
      scheduledFor: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      locked: false,
    });
    expect(stripe.updates).toHaveLength(0);
  });
});

describe('undoScheduledDeletion', () => {
  it('turns renewal back on when Wanderbite turned it off', async () => {
    rpc.mockResolvedValue({
      data: [row({ stripe_subscription_id: 'sub_1', confirmed_at: NOW.toISOString() })],
      error: null,
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: false,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toEqual({
      ok: true,
      renewalWasOffBefore: false,
      subscriptionEnded: false,
      renewalRestorePending: false,
    });
    expect(stripe.updates[0]?.params).toEqual({ cancel_at_period_end: false });
  });

  it('leaves Stripe cancelled when renewal was already off', async () => {
    rpc.mockResolvedValue({
      data: [row({ stripe_subscription_id: 'sub_1' })],
      error: null,
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: true,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: false,
              renewal_restore_on_undo: false,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true, renewalWasOffBefore: true });
    expect(stripe.updates).toHaveLength(0);
  });
});

describe('reconcileAccountDeletionStripe', () => {
  it('does nothing while the flag is off', async () => {
    await reconcileAccountDeletionStripe({});
    expect(rpc).not.toHaveBeenCalled();
  });

  it('turns renewal off again if the portal resumed it', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return {
          data: [
            row({
              confirmed_at: NOW.toISOString(),
              scheduled_for: '2027-01-15T03:00:00.000Z',
              mode: 'period_end',
              stripe_subscription_id: 'sub_1',
              stripe_sync: 'synced',
              renewal_was_off_before: false,
            }),
          ],
          error: null,
        };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: false }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates[0]?.params).toEqual({ cancel_at_period_end: true });
    expect(stripe.updates[0]?.key.startsWith(`g16b:${REQUEST}:reconcile_off:`)).toBe(true);
  });
});

describe('G16-B repair regressions', () => {
  const scheduled = () =>
    row({
      confirmed_at: NOW.toISOString(),
      scheduled_for: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      stripe_subscription_id: 'sub_1',
      stripe_sync: 'synced',
      renewal_was_off_before: false,
      renewal_restore_on_undo: true,
    });

  it('scheduled then Delete now cancels Stripe, sets scheduled_for to now, and locks only after confirmation', async () => {
    let current = scheduled();
    let locked = false;
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'confirm_account_deletion_schedule') {
        expect(locked).toBe(false);
        current = {
          ...current,
          mode: 'delete_now',
          scheduled_for: String(args?.p_scheduled_for ?? NOW.toISOString()),
          confirmed_at: NOW.toISOString(),
        };
        locked = true;
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: true, stripe, now: NOW }),
    ).resolves.toMatchObject({
      ok: true,
      mode: 'delete_now',
      scheduledFor: NOW.toISOString(),
      locked: true,
    });
    expect(stripe.cancels).toHaveLength(1);
    expect(current.mode).toBe('delete_now');
    expect(current.scheduled_for).toBe(NOW.toISOString());
    expect(locked).toBe(true);
  });

  it('scheduled then Delete now with a Stripe error keeps the original date and still allows undo', async () => {
    let current: OpenDeletionRow = scheduled();
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'clear_account_deletion_delete_now_intent') {
        current = { ...current, delete_now_requested_at: null };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    stripe.cancel = async () => {
      throw new Error('stripe down');
    };
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: true, stripe, now: NOW }),
    ).resolves.toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED });
    expect(current.mode).toBe('period_end');
    expect(current.scheduled_for).toBe('2027-01-15T03:00:00.000Z');
    expect(current.confirmed_at).toBe(NOW.toISOString());

    const undoStripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe: undoStripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: false,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true, renewalRestorePending: false });
    expect(undoStripe.updates[0]?.params).toEqual({ cancel_at_period_end: false });
  });

  it('completes Delete now on reconcile after Stripe cancelled and confirmation failed', async () => {
    let current = {
      ...scheduled(),
      delete_now_requested_at: NOW.toISOString(),
      delete_now_cancel_subscription_id: 'sub_1',
      delete_now_cancel_attempted_at: NOW.toISOString(),
    };
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'confirm_account_deletion_schedule') {
        current = {
          ...current,
          mode: 'delete_now',
          scheduled_for: String(args?.p_scheduled_for ?? NOW.toISOString()),
        };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ status: 'canceled', cancel_at_period_end: true }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current.mode).toBe('delete_now');
    expect(current.scheduled_for).toBe(NOW.toISOString());
  });

  it('does not let reconcile cancel a live subscription after a scheduled Delete now error', async () => {
    let current: OpenDeletionRow = {
      ...scheduled(),
      delete_now_requested_at: NOW.toISOString(),
    };
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'clear_account_deletion_delete_now_intent') {
        current = { ...current, delete_now_requested_at: null };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current.mode).toBe('period_end');
    expect(current.delete_now_requested_at).toBeNull();
  });

  it('turns renewal back on after schedule, webhook reconcile, and undo', async () => {
    let current = row();
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'record_account_deletion_renewal_before') {
        current = {
          ...current,
          renewal_was_off_before: Boolean(args?.p_renewal_was_off_before),
        };
        return { data: true, error: null };
      }
      if (fn === 'confirm_account_deletion_schedule') {
        current = {
          ...current,
          confirmed_at: NOW.toISOString(),
          scheduled_for: '2027-01-15T03:00:00.000Z',
          mode: 'period_end',
          stripe_subscription_id: 'sub_1',
          stripe_sync: 'synced',
          renewal_restore_on_undo: true,
        };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    await finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(current.renewal_was_off_before).toBe(false);
    expect(rpc.mock.calls.some((call) => call[0] === 'mark_account_deletion_renewal_off')).toBe(
      false,
    );

    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: current.renewal_was_off_before,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true, renewalWasOffBefore: false });
    expect(stripe.updates.at(-1)?.params).toEqual({ cancel_at_period_end: false });
  });

  it('keeps renewal_was_off_before false when the webhook or a retry sees renewal already off', async () => {
    let current = row({ stripe_subscription_id: 'sub_1' });
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'record_account_deletion_renewal_before') {
        if (current.renewal_was_off_before == null) {
          current = {
            ...current,
            renewal_was_off_before: Boolean(args?.p_renewal_was_off_before),
          };
        }
        return { data: true, error: null };
      }
      if (fn === 'confirm_account_deletion_schedule') return { data: false, error: null };
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED });
    expect(current.renewal_was_off_before).toBe(false);

    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'record_account_deletion_renewal_before') {
        if (current.renewal_was_off_before == null) {
          current = {
            ...current,
            renewal_was_off_before: Boolean(args?.p_renewal_was_off_before),
          };
        }
        return { data: true, error: null };
      }
      if (fn === 'confirm_account_deletion_schedule') {
        current = {
          ...current,
          confirmed_at: NOW.toISOString(),
          mode: 'period_end',
          scheduled_for: '2027-01-15T03:00:00.000Z',
          stripe_sync: 'synced',
        };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toMatchObject({ ok: true });
    expect(current.renewal_was_off_before).toBe(false);

    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: false,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(stripe.updates.at(-1)?.params).toEqual({ cancel_at_period_end: false });
  });

  it('leaves renewal off on undo when it was already off before the request', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return {
          data: [row({ stripe_subscription_id: 'sub_1', renewal_was_off_before: true })],
          error: null,
        };
      }
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: true,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: false,
              renewal_restore_on_undo: false,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true, renewalWasOffBefore: true });
    expect(stripe.updates).toHaveLength(0);
  });

  it('turns renewal back on after a portal resume, and uses different keys for two resumes', async () => {
    const current = scheduled();
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ cancel_at_period_end: false }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    await stripe.update('sub_1', { cancel_at_period_end: false }, 'portal-resume');
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    const reconcileKeys = stripe.updates
      .filter((item) => item.params && (item.params as { cancel_at_period_end?: boolean }).cancel_at_period_end === true)
      .map((item) => item.key);
    expect(reconcileKeys).toHaveLength(2);
    expect(reconcileKeys[0]).not.toBe(reconcileKeys[1]);
    expect(rpc.mock.calls.some((call) => call[0] === 'mark_account_deletion_renewal_restore_on_undo')).toBe(
      true,
    );

    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: true,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true, renewalWasOffBefore: false });
    expect(stripe.updates.at(-1)?.params).toEqual({ cancel_at_period_end: false });
  });

  it('keeps the account and leaves restore owed when undo Stripe fails, then reconcile restores it', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: [scheduled()], error: null };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') {
        return {
          data: [
            {
              ...scheduled(),
              status: 'cancelled',
              renewal_restore_owed: true,
            },
          ],
          error: null,
        };
      }
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    stripe.update = async () => {
      throw new Error('stripe down');
    };
    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: false,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toEqual({
      ok: true,
      renewalWasOffBefore: false,
      subscriptionEnded: false,
      renewalRestorePending: true,
    });

    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') {
        return {
          data: [
            {
              ...scheduled(),
              status: 'cancelled',
              renewal_restore_owed: true,
            },
          ],
          error: null,
        };
      }
      return { data: true, error: null };
    });
    const retry = fakeStripe(sub({ cancel_at_period_end: true }));
    await reconcileAccountDeletionStripe({ stripe: retry, now: NOW, userId: USER });
    expect(retry.updates[0]?.params).toEqual({ cancel_at_period_end: false });
    expect(rpc.mock.calls.some((call) => call[0] === 'clear_account_deletion_renewal_restore')).toBe(
      true,
    );
  });

  it('does not run an old restore after the member schedules deletion again', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return {
          data: [
            row({
              renewal_was_off_before: false,
              stripe_sync: 'unconfirmed',
            }),
          ],
          error: null,
        };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') {
        return {
          data: [
            {
              ...scheduled(),
              id: '616b0000-0000-4000-8000-000000000088',
              status: 'cancelled',
              renewal_restore_owed: true,
            },
          ],
          error: null,
        };
      }
      if (fn === 'confirm_account_deletion_schedule') return { data: true, error: null };
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates.some((item) => (item.params as { cancel_at_period_end?: boolean }).cancel_at_period_end === false)).toBe(
      false,
    );
    expect(rpc.mock.calls.some((call) => call[0] === 'clear_account_deletion_renewal_restore')).toBe(
      true,
    );
  });
});

describe('G16-B second repair regressions', () => {
  it('Delete now with no schedule and a Stripe error leaves no intent, then Delete account schedules without cancel', async () => {
    let current: OpenDeletionRow | null = row();
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: current ? [current] : [], error: null };
      }
      if (fn === 'abandon_unconfirmed_account_deletion') {
        current = null;
        return { data: true, error: null };
      }
      if (fn === 'record_account_deletion_renewal_before') {
        if (current) {
          current = {
            ...current,
            renewal_was_off_before: Boolean(args?.p_renewal_was_off_before),
          };
        }
        return { data: true, error: null };
      }
      if (fn === 'confirm_account_deletion_schedule' && current) {
        current = {
          ...current,
          confirmed_at: NOW.toISOString(),
          scheduled_for: String(args?.p_scheduled_for ?? ''),
          mode: args?.p_mode === 'delete_now' ? 'delete_now' : 'period_end',
          stripe_sync: 'synced',
          stripe_subscription_id: 'sub_1',
        };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    stripe.cancel = async () => {
      throw new Error('stripe down');
    };
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: true, stripe, now: NOW }),
    ).resolves.toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED });
    expect(current).toBeNull();

    current = row();
    const retry = fakeStripe(sub());
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe: retry, now: NOW }),
    ).resolves.toMatchObject({ ok: true, mode: 'period_end', locked: false });
    expect(retry.cancels).toHaveLength(0);
    expect(retry.updates).toHaveLength(1);
  });

  it('failed Delete now then reconcile with a live subscription cancels nothing and leaves no open request', async () => {
    let current: OpenDeletionRow | null = row({
      stripe_sync: 'failed',
      delete_now_requested_at: NOW.toISOString(),
      stripe_subscription_id: 'sub_1',
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: current ? [current] : [], error: null };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'abandon_unconfirmed_account_deletion') {
        current = null;
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub());
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current).toBeNull();
  });

  it('failed Delete now then a natural subscription end deletes and locks nothing', async () => {
    const current: OpenDeletionRow | null = null;
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: current ? [current] : [], error: null };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ status: 'canceled' }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current).toBeNull();
  });

  it('reconcile completes Delete now after Stripe cancelled and confirmation failed', async () => {
    let current = row({
      stripe_sync: 'failed',
      stripe_subscription_id: 'sub_1',
      delete_now_requested_at: NOW.toISOString(),
      delete_now_cancel_subscription_id: 'sub_1',
      delete_now_cancel_attempted_at: NOW.toISOString(),
    });
    rpcWithSnapshot((fn, args) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'confirm_account_deletion_schedule') {
        current = {
          ...current,
          mode: 'delete_now',
          confirmed_at: NOW.toISOString(),
          scheduled_for: String(args?.p_scheduled_for ?? NOW.toISOString()),
        };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ status: 'canceled' }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current.mode).toBe('delete_now');
  });

  it('does not complete Delete now when the subscription had already ended before the failed press', async () => {
    let current: OpenDeletionRow | null = row({
      stripe_sync: 'failed',
      stripe_subscription_id: 'sub_1',
      delete_now_requested_at: NOW.toISOString(),
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: current ? [current] : [], error: null };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'abandon_unconfirmed_account_deletion') {
        current = null;
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ status: 'canceled' }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(current).toBeNull();
    expect(stripe.cancels).toHaveLength(0);
  });

  it('scheduled failed Delete now still turns renewal off after a portal resume, and undo turns it back on', async () => {
    let current: OpenDeletionRow = row({
      confirmed_at: NOW.toISOString(),
      scheduled_for: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      stripe_subscription_id: 'sub_1',
      stripe_sync: 'synced',
      renewal_was_off_before: false,
      delete_now_requested_at: NOW.toISOString(),
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'clear_account_deletion_delete_now_intent') {
        current = { ...current, delete_now_requested_at: null };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ cancel_at_period_end: false }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates[0]?.params).toEqual({ cancel_at_period_end: true });
    expect(current.mode).toBe('period_end');

    await expect(
      undoScheduledDeletion({
        userId: USER,
        stripe,
        cancelOwn: async () => ({
          data: [
            {
              id: REQUEST,
              renewal_was_off_before: false,
              stripe_subscription_id: 'sub_1',
              wanderbite_set_cancel_at: false,
              renewal_restore_owed: true,
              renewal_restore_on_undo: true,
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(stripe.updates.at(-1)?.params).toEqual({ cancel_at_period_end: false });
  });

  it('scheduled row with no subscription id and leftover intent cancels nothing and keeps the schedule', async () => {
    let current: OpenDeletionRow = row({
      confirmed_at: NOW.toISOString(),
      scheduled_for: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      stripe_subscription_id: null,
      stripe_sync: 'not_needed',
      delete_now_requested_at: NOW.toISOString(),
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'clear_account_deletion_delete_now_intent') {
        current = { ...current, delete_now_requested_at: null };
        return { data: true, error: null };
      }
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub());
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(current.mode).toBe('period_end');
    expect(current.scheduled_for).toBe('2027-01-15T03:00:00.000Z');
  });

  it('does not change Stripe when the restore mark fails', async () => {
    const current = row({
      confirmed_at: NOW.toISOString(),
      scheduled_for: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      stripe_subscription_id: 'sub_1',
      stripe_sync: 'synced',
      renewal_was_off_before: false,
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      if (fn === 'mark_account_deletion_renewal_restore_on_undo') {
        return { data: false, error: null };
      }
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub({ cancel_at_period_end: false }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates).toHaveLength(0);
  });

  it('does not break an in-progress Delete now', async () => {
    const current = row({
      delete_now_requested_at: NOW.toISOString(),
      delete_now_attempt_started_at: NOW.toISOString(),
      stripe_subscription_id: 'sub_1',
    });
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [current], error: null };
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      return { data: true, error: null };
    });
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const stripe = fakeStripe(sub());
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.cancels).toHaveLength(0);
    expect(rpc.mock.calls.some((call) => call[0] === 'abandon_unconfirmed_account_deletion')).toBe(
      false,
    );
    expect(current.delete_now_requested_at).toBe(NOW.toISOString());
  });

  it('does not schedule a failed Delete account press on reconcile', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return { data: [row({ stripe_sync: 'failed' })], error: null };
      }
      if (fn === 'read_owed_account_deletion_renewal_restore') return { data: [], error: null };
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates).toHaveLength(0);
    expect(rpc.mock.calls.some((call) => call[0] === 'confirm_account_deletion_schedule')).toBe(
      false,
    );
  });
});

describe('G16-C leftover repairs', () => {
  it('restores renewal after a regular Delete account Stripe failure', async () => {
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') return { data: [row()], error: null };
      if (fn === 'mark_account_deletion_stripe_failed') return { data: true, error: null };
      return { data: true, error: null };
    });
    maybeSingle.mockResolvedValue({ data: { stripe_subscription_id: 'sub_1' }, error: null });
    const stripe = fakeStripe(sub());
    let renewalOff = false;
    stripe.update = async (id, params, key) => {
      stripe.updates.push({ id, params, key });
      if ((params as { cancel_at_period_end?: boolean }).cancel_at_period_end === true) {
        renewalOff = true;
        throw new Error('stripe down');
      }
      renewalOff = false;
      return sub({ cancel_at_period_end: false });
    };
    stripe.retrieve = async () => sub({ cancel_at_period_end: renewalOff });
    await expect(
      finishDeletionRequest({ userId: USER, deleteNow: false, stripe, now: NOW }),
    ).resolves.toEqual({ ok: false, error: ACCOUNT_DELETION_SCHEDULE_FAILED });
    expect(
      stripe.updates.some(
        (item) => (item.params as { cancel_at_period_end?: boolean }).cancel_at_period_end === false,
      ),
    ).toBe(true);
  });

  it('uses a new Delete now idempotency key on each cancel attempt', async () => {
    const keys: string[] = [];
    rpcWithSnapshot((fn) => {
      if (fn === 'read_account_deletion_for_user') {
        return {
          data: [
            row({
              confirmed_at: NOW.toISOString(),
              scheduled_for: '2027-01-15T03:00:00.000Z',
              mode: 'period_end',
              stripe_subscription_id: 'sub_1',
              stripe_sync: 'synced',
            }),
          ],
          error: null,
        };
      }
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: true }));
    stripe.cancel = async (_id, key) => {
      keys.push(key);
      throw new Error('stripe down');
    };
    await finishDeletionRequest({ userId: USER, deleteNow: true, stripe, now: NOW });
    await finishDeletionRequest({ userId: USER, deleteNow: true, stripe, now: NOW });
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]?.startsWith(`g16b:${REQUEST}:delete_now:`)).toBe(true);
  });
});
