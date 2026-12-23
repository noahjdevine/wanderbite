'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { leaveToPublicPage } from '@/lib/auth/sign-out-destination';
import { createClient } from '@/lib/supabase/client';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { deleteAccount, deleteAccountNow, keepMyAccount } from '@/app/actions/auth';
import {
  ACCOUNT_DELETION_DELETE_NOW,
  ACCOUNT_DELETION_KEEP,
  ACCOUNT_DELETION_SCHEDULE_FAILED,
  DELETE_NOW_WARNING,
  scheduledDeletionDialogCopy,
  scheduledDeletionNotice,
} from '@/lib/account/deletion-copy';

export type AccountDeletionView = {
  chicagoDate: string | null;
  scheduled: boolean;
  renewalWasOffBefore: boolean;
};

export function AccountDeletionControls({
  initial,
}: {
  initial: AccountDeletionView;
}) {
  const router = useRouter();
  const [view, setView] = useState(initial);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [nowOpen, setNowOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<string | null>(null);

  async function confirmSchedule() {
    setBusy(true);
    setError(null);
    try {
      const result = await deleteAccount();
      if (!result.ok) {
        setError(result.error);
        setBusy(false);
        return;
      }
      if (result.pending === true && result.scheduled === true) {
        setView({
          chicagoDate: result.chicagoDate,
          scheduled: true,
          renewalWasOffBefore: view.renewalWasOffBefore,
        });
        setScheduleOpen(false);
        setBusy(false);
        router.refresh();
        return;
      }
      await createClient().auth.signOut();
      leaveToPublicPage('/');
    } catch {
      setError(ACCOUNT_DELETION_SCHEDULE_FAILED);
      setBusy(false);
    }
  }

  async function confirmDeleteNow() {
    setBusy(true);
    setError(null);
    try {
      const result = await deleteAccountNow();
      if (!result.ok) {
        setError(result.error);
        setBusy(false);
        return;
      }
      await createClient().auth.signOut();
      leaveToPublicPage('/');
    } catch {
      setError(ACCOUNT_DELETION_SCHEDULE_FAILED);
      setBusy(false);
    }
  }

  async function keepAccount() {
    setBusy(true);
    setError(null);
    try {
      const result = await keepMyAccount();
      if (!result.ok) {
        setError(result.error);
        setBusy(false);
        return;
      }
      setKept(result.message);
      setView({ chicagoDate: null, scheduled: false, renewalWasOffBefore: false });
      setBusy(false);
      router.refresh();
    } catch {
      setError('Could not keep this account.');
      setBusy(false);
    }
  }

  return (
    <section className="wb-account-card">
      <h2>Delete account</h2>
      {view.scheduled && view.chicagoDate ? (
        <p className="wb-account-copy" role="status">
          {scheduledDeletionNotice(view.chicagoDate)}
        </p>
      ) : (
        <p className="wb-account-copy">{scheduledDeletionDialogCopy(null)}</p>
      )}
      {kept ? (
        <p className="wb-account-status" role="status">
          {kept}
        </p>
      ) : null}
      {error ? (
        <p className="wb-account-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wb-account-block">
        {view.scheduled ? (
          <button
            type="button"
            onClick={() => void keepAccount()}
            disabled={busy}
            className="mt-2 px-4 py-2 text-sm font-medium"
          >
            {ACCOUNT_DELETION_KEEP}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setScheduleOpen(true)}
            className="mt-2 px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg"
          >
            Delete Account
          </button>
        )}
        <button
          type="button"
          onClick={() => setNowOpen(true)}
          className="mt-2 ml-2 px-4 py-2 text-sm font-medium text-red-700"
        >
          {ACCOUNT_DELETION_DELETE_NOW}
        </button>
      </div>

      <AlertDialog open={scheduleOpen} onOpenChange={setScheduleOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            <AlertDialogDescription>
              {scheduledDeletionDialogCopy(view.chicagoDate)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmSchedule();
              }}
              disabled={busy}
            >
              {busy ? 'Scheduling…' : 'Yes, delete my account'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={nowOpen} onOpenChange={setNowOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete now?</AlertDialogTitle>
            <AlertDialogDescription>{DELETE_NOW_WARNING}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmDeleteNow();
              }}
              className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
              disabled={busy}
            >
              {busy ? 'Deleting…' : 'Yes, delete now'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
