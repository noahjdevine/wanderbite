import { describe, expect, it } from 'vitest';
import {
  DELETE_NOW_WARNING,
  scheduledDeletionDialogCopy,
  scheduledDeletionNotice,
  undoConfirmationCopy,
} from '@/lib/account/deletion-copy';

describe('deletion copy', () => {
  it('puts the Chicago date and undo on the scheduled notice', () => {
    expect(scheduledDeletionNotice('Jan 14, 2027')).toBe(
      'Your account will be deleted on Jan 14, 2027. Changed your mind? Keep my account.',
    );
    expect(scheduledDeletionDialogCopy('Jan 14, 2027')).toContain('Jan 14, 2027');
    expect(scheduledDeletionDialogCopy('Jan 14, 2027')).toContain('undo');
    expect(scheduledDeletionDialogCopy('Jan 14, 2027')).not.toContain('cannot be undone');
  });

  it('keeps cannot be undone on the Delete now warning', () => {
    expect(DELETE_NOW_WARNING).toContain('cannot be undone');
    expect(DELETE_NOW_WARNING).toContain('remaining paid time');
  });

  it('says the subscription stays cancelled when renewal was already off', () => {
    expect(
      undoConfirmationCopy({ renewalWasOffBefore: true, subscriptionEnded: false }),
    ).toContain('stays cancelled');
    expect(
      undoConfirmationCopy({ renewalWasOffBefore: false, subscriptionEnded: true }),
    ).toContain('cannot be restored');
  });

  it('says the account is kept and renewal is not back on yet when restore is still owed', () => {
    expect(
      undoConfirmationCopy({
        renewalWasOffBefore: false,
        subscriptionEnded: false,
        renewalRestorePending: true,
      }),
    ).toBe(
      'Your account is kept. Renewal is not back on yet. We will keep trying. Check Manage billing.',
    );
  });
});
