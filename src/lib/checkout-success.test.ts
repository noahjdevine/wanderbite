import { describe, expect, it } from 'vitest';
import {
  checkoutSuccessCopy,
  checkoutSuccessPath,
  checkoutSuccessSignInPath,
  parseCheckoutSessionId,
  resolveCheckoutSuccessState,
  shouldPollCheckoutSuccess,
  type CheckoutProfileSnapshot,
  type CheckoutSessionSnapshot,
  type CheckoutSubscriptionSnapshot,
} from '@/lib/checkout-success';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = 'cs_test_abc123';
const SUB = 'sub_new';

const unpaidProfile: CheckoutProfileSnapshot = {
  subscriptionStatus: 'inactive',
  stripeSubscriptionId: null,
};

function paidSession(
  overrides: Partial<CheckoutSessionSnapshot> = {},
): CheckoutSessionSnapshot {
  return {
    mode: 'subscription',
    status: 'complete',
    paymentStatus: 'paid',
    clientReferenceId: USER,
    metadataUserId: USER,
    subscriptionId: SUB,
    ...overrides,
  };
}

function liveSub(
  overrides: Partial<CheckoutSubscriptionSnapshot> = {},
): CheckoutSubscriptionSnapshot {
  return { id: SUB, status: 'active', ...overrides };
}

function resolve(
  overrides: Partial<Parameters<typeof resolveCheckoutSuccessState>[0]> = {},
) {
  return resolveCheckoutSuccessState({
    signedIn: true,
    userId: USER,
    sessionId: SESSION,
    profileError: false,
    profile: unpaidProfile,
    sessionLookup: paidSession(),
    subscriptionLookup: liveSub(),
    ...overrides,
  });
}

describe('parseCheckoutSessionId', () => {
  it('accepts Stripe checkout session ids and rejects everything else', () => {
    expect(parseCheckoutSessionId('cs_test_abc123')).toBe('cs_test_abc123');
    expect(parseCheckoutSessionId('cs_live_XYZ')).toBe('cs_live_XYZ');
    expect(parseCheckoutSessionId('cs_abc123')).toBe('cs_abc123');
    expect(parseCheckoutSessionId('')).toBeNull();
    expect(parseCheckoutSessionId('not-a-session')).toBeNull();
    expect(parseCheckoutSessionId('cs_test_abc<script>')).toBeNull();
    expect(parseCheckoutSessionId('../cs_test_abc')).toBeNull();
    expect(parseCheckoutSessionId(12)).toBeNull();
  });
});

describe('resolveCheckoutSuccessState', () => {
  it('returns signed_out without a membership claim', () => {
    expect(resolve({ signedIn: false, userId: null })).toBe('signed_out');
  });

  it('returns not_found when there is no checkout reference', () => {
    expect(resolve({ sessionId: null, sessionLookup: 'skipped', subscriptionLookup: 'skipped' })).toBe(
      'not_found',
    );
  });

  it('returns not_found for an invalid reference without treating it as paid', () => {
    expect(
      resolve({
        sessionId: parseCheckoutSessionId('nope'),
        sessionLookup: 'skipped',
        subscriptionLookup: 'skipped',
      }),
    ).toBe('not_found');
  });

  it('returns the same not_found for someone else\'s checkout', () => {
    expect(
      resolve({
        sessionLookup: paidSession({
          clientReferenceId: OTHER,
          metadataUserId: OTHER,
        }),
      }),
    ).toBe('not_found');
  });

  it('returns unavailable on a profile or Stripe error, not a payment failure', () => {
    expect(resolve({ profileError: true, profile: null })).toBe('unavailable');
    expect(resolve({ sessionLookup: 'error' })).toBe('unavailable');
    expect(resolve({ subscriptionLookup: 'error' })).toBe('unavailable');
  });

  it('returns processing for an open or unpaid checkout', () => {
    expect(
      resolve({
        sessionLookup: paidSession({ status: 'open', paymentStatus: 'unpaid', subscriptionId: null }),
        subscriptionLookup: 'skipped',
      }),
    ).toBe('processing');
    expect(
      resolve({
        sessionLookup: paidSession({ status: 'complete', paymentStatus: 'unpaid' }),
      }),
    ).toBe('processing');
  });

  it('returns payment_received when Stripe confirms paid and the profile is not active yet', () => {
    expect(resolve()).toBe('payment_received');
  });

  it('returns active only when the profile is active for this checkout subscription', () => {
    expect(
      resolve({
        profile: { subscriptionStatus: 'active', stripeSubscriptionId: SUB },
      }),
    ).toBe('active');
  });

  it('does not let an old paid checkout confirm a later membership', () => {
    expect(
      resolve({
        profile: { subscriptionStatus: 'canceled', stripeSubscriptionId: 'sub_old' },
        subscriptionLookup: liveSub({ status: 'canceled' }),
      }),
    ).toBe('not_found');
  });

  it('does not treat an old session as the current active membership', () => {
    expect(
      resolve({
        profile: { subscriptionStatus: 'active', stripeSubscriptionId: 'sub_current' },
      }),
    ).toBe('not_found');
  });

  it('lets a returning member wait on a new paid checkout while the profile still has the old subscription id', () => {
    expect(
      resolve({
        profile: { subscriptionStatus: 'canceled', stripeSubscriptionId: 'sub_old' },
      }),
    ).toBe('payment_received');
  });

  it('handles no_payment_required and trialing without saying membership is active', () => {
    expect(
      resolve({
        sessionLookup: paidSession({ paymentStatus: 'no_payment_required' }),
        subscriptionLookup: liveSub({ status: 'trialing' }),
        profile: { subscriptionStatus: 'trialing', stripeSubscriptionId: SUB },
      }),
    ).toBe('checkout_complete');
  });

  it('does not say subscribed when the subscription is past_due', () => {
    expect(
      resolve({
        profile: { subscriptionStatus: 'past_due', stripeSubscriptionId: SUB },
        subscriptionLookup: liveSub({ status: 'past_due' }),
      }),
    ).toBe('not_active');
  });
});

describe('checkout success copy and polling', () => {
  it('never claims subscribed or paid except in the matching confirmed states', () => {
    expect(checkoutSuccessCopy('active').heading).toMatch(/Club/);
    expect(checkoutSuccessCopy('payment_received').heading).toBe('Payment received');
    expect(checkoutSuccessCopy('processing').body).not.toMatch(/went through/i);
    expect(checkoutSuccessCopy('not_found').body).not.toMatch(/subscribed|went through/i);
    expect(checkoutSuccessCopy('unavailable').body).toMatch(/does not mean the payment failed/);
    expect(checkoutSuccessCopy('checking').heading).not.toMatch(/subscribed|payment went through/i);
    expect(checkoutSuccessCopy('active').showBillingDetails).toBe(true);
    expect(checkoutSuccessCopy('payment_received').showBillingDetails).toBe(false);
  });

  it('offers support on every unfinished state', () => {
    for (const state of [
      'payment_received',
      'checkout_complete',
      'processing',
      'not_found',
      'not_active',
      'unavailable',
    ] as const) {
      expect(checkoutSuccessCopy(state).showSupport).toBe(true);
      expect(checkoutSuccessCopy(state).showTryAgain).toBe(true);
    }
    expect(checkoutSuccessCopy('active').showSupport).toBe(false);
  });

  it('polls only while payment or setup may still change', () => {
    expect(shouldPollCheckoutSuccess('checking')).toBe(true);
    expect(shouldPollCheckoutSuccess('payment_received')).toBe(true);
    expect(shouldPollCheckoutSuccess('processing')).toBe(true);
    expect(shouldPollCheckoutSuccess('active')).toBe(false);
    expect(shouldPollCheckoutSuccess('not_found')).toBe(false);
    expect(shouldPollCheckoutSuccess('unavailable')).toBe(false);
  });

  it('keeps a valid session id on the sign-in return path', () => {
    expect(checkoutSuccessPath(SESSION)).toBe('/checkout/success?session_id=cs_test_abc123');
    expect(checkoutSuccessSignInPath(SESSION)).toBe(
      '/signin?redirectTo=%2Fcheckout%2Fsuccess%3Fsession_id%3Dcs_test_abc123',
    );
  });
});
