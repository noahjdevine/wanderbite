import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_SCHEDULE_FAILED } from '@/lib/account/deletion-copy';
import {
  finishDeletionRequest,
  planScheduledDeletion,
  reconcileAccountDeletionStripe,
  stripeIdempotencyKey,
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
    ...overrides,
  };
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
    rpc.mockImplementation(async (fn: string) => {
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
    expect(stripe.updates[0]?.key).toBe(stripeIdempotencyKey(REQUEST, 'schedule'));
  });

  it('retries the same request after a Stripe failure without a second row', async () => {
    rpc.mockImplementation(async (fn: string) => {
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
    rpc.mockImplementation(async (fn: string) => {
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
    rpc.mockImplementation(async (fn: string) => {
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
            },
          ],
          error: null,
        }),
      }),
    ).resolves.toEqual({
      ok: true,
      renewalWasOffBefore: false,
      subscriptionEnded: false,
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
    rpc.mockImplementation(async (fn: string) => {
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
      return { data: true, error: null };
    });
    const stripe = fakeStripe(sub({ cancel_at_period_end: false }));
    await reconcileAccountDeletionStripe({ stripe, now: NOW, userId: USER });
    expect(stripe.updates[0]?.params).toEqual({ cancel_at_period_end: true });
    expect(stripe.updates[0]?.key).toBe(stripeIdempotencyKey(REQUEST, 'reconcile_off'));
  });
});
