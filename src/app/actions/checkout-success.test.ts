import { beforeEach, describe, expect, it, vi } from 'vitest';

const requireUser = vi.fn();
const retrieveSession = vi.fn();
const retrieveSubscription = vi.fn();
const maybeSingle = vi.fn();
const cookieSet = vi.fn();
const cookieGet = vi.fn();

vi.mock('@/lib/auth/require-user', () => ({
  requireUser: (...args: unknown[]) => requireUser(...args),
}));

vi.mock('@/lib/stripe', () => ({
  getStripe: () => ({
    checkout: { sessions: { retrieve: retrieveSession } },
    subscriptions: { retrieve: retrieveSubscription },
  }),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle,
        }),
      }),
    }),
  }),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    set: cookieSet,
    get: cookieGet,
  }),
}));

const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = 'cs_test_owned';

describe('getCheckoutSuccessStatus', () => {
  beforeEach(() => {
    requireUser.mockReset();
    retrieveSession.mockReset();
    retrieveSubscription.mockReset();
    maybeSingle.mockReset();
    cookieSet.mockReset();
    cookieGet.mockReset();
    requireUser.mockResolvedValue({ ok: true, userId: USER, email: 'member@example.com' });
    maybeSingle.mockResolvedValue({
      data: { subscription_status: 'inactive', stripe_subscription_id: null },
      error: null,
    });
  });

  it('returns signed_out and does not call Stripe', async () => {
    requireUser.mockResolvedValue({ ok: false, error: 'You must be signed in.' });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'signed_out' });
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it('returns not_found for a missing or invalid reference without calling Stripe', async () => {
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(null)).resolves.toEqual({ state: 'not_found' });
    await expect(getCheckoutSuccessStatus('nope')).resolves.toEqual({ state: 'not_found' });
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it('returns only a state name for an owned paid checkout', async () => {
    retrieveSession.mockResolvedValue({
      mode: 'subscription',
      status: 'complete',
      payment_status: 'paid',
      client_reference_id: USER,
      metadata: { userId: USER },
      subscription: 'sub_new',
      customer_email: 'secret@example.com',
    });
    retrieveSubscription.mockResolvedValue({ id: 'sub_new', status: 'active' });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    const result = await getCheckoutSuccessStatus(SESSION);
    expect(result).toEqual({ state: 'payment_received' });
    expect(JSON.stringify(result)).not.toMatch(/secret@example.com|sub_new|cs_test_owned/);
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('sets the welcome cookie only after membership is active', async () => {
    maybeSingle.mockResolvedValue({
      data: { subscription_status: 'active', stripe_subscription_id: 'sub_new' },
      error: null,
    });
    retrieveSession.mockResolvedValue({
      mode: 'subscription',
      status: 'complete',
      payment_status: 'paid',
      client_reference_id: USER,
      metadata: { userId: USER },
      subscription: 'sub_new',
    });
    retrieveSubscription.mockResolvedValue({ id: 'sub_new', status: 'active' });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'active' });
    expect(cookieSet).toHaveBeenCalled();
  });

  it('returns not_found for another member\'s session and does not leak that it exists', async () => {
    retrieveSession.mockResolvedValue({
      mode: 'subscription',
      status: 'complete',
      payment_status: 'paid',
      client_reference_id: '22222222-2222-4222-8222-222222222222',
      metadata: { userId: '22222222-2222-4222-8222-222222222222' },
      subscription: 'sub_other',
    });
    retrieveSubscription.mockResolvedValue({ id: 'sub_other', status: 'active' });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'not_found' });
  });

  it('returns unavailable when Stripe retrieve fails', async () => {
    retrieveSession.mockRejectedValue(new Error('stripe down'));
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'unavailable' });
  });

  it('returns unavailable when the profile read fails', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'db down' } });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'unavailable' });
    expect(retrieveSession).not.toHaveBeenCalled();
  });

  it('treats a missing Stripe session as not_found', async () => {
    retrieveSession.mockRejectedValue({ statusCode: 404, code: 'resource_missing' });
    const { getCheckoutSuccessStatus } = await import('./checkout-success');
    await expect(getCheckoutSuccessStatus(SESSION)).resolves.toEqual({ state: 'not_found' });
  });
});
