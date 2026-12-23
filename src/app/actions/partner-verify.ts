'use server';

import type { Json } from '@/types/database.types';
import { headers } from 'next/headers';
import * as Sentry from '@sentry/nextjs';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { hashRedemptionToken } from '@/lib/redemption-token-hash';
import {
  normalizePartnerRedemptionCode,
  PARTNER_CODE_NOT_FOUND_MESSAGE,
} from '@/lib/partner-redemption-code';
import { formatPartnerVerifiedAt } from '@/lib/partner-verified-at';
import { PARTNER_SESSION_EXPIRED_MESSAGE } from '@/lib/partner-session';
import { requirePartnerSession } from '@/lib/require-partner-session';
import {
  VERIFY_THROTTLED_MESSAGE,
  VERIFY_UNAVAILABLE_MESSAGE,
  enforcePartnerVerifyLimit,
} from '@/lib/partner-verify-limit';
import { createSupabaseArrivalStore, lookupActiveQuote } from '@/lib/boost/arrival-store';
import { persistVerifiedBoostConfirmation } from '@/lib/boost/confirm-visit';
import { arrivalSessionsEnabled } from '@/lib/boost/flag';
import { progressionLedgerEnabled } from '@/lib/progression/flag';
import {
  recordVerifiedVisitProgress,
  type ProgressionLedgerClient,
} from '@/lib/progression/record-visit';
import { createSupabaseSettlementStore } from '@/lib/boost/settlement-store';
import {
  BOOST_BILL_BEFORE_VERIFY_MESSAGE,
  BOOST_CHECK_FAILED_MESSAGE,
  quoteStillNeedsSubtotal,
  verifyBoostFields,
} from '@/lib/boost/savings-copy';
import { lowestSealedBase, type SealedBase } from '@/lib/offers/sealed-base';
import { reportVerifyIntegrityError } from '@/lib/report-verify-integrity-error';
import { badgeIdsEarnedByVerifiedVisits } from '@/lib/progress/rules';

const BADGE_ID_TO_NAME: Record<string, string> = {
  first_bite: 'First Bite',
  hat_trick: 'Hat Trick',
  high_five: 'High Five',
  wanderer: 'The Wanderer',
};

const VERIFY_FAILED_MESSAGE = 'Verification failed. Please try again later.';
const DUPLICATE_ISSUED_REDEMPTIONS_ERROR =
  'duplicate issued redemptions for token_hash';
const PROGRESSION_LEDGER_FAILURE_LOG = 'progression ledger record failed';

function reportProgressionLedgerFailure(): void {
  try {
    console.error(PROGRESSION_LEDGER_FAILURE_LOG);
    Sentry.captureException(new Error(PROGRESSION_LEDGER_FAILURE_LOG), {
      tags: { feature: 'e09-progression-ledger' },
    });
  } catch {
    // Reporting must not change the verify result.
  }
}

export type VerifyRedemptionResult =
  | {
      success: true;
      redemptionDetails: {
        email: string | null;
        restaurantName: string;
        verifiedAt: string;
      };
      newBadgesEarned: string[];
      hideDiscountAmount: boolean;
      sealedDiscountCents: number | null;
      sealedMinSpendCents: number | null;
      confirmedTotalDiscountCents: number | null;
      confirmedBaseDiscountCents: number | null;
      confirmedBoostDiscountCents: number | null;
      needsSubtotal: boolean;
    }
  | {
      success: false;
      needsBill: true;
      sessionId: string;
      minSpendCents: number | null;
      message: string;
    }
  | { success: false; message: string };

type RedemptionLookupRow = {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: string;
  verified_at: string | null;
  expires_at: string;
};

function clientIpFromHeaders(hdrs: Awaited<ReturnType<typeof headers>>): string {
  const forwarded = hdrs.get('x-forwarded-for') ?? '';
  return forwarded.split(',')[0]?.trim() || hdrs.get('x-real-ip') || 'unknown';
}

function isDuplicateIssuedError(message: string | undefined): boolean {
  return (message ?? '').includes(DUPLICATE_ISSUED_REDEMPTIONS_ERROR);
}

async function recordIntegrityFailure(detail: string): Promise<VerifyRedemptionResult> {
  reportVerifyIntegrityError(detail);
  return { success: false, message: VERIFY_FAILED_MESSAGE };
}

/**
 * Count verified redemptions for user, determine which badges to award,
 * insert new awards (on conflict do nothing), return badge names newly earned.
 */
async function awardBadgesForVerifiedCount(
  supabase: Awaited<ReturnType<typeof getSupabaseAdmin>>,
  userId: string
): Promise<string[]> {
  const { count, error: countErr } = await supabase
    .from('redemptions')
    .select('*', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('status', 'verified');

  if (countErr || count == null) return [];

  const badgeIdsToAward = badgeIdsEarnedByVerifiedVisits(count);

  if (badgeIdsToAward.length === 0) return [];

  const { data: existing } = await supabase
    .from('user_badges')
    .select('badge_id')
    .eq('user_id', userId)
    .in('badge_id', badgeIdsToAward);

  const existingSet = new Set(
    (existing ?? []).map((r) => (r as { badge_id: string }).badge_id)
  );
  const newBadgeIds = badgeIdsToAward.filter((id) => !existingSet.has(id));
  if (newBadgeIds.length === 0) return [];

  const rows = newBadgeIds.map((badge_id) => ({ user_id: userId, badge_id }));
  const { error: insertErr } = await supabase
    .from('user_badges')
    .upsert(rows, {
      onConflict: 'user_id,badge_id',
      ignoreDuplicates: true,
    });

  if (insertErr) return [];

  return newBadgeIds.map((id) => BADGE_ID_TO_NAME[id] ?? id);
}

function messageForUnclaimedRow(
  redemption: RedemptionLookupRow,
  partnerRestaurantId: string,
): string {
  if (redemption.restaurant_id !== partnerRestaurantId) {
    return 'This code is not for your restaurant.';
  }
  if (redemption.status === 'verified') {
    const usedAt = redemption.verified_at
      ? formatPartnerVerifiedAt(redemption.verified_at)
      : 'a previous time';
    return `This code was already used on ${usedAt}.`;
  }
  if (redemption.status === 'expired') {
    return 'Code expired';
  }
  if (
    redemption.status === 'issued' &&
    new Date(redemption.expires_at).getTime() <= Date.now()
  ) {
    return 'Code expired';
  }
  return PARTNER_CODE_NOT_FOUND_MESSAGE;
}

type BoostBillCheck =
  | { status: 'continue' }
  | { status: 'hold'; sessionId: string; minSpendCents: number | null }
  | { status: 'unread' };

/**
 * A locked Boost whose quote is still the $0 placeholder must not be verified
 * yet. Settlement is written only when verify runs after a staff subtotal.
 * `record_boost_settlement` updates a row that is already verified, so a read
 * failure here must not call `verify_redemption`. A clean miss still does.
 * Code `expires_at` is the only clock this check uses. It is not the 840-hour
 * assignment deadline and not a carried credit expiry.
 */
async function lockedBoostBillHold(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  tokenHash: string,
  partnerRestaurantId: string,
): Promise<BoostBillCheck> {
  const { data, error } = await supabase
    .from('redemptions')
    .select('id, status, restaurant_id, expires_at, challenge_item_id')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  if (error) return { status: 'unread' };
  if (!data) return { status: 'continue' };
  if (data.status !== 'issued' || data.restaurant_id !== partnerRestaurantId) return { status: 'continue' };
  if (!data.challenge_item_id) return { status: 'continue' };
  const expiresAt = new Date(data.expires_at);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return { status: 'continue' };

  const arrival = createSupabaseArrivalStore(supabase);
  const open = await arrival.findOpenSessionByChallengeItem(data.challenge_item_id);
  if (open.status === 'unavailable') return { status: 'unread' };
  if (open.status !== 'found') return { status: 'continue' };
  if (open.session.restaurantId !== partnerRestaurantId || !open.session.lockedBoostId) {
    return { status: 'continue' };
  }

  const quote = await lookupActiveQuote(supabase, open.session.id);
  if (quote.status === 'unavailable') return { status: 'unread' };
  if (quote.status !== 'found' || !quoteStillNeedsSubtotal(quote.quote)) return { status: 'continue' };

  const { data: version, error: versionError } = await supabase
    .from('offer_versions')
    .select('tiers')
    .eq('id', open.session.offerVersionId)
    .maybeSingle();
  if (versionError) return { status: 'unread' };
  return {
    status: 'hold',
    sessionId: open.session.id,
    minSpendCents: lowestSealedBase(version?.tiers)?.min_spend_cents ?? null,
  };
}

/**
 * Partner Portal: verify a customer code. Only succeeds if the redemption is for
 * the restaurant in the partner session cookie. Uses service role (bypasses RLS);
 * authorization is enforced by hashed partner session + atomic RPC.
 */
export async function verifyRedemptionTokenForPartner(
  token: string
): Promise<VerifyRedemptionResult> {
  const session = await requirePartnerSession();
  if (!session.ok) {
    return { success: false, message: PARTNER_SESSION_EXPIRED_MESSAGE };
  }
  const partnerRestaurantId = session.restaurantId;

  const hdrs = await headers();
  const limitResult = await enforcePartnerVerifyLimit({
    sessionTokenHash: session.tokenHash,
    ip: clientIpFromHeaders(hdrs),
  });
  if (limitResult === 'unavailable') {
    return { success: false, message: VERIFY_UNAVAILABLE_MESSAGE };
  }
  if (limitResult === 'throttled') {
    return { success: false, message: VERIFY_THROTTLED_MESSAGE };
  }

  const canonical = normalizePartnerRedemptionCode(token ?? '');
  if (!canonical) {
    return { success: false, message: PARTNER_CODE_NOT_FOUND_MESSAGE };
  }

  const supabase = getSupabaseAdmin();
  const tokenHash = hashRedemptionToken(canonical);

  if (arrivalSessionsEnabled()) {
    try {
      const hold = await lockedBoostBillHold(supabase, tokenHash, partnerRestaurantId);
      if (hold.status === 'unread') {
        return { success: false, message: BOOST_CHECK_FAILED_MESSAGE };
      }
      if (hold.status === 'hold') {
        return {
          success: false,
          needsBill: true,
          sessionId: hold.sessionId,
          minSpendCents: hold.minSpendCents,
          message: BOOST_BILL_BEFORE_VERIFY_MESSAGE,
        };
      }
    } catch {
      return { success: false, message: BOOST_CHECK_FAILED_MESSAGE };
    }
  }

  const { data: issuedRow } = await supabase
    .from('redemptions')
    .select('challenge_item_id')
    .eq('token_hash', tokenHash)
    .maybeSingle();
  let versionBound = false;
  if (issuedRow?.challenge_item_id) {
    const { data: itemRow } = await supabase
      .from('challenge_items')
      .select('offer_version_id')
      .eq('id', issuedRow.challenge_item_id)
      .maybeSingle();
    versionBound = Boolean(itemRow?.offer_version_id);
  }
  const rpcArgs = {
    p_token_hash: tokenHash,
    p_restaurant_id: partnerRestaurantId,
  };
  const { data, error: rpcError } = versionBound
    ? await supabase.rpc('verify_redemption_and_settle', rpcArgs)
    : await supabase.rpc('verify_redemption', rpcArgs);

  if (rpcError) {
    if (isDuplicateIssuedError(rpcError.message)) {
      return recordIntegrityFailure(rpcError.message);
    }
    return { success: false, message: VERIFY_FAILED_MESSAGE };
  }

  const claimed = Array.isArray(data) ? data : data ? [data] : [];
  if (claimed.length > 1) {
    return recordIntegrityFailure(
      `${DUPLICATE_ISSUED_REDEMPTIONS_ERROR} (rpc returned ${claimed.length} rows)`,
    );
  }

  if (claimed.length === 1) {
    const redemption = claimed[0];
    if (!redemption.user_id || !redemption.restaurant_id) {
      return { success: false, message: VERIFY_FAILED_MESSAGE };
    }

    const verifiedAtIso = redemption.verified_at ?? new Date().toISOString();
    const { data: profile } = await supabase
      .from('user_profiles')
      .select('email')
      .eq('id', redemption.user_id)
      .maybeSingle();

    const { data: restaurant } = await supabase
      .from('restaurants')
      .select('name')
      .eq('id', redemption.restaurant_id)
      .maybeSingle();

    const email = (profile as { email: string | null } | null)?.email ?? null;
    const restaurantName =
      (restaurant as { name: string } | null)?.name ?? 'Unknown restaurant';
    const verifiedAt = formatPartnerVerifiedAt(verifiedAtIso);

    const newBadgesEarned = await awardBadgesForVerifiedCount(
      supabase,
      redemption.user_id
    );

    let hideDiscountAmount = false;
    let sealedDiscountCents: number | null = null;
    let sealedMinSpendCents: number | null = null;
    let confirmedTotalDiscountCents: number | null = null;
    let confirmedBaseDiscountCents: number | null = null;
    let confirmedBoostDiscountCents: number | null = null;
    let needsSubtotal = false;
    if (redemption.challenge_item_id) {
      const { data: item } = await supabase
        .from('challenge_items')
        .select('offer_version_id')
        .eq('id', redemption.challenge_item_id)
        .maybeSingle();
      const versionId = (item as { offer_version_id: string | null } | null)?.offer_version_id;
      hideDiscountAmount = Boolean(versionId);
      let sealedBase: SealedBase | null = null;
      if (versionId) {
        const { data: version } = await supabase
          .from('offer_versions')
          .select('tiers')
          .eq('id', versionId)
          .maybeSingle();
        sealedBase = lowestSealedBase((version as { tiers: Json } | null)?.tiers);
        if (sealedBase) {
          sealedDiscountCents = sealedBase.discount_amount_cents;
          sealedMinSpendCents = sealedBase.min_spend_cents;
        }
      }
      if (arrivalSessionsEnabled() && redemption.id) {
        const verifiedAtDate = redemption.verified_at ? new Date(redemption.verified_at) : new Date();
        const settledAt = Number.isFinite(verifiedAtDate.getTime()) ? verifiedAtDate : new Date();
        const view = await persistVerifiedBoostConfirmation({
          redemptionId: redemption.id,
          challengeItemId: redemption.challenge_item_id,
          now: settledAt,
          settledAt,
          sealedBase,
          arrival: createSupabaseArrivalStore(supabase),
          settlement: createSupabaseSettlementStore(supabase),
        });
        const fields = verifyBoostFields(Boolean(versionId), view);
        hideDiscountAmount = fields.hideDiscountAmount;
        confirmedTotalDiscountCents = fields.confirmedTotalDiscountCents;
        confirmedBaseDiscountCents = fields.confirmedBaseDiscountCents;
        confirmedBoostDiscountCents = fields.confirmedBoostDiscountCents;
        needsSubtotal = fields.needsSubtotal;
      }
    }

    if (progressionLedgerEnabled() && redemption.id) {
      try {
        const progress = await recordVerifiedVisitProgress(
          supabase as unknown as ProgressionLedgerClient,
          redemption.id,
          redemption.user_id,
        );
        if (
          progress.reason !== 'deletion_pending' &&
          (progress.status === 'error' ||
            progress.status === 'skipped' ||
            progress.reason === 'deletion_lookup_unavailable')
        ) {
          reportProgressionLedgerFailure();
        }
      } catch {
        reportProgressionLedgerFailure();
      }
    }

    return {
      success: true,
      redemptionDetails: { email, restaurantName, verifiedAt },
      newBadgesEarned,
      hideDiscountAmount,
      sealedDiscountCents,
      sealedMinSpendCents,
      confirmedTotalDiscountCents,
      confirmedBaseDiscountCents,
      confirmedBoostDiscountCents,
      needsSubtotal,
    };
  }

  const { data: rows, error: searchErr } = await supabase
    .from('redemptions')
    .select('id, user_id, restaurant_id, status, verified_at, expires_at')
    .eq('token_hash', tokenHash)
    .limit(2);

  if (searchErr) {
    return { success: false, message: VERIFY_FAILED_MESSAGE };
  }
  if (!rows?.length) {
    return { success: false, message: PARTNER_CODE_NOT_FOUND_MESSAGE };
  }
  if (rows.length > 1) {
    return recordIntegrityFailure(
      `${DUPLICATE_ISSUED_REDEMPTIONS_ERROR} (lookup returned ${rows.length} rows)`,
    );
  }

  return {
    success: false,
    message: messageForUnclaimedRow(rows[0] as RedemptionLookupRow, partnerRestaurantId),
  };
}
