import { decryptRedemptionCode } from '@/lib/redemption-crypto';
import { redemptionCodeStillValid, type RedemptionCodeResult } from '@/lib/redemption-expiry';

export type OwnedRedemptionCodeRow = {
  status: string;
  encrypted_code: string | null;
  code_iv: string | null;
  user_id: string;
  expires_at: string | null;
  verified_at: string | null;
};

/**
 * Owner check, then the same issued / expired / verified result as getRedemptionCode.
 * Decrypt throws when the auth tag does not verify. Callers treat that as unavailable.
 */
export function redemptionCodeFromOwnedRow(
  row: OwnedRedemptionCodeRow,
  userId: string,
  now: Date = new Date(),
): RedemptionCodeResult {
  if (row.user_id !== userId) return { state: 'unavailable' };

  if (row.status === 'verified') {
    return {
      state: 'verified',
      verifiedAt: typeof row.verified_at === 'string' ? row.verified_at : null,
    };
  }

  const expiresAt = typeof row.expires_at === 'string' ? row.expires_at : null;
  if (expiresAt && redemptionCodeStillValid({ status: row.status, expiresAt }, now)) {
    if (!row.encrypted_code?.trim() || !row.code_iv?.trim()) {
      return { state: 'unavailable' };
    }
    return {
      state: 'issued',
      code: decryptRedemptionCode(row.encrypted_code, row.code_iv),
      expiresAt,
    };
  }

  if (row.status === 'issued' || row.status === 'expired') {
    return { state: 'expired', expiresAt };
  }

  return { state: 'unavailable' };
}
