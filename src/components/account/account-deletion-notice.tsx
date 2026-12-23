'use client';

import { useSearchParams } from 'next/navigation';
import { ACCOUNT_DELETION_STARTED } from '@/lib/account/deletion-copy';

/** Plain confirmation after a flag-on delete lands on `/`. */
export function AccountDeletionNotice() {
  const params = useSearchParams();
  if (params.get('account-deletion') !== 'started') return null;
  return (
    <p role="status" className="bg-amber-50 px-4 py-3 text-center text-sm text-stone-900">
      {ACCOUNT_DELETION_STARTED}
    </p>
  );
}
