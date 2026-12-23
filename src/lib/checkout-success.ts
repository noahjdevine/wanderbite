/** Query key Stripe substitutes on the Checkout success redirect. */
export const CHECKOUT_SESSION_QUERY_KEY = 'session_id';

/** HttpOnly flag set only after this server confirms an owned, paid checkout and active membership. */
export const CHECKOUT_WELCOME_COOKIE = 'wb_checkout_welcome';

export const CHECKOUT_WELCOME_MAX_AGE_SEC = 10 * 60;

export const CHECKOUT_SUCCESS_POLL_MS = 2000;
export const CHECKOUT_SUCCESS_POLL_LIMIT_MS = 30_000;

const CHECKOUT_SESSION_ID_RE = /^cs_(?:test_|live_)?[A-Za-z0-9]+$/;
const CHECKOUT_SESSION_ID_MAX = 255;
const USER_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIVE_SUBSCRIPTION_STATUSES = new Set([
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'paused',
]);

export type CheckoutSuccessState =
  | 'signed_out'
  | 'checking'
  | 'active'
  | 'payment_received'
  | 'checkout_complete'
  | 'processing'
  | 'not_found'
  | 'not_active'
  | 'unavailable';

export type CheckoutSuccessPublicState = Exclude<CheckoutSuccessState, 'checking'>;

export type CheckoutSessionSnapshot = {
  mode: string | null;
  status: string | null;
  paymentStatus: string | null;
  clientReferenceId: string | null;
  metadataUserId: string | null;
  subscriptionId: string | null;
};

export type CheckoutSubscriptionSnapshot = {
  id: string;
  status: string;
};

export type CheckoutProfileSnapshot = {
  subscriptionStatus: string | null;
  stripeSubscriptionId: string | null;
};

export type CheckoutSuccessCopy = {
  heading: string;
  body: string;
  showSupport: boolean;
  showTryAgain: boolean;
  showChallenges: boolean;
  showBillingDetails: boolean;
};

export function parseCheckoutSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > CHECKOUT_SESSION_ID_MAX) return null;
  return CHECKOUT_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

export function parseCheckoutUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return USER_ID_RE.test(trimmed) ? trimmed : null;
}

export function checkoutSessionOwnerId(session: CheckoutSessionSnapshot): string | null {
  return (
    parseCheckoutUserId(session.metadataUserId) ??
    parseCheckoutUserId(session.clientReferenceId)
  );
}

export function checkoutSuccessPath(sessionId: string | null): string {
  if (!sessionId) return '/checkout/success';
  return `/checkout/success?${CHECKOUT_SESSION_QUERY_KEY}=${encodeURIComponent(sessionId)}`;
}

export function checkoutSuccessSignInPath(sessionId: string | null): string {
  return `/signin?redirectTo=${encodeURIComponent(checkoutSuccessPath(sessionId))}`;
}

export function firstSearchParam(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function checkoutIsComplete(session: CheckoutSessionSnapshot): boolean {
  return (
    session.status === 'complete' &&
    (session.paymentStatus === 'paid' || session.paymentStatus === 'no_payment_required')
  );
}

/**
 * Read-only mapping from Stripe + profile facts to a browser-safe state name.
 * Never grants access. Never treats a URL value as proof of payment.
 */
export function resolveCheckoutSuccessState(input: {
  signedIn: boolean;
  userId: string | null;
  sessionId: string | null;
  profileError: boolean;
  profile: CheckoutProfileSnapshot | null;
  sessionLookup: 'skipped' | 'missing' | 'error' | CheckoutSessionSnapshot;
  subscriptionLookup: 'skipped' | 'missing' | 'error' | CheckoutSubscriptionSnapshot;
}): CheckoutSuccessPublicState {
  if (!input.signedIn || !input.userId) return 'signed_out';
  if (input.profileError || !input.profile) return 'unavailable';
  if (!input.sessionId) return 'not_found';
  if (input.sessionLookup === 'skipped') return 'not_found';
  if (input.sessionLookup === 'error') return 'unavailable';
  if (input.sessionLookup === 'missing') return 'not_found';

  const session = input.sessionLookup;
  if (checkoutSessionOwnerId(session) !== input.userId) return 'not_found';
  if (session.mode !== 'subscription') return 'not_found';
  if (session.status === 'expired') return 'not_found';

  if (!checkoutIsComplete(session)) return 'processing';

  if (!session.subscriptionId) return 'processing';
  if (input.subscriptionLookup === 'skipped' || input.subscriptionLookup === 'missing') {
    return 'unavailable';
  }
  if (input.subscriptionLookup === 'error') return 'unavailable';

  const subscription = input.subscriptionLookup;
  if (subscription.id !== session.subscriptionId) return 'unavailable';

  if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') {
    return 'not_found';
  }
  if (subscription.status === 'incomplete') return 'processing';
  if (!LIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) return 'unavailable';

  const profileActive = input.profile.subscriptionStatus === 'active';
  const profileSubId = input.profile.stripeSubscriptionId;
  const matchesCurrent =
    profileSubId === subscription.id || (profileSubId === null && subscription.status === 'active');

  if (profileActive && matchesCurrent && subscription.status === 'active') {
    return 'active';
  }
  if (profileActive && !matchesCurrent) {
    return 'not_found';
  }

  if (subscription.status === 'past_due' || subscription.status === 'unpaid' || subscription.status === 'paused') {
    return 'not_active';
  }

  if (session.paymentStatus === 'no_payment_required' || subscription.status === 'trialing') {
    return 'checkout_complete';
  }

  return 'payment_received';
}

export function checkoutSuccessCopy(state: CheckoutSuccessState): CheckoutSuccessCopy {
  switch (state) {
    case 'checking':
      return {
        heading: 'Checking your membership…',
        body: 'Hang tight. This usually takes a few seconds.',
        showSupport: false,
        showTryAgain: false,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'active':
      return {
        heading: "You're in the Club",
        body: 'Your membership is active.',
        showSupport: false,
        showTryAgain: false,
        showChallenges: true,
        showBillingDetails: true,
      };
    case 'payment_received':
      return {
        heading: 'Payment received',
        body: 'Access is still being set up. This usually takes a few seconds.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'checkout_complete':
      return {
        heading: 'Checkout complete',
        body: 'Access is still being set up. Membership is not active yet.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'processing':
      return {
        heading: 'Payment is still processing',
        body: 'We have not confirmed a completed payment yet. Please wait, and do not pay again.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'not_found':
      return {
        heading: 'No payment confirmed',
        body: 'We could not confirm a payment for this account.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'not_active':
      return {
        heading: 'Membership is not active',
        body: 'This checkout does not show an active membership. If you just paid, wait a moment and try again. Do not pay again.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'unavailable':
      return {
        heading: 'Could not check status',
        body: 'We could not check your membership status. This does not mean the payment failed.',
        showSupport: true,
        showTryAgain: true,
        showChallenges: false,
        showBillingDetails: false,
      };
    case 'signed_out':
      return {
        heading: 'Sign in to continue',
        body: 'Sign in to check this checkout.',
        showSupport: false,
        showTryAgain: false,
        showChallenges: false,
        showBillingDetails: false,
      };
  }
}

export function shouldPollCheckoutSuccess(state: CheckoutSuccessState): boolean {
  return state === 'checking' || state === 'payment_received' || state === 'checkout_complete' || state === 'processing';
}

export function checkoutWelcomeCookieOptions(): {
  httpOnly: true;
  sameSite: 'lax';
  path: '/';
  maxAge: number;
  secure: boolean;
} {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: CHECKOUT_WELCOME_MAX_AGE_SEC,
    secure: process.env.NODE_ENV === 'production',
  };
}
