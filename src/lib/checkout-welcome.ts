import 'server-only';

import { cookies } from 'next/headers';
import { CHECKOUT_WELCOME_COOKIE } from '@/lib/checkout-success';

/** True only when membership is active and this browser holds the server-set welcome flag. */
export async function checkoutWelcomeReady(
  subscriptionStatus: string | null,
): Promise<boolean> {
  if (subscriptionStatus !== 'active') return false;
  const cookieStore = await cookies();
  return cookieStore.get(CHECKOUT_WELCOME_COOKIE)?.value === '1';
}
