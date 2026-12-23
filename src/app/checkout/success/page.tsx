import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { CheckoutSuccessClient } from '@/components/checkout/checkout-success-client';
import {
  checkoutSuccessSignInPath,
  firstSearchParam,
  parseCheckoutSessionId,
} from '@/lib/checkout-success';

export const dynamic = 'force-dynamic';

export default async function CheckoutSuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string | string[] }>;
}) {
  const params = await searchParams;
  const sessionId = parseCheckoutSessionId(firstSearchParam(params.session_id));

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect(checkoutSuccessSignInPath(sessionId));
  }

  return <CheckoutSuccessClient sessionId={sessionId} />;
}
