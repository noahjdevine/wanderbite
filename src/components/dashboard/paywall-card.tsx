'use client';

import { useEffect, useRef } from 'react';
import { toast } from 'sonner';
import { consumeCheckoutWelcome } from '@/app/actions/checkout-success';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { LaunchHoldNotice } from '@/components/launch-hold-notice';

type PaywallCardProps = {
  email: string | null;
};

export function PaywallCard({ email: _email }: PaywallCardProps) {
  return (
    <div className="flex min-h-[50vh] flex-col items-center justify-center p-6">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Join the Wanderbite Club</CardTitle>
          <CardDescription>
            Unlock 2 curated dining adventures every month in McKinney, Texas.
            Each challenge shows its discount and minimum spend.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            Just $15/mo when checkout reopens.
          </p>
        </CardContent>
        <CardFooter>
          <LaunchHoldNotice />
        </CardFooter>
      </Card>
    </div>
  );
}

/**
 * Shows a welcome toast only when the server confirmed active membership
 * after this member's own completed checkout.
 */
export function SubscriptionSuccessToast({ welcomeReady }: { welcomeReady: boolean }) {
  const toastShown = useRef(false);

  useEffect(() => {
    if (!welcomeReady || toastShown.current) return;
    toastShown.current = true;
    toast.success('Welcome to the Club!');
    void consumeCheckoutWelcome();
  }, [welcomeReady]);

  return null;
}
