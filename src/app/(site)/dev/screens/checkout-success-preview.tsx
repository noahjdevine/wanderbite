'use client';

import { CheckoutSuccessView } from '@/components/checkout/checkout-success-view';
import type { CheckoutSuccessState } from '@/lib/checkout-success';

/** Local gallery only. Production 404s the parent page. */
export function CheckoutSuccessPreview({ state }: { state: CheckoutSuccessState }) {
  return (
    <div className="min-h-screen bg-background">
      <CheckoutSuccessView state={state} onTryAgain={() => undefined} />
    </div>
  );
}
