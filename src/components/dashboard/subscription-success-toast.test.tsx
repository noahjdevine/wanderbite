import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toastSuccess = vi.fn();
const consumeCheckoutWelcome = vi.fn();

vi.mock('sonner', () => ({
  toast: { success: (...args: unknown[]) => toastSuccess(...args) },
}));

vi.mock('@/app/actions/checkout-success', () => ({
  consumeCheckoutWelcome: (...args: unknown[]) => consumeCheckoutWelcome(...args),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/challenges',
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams('checkout=success&success=true'),
}));

afterEach(() => {
  cleanup();
  toastSuccess.mockReset();
  consumeCheckoutWelcome.mockReset();
});

describe('SubscriptionSuccessToast', () => {
  it('does not toast from ?checkout=success or ?success=true', async () => {
    const { SubscriptionSuccessToast } = await import('./paywall-card');
    render(<SubscriptionSuccessToast welcomeReady={false} />);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('toasts only when the server says membership is active', async () => {
    const { SubscriptionSuccessToast } = await import('./paywall-card');
    render(<SubscriptionSuccessToast welcomeReady={true} />);
    expect(toastSuccess).toHaveBeenCalledWith('Welcome to the Club!');
    expect(consumeCheckoutWelcome).toHaveBeenCalled();
  });
});
