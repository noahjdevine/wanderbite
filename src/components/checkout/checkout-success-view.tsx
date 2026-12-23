'use client';

import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  checkoutSuccessCopy,
  type CheckoutSuccessState,
} from '@/lib/checkout-success';
import { SUPPORT_EMAIL } from '@/lib/contact';

type CheckoutSuccessViewProps = {
  state: CheckoutSuccessState;
  onTryAgain?: () => void;
  checkingStopped?: boolean;
};

export function CheckoutSuccessView({
  state,
  onTryAgain,
  checkingStopped,
}: CheckoutSuccessViewProps) {
  const copy = checkoutSuccessCopy(state);
  const busy =
    !checkingStopped &&
    (state === 'checking' ||
      state === 'payment_received' ||
      state === 'checkout_complete' ||
      state === 'processing');

  return (
    <main className="mx-auto flex min-h-[60vh] w-full max-w-lg flex-col items-center justify-center px-4 pb-16 pt-10 text-center">
      {busy ? <Loader2 className="size-10 animate-spin text-primary" aria-hidden /> : null}
      <div aria-live="polite" aria-atomic="true" className="w-full">
        <h1 className="mt-8 text-2xl font-bold tracking-tight text-foreground">{copy.heading}</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{copy.body}</p>
      </div>

      {copy.showBillingDetails ? (
        <div className="mt-6 w-full space-y-4 text-left text-sm leading-relaxed text-muted-foreground">
          <p>
            You&apos;re now on Wanderbite — $15/month, billed monthly and auto-renewing until
            canceled. Your plan includes 2 challenges per month and 1 swap per month (reset
            monthly).
          </p>
          <p>
            <strong className="text-foreground">Cancel anytime:</strong> Settings → Manage
            Subscription. Cancellation takes effect at the end of your current billing period. No
            partial refunds.
          </p>
          <p>
            <strong className="text-foreground">Discount rules:</strong> Each challenge shows its
            discount and minimum spend. Offers are calculated before tax/tip, are not stackable, and
            require in-person confirmation at the restaurant.
          </p>
          <ul className="space-y-2">
            <li>
              <Link href="/terms" className="text-primary underline hover:no-underline">
                Terms of Service
              </Link>
            </li>
            <li>
              <Link href="/privacy" className="text-primary underline hover:no-underline">
                Privacy Policy
              </Link>
            </li>
            <li>
              <Link href="/terms" className="text-primary underline hover:no-underline">
                Discount & Challenge Rules
              </Link>
            </li>
          </ul>
        </div>
      ) : null}

      {copy.showSupport ? (
        <p className="mt-6 text-sm text-muted-foreground">
          Need help?{' '}
          <a
            href={`mailto:${SUPPORT_EMAIL}`}
            className="font-medium text-primary underline-offset-2 hover:underline"
          >
            {SUPPORT_EMAIL}
          </a>
        </p>
      ) : null}

      <div className="mt-8 flex w-full flex-col items-stretch gap-3 sm:items-center">
        {copy.showTryAgain ? (
          <Button type="button" className="min-h-11 w-full sm:w-auto" onClick={onTryAgain}>
            Try again
          </Button>
        ) : null}
        {copy.showChallenges ? (
          <Button asChild className="min-h-11 w-full sm:w-auto">
            <Link href="/challenges">Go to Challenges</Link>
          </Button>
        ) : null}
      </div>
    </main>
  );
}
