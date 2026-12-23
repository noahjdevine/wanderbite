'use client';

import { useState } from 'react';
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
import { deleteAccount } from '@/app/actions/auth';
import { ACCOUNT_DELETION_STARTED } from '@/lib/account/deletion-copy';

export function DeleteAccountSection() {
  const [open, setOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [started, setStarted] = useState(false);

  async function handleConfirm() {
    setIsDeleting(true);
    try {
      const result = await deleteAccount();
      if (result.ok) {
        const pending = result.pending === true;
        if (pending) setStarted(true);
        await createClient().auth.signOut();
        // Sign-out fires SIGNED_OUT, which starts a trip to /signin on a
        // protected page. Home replaces that hop. A pending deletion keeps
        // the same destination and adds the plain confirmation.
        leaveToPublicPage(pending ? '/?account-deletion=started' : '/');
        return;
      }
      // Could set error state and show in UI; for now rely on toast or re-open dialog with message
      setIsDeleting(false);
      setOpen(false);
    } catch {
      setIsDeleting(false);
      setOpen(false);
    }
  }

  return (
    <>
      <section className="mt-12 border-t border-red-200 pt-8">
        <h3 className="text-sm font-semibold uppercase tracking-wider text-red-600 px-1">
          Danger Zone
        </h3>
        <p className="mt-2 text-sm text-muted-foreground px-1">
          Permanently delete your account and all associated data. This cannot be undone.
        </p>
        {started ? (
          <p role="status" className="mt-4 text-sm text-stone-800">
            {ACCOUNT_DELETION_STARTED}
          </p>
        ) : null}
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-4 px-4 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors"
        >
          Delete Account
        </button>
      </section>

      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you sure?</AlertDialogTitle>
            <AlertDialogDescription>
              {started
                ? ACCOUNT_DELETION_STARTED
                : 'This action is permanent and deletes all your data. You will not be able to recover your account or any associated content.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleConfirm();
              }}
              className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
              disabled={isDeleting}
            >
              {isDeleting ? 'Deleting…' : 'Yes, delete my account'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
