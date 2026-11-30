import 'server-only';

import { cache } from 'react';
import type { User } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';

/**
 * One `auth.getUser()` per request. Pages and server actions that both need
 * the session share this result. React's `cache()` is request-scoped on the
 * server and a pass-through in tests.
 */
export const getServerUser = cache(async (): Promise<User | null> => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user ?? null;
});
