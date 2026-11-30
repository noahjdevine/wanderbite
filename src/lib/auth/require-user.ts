import 'server-only';

import { getServerUser } from '@/lib/auth/get-server-user';

export type RequireUserResult =
  | { ok: true; userId: string; email: string | null }
  | { ok: false; error: string };

/**
 * Reads the current Supabase session and returns the authenticated user.
 * Use at the top of every Server Action that needs to act on user-specific data.
 * Never trust a `userId` argument passed from the client.
 * An open deletion request is not signed in: `getServerUser` signs that
 * session out and returns null.
 */
export async function requireUser(): Promise<RequireUserResult> {
  const user = await getServerUser();

  if (!user) {
    return { ok: false, error: 'You must be signed in.' };
  }

  return { ok: true, userId: user.id, email: user.email ?? null };
}
