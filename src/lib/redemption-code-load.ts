import 'server-only';

import { getServerUser } from '@/lib/auth/get-server-user';
import { redemptionCodeFromOwnedRow, type OwnedRedemptionCodeRow } from '@/lib/redemption-code-state';
import { createClient } from '@/lib/supabase/server';

type RedemptionCodeRow = OwnedRedemptionCodeRow & { id: string };

/**
 * One owner-scoped read of the encrypted code columns for the page's redemptions.
 * The map value is the plaintext while the code is still issued, otherwise null.
 * Null for the whole result means the read failed and the card may still ask.
 * token_hash is not reversed.
 */
export async function loadResolvedRedemptionTokens(
  redemptionIds: readonly string[],
): Promise<Map<string, string | null> | null> {
  const ids = [...new Set(redemptionIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (ids.length === 0) return new Map();

  try {
    const user = await getServerUser();
    if (!user) return null;
    const supabase = await createClient();
    const { data, error } = await supabase
      .from('redemptions')
      .select('id, status, encrypted_code, code_iv, user_id, expires_at, verified_at')
      .in('id', ids);
    if (error || !data) return null;

    const resolved = new Map<string, string | null>();
    for (const id of ids) resolved.set(id, null);
    for (const row of data) {
      const typed = row as RedemptionCodeRow;
      if (!typed.id || typed.user_id !== user.id) continue;
      try {
        const result = redemptionCodeFromOwnedRow(typed, user.id);
        resolved.set(typed.id, result.state === 'issued' ? result.code : null);
      } catch (decryptError) {
        console.error('loadResolvedRedemptionTokens decrypt failed', decryptError);
        resolved.set(typed.id, null);
      }
    }
    return resolved;
  } catch (error) {
    console.error('loadResolvedRedemptionTokens', error);
    return null;
  }
}
