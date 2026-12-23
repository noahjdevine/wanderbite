import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CheckoutSuccessView } from '@/components/checkout/checkout-success-view';

afterEach(() => {
  cleanup();
});

describe('CheckoutSuccessView', () => {
  it('does not claim subscribed or paid while checking', () => {
    render(<CheckoutSuccessView state="checking" />);
    expect(screen.getByRole('heading').textContent).toBe('Checking your membership…');
    expect(document.body.textContent ?? '').not.toMatch(/You're subscribed|payment went through|Welcome to the Club/i);
  });

  it('shows billing details only when membership is active', () => {
    const { rerender } = render(<CheckoutSuccessView state="active" />);
    expect(screen.getByText(/billed monthly/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Challenges' })).toBeTruthy();
    rerender(<CheckoutSuccessView state="payment_received" />);
    expect(screen.queryByText(/billed monthly/)).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe('Payment received');
    expect(screen.getByRole('link', { name: 'support@wanderbite.co' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('does not say the payment went through while processing', () => {
    render(<CheckoutSuccessView state="processing" />);
    expect(document.body.textContent ?? '').not.toMatch(/went through|You're subscribed/i);
    expect(screen.getByText(/do not pay again/i)).toBeTruthy();
  });

  it('announces status changes', () => {
    render(<CheckoutSuccessView state="unavailable" />);
    expect(document.querySelector('[aria-live="polite"]')).toBeTruthy();
    expect(screen.getByText(/does not mean the payment failed/)).toBeTruthy();
  });

  it('hides the spinner after automatic checking has stopped', () => {
    const { rerender } = render(<CheckoutSuccessView state="payment_received" />);
    expect(document.querySelector('.animate-spin')).toBeTruthy();
    rerender(<CheckoutSuccessView state="payment_received" checkingStopped />);
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe('Payment received');
    expect(screen.getByText(/Access is still being set up/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'support@wanderbite.co' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});
