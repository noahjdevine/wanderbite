import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { MemberLevelUpCelebration } from '@/components/journey/member-level-up';
import { getServerUser } from '@/lib/auth/get-server-user';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getCurrentChallenge } from '@/app/actions/generate-challenge';
import { getMemberProgress, presentMemberProgress } from '@/lib/progress/get-member-progress';
import { getBiteNotes } from '@/app/actions/bite-notes';
import { DashboardClient } from '@/components/dashboard/dashboard-client';
import { SubscriptionSuccessToast } from '@/components/dashboard/paywall-card';
import { checkoutWelcomeReady } from '@/lib/checkout-welcome';
import { launchAreaState, resolveProfileAddress } from '@/lib/launch-market';
import { nextMemberRedirect, profileGate } from '@/lib/auth/member-destinations';
import { loadCreditsSwapRemaining } from '@/lib/challenges/carried-credits';
import { memberGenerateBlocked } from '@/lib/challenges/load-monthly-reveal';
import { activitiesEnabled, activityNotesEnabled } from '@/lib/activities/flag';
import { loadActivitySuggestions } from '@/lib/activities/load';
import { loadActivityNotes } from '@/lib/activities/load-notes';
import { loadRestaurantBriefings } from '@/lib/briefings/load';
import { loadRecipeSections } from '@/lib/recipes/load';
import { visitProblemsEnabled } from '@/lib/boost/flag';
import { loadOwnVisitProblems } from '@/lib/boost/visit-problem-store';
import { applyChallengeCardReads } from '@/lib/challenges/card-reads';
import { loadResolvedRedemptionTokens } from '@/lib/redemption-code-load';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  const user = await getServerUser();

  if (!user) {
    redirect('/signin?redirectTo=/dashboard');
  }

  const admin = getSupabaseAdmin();
  const { data: profile, error: profileError } = await admin
    .from('user_profiles')
    .select('id, role, subscription_status, username, address, address_street, address_city, address_state, address_zip, workflow_version, distance_band')
    .eq('id', user.id)
    .maybeSingle();

  if (profileError) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6">
        <p className="text-destructive">Failed to load profile: {profileError.message}</p>
      </main>
    );
  }

  if (!profile) {
    redirect('/onboarding');
  }

  const typedProfile = profile as {
    id: string;
    role: string | null;
    subscription_status: string | null;
    username: string | null;
    address: string | null;
    address_street: string | null;
    address_city: string | null;
    address_state: string | null;
    address_zip: string | null;
    workflow_version: string;
    distance_band: string | null;
  };

  const gate = profileGate({
    role: typedProfile.role,
    subscription_status: typedProfile.subscription_status,
    username: typedProfile.username,
    address: typedProfile.address,
    address_street: typedProfile.address_street,
    address_city: typedProfile.address_city,
    address_state: typedProfile.address_state,
    address_zip: typedProfile.address_zip,
  });
  const next = nextMemberRedirect('/dashboard', gate);
  if (next) redirect(next);

  const area = launchAreaState(resolveProfileAddress(typedProfile));

  let creditsSwapRemaining: number | null = null;
  if (typedProfile.workflow_version === 'credits') {
    const swapRemaining = await loadCreditsSwapRemaining(typedProfile.id);
    if (!swapRemaining.ok) {
      return (
        <main className="flex min-h-screen items-center justify-center p-6">
          <p className="text-destructive">{swapRemaining.error}</p>
        </main>
      );
    }
    creditsSwapRemaining = swapRemaining.remaining;
  }

  let currentChallenge = null;
  try {
    currentChallenge = await getCurrentChallenge();
  } catch {
    return (
      <main className="flex min-h-screen items-center justify-center p-6">
        <p className="text-destructive">
          Something went wrong loading your challenge. Please try again.
        </p>
      </main>
    );
  }

  const activityRestaurants = (currentChallenge?.items ?? []).map((item) => item.restaurant);
  const restaurantIds = activityRestaurants.map((restaurant) => restaurant.id);
  const challengeItemIds = (currentChallenge?.items ?? []).map((item) => item.challengeItem.id);
  const redemptionIds = (currentChallenge?.items ?? []).flatMap((item) =>
    item.redemptionId ? [item.redemptionId] : [],
  );
  const activityNotesMode = activitiesEnabled() && activityNotesEnabled();
  const [
    progress,
    blockMemberGenerate,
    recipeSections,
    activitySuggestions,
    briefings,
    biteNotesRes,
    activityNotes,
    visitProblemLoad,
    redemptionTokens,
  ] = await Promise.all([
    getMemberProgress(typedProfile.id),
    memberGenerateBlocked(),
    loadRecipeSections(restaurantIds),
    activityNotesMode
      ? Promise.resolve({ byRestaurantId: {} })
      : loadActivitySuggestions({
          restaurants: activityRestaurants,
          distanceBand: typedProfile.distance_band,
        }),
    loadRestaurantBriefings({ restaurantIds }),
    getBiteNotes(),
    activityNotesMode
      ? loadActivityNotes({ restaurantIds })
      : Promise.resolve({ byRestaurantId: {}, namesByRestaurantId: {} }),
    visitProblemsEnabled()
      ? loadOwnVisitProblems(typedProfile.id, challengeItemIds)
      : Promise.resolve(null),
    loadResolvedRedemptionTokens(redemptionIds),
  ]);
  const cardReads = { visitProblems: visitProblemLoad, redemptionTokens };
  const currentChallengeForPage = currentChallenge
    ? {
        ...currentChallenge,
        items: currentChallenge.items.map((item) => applyChallengeCardReads(item, cardReads)),
      }
    : null;
  const presentedProgress = presentMemberProgress(progress);
  const biteNotesForDash =
    biteNotesRes.ok
      ? biteNotesRes.data.map((b) => ({
          id: b.id,
          redemption_id: b.redemption_id,
          note: b.note,
          rating: b.rating,
          is_public: b.is_public,
        }))
      : [];

  return (
    <main className="min-h-screen bg-background">
      <Suspense fallback={null}>
        <MemberLevelUpCelebration />
      </Suspense>
      <Suspense fallback={null}>
        <SubscriptionSuccessToast
          welcomeReady={await checkoutWelcomeReady(typedProfile.subscription_status)}
        />
      </Suspense>
      <div className="mx-auto max-w-7xl px-4 py-20 sm:px-6">
        <h1 className="mb-8 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
          Culinary Adventure Awaits
        </h1>
        <DashboardClient
          launchEligible={area === 'eligible'}
          currentChallenge={currentChallengeForPage}
          streak={presentedProgress.streak}
          progressUnavailable={presentedProgress.progressUnavailable}
          earnedBadges={presentedProgress.earnedBadges}
          showFirstBiteLocked={presentedProgress.showFirstBiteLocked}
          nextBadge={presentedProgress.nextBadge}
          biteNotes={biteNotesForDash}
          memoryReturnTo="/dashboard"
          creditsSwapRemaining={creditsSwapRemaining}
          blockMemberGenerate={blockMemberGenerate}
          recipeSections={recipeSections}
          activitySuggestions={activitySuggestions}
          activityNotesMode={activityNotesMode}
          activityNotes={activityNotes}
          briefings={briefings}
          visitProblems={visitProblemsEnabled()}
        />
      </div>
    </main>
  );
}
