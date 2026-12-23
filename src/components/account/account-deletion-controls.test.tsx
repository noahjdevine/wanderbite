import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduledDeletionNotice } from '@/lib/account/deletion-copy';

const deleteAccount = vi.hoisted(() => vi.fn());
const deleteAccountNow = vi.hoisted(() => vi.fn());
const keepMyAccount = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn(async () => ({ error: null })));
const leaveToPublicPage = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());

vi.mock('@/app/actions/auth', () => ({
  deleteAccount: () => deleteAccount(),
  deleteAccountNow: () => deleteAccountNow(),
  keepMyAccount: () => keepMyAccount(),
}));

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signOut } }),
}));

vi.mock('@/lib/auth/sign-out-destination', () => ({
  leaveToPublicPage: (href: string) => leaveToPublicPage(href),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh }),
}));

import { AccountDeletionControls } from '@/components/account/account-deletion-controls';

afterEach(() => {
  cleanup();
  deleteAccount.mockReset();
  deleteAccountNow.mockReset();
  keepMyAccount.mockReset();
  signOut.mockClear();
  leaveToPublicPage.mockClear();
  refresh.mockClear();
});

describe('AccountDeletionControls', () => {
  it('stays signed in and shows the dated notice after a scheduled delete', async () => {
    deleteAccount.mockResolvedValue({
      ok: true,
      pending: true,
      scheduled: true,
      scheduledFor: '2027-01-15T03:00:00.000Z',
      chicagoDate: 'Jan 14, 2027',
      locked: false,
    });
    render(
      <AccountDeletionControls
        initial={{ chicagoDate: null, scheduled: false, renewalWasOffBefore: false }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete Account' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, delete my account' }));
    expect(await screen.findByText(scheduledDeletionNotice('Jan 14, 2027'))).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    expect(leaveToPublicPage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Keep my account' })).toBeTruthy();
  });

  it('signs out after Delete now', async () => {
    deleteAccountNow.mockResolvedValue({
      ok: true,
      pending: true,
      scheduled: true,
      scheduledFor: '2026-12-23T18:00:00.000Z',
      chicagoDate: 'Dec 23, 2026',
      locked: true,
    });
    render(
      <AccountDeletionControls
        initial={{ chicagoDate: null, scheduled: false, renewalWasOffBefore: false }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete now' }));
    expect(await screen.findByText(/cannot be undone/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, delete now' }));
    await waitFor(() => {
      expect(signOut).toHaveBeenCalledOnce();
    });
    expect(leaveToPublicPage).toHaveBeenCalledWith('/');
  });
});
