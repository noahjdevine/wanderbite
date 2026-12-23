'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { getCheckoutSuccessStatus } from '@/app/actions/checkout-success';
import { CheckoutSuccessView } from '@/components/checkout/checkout-success-view';
import {
  CHECKOUT_SUCCESS_POLL_LIMIT_MS,
  CHECKOUT_SUCCESS_POLL_MS,
  checkoutSuccessSignInPath,
  shouldPollCheckoutSuccess,
  type CheckoutSuccessPublicState,
  type CheckoutSuccessState,
} from '@/lib/checkout-success';

type CheckoutSuccessClientProps = {
  sessionId: string | null;
};

export function CheckoutSuccessClient({ sessionId }: CheckoutSuccessClientProps) {
  const router = useRouter();
  const [state, setState] = useState<CheckoutSuccessState>('checking');
  const [attempt, setAttempt] = useState(0);
  const [checkingStopped, setCheckingStopped] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const handleTryAgain = useCallback(() => {
    setState('checking');
    setCheckingStopped(false);
    setAttempt((value) => value + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    inFlightRef.current = false;

    const applyState = (next: CheckoutSuccessPublicState) => {
      if (cancelled) return;
      if (next === 'signed_out') {
        router.replace(checkoutSuccessSignInPath(sessionId));
        return;
      }
      setState(next);
    };

    const tick = async () => {
      if (cancelled || inFlightRef.current) return;
      inFlightRef.current = true;
      let next: CheckoutSuccessPublicState = 'unavailable';
      try {
        const result = await getCheckoutSuccessStatus(sessionId);
        next = result.state;
      } catch {
        next = 'unavailable';
      } finally {
        inFlightRef.current = false;
      }
      if (cancelled) return;
      applyState(next);
      if (next === 'signed_out' || !shouldPollCheckoutSuccess(next)) return;
      const elapsed = Date.now() - startedAt;
      if (elapsed >= CHECKOUT_SUCCESS_POLL_LIMIT_MS) {
        setCheckingStopped(true);
        return;
      }
      timeoutRef.current = setTimeout(() => {
        void tick();
      }, CHECKOUT_SUCCESS_POLL_MS);
    };

    void tick();

    return () => {
      cancelled = true;
      clearTimer();
    };
  }, [attempt, clearTimer, router, sessionId]);

  return (
    <CheckoutSuccessView
      state={state}
      onTryAgain={handleTryAgain}
      checkingStopped={checkingStopped}
    />
  );
}
