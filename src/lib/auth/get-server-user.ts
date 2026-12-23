import 'server-only';

import { cache } from 'react';
import type { User } from '@supabase/supabase-js';
import { isDeletionPending } from '@/lib/account/deletion-request';
import { createClient } from '@/lib/supabase/server';

/**
 * One `auth.getUser()` per request. Pages and server actions that both need
 * the session share this result. React's `cache()` is request-scoped on the
 * server and a pass-through in tests.
 *
 * An open deletion request signs this session out and returns null, so
 * `requireUser()` treats that member as signed out. The flag-off path does
 * not query. `updateSession` still returns before `getUser` on a public
 * route with no auth cookie; this check runs only after a session user exists.
 * The delete-account button still signs out through the browser `SIGNED_OUT`
 * listener, which lands a deleted account on `/`.
 */
export const getServerUser = cache(async (): Promise<User | null> => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  if (!(await isDeletionPending(user.id))) return user;
  console.warn('[account-deletion] pending sign-out', { userId: user.id });
  try {
    await supabase.auth.signOut();
  } catch {
    console.warn('[account-deletion] pending sign-out failed');
  }
  return null;
});
