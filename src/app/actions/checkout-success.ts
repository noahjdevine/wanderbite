'use server';

import { cookies } from 'next/headers';
import { requireUser } from '@/lib/auth/require-user';
import {
  CHECKOUT_WELCOME_COOKIE,
  checkoutSessionOwnerId,
  checkoutWelcomeCookieOptions,
  parseCheckoutSessionId,
  resolveCheckoutSuccessState,
  type CheckoutProfileSnapshot,
  type CheckoutSessionSnapshot,
  type CheckoutSubscriptionSnapshot,
  type CheckoutSuccessPublicState,
} from '@/lib/checkout-success';
import { getStripe } from '@/lib/stripe';
import { createClient } from '@/lib/supabase/server';

export type CheckoutSuccessStatusResult = {
  state: CheckoutSuccessPublicState;
};

function isStripeMissing(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { statusCode?: unknown; code?: unknown };
  return record.statusCode === 404 || record.code === 'resource_missing';
}

function subscriptionIdFrom(
  value: string | { id?: string } | null | undefined,
): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return typeof value.id === 'string' ? value.id : null;
}

function snapshotSession(session: {
  mode?: string | null;
  status?: string | null;
  payment_status?: string | null;
  client_reference_id?: string | null;
  metadata?: { userId?: string | null } | null;
  subscription?: string | { id?: string } | null;
}): CheckoutSessionSnapshot {
  return {
    mode: session.mode ?? null,
    status: session.status ?? null,
    paymentStatus: session.payment_status ?? null,
    clientReferenceId: session.client_reference_id ?? null,
    metadataUserId: session.metadata?.userId ?? null,
    subscriptionId: subscriptionIdFrom(session.subscription),
  };
}

/**
 * Read-only checkout status for the signed-in member.
 * Returns only a state name. Does not write membership, credits, or Stripe objects.
 */
export async function getCheckoutSuccessStatus(
  sessionIdRaw: unknown,
): Promise<CheckoutSuccessStatusResult> {
  const auth = await requireUser();
  if (!auth.ok) return { state: 'signed_out' };

  const sessionId = parseCheckoutSessionId(sessionIdRaw);
  const supabase = await createClient();
  const { data: profileRow, error: profileError } = await supabase
    .from('user_profiles')
    .select('subscription_status, stripe_subscription_id')
    .eq('id', auth.userId)
    .maybeSingle();

  const profile: CheckoutProfileSnapshot | null = profileRow
    ? {
        subscriptionStatus: profileRow.subscription_status,
        stripeSubscriptionId: profileRow.stripe_subscription_id,
      }
    : null;

  if (profileError || !profile) {
    return { state: 'unavailable' };
  }

  if (!sessionId) {
    return {
      state: resolveCheckoutSuccessState({
        signedIn: true,
        userId: auth.userId,
        sessionId: null,
        profileError: Boolean(profileError),
        profile,
        sessionLookup: 'skipped',
        subscriptionLookup: 'skipped',
      }),
    };
  }

  let sessionLookup: 'missing' | 'error' | CheckoutSessionSnapshot = 'missing';
  let subscriptionLookup: 'skipped' | 'missing' | 'error' | CheckoutSubscriptionSnapshot =
    'skipped';

  try {
    const stripe = getStripe();
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      sessionLookup = snapshotSession(session);
    } catch (error) {
      sessionLookup = isStripeMissing(error) ? 'missing' : 'error';
    }

    if (
      sessionLookup !== 'missing' &&
      sessionLookup !== 'error' &&
      sessionLookup.subscriptionId &&
      checkoutSessionOwnerId(sessionLookup) === auth.userId
    ) {
      try {
        const subscription = await stripe.subscriptions.retrieve(sessionLookup.subscriptionId);
        subscriptionLookup = { id: subscription.id, status: subscription.status };
      } catch (error) {
        subscriptionLookup = isStripeMissing(error) ? 'missing' : 'error';
      }
    }
  } catch {
    sessionLookup = 'error';
  }

  const state = resolveCheckoutSuccessState({
    signedIn: true,
    userId: auth.userId,
    sessionId,
    profileError: Boolean(profileError),
    profile,
    sessionLookup,
    subscriptionLookup,
  });

  if (state === 'active') {
    const cookieStore = await cookies();
    cookieStore.set(CHECKOUT_WELCOME_COOKIE, '1', checkoutWelcomeCookieOptions());
  }

  return { state };
}

/** Clears the one-time welcome flag after the toast is shown to an active member. */
export async function consumeCheckoutWelcome(): Promise<void> {
  const auth = await requireUser();
  if (!auth.ok) return;
  const cookieStore = await cookies();
  cookieStore.set(CHECKOUT_WELCOME_COOKIE, '', {
    ...checkoutWelcomeCookieOptions(),
    maxAge: 0,
  });
}
