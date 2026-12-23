import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { AccountClient } from '@/components/account/AccountClient';
import { AccountShell } from '@/components/account/account-shell';
import { normalizeCuisineIds } from '@/lib/cuisines';
import { nextMemberRedirect, profileGate } from '@/lib/auth/member-destinations';
import { resolveProfileAddress } from '@/lib/launch-market';
import type { UserPreferencesRow } from '@/types/user-preferences';
import { hasCurrentLegalAttestation } from '@/lib/legal-attestation-status';
import {
  deletionRequestsEnabled,
  readOwnPendingAccountDeletion,
  type OwnDeletionRpc,
} from '@/lib/account/deletion-request';
import { formatChicagoDeletionDate } from '@/lib/account/deletion-date';

export const dynamic = 'force-dynamic';

export default async function AccountPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect('/signin?redirectTo=/account');
  }

  const admin = getSupabaseAdmin();
  const [profileResult, prefsResult, reminderPrefResult, hasCurrentAttestation] = await Promise.all([
    admin
      .from('user_profiles')
      .select(
        'id, email, role, full_name, username, dietary_flags, distance_band, wants_cocktail_experience, address, address_street, address_city, address_state, address_zip, subscription_status, current_period_end'
      )
      .eq('id', user.id)
      .maybeSingle(),
    admin.from('user_preferences').select('excluded_cuisines').eq('user_id', user.id).maybeSingle(),
    admin
      .from('email_topic_preferences')
      .select('opted_out')
      .eq('user_id', user.id)
      .eq('topic', 'adventure_reminders')
      .maybeSingle(),
    hasCurrentLegalAttestation(supabase, user.id),
  ]);

  if (profileResult.error) {
    return (
      <AccountShell>
        <p className="wb-account-error" role="alert">
          Unable to load your profile right now. Please try again.
        </p>
      </AccountShell>
    );
  }

  const profile = profileResult.data;
  const prefs = prefsResult.data;
  const gate = profileGate(
    profile as {
      role: string | null;
      subscription_status: string | null;
      username: string | null;
      address: string | null;
      address_street: string | null;
      address_city: string | null;
      address_state: string | null;
      address_zip: string | null;
    } | null,
  );
  const next = nextMemberRedirect('/account', gate);
  if (next) redirect(next);

  const p = profile as {
    id: string;
    email: string | null;
    full_name: string | null;
    username: string | null;
    dietary_flags: string[] | null;
    distance_band: string | null;
    wants_cocktail_experience: boolean | null;
    address: string | null;
    address_street: string | null;
    address_city: string | null;
    address_state: string | null;
    address_zip: string | null;
    role: string | null;
    subscription_status: string | null;
    current_period_end: string | null;
  };
  const resolvedAddress = resolveProfileAddress(p);
  const deletionOn = deletionRequestsEnabled();
  let deletionView: {
    chicagoDate: string | null;
    scheduled: boolean;
    renewalWasOffBefore: boolean;
  } | null = null;
  if (deletionOn) {
    const pending = await readOwnPendingAccountDeletion({
      rpc: (fn) => (supabase as unknown as OwnDeletionRpc).rpc(fn),
    });
    if (
      pending.ok &&
      pending.request?.confirmedAt &&
      pending.request.scheduledFor &&
      pending.request.mode !== 'delete_now'
    ) {
      deletionView = {
        chicagoDate: formatChicagoDeletionDate(pending.request.scheduledFor),
        scheduled: true,
        renewalWasOffBefore: pending.request.renewalWasOffBefore === true,
      };
    }
  }

  return (
    <AccountShell>
      <AccountClient
        initial={{
          userId: p.id,
          email: p.email,
          fullName: p.full_name,
          subscriptionStatus: p.subscription_status,
          currentPeriodEnd: p.current_period_end,
          preferences: {
            dietary_flags: p.dietary_flags ?? [],
            excluded_cuisines: normalizeCuisineIds(
              (prefs as UserPreferencesRow | null)?.excluded_cuisines ?? []
            ),
            distance_band: p.distance_band ?? '15_mi',
            wants_cocktail_experience: Boolean(p.wants_cocktail_experience),
          },
          profile: {
            username: p.username ?? '',
            address: {
              street: resolvedAddress.street ?? '',
              city: resolvedAddress.city ?? '',
              state: resolvedAddress.state ?? '',
              zip: resolvedAddress.zip ?? '',
            },
          },
          adventureRemindersOptedOut: reminderPrefResult.data?.opted_out === true,
          adventureRemindersUnavailable: Boolean(reminderPrefResult.error),
          hasCurrentAttestation,
          deletionRequestsEnabled: deletionOn,
          deletion: deletionView,
        }}
      />
    </AccountShell>
  );
}

