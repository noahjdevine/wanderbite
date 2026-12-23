
import { randomInt } from 'node:crypto';
import * as Sentry from '@sentry/nextjs';
import { startOfMonth, subMonths, format } from 'date-fns';
import { currentChallengeMonthKeys, cycleMonthForWorkflow } from '@/lib/challenges/challenge-deadline';
import { monthlyRevealEnabled } from '@/lib/challenges/monthly-reveal-flag';
import { readWorkflowVersion } from '@/lib/challenges/workflow';
import { chicagoMonthStart } from '@/lib/cron-period';
import { lowestSealedBase } from '@/lib/offers/sealed-base';
import { firstActiveLegacyOfferByRestaurant } from '@/lib/offers/restaurant-base-cents';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getRestaurantRatings } from '@/app/actions/restaurant-ratings';
import { normalizeCuisineIds } from '@/lib/cuisines';
import { isCompleteCurrentLayout } from '@/lib/challenges/current-layout';
import { pickDistinctRestaurants } from '@/lib/challenges/distance-pool';
import {
  listEligibleChallengeCandidates,
  type EligibleChallengeCandidate,
} from '@/lib/challenges/eligible-candidates';
import {
  assignmentDeadline,
  versionCapacityBuckets,
  type VersionCapacityFields,
} from '@/lib/offers/version-capacity';
import type { Json } from '@/types/database.types';
import { deletionWorkDecision } from '@/lib/account/deletion-request';
import { varietyCycleMonthLowerBound } from '@/lib/challenges/restaurant-safety';
import { firstRpcRow } from '@/lib/challenges/rpc';
import { requireLaunchMarketId } from '@/lib/launch-market-server';
import { safeManualImagePath } from '@/lib/restaurant-image';
import { loadLockedBoostItemIds, loadStoredChallengeSavings } from '@/lib/boost/challenge-settlement';
import { parseSealedBoosts, sealedBoostBonusCents } from '@/lib/boost/arrival';
import { arrivalSessionsEnabled, visitProblemsEnabled } from '@/lib/boost/flag';
import { boostDisplayZone, boostWindowLabel, challengeVisitSavings } from '@/lib/boost/savings-copy';
import { loadMemberSavingsCorrections } from '@/lib/boost/visit-problem-store';
import type { MemberVisitProblem } from '@/lib/boost/visit-problem';
import { deriveVisitStatus, type VisitStatus } from '@/lib/visits/visit-status';
import {
  deriveDistanceMatch,
  isLaunchEligibleAddress,
  milesForDistanceBand,
  originFromZip,
  parseDistanceBand,
  resolveProfileAddress,
  type DistanceMatch,
} from '@/lib/launch-market';
import type { UserPreferencesRow } from '@/types/user-preferences';

const INCOMPLETE_CYCLE_ERROR = 'Failed to create challenge items.';
const INACTIVE_SUBSCRIPTION_ERROR =
  'An active Wanderbite subscription is required to generate challenges.';
const INELIGIBLE_ADDRESS_ERROR =
  'Wanderbite is not available at this address yet.';
const INVALID_DISTANCE_ERROR = 'Choose a valid travel distance preference.';
const THIN_POOL_ERROR =
  'No eligible restaurants found within your travel distance. Try a wider distance or check dietary preferences.';

// --- Types (aligned with schema) ---

type RestaurantRow = {
  id: string;
  name: string;
  cuisine_tags: string[] | null;
  address: string | null;
  lat: number | null;
  lon: number | null;
  status: string;
  market_id: string;
  org_id: string;
  image_url?: string | null;
  google_place_id?: string | null;
  current_offer_version_id?: string | null;
};

type RestaurantOfferRow = {
  id: string;
  restaurant_id: string;
  discount_amount_cents: number;
  min_spend_cents: number;
  max_redemptions_per_month: number;
  active: boolean;
};

type RedemptionRow = {
  id: string;
  restaurant_id: string;
  status: string;
  verified_at: string | null;
  created_at: string;
};

type ChallengeCycleRow = {
  id: string;
  user_id: string;
  cycle_month: string;
  status: string;
  swap_count_used: number;
  created_at: string;
};

type ChallengeItemRow = {
  id: string;
  cycle_id: string;
  restaurant_id: string;
  slot_number: number;
  status: string;
  offer_version_id?: string | null;
  redemption_deadline?: string | null;
  credit_id?: string | null;
};

export type GeneratedChallengeItem = {
  challengeItem: ChallengeItemRow;
  restaurant: RestaurantRow;
  offer:
    | { available: false }
    | { available: true; discount_amount_cents: number; min_spend_cents: number };
  /** Set when status is 'redeemed' (token from redemptions). */
  redemptionToken?: string | null;
  /**
   * True when this response already resolved the issued code.
   * A null token then means the code is not currently issued.
   * Absent means the card may still ask getRedemptionCode.
   */
  redemptionCodeResolved?: boolean;
  /** Preloaded owner case. Only read when visitProblemLoaded is true. */
  visitProblem?: MemberVisitProblem | null;
  /** True when the page already read this item's visit problem. */
  visitProblemLoaded?: boolean;
  /** Redemption row id when status is 'redeemed' (for Bite Notes, etc.). */
  redemptionId?: string | null;
  /** Derived on the server. Issued codes are not visits. */
  visitStatus?: VisitStatus;
  /**
   * Whole cents from a stored settlement. Set only when that snapshot parses.
   * Absent when the arrival flag is off, or the visit has no usable snapshot.
   * A savings correction replaces this figure. Not a recomputed quote.
   */
  storedSavingsCents?: number | null;
  /**
   * Largest sealed Boost bonus, in cents, when the arrival flag is exactly true
   * and the offer has a Boost. Absent otherwise. Not a summed quote.
   */
  boostBonusCents?: number;
  /**
   * Short sealed window for that bonus, such as "Fri 10 PM–1 AM".
   * Null when the window cannot be shown and the ticket should say Boost hours.
   * Absent when there is no bonus.
   */
  boostWindowLabel?: string | null;
  /**
   * True when an open arrival session has locked a Boost for this item.
   * Absent when the arrival flag is off or no lock was read.
   */
  boostLocked?: boolean;
  /**
   * True when storedSavingsCents is the admin correction for this visit.
   * Absent when the visit-problem flag is off or this visit has no correction.
   */
  savingsCorrected?: boolean;
  /** Aggregate Bite Note ratings for this restaurant (from all users). */
  socialProof?: { avgRating: number | null; totalRatings: number };
};

export type GeneratedChallenge = {
  cycle: ChallengeCycleRow;
  items: GeneratedChallengeItem[];
  distanceMatch: DistanceMatch | null;
};

export type GenerateFailureReason =
  | 'unauthenticated'
  | 'inactive_subscription'
  | 'ineligible_address'
  | 'invalid_distance_preference'
  | 'incomplete_cycle'
  | 'thin_pool'
  | 'market_unavailable'
  | 'load_failed'
  | 'assignment_failed'
  | 'waiting_for_local_month'
  | 'below_floor'
  | 'capacity_full'
  | 'credits_pending'
  | 'monthly_reveal'
  | 'deletion_pending'
  | 'deletion_lookup_unavailable';

export type GenerateChallengeResult =
  | { ok: true; data: GeneratedChallenge }
  | { ok: false; error: string; reason: GenerateFailureReason };

function fail(
  reason: GenerateFailureReason,
  error: string
): { ok: false; error: string; reason: GenerateFailureReason } {
  return { ok: false, reason, error };
}

/**
 * Fetches the current month's challenge for a user (for display).
 * Returns null if no active cycle for this month.
 */
export async function getCurrentChallengeForUser(
  userId: string
): Promise<GeneratedChallenge | null> {
  const supabase = getSupabaseAdmin();
  const workflow = await readWorkflowVersion(userId);
  const now = new Date();
  const months = monthlyRevealEnabled()
    ? currentChallengeMonthKeys({ workflow, revealEnabled: true, now })
    : [cycleMonthForWorkflow(workflow, now)];
  let cycle: ChallengeCycleRow | null = null;
  for (const cycleMonthStr of months) {
    const { data, error } = await supabase
      .from('challenge_cycles')
      .select('*')
      .eq('user_id', userId)
      .eq('cycle_month', cycleMonthStr)
      .eq('status', 'active')
      .maybeSingle();
    if (error) return null;
    if (data) {
      cycle = data as ChallengeCycleRow;
      break;
    }
  }
  if (!cycle) return null;
  const items = await loadChallengeItemsWithRestaurants(supabase, cycle.id, userId);
  const distanceMatch = await distanceMatchForUser(supabase, userId, items);
  return { cycle: cycle as ChallengeCycleRow, items, distanceMatch };
}

/** Unbiased Fisher-Yates shuffle over a copy of the input.
 *
 * Restaurant selection, NOT a security token. We use a crypto RNG (node:crypto
 * `randomInt`, which is rejection-sampled and therefore free of modulo bias)
 * only to satisfy the `src/lib/challenges/**` crypto rule while keeping the
 * distribution uniform.
 */
function shuffle<T>(array: T[]): T[] {
  const out = [...array];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function distanceMatchForUser(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  userId: string,
  items: GeneratedChallengeItem[]
): Promise<DistanceMatch | null> {
  const { data: profile } = await supabase
    .from('user_profiles')
    .select('address, address_street, address_city, address_state, address_zip, distance_band')
    .eq('id', userId)
    .maybeSingle();
  const active = items.filter(
    (item) =>
      item.challengeItem.status === 'assigned' ||
      item.challengeItem.status === 'redeemed'
  );
  return deriveDistanceMatch({
    zip: resolveProfileAddress(profile).zip,
    distanceBand:
      (profile as { distance_band: string | null } | null)?.distance_band ?? null,
    restaurants: active.map((item) => item.restaurant),
  });
}

/** Number of distinct restaurant challenges to generate per month. */
const CHALLENGE_ITEMS_PER_MONTH = 2;
const CAPACITY_COUNT_PAGE = 1000;
/** PostgREST encodes `.in()` ids in the URL. Keep each request small. */
export const CAPACITY_RESTAURANT_ID_CHUNK = 100;

type LoadedOfferVersion = VersionCapacityFields & { tiers: Json };

function offerVersionId(restaurant: RestaurantRow): string | null {
  return restaurant.current_offer_version_id ?? null;
}

export function chunkCapacityRestaurantIds(
  ids: readonly string[],
  size = CAPACITY_RESTAURANT_ID_CHUNK,
): string[][] {
  if (size < 1) throw new Error('capacity restaurant id chunk size');
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += size) {
    chunks.push(ids.slice(index, index + size));
  }
  return chunks;
}

export async function loadReservedCapacityCounts(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  restaurantIds: string[],
  buckets: string[],
): Promise<
  { ok: true; counts: Map<string, Map<string, number>> } | { ok: false; message: string }
> {
  const counts = new Map<string, Map<string, number>>();
  // An empty id list still issues one request, matching the previous single `.in()`.
  const chunks =
    restaurantIds.length === 0 ? [restaurantIds] : chunkCapacityRestaurantIds(restaurantIds);
  for (const idChunk of chunks) {
    let from = 0;
    for (;;) {
      const { data, error } = await supabase
        .from('capacity_reservations')
        .select('id, restaurant_id, bucket_start')
        .in('restaurant_id', idChunk)
        .in('bucket_start', buckets)
        .in('status', ['reserved', 'consumed'])
        .order('id', { ascending: true })
        .range(from, from + CAPACITY_COUNT_PAGE - 1);
      if (error) {
        return { ok: false, message: `Failed to load capacity reservations: ${error.message}` };
      }
      const rows = data ?? [];
      for (const row of rows) {
        const bucket = row.bucket_start.slice(0, 10);
        let byBucket = counts.get(row.restaurant_id);
        if (!byBucket) {
          byBucket = new Map();
          counts.set(row.restaurant_id, byBucket);
        }
        byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
      }
      if (rows.length < CAPACITY_COUNT_PAGE) break;
      from += CAPACITY_COUNT_PAGE;
    }
  }
  return { ok: true, counts };
}

/**
 * Restaurants the member swapped out on or after `sinceIso`.
 * `challenge_items` stores the assignment instant in `assigned_at`.
 */
export async function loadSwappedOutRestaurantIds(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  cycleIds: readonly string[],
  sinceIso: string,
): Promise<Set<string>> {
  const swappedOutRestaurantIds = new Set<string>();
  if (cycleIds.length === 0) return swappedOutRestaurantIds;
  const { data: swappedItems } = await supabase
    .from('challenge_items')
    .select('restaurant_id')
    .in('cycle_id', [...cycleIds])
    .eq('status', 'swapped_out')
    .gte('assigned_at', sinceIso);
  for (const row of swappedItems ?? []) {
    swappedOutRestaurantIds.add((row as { restaurant_id: string }).restaurant_id);
  }
  return swappedOutRestaurantIds;
}

export type MonthlyChallengePool =
  | { ok: false; error: string; reason: GenerateFailureReason }
  | { ok: true; kind: 'existing'; data: GeneratedChallenge; periodKey: string; marketId: string }
  | {
      ok: true;
      kind: 'pool';
      candidates: EligibleChallengeCandidate<RestaurantRow>[];
      wantsCocktailExperience: boolean;
      marketId: string;
      chicagoPeriod: string;
      utcPeriod: string;
      zipDistanceExpanded: boolean;
    };

/**
 * Loads the current cycle or the eligible pool. Does not insert a cycle.
 * Eligibility and distance-band validation run before returning an existing cycle.
 */
export async function loadMonthlyChallengePool(
  userId: string,
  options?: { excludeVersionBound?: boolean }
): Promise<MonthlyChallengePool> {
  try {
    const supabase = getSupabaseAdmin();
    const market = await requireLaunchMarketId(supabase);
    if (!market.ok) {
      return fail('market_unavailable', market.error);
    }
    const marketId = market.marketId;

    const [{ data: profile, error: profileErr }, { data: prefsRow, error: prefsErr }] =
      await Promise.all([
        supabase
          .from('user_profiles')
          .select(
            'subscription_status, allergy_flags, dietary_flags, wants_cocktail_experience, address, address_street, address_city, address_state, address_zip, distance_band'
          )
          .eq('id', userId)
          .maybeSingle(),
        supabase
          .from('user_preferences')
          .select('excluded_cuisines')
          .eq('user_id', userId)
          .maybeSingle(),
      ]);

    if (profileErr) {
      return fail('load_failed', `Failed to load profile: ${profileErr.message}`);
    }
    if (prefsErr) {
      return fail('load_failed', `Failed to load preferences: ${prefsErr.message}`);
    }
    if (profile?.subscription_status !== 'active') {
      return fail('inactive_subscription', INACTIVE_SUBSCRIPTION_ERROR);
    }
    const memberAddress = resolveProfileAddress(profile);
    if (!isLaunchEligibleAddress(memberAddress)) {
      return fail('ineligible_address', INELIGIBLE_ADDRESS_ERROR);
    }
    const distanceBand = parseDistanceBand(
      (profile as { distance_band: string | null }).distance_band
    );
    if (!distanceBand) {
      return fail('invalid_distance_preference', INVALID_DISTANCE_ERROR);
    }
    const zipOrigin = originFromZip(memberAddress.zip);
    if (!zipOrigin) {
      return fail('ineligible_address', INELIGIBLE_ADDRESS_ERROR);
    }

    const now = new Date();
    const utcCycleMonthStr = format(startOfMonth(now), 'yyyy-MM-dd');
    const lookupMonths = options?.excludeVersionBound
      ? [utcCycleMonthStr]
      : [chicagoMonthStart(now), utcCycleMonthStr];
    const threeMonthsAgo = subMonths(now, 3);
    const monthStart = startOfMonth(now);
    const monthEnd = startOfMonth(subMonths(now, -1));

    for (const month of lookupMonths) {
      const { data: existingCycle, error: cycleErr } = await supabase
        .from('challenge_cycles')
        .select('*')
        .eq('user_id', userId)
        .eq('cycle_month', month)
        .eq('status', 'active')
        .maybeSingle();
      if (cycleErr) {
        return fail('load_failed', `Failed to check existing cycle: ${cycleErr.message}`);
      }
      if (existingCycle) {
        const cycle = existingCycle as ChallengeCycleRow;
        const items = await loadChallengeItemsWithRestaurants(supabase, cycle.id, userId);
        if (!isCompleteCurrentLayout(items.map((item) => item.challengeItem))) {
          return fail('incomplete_cycle', INCOMPLETE_CYCLE_ERROR);
        }
        const distanceMatch = await distanceMatchForUser(supabase, userId, items);
        return {
          ok: true,
          kind: 'existing',
          data: { cycle, items, distanceMatch },
          periodKey: cycle.cycle_month,
          marketId,
        };
      }
    }

    const allergyFlags = (profile?.allergy_flags ?? null) as string[] | null;
    const dietaryFlags = (profile?.dietary_flags ?? null) as string[] | null;
    const excludedCuisines = normalizeCuisineIds(
      (prefsRow as UserPreferencesRow | null)?.excluded_cuisines ?? []
    );
    const wantsCocktailExperience = Boolean(
      (profile as { wants_cocktail_experience?: boolean } | null)
        ?.wants_cocktail_experience
    );

    const { data: restaurants, error: restErr } = await supabase
      .from('restaurants')
      .select(
        'id, name, cuisine_tags, address, lat, lon, status, market_id, org_id, google_place_id, current_offer_version_id'
      )
      .eq('market_id', marketId)
      .eq('status', 'active');

    if (restErr) {
      return fail('load_failed', `Failed to load restaurants: ${restErr.message}`);
    }
    if (!restaurants?.length) {
      return fail('thin_pool', 'No eligible restaurants found in this market.');
    }

    const restaurantList = restaurants as RestaurantRow[];
    const restaurantIds = restaurantList.map((r) => r.id);

    const { data: offers, error: offersErr } = await supabase
      .from('restaurant_offers')
      .select('id, restaurant_id, discount_amount_cents, min_spend_cents, max_redemptions_per_month, active')
      .in('restaurant_id', restaurantIds)
      .eq('active', true);

    if (offersErr) {
      return fail('load_failed', `Failed to load offers: ${offersErr.message}`);
    }
    const offerList = (offers ?? []) as RestaurantOfferRow[];
    const offerByRestaurant = firstActiveLegacyOfferByRestaurant(offerList);

    const withOffer = restaurantList.filter((restaurant) => {
      const versionBound = Boolean(
        (restaurant as RestaurantRow & { current_offer_version_id?: string | null })
          .current_offer_version_id
      );
      if (options?.excludeVersionBound && versionBound) return false;
      return versionBound || offerByRestaurant.has(restaurant.id);
    });
    if (withOffer.length === 0) {
      return fail(
        options?.excludeVersionBound ? 'waiting_for_local_month' : 'thin_pool',
        options?.excludeVersionBound
          ? 'Version-backed restaurants wait for the Chicago month.'
          : 'No restaurants with an active offer in this market.'
      );
    }

    const versionIds = [
      ...new Set(
        withOffer
          .map(
            (restaurant) =>
              (restaurant as RestaurantRow & { current_offer_version_id?: string | null })
                .current_offer_version_id,
          )
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const versionsById = new Map<string, LoadedOfferVersion>();
    if (versionIds.length > 0) {
      const { data: versions, error: versionErr } = await supabase
        .from('offer_versions')
        .select(
          'id, restaurant_id, tiers, capacity_timezone, capacity_max_redemptions, valid_from, valid_until, withdrawn_from_selection_at',
        )
        .in('id', versionIds);
      if (versionErr) {
        return fail('load_failed', `Failed to load offer versions: ${versionErr.message}`);
      }
      for (const version of (versions ?? []) as LoadedOfferVersion[]) {
        versionsById.set(version.id, version);
      }
    }

    const deadline = assignmentDeadline(now);
    const capacityRestaurantIds: string[] = [];
    const capacityBuckets = new Set<string>();
    for (const restaurant of withOffer) {
      const versionId = offerVersionId(restaurant);
      if (!versionId) continue;
      capacityRestaurantIds.push(restaurant.id);
      const version = versionsById.get(versionId);
      if (!version || version.restaurant_id !== restaurant.id) continue;
      for (const bucket of versionCapacityBuckets(now, deadline, version.capacity_timezone)) {
        capacityBuckets.add(bucket);
      }
    }
    const countsByRestaurant = new Map<string, Map<string, number>>();
    if (capacityRestaurantIds.length > 0 && capacityBuckets.size > 0) {
      const loaded = await loadReservedCapacityCounts(
        supabase,
        capacityRestaurantIds,
        [...capacityBuckets],
      );
      if (!loaded.ok) return fail('load_failed', loaded.message);
      for (const [restaurantId, byBucket] of loaded.counts) {
        countsByRestaurant.set(restaurantId, byBucket);
      }
    }

    // Offer floor, version selectability, and bucket capacity are applied by
    // listEligibleChallengeCandidates. SQL remains authoritative at commit.
    // Legacy max_redemptions_per_month stays a TS pre-filter inside that service.

    const { data: userRedemptions, error: redErr } = await supabase
      .from('redemptions')
      .select('id, restaurant_id, status, verified_at, created_at')
      .eq('user_id', userId);

    if (redErr) {
      return fail('load_failed', `Failed to load redemptions: ${redErr.message}`);
    }
    const redemptions = (userRedemptions ?? []) as RedemptionRow[];

    const { data: userCycles } = await supabase
      .from('challenge_cycles')
      .select('id')
      .eq('user_id', userId);
    const cycleIds = (userCycles ?? []).map((c) => (c as { id: string }).id);
    const swappedOutRestaurantIds = await loadSwappedOutRestaurantIds(
      supabase,
      cycleIds,
      threeMonthsAgo.toISOString(),
    );

    const sixMonthVarietyStart = varietyCycleMonthLowerBound(now, 6);
    const twelveMonthVarietyStart = varietyCycleMonthLowerBound(now, 12);
    const { data: cyclesLast6 } = await supabase
      .from('challenge_cycles')
      .select('id')
      .eq('user_id', userId)
      .gte('cycle_month', sixMonthVarietyStart)
      .lt('cycle_month', chicagoMonthStart(now));
    const cycles6Ids = (cyclesLast6 ?? []).map((c) => (c as { id: string }).id);
    const receivedInLast6Months = new Set<string>();
    if (cycles6Ids.length > 0) {
      const { data: items6 } = await supabase
        .from('challenge_items')
        .select('restaurant_id')
        .in('cycle_id', cycles6Ids);
      for (const row of items6 ?? []) {
        receivedInLast6Months.add((row as { restaurant_id: string }).restaurant_id);
      }
    }

    const { data: cyclesLast12 } = await supabase
      .from('challenge_cycles')
      .select('id')
      .eq('user_id', userId)
      .gte('cycle_month', twelveMonthVarietyStart)
      .lt('cycle_month', chicagoMonthStart(now));
    const cycles12Ids = (cyclesLast12 ?? []).map((c) => (c as { id: string }).id);
    const restaurantCycleCount = new Map<string, number>();
    if (cycles12Ids.length > 0) {
      const { data: items12 } = await supabase
        .from('challenge_items')
        .select('cycle_id, restaurant_id')
        .in('cycle_id', cycles12Ids);
      const seenPerRestaurant = new Map<string, Set<string>>();
      for (const row of (items12 ?? []) as { cycle_id: string; restaurant_id: string }[]) {
        const rid = row.restaurant_id;
        if (!seenPerRestaurant.has(rid)) seenPerRestaurant.set(rid, new Set());
        seenPerRestaurant.get(rid)!.add(row.cycle_id);
      }
      for (const [rid, cycleSet] of seenPerRestaurant) {
        restaurantCycleCount.set(rid, cycleSet.size);
      }
    }

    const lastMonth = startOfMonth(subMonths(now, 1));
    const lastMonthStr = format(lastMonth, 'yyyy-MM-dd');
    const { data: lastMonthCycle } = await supabase
      .from('challenge_cycles')
      .select('id')
      .eq('user_id', userId)
      .eq('cycle_month', lastMonthStr)
      .maybeSingle();
    const lastMonthRestaurantIds = new Set<string>();
    if (lastMonthCycle) {
      const { data: lastMonthItems } = await supabase
        .from('challenge_items')
        .select('restaurant_id')
        .eq('cycle_id', (lastMonthCycle as { id: string }).id);
      for (const row of lastMonthItems ?? []) {
        lastMonthRestaurantIds.add((row as { restaurant_id: string }).restaurant_id);
      }
    }

    const { data: monthRedemptions } = await supabase
      .from('redemptions')
      .select('restaurant_id')
      .in('status', ['issued', 'verified'])
      .gte('created_at', monthStart.toISOString())
      .lt('created_at', monthEnd.toISOString());

    const countByRestaurant = new Map<string, number>();
    for (const r of monthRedemptions ?? []) {
      const id = (r as { restaurant_id: string }).restaurant_id;
      countByRestaurant.set(id, (countByRestaurant.get(id) ?? 0) + 1);
    }

    function passesVariety(restaurant: RestaurantRow): boolean {
      if (receivedInLast6Months.has(restaurant.id)) return false;
      if ((restaurantCycleCount.get(restaurant.id) ?? 0) >= 2) return false;
      return true;
    }

    function passesRelaxedVariety(restaurant: RestaurantRow): boolean {
      return !lastMonthRestaurantIds.has(restaurant.id);
    }

    const requestedMiles = milesForDistanceBand(distanceBand);
    const eligibility = listEligibleChallengeCandidates({
      context: {
        mode: 'monthly',
        versionsById,
        legacyOffersByRestaurant: offerByRestaurant,
        now,
        deadline: assignmentDeadline(now),
        allergyFlags,
        dietaryFlags,
        excludedCuisineIds: excludedCuisines,
        redemptions,
        swappedOutRestaurantIds,
        legacyMonthCounts: countByRestaurant,
        capacityCountsByRestaurant: countsByRestaurant,
      },
      restaurants: withOffer,
      origin: zipOrigin,
      requestedMiles,
      requiredCount: CHALLENGE_ITEMS_PER_MONTH,
      passesVariety,
      passesRelaxedVariety,
    });

    if (excludedCuisines?.length && eligibility.candidates.length < 3) {
      console.warn('[challenges] low candidate pool after cuisine exclusions', {
        userId,
        marketId,
        excludedCuisines,
        eligibleCount: eligibility.candidates.length,
        withOfferCount: withOffer.length,
      });
    }

    return {
      ok: true,
      kind: 'pool',
      candidates: eligibility.candidates,
      wantsCocktailExperience,
      marketId,
      chicagoPeriod: chicagoMonthStart(now),
      utcPeriod: utcCycleMonthStr,
      zipDistanceExpanded: eligibility.distance.expanded,
    };
  } catch (e) {
    Sentry.captureException(e);
    const message = e instanceof Error ? e.message : 'Unknown error';
    return fail('assignment_failed', `Assignment failed: ${message}`);
  }
}

/**
 * Generates (or returns existing) monthly challenge for a user in the launch market.
 * The reveal path uses the same pool and does not call this RPC.
 */
export async function generateMonthlyChallengeForUser(
  userId: string,
  options?: { excludeVersionBound?: boolean }
): Promise<GenerateChallengeResult> {
  const deletion = await deletionWorkDecision(userId, 'challenge-assignment');
  if (deletion === 'pending') {
    return fail('deletion_pending', 'Account deletion is pending.');
  }
  if (deletion === 'unavailable') {
    return fail('deletion_lookup_unavailable', 'Account deletion lookup is unavailable.');
  }
  try {
    const pool = await loadMonthlyChallengePool(userId, options);
    if (!pool.ok) return pool;
    if (pool.kind === 'existing') return { ok: true, data: pool.data };
    if (pool.candidates.length < CHALLENGE_ITEMS_PER_MONTH) {
      return fail('thin_pool', THIN_POOL_ERROR);
    }
    const chosen = pickDistinctRestaurants(
      pool.candidates.map((candidate) => candidate.restaurant),
      CHALLENGE_ITEMS_PER_MONTH,
      { reserveCocktail: pool.wantsCocktailExperience, shuffle }
    );
    if (chosen.length < CHALLENGE_ITEMS_PER_MONTH) {
      return fail('thin_pool', THIN_POOL_ERROR);
    }

    const versionBacked = chosen.some(
      (restaurant) => restaurant.current_offer_version_id
    );
    const supabase = getSupabaseAdmin();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'generate_challenge_cycle',
      {
        p_user_id: userId,
        p_cycle_month: versionBacked ? pool.chicagoPeriod : pool.utcPeriod,
        p_market_id: pool.marketId,
        p_restaurant_ids: chosen.map((restaurant) => restaurant.id),
      }
    );

    if (rpcError) {
      return fail('assignment_failed', `Failed to create cycle: ${rpcError.message}`);
    }

    const generated = firstRpcRow(rpcData);
    if (!generated) {
      return fail('assignment_failed', 'Failed to create challenge cycle.');
    }
    if (
      generated.outcome === 'below_floor' ||
      generated.outcome === 'capacity_full' ||
      generated.outcome === 'invalid_restaurants'
    ) {
      console.warn('[challenges] assignment rpc rejected a service candidate', {
        userId,
        outcome: generated.outcome,
      });
    }
    if (generated.outcome === 'inactive_subscription') {
      return fail('inactive_subscription', INACTIVE_SUBSCRIPTION_ERROR);
    }
    if (generated.outcome === 'local_month_not_open') {
      return fail('waiting_for_local_month', 'This offer pair opens on the Chicago month.');
    }
    if (generated.outcome === 'below_floor') {
      return fail('below_floor', 'A restaurant is below the $10 minimum savings floor.');
    }
    if (generated.outcome === 'capacity_full') {
      return fail('capacity_full', 'A restaurant in this pair is at capacity.');
    }
    if (generated.outcome === 'invalid_restaurants') {
      return fail('thin_pool', THIN_POOL_ERROR);
    }
    if (generated.outcome === 'incomplete_cycle' || !generated.cycle_id) {
      return fail('incomplete_cycle', INCOMPLETE_CYCLE_ERROR);
    }
    if (generated.outcome !== 'created' && generated.outcome !== 'existing') {
      return fail('incomplete_cycle', INCOMPLETE_CYCLE_ERROR);
    }

    const { data: persistedCycle, error: loadCycleErr } = await supabase
      .from('challenge_cycles')
      .select('*')
      .eq('id', generated.cycle_id)
      .maybeSingle();

    if (loadCycleErr || !persistedCycle) {
      return fail('assignment_failed', 'Failed to create challenge cycle.');
    }

    const cycle = persistedCycle as ChallengeCycleRow;
    const items = await loadChallengeItemsWithRestaurants(supabase, cycle.id, userId);
    if (!isCompleteCurrentLayout(items.map((item) => item.challengeItem))) {
      return fail('incomplete_cycle', INCOMPLETE_CYCLE_ERROR);
    }

    const distanceMatch = await distanceMatchForUser(supabase, userId, items);
    return { ok: true, data: { cycle, items, distanceMatch } };
  } catch (e) {
    Sentry.captureException(e);
    const message = e instanceof Error ? e.message : 'Unknown error';
    return fail('assignment_failed', `Assignment failed: ${message}`);
  }
}

async function loadChallengeItemsWithRestaurants(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  cycleId: string,
  userId: string,
): Promise<GeneratedChallengeItem[]> {
  const { data: items } = await supabase
    .from('challenge_items')
    .select('*')
    .eq('cycle_id', cycleId)
    .order('slot_number');

  if (!items?.length) return [];

  const restIds = [...new Set((items as ChallengeItemRow[]).map((i) => i.restaurant_id))];
  const { data: restaurants } = await supabase
    .from('restaurants')
    .select('*')
    .in('id', restIds);
  const { data: offers } = await supabase
    .from('restaurant_offers')
    .select('id, restaurant_id, discount_amount_cents, min_spend_cents')
    .in('restaurant_id', restIds);

  const restMap = new Map((restaurants ?? []).map((r) => [r.id, r as RestaurantRow]));
  const offerMap = new Map(
    (offers ?? []).map((o) => [(o as RestaurantOfferRow).restaurant_id, o as RestaurantOfferRow])
  );
  const versionIds = (items as ChallengeItemRow[])
    .map((item) => item.offer_version_id)
    .filter((id): id is string => Boolean(id));
  const versionBase = new Map<string, { discount_amount_cents: number; min_spend_cents: number }>();
  const versionBoost = new Map<string, number>();
  const versionWindow = new Map<string, string | null>();
  if (versionIds.length > 0) {
    if (arrivalSessionsEnabled()) {
      const marketZoneById = new Map<string, string>();
      const marketIds = [...new Set([...restMap.values()].map((restaurant) => restaurant.market_id))];
      if (marketIds.length > 0) {
        const { data: marketRows } = await supabase
          .from('markets')
          .select('id, timezone')
          .in('id', marketIds);
        for (const market of marketRows ?? []) {
          if (typeof market.timezone === 'string' && market.timezone) {
            marketZoneById.set(market.id, market.timezone);
          }
        }
      }
      const { data: versions } = await supabase
        .from('offer_versions')
        .select('id, restaurant_id, tiers, boosts, timezone')
        .in('id', versionIds);
      for (const version of versions ?? []) {
        const base = lowestSealedBase(version.tiers);
        if (base) versionBase.set(version.id, base);
        const bonus = sealedBoostBonusCents(version.boosts);
        if (bonus == null) continue;
        versionBoost.set(version.id, bonus);
        const boosts = parseSealedBoosts(version.boosts);
        const restaurant = restMap.get(version.restaurant_id);
        const marketZone = restaurant ? marketZoneById.get(restaurant.market_id) : null;
        const zone = boostDisplayZone(marketZone, version.timezone);
        versionWindow.set(version.id, boosts ? boostWindowLabel(boosts, bonus, zone) : null);
      }
    } else {
      const { data: versions } = await supabase
        .from('offer_versions')
        .select('id, tiers')
        .in('id', versionIds);
      for (const version of versions ?? []) {
        const base = lowestSealedBase(version.tiers);
        if (base) versionBase.set(version.id, base);
      }
    }
  }

  // redemptions.token_hash is a SHA-256 digest of the WB- code, not the code itself.
  // The display token is shown once at redeem time only; it is not recoverable from the DB.

  const itemIds = (items as ChallengeItemRow[]).map((item) => item.id);
  const redemptionByItemId = new Map<string, {
    id: string;
    challenge_item_id: string;
    status: string | null;
    verified_at: string | null;
    expires_at: string | null;
  }>();
  if (itemIds.length > 0) {
    const { data: redemptionRows } = await supabase
      .from('redemptions')
      .select('id, challenge_item_id, status, verified_at, expires_at, created_at')
      .in('challenge_item_id', itemIds)
      .order('created_at', { ascending: false });
    for (const row of redemptionRows ?? []) {
      const rr = row as {
        id: string;
        challenge_item_id: string | null;
        status: string | null;
        verified_at: string | null;
        expires_at: string | null;
      };
      if (!rr.challenge_item_id || redemptionByItemId.has(rr.challenge_item_id)) continue;
      redemptionByItemId.set(rr.challenge_item_id, {
        id: rr.id,
        challenge_item_id: rr.challenge_item_id,
        status: rr.status,
        verified_at: rr.verified_at,
        expires_at: rr.expires_at,
      });
    }
  }

  const noteByRedemptionId = new Map<string, { note: string | null }>();
  const redemptionIds = [...redemptionByItemId.values()].map((row) => row.id);
  const noteQuery =
    redemptionIds.length > 0
      ? supabase
          .from('bite_notes')
          .select('redemption_id, note')
          .in('redemption_id', redemptionIds)
      : Promise.resolve({ data: [] as { redemption_id: string; note: string | null }[] });
  const [noteResult, storedSavings, corrections, lockedBoostItems] = await Promise.all([
    noteQuery,
    // The admin client's generics are too deep to check against this read port.
    loadStoredChallengeSavings(
      supabase as unknown as Parameters<typeof loadStoredChallengeSavings>[0],
      redemptionIds,
    ),
    // Same corrected cents Progress counts. Flag off does not query that table.
    visitProblemsEnabled() && redemptionIds.length > 0
      ? loadMemberSavingsCorrections(userId, redemptionIds, 'challenges')
      : Promise.resolve(null),
    // Flag off does not query arrival sessions.
    loadLockedBoostItemIds(
      supabase as unknown as Parameters<typeof loadLockedBoostItemIds>[0],
      itemIds,
    ),
  ]);
  for (const row of noteResult.data ?? []) {
    const note = row as { redemption_id: string; note: string | null };
    noteByRedemptionId.set(note.redemption_id, { note: note.note });
  }

  const ratingsMap = await getRestaurantRatings(restIds);
  const now = new Date();

  return (items as ChallengeItemRow[]).map((item) => {
    const restaurant = restMap.get(item.restaurant_id)!;
    const offer = offerMap.get(item.restaurant_id);
    const stats = ratingsMap.get(item.restaurant_id);
    const redemption = redemptionByItemId.get(item.id) ?? null;
    const note = redemption ? noteByRedemptionId.get(redemption.id) ?? null : null;
    const shownSavings = challengeVisitSavings({
      storedCents: redemption ? storedSavings.get(redemption.id) : undefined,
      correctedCents: corrections && redemption ? corrections.get(redemption.id) : undefined,
    });
    return {
      challengeItem: item,
      restaurant: {
        id: restaurant.id,
        name: restaurant.name,
        cuisine_tags: restaurant.cuisine_tags,
        address: restaurant.address,
        lat: restaurant.lat,
        lon: restaurant.lon,
        status: restaurant.status,
        market_id: restaurant.market_id,
        org_id: restaurant.org_id,
        image_url: safeManualImagePath(restaurant.image_url),
        google_place_id: restaurant.google_place_id ?? null,
      },
      offer: item.offer_version_id
        ? versionBase.get(item.offer_version_id)
          ? { available: true, ...versionBase.get(item.offer_version_id)! }
          : { available: false }
        : offer
          ? {
              available: true,
              discount_amount_cents: offer.discount_amount_cents,
              min_spend_cents: offer.min_spend_cents,
            }
          : { available: true, discount_amount_cents: 1000, min_spend_cents: 4000 },
      redemptionToken: null,
      redemptionId: item.status === 'redeemed' ? redemption?.id ?? null : null,
      ...(shownSavings.cents != null ? { storedSavingsCents: shownSavings.cents } : {}),
      ...(shownSavings.corrected ? { savingsCorrected: true } : {}),
      ...(item.offer_version_id && versionBoost.has(item.offer_version_id)
        ? {
            boostBonusCents: versionBoost.get(item.offer_version_id),
            boostWindowLabel: versionWindow.get(item.offer_version_id) ?? null,
          }
        : {}),
      ...(lockedBoostItems.has(item.id) ? { boostLocked: true } : {}),
      visitStatus: deriveVisitStatus({
        item: {
          status: item.status,
          redemptionDeadline: item.redemption_deadline ?? null,
        },
        redemption: redemption
          ? {
              status: redemption.status ?? '',
              verifiedAt: redemption.verified_at,
              expiresAt: redemption.expires_at,
            }
          : null,
        note,
        now,
      }),
      socialProof: stats
        ? { avgRating: stats.avgRating, totalRatings: stats.totalRatings }
        : { avgRating: null, totalRatings: 0 },
    };
  });
}
