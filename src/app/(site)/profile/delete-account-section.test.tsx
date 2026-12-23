import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_STARTED } from '@/lib/account/deletion-copy';

const deleteAccount = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn(async () => ({ error: null })));
const leaveToPublicPage = vi.hoisted(() => vi.fn());

vi.mock('@/app/actions/auth', () => ({
  deleteAccount: () => deleteAccount(),
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signOut } }),
}));

vi.mock('@/lib/auth/sign-out-destination', () => ({
  leaveToPublicPage: (href: string) => leaveToPublicPage(href),
}));

import { DeleteAccountSection } from '@/app/(site)/profile/delete-account-section';

afterEach(() => {
  cleanup();
  deleteAccount.mockReset();
  signOut.mockClear();
  leaveToPublicPage.mockClear();
});

async function confirm() {
  fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, delete my account' }));
}

describe('DeleteAccountSection', () => {
  it('signs out to home with no confirmation when deletion requests are off', async () => {
    deleteAccount.mockResolvedValue({ ok: true });
    render(<DeleteAccountSection />);
    await confirm();
    await waitFor(() => {
      expect(leaveToPublicPage).toHaveBeenCalledWith('/');
    });
    expect(signOut).toHaveBeenCalledOnce();
    expect(screen.queryByText(ACCOUNT_DELETION_STARTED)).toBeNull();
  });

  it('keeps the flag-off permanent copy on the orphaned profile control', () => {
    render(<DeleteAccountSection />);
    expect(
      screen.getByText('Permanently delete your account and all associated data. This cannot be undone.'),
    ).toBeTruthy();
  });

  it('signs out through the same path and shows the confirmation when a request was recorded', async () => {
    deleteAccount.mockResolvedValue({ ok: true, pending: true });
    let releaseSignOut: () => void = () => undefined;
    signOut.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSignOut = () => resolve({ error: null });
        }),
    );
    render(<DeleteAccountSection />);
    await confirm();
    expect(await screen.findByText(ACCOUNT_DELETION_STARTED)).toBeTruthy();
    releaseSignOut();
    await waitFor(() => {
      expect(leaveToPublicPage).toHaveBeenCalledWith('/?account-deletion=started');
    });
    expect(signOut).toHaveBeenCalledOnce();
  });
});
