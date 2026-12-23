/** Shown after a flag-on delete. The hard-delete path does not use this sentence. */
export const ACCOUNT_DELETION_STARTED = "We've started deleting your account.";

export const ACCOUNT_DELETION_SCHEDULE_FAILED =
  "We couldn't schedule your deletion. Please try again.";

export const ACCOUNT_DELETION_UNDO_REFUSED =
  'This account can no longer be kept. The deletion date has passed.';

export const ACCOUNT_DELETION_KEEP = 'Keep my account';

export const ACCOUNT_DELETION_DELETE_NOW = 'Delete now';

export function scheduledDeletionNotice(chicagoDate: string): string {
  return `Your account will be deleted on ${chicagoDate}. Changed your mind? Keep my account.`;
}

export function scheduledDeletionDialogCopy(chicagoDate: string | null): string {
  if (chicagoDate) {
    return `Your account will be deleted on ${chicagoDate}. You can undo this until then. Renewal stops so you are not charged again.`;
  }
  return 'Your account will be deleted at the end of your current billing period, or in 7 days if you have no live subscription. You can undo this until then. Renewal stops so you are not charged again.';
}

export const DELETE_NOW_WARNING =
  'You lose any remaining paid time. The account is deleted right away. This cannot be undone.';

export function undoConfirmationCopy(input: {
  renewalWasOffBefore: boolean;
  subscriptionEnded: boolean;
  renewalRestorePending?: boolean;
}): string {
  if (input.renewalRestorePending) {
    return 'Your account is kept. Renewal is not back on yet. We will keep trying. Check Manage billing.';
  }
  if (input.subscriptionEnded) {
    return 'Your account is kept. The subscription has already ended and cannot be restored.';
  }
  if (input.renewalWasOffBefore) {
    return 'Your account is kept. The subscription stays cancelled, as you chose earlier.';
  }
  return 'Your account is kept. Renewal is on again.';
}
