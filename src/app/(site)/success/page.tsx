import { redirect } from 'next/navigation';
import {
  checkoutSuccessPath,
  firstSearchParam,
  parseCheckoutSessionId,
} from '@/lib/checkout-success';

export const dynamic = 'force-dynamic';

/** Legacy URL. The membership check lives on `/checkout/success`. */
export default async function SuccessPage({
  searchParams,
}: {
  searchParams: Promise<{ session_id?: string | string[] }>;
}) {
  const params = await searchParams;
  const sessionId = parseCheckoutSessionId(firstSearchParam(params.session_id));
  redirect(checkoutSuccessPath(sessionId));
}
