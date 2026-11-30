'use client';

import { AccountShell } from '@/components/account/account-shell';
import { JournalShell } from '@/components/journal/journal-shell';
import { PassportChrome } from '@/components/passport/passport-chrome';
import { parseMyJourneyView } from '@/lib/my-journey-views';
import { useSearchParams } from 'next/navigation';

function PendingCards() {
  return (
    <>
      <div className="h-36 animate-pulse rounded-[26px] bg-white shadow-[0_14px_34px_rgba(42,20,66,0.08)]" />
      <div className="h-36 animate-pulse rounded-[26px] bg-white shadow-[0_14px_34px_rgba(42,20,66,0.08)]" />
    </>
  );
}

/** Progress shell. Same header stack as Progress, without a name or XP. */
export function ProgressPending() {
  return (
    <div className="bg-wb-cream text-wb-ink" aria-busy="true" data-surface="progress">
      <p className="sr-only" role="status">
        Loading Progress
      </p>
      <header className="wb-dark relative overflow-hidden">
        <div
          aria-hidden="true"
          className="wb-aurora pointer-events-none absolute -right-24 -top-24 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(139,92,246,0.6) 0%, rgba(139,92,246,0) 70%)' }}
        />
        <div
          aria-hidden="true"
          className="wb-aurora-2 pointer-events-none absolute -left-28 top-36 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(251,113,133,0.4) 0%, rgba(251,113,133,0) 70%)' }}
        />
        <div className="relative mx-auto flex max-w-5xl flex-col gap-6 px-5 pb-16 pt-4 sm:px-8">
          <div className="flex items-center gap-4 sm:gap-[18px]">
            <div className="h-[92px] w-[92px] shrink-0 rounded-full bg-white/15" />
            <div className="min-w-0 flex-1">
              <div className="h-10 w-56 max-w-full rounded-md bg-white/15 sm:h-12" />
              <div className="mt-2 h-4 w-32 rounded-md bg-white/10" />
            </div>
          </div>
          <div className="min-h-[92px] rounded-[22px] bg-white/10" />
        </div>
      </header>
      <div className="wb-sheet wb-on-cream">
        <div className="mx-auto flex max-w-5xl flex-col gap-8 px-5 pb-16 pt-7 sm:px-8">
          <PendingCards />
        </div>
      </div>
    </div>
  );
}

/** Journal shell. Title stays Journal and it is not the passport cover. */
export function JournalPending() {
  return (
    <JournalShell pending>
      <PendingCards />
    </JournalShell>
  );
}

export function PassportPending({ segment }: { segment: 'stamps' | 'map' }) {
  return (
    <div data-surface="passport">
      <PassportChrome
        pending
        displayName="Your"
        segment={segment}
        progressUnavailable={false}
        verifiedVisits={0}
        uniqueRestaurants={0}
        neighborhoods={null}
        currentStreak={0}
        longestStreak={0}
        pendingVisits={0}
        earnedBadges={[]}
        showFirstBiteLocked={false}
      >
        {segment === 'map' ? (
          <div className="wb-map-frame animate-pulse" />
        ) : (
          <div className="h-80 animate-pulse rounded-[26px] bg-[#f6f1e8]" />
        )}
      </PassportChrome>
    </div>
  );
}

/** Challenges sheet. Same dark header stack as the Golden Hour page, without month data. */
export function ChallengesPending() {
  return (
    <div className="bg-wb-cream text-wb-ink" aria-busy="true" data-surface="challenges">
      <p className="sr-only" role="status">
        Loading Challenges
      </p>
      <header className="wb-dark relative overflow-hidden">
        <div
          aria-hidden="true"
          className="wb-aurora pointer-events-none absolute -left-24 -top-20 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(139,92,246,0.55) 0%, rgba(139,92,246,0) 70%)' }}
        />
        <div
          aria-hidden="true"
          className="wb-aurora-2 pointer-events-none absolute -right-28 top-8 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(251,113,133,0.42) 0%, rgba(251,113,133,0) 70%)' }}
        />
        <div className="relative mx-auto flex max-w-5xl flex-col gap-3 px-5 pb-12 pt-4 sm:px-8 sm:pt-8">
          <div className="h-7 w-28 rounded-full bg-white/15" />
          <div className="h-12 w-72 max-w-full rounded-md bg-white/15 sm:h-14" />
          <div className="mt-1 grid grid-cols-3 gap-2">
            <div className="h-16 rounded-[18px] bg-white/10" />
            <div className="h-16 rounded-[18px] bg-white/10" />
            <div className="h-16 rounded-[18px] bg-white/10" />
          </div>
        </div>
      </header>
      <div className="wb-sheet">
        <div className="mx-auto grid max-w-5xl gap-5 px-4 pb-16 pt-5 sm:px-8 lg:grid-cols-2">
          <PendingCards />
        </div>
      </div>
    </div>
  );
}

/** Legacy Discover. Matches the light roulette page used when the stream flag is off. */
export function RoulettePending() {
  return (
    <main
      className="min-h-screen bg-gradient-to-b from-orange-50/80 to-background"
      aria-busy="true"
      data-surface="roulette"
    >
      <p className="sr-only" role="status">
        Loading Discover
      </p>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-16">
        <div className="h-10 w-72 max-w-full animate-pulse rounded-md bg-muted" />
        <div className="h-40 animate-pulse rounded-2xl bg-muted" />
      </div>
    </main>
  );
}

/** Discover. Matches the night page so the tab does not flash a light shell. */
export function DiscoverPending() {
  return (
    <main
      className="wb-dark min-h-[calc(100svh-3.5rem)] bg-wb-night text-white"
      aria-busy="true"
      data-surface="discover"
    >
      <p className="sr-only" role="status">
        Loading Discover
      </p>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 pb-16 pt-4">
        <div className="h-56 animate-pulse rounded-[28px] bg-white/10" />
        <div className="h-9 w-64 max-w-full rounded-md bg-white/10" />
        <div className="h-40 animate-pulse rounded-[24px] bg-white/10" />
      </div>
    </main>
  );
}

/** Classic dashboard. Title block and two cards, without challenge data. */
export function DashboardPending() {
  return (
    <main className="min-h-screen bg-background" aria-busy="true" data-surface="dashboard">
      <p className="sr-only" role="status">
        Loading
      </p>
      <div className="mx-auto max-w-7xl px-4 py-20 sm:px-6">
        <div className="mb-8 h-9 w-80 max-w-full animate-pulse rounded-md bg-muted" />
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
        </div>
      </div>
    </main>
  );
}

/** Account. The night band and title stay, and the sheet waits for the profile. */
export function AccountPending() {
  return (
    <AccountShell>
      <div aria-busy="true" data-surface="account" className="flex flex-col gap-4">
        <p className="sr-only" role="status">
          Loading your account
        </p>
        <div className="h-40 animate-pulse rounded-[26px] bg-[#f6f1e8]" />
        <div className="h-40 animate-pulse rounded-[26px] bg-[#f6f1e8]" />
      </div>
    </AccountShell>
  );
}

/** Partner directory. Same night header as the loaded page, without the count. */
export function RestaurantsPending() {
  return (
    <main aria-busy="true" data-surface="restaurants">
      <p className="sr-only" role="status">
        Loading restaurants
      </p>
      <header className="wb-dark relative overflow-hidden">
        <div
          aria-hidden="true"
          className="wb-aurora pointer-events-none absolute -left-24 -top-20 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(139,92,246,0.55) 0%, rgba(139,92,246,0) 70%)' }}
        />
        <div
          aria-hidden="true"
          className="wb-aurora-2 pointer-events-none absolute -right-28 top-8 h-80 w-80 rounded-full"
          style={{ background: 'radial-gradient(circle, rgba(251,113,133,0.42) 0%, rgba(251,113,133,0) 70%)' }}
        />
        <div className="relative mx-auto flex max-w-5xl flex-col gap-3 px-5 pb-16 pt-4 sm:px-8 sm:pt-8">
          <div className="h-7 w-28 rounded-full bg-white/15" />
          <div className="h-14 w-80 max-w-full rounded-md bg-white/15" />
        </div>
      </header>
      <div className="wb-sheet">
        <div className="mx-auto grid max-w-5xl gap-5 px-4 pb-16 pt-6 sm:grid-cols-2 sm:px-8 xl:grid-cols-3">
          <div className="h-72 animate-pulse rounded-[26px] bg-white shadow-[0_14px_34px_rgba(42,20,66,0.08)]" />
          <div className="h-72 animate-pulse rounded-[26px] bg-white shadow-[0_14px_34px_rgba(42,20,66,0.08)]" />
          <div className="h-72 animate-pulse rounded-[26px] bg-white shadow-[0_14px_34px_rgba(42,20,66,0.08)]" />
        </div>
      </div>
    </main>
  );
}

/** Picks the shell from the URL so the tab and the page agree while data loads. */
export function JourneyPending() {
  const view = parseMyJourneyView(useSearchParams().get('view') ?? undefined);
  if (view === 'journal') return <JournalPending />;
  if (view === 'passport') return <PassportPending segment="stamps" />;
  if (view === 'map') return <PassportPending segment="map" />;
  return <ProgressPending />;
}
