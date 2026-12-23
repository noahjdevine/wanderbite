import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHECKOUT_SUCCESS_POLL_LIMIT_MS, CHECKOUT_SUCCESS_POLL_MS } from '@/lib/checkout-success';

const getCheckoutSuccessStatus = vi.fn();
const replace = vi.fn();

vi.mock('@/app/actions/checkout-success', () => ({
  getCheckoutSuccessStatus: (...args: unknown[]) => getCheckoutSuccessStatus(...args),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
}));

describe('CheckoutSuccessClient', () => {
  beforeEach(() => {
    getCheckoutSuccessStatus.mockReset();
    replace.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('asks the server for status and does not decide from the URL', async () => {
    getCheckoutSuccessStatus.mockResolvedValue({ state: 'not_found' });
    const { CheckoutSuccessClient } = await import('./checkout-success-client');
    render(<CheckoutSuccessClient sessionId="cs_test_abc" />);
    await waitFor(() => {
      expect(screen.getByRole('heading').textContent).toBe('No payment confirmed');
    });
    expect(getCheckoutSuccessStatus).toHaveBeenCalledWith('cs_test_abc');
    expect(document.body.textContent ?? '').not.toMatch(/You're subscribed|payment went through/i);
  });

  it('sends a signed-out visitor back to sign-in with the same check', async () => {
    getCheckoutSuccessStatus.mockResolvedValue({ state: 'signed_out' });
    const { CheckoutSuccessClient } = await import('./checkout-success-client');
    render(<CheckoutSuccessClient sessionId="cs_test_abc" />);
    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith(
        '/signin?redirectTo=%2Fcheckout%2Fsuccess%3Fsession_id%3Dcs_test_abc',
      );
    });
    expect(document.body.textContent ?? '').not.toMatch(/You're subscribed|Payment received/i);
  });

  it('stops polling at the limit and keeps the last confirmed payment state', async () => {
    vi.useFakeTimers();
    getCheckoutSuccessStatus.mockResolvedValue({ state: 'payment_received' });
    const { CheckoutSuccessClient } = await import('./checkout-success-client');
    render(<CheckoutSuccessClient sessionId="cs_test_abc" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('heading').textContent).toBe('Payment received');
    expect(document.querySelector('.animate-spin')).toBeTruthy();
    const callsAfterFirst = getCheckoutSuccessStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHECKOUT_SUCCESS_POLL_LIMIT_MS + CHECKOUT_SUCCESS_POLL_MS);
    const callsAfterLimit = getCheckoutSuccessStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(CHECKOUT_SUCCESS_POLL_MS * 3);
    expect(getCheckoutSuccessStatus.mock.calls.length).toBe(callsAfterLimit);
    expect(callsAfterLimit).toBeGreaterThan(callsAfterFirst);
    expect(screen.getByRole('heading').textContent).toBe('Payment received');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(document.querySelector('.animate-spin')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.querySelector('.animate-spin')).toBeTruthy();
    expect(screen.getByRole('heading').textContent).toBe('Payment received');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('does not overlap status requests', async () => {
    vi.useFakeTimers();
    let resolveFirst: ((value: { state: 'processing' }) => void) | undefined;
    getCheckoutSuccessStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { CheckoutSuccessClient } = await import('./checkout-success-client');
    render(<CheckoutSuccessClient sessionId="cs_test_abc" />);
    await act(async () => {
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(CHECKOUT_SUCCESS_POLL_MS * 3);
    expect(getCheckoutSuccessStatus).toHaveBeenCalledTimes(1);
    resolveFirst?.({ state: 'processing' });
  });

  it('cleans up polling on unmount', async () => {
    vi.useFakeTimers();
    getCheckoutSuccessStatus.mockResolvedValue({ state: 'processing' });
    const { CheckoutSuccessClient } = await import('./checkout-success-client');
    const view = render(<CheckoutSuccessClient sessionId="cs_test_abc" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('heading').textContent).toBe('Payment is still processing');
    const calls = getCheckoutSuccessStatus.mock.calls.length;
    view.unmount();
    await vi.advanceTimersByTimeAsync(CHECKOUT_SUCCESS_POLL_MS * 4);
    expect(getCheckoutSuccessStatus.mock.calls.length).toBe(calls);
  });
});
