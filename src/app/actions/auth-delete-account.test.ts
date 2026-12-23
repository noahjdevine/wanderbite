import { beforeEach, describe, expect, it, vi } from 'vitest';

const getUser = vi.hoisted(() => vi.fn());
const deleteUser = vi.hoisted(() => vi.fn());
const cleanup = vi.hoisted(() => vi.fn());
const enabled = vi.hoisted(() => vi.fn(() => false));
const requestOwn = vi.hoisted(() => vi.fn());
const finish = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    rpc: vi.fn(),
  }),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({ auth: { admin: { deleteUser } } }),
}));

vi.mock('@/lib/boost/receipt-retention', () => ({
  cleanupMemberReceiptObjects: (...args: unknown[]) => cleanup(...args),
}));

vi.mock('@/lib/boost/receipt-admin', () => ({
  memberReceiptCleanupPort: () => ({}),
}));

vi.mock('@/lib/account/deletion-request', () => ({
  deletionRequestsEnabled: () => enabled(),
  requestOwnAccountDeletion: (...args: unknown[]) => requestOwn(...args),
  markOwnDeletionDeleteNow: vi.fn(),
}));

vi.mock('@/lib/account/deletion-schedule', () => ({
  finishDeletionRequest: (...args: unknown[]) => finish(...args),
  undoScheduledDeletion: vi.fn(),
}));

import { deleteAccount } from '@/app/actions/auth';

const USER = { id: '616a0000-0000-4000-8000-000000000001', email: 'member@example.com' };

beforeEach(() => {
  getUser.mockReset();
  deleteUser.mockReset();
  cleanup.mockReset();
  enabled.mockReset();
  requestOwn.mockReset();
  finish.mockReset();
  enabled.mockReturnValue(false);
  getUser.mockResolvedValue({ data: { user: USER }, error: null });
  cleanup.mockResolvedValue({ ok: true });
  deleteUser.mockResolvedValue({ error: null });
});

describe('deleteAccount', () => {
  it('hard-deletes and writes no request while the flag is off', async () => {
    await expect(deleteAccount()).resolves.toEqual({ ok: true });
    expect(requestOwn).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(deleteUser).toHaveBeenCalledWith(USER.id);
  });

  it('schedules deletion and deletes nothing while the flag is on', async () => {
    enabled.mockReturnValue(true);
    requestOwn.mockResolvedValue({ ok: true, id: USER.id });
    finish.mockResolvedValue({
      ok: true,
      scheduledFor: '2027-01-15T03:00:00.000Z',
      mode: 'period_end',
      locked: false,
    });
    await expect(deleteAccount()).resolves.toEqual({
      ok: true,
      pending: true,
      scheduled: true,
      scheduledFor: '2027-01-15T03:00:00.000Z',
      chicagoDate: 'Jan 14, 2027',
      locked: false,
    });
    expect(requestOwn).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith({ userId: USER.id, deleteNow: false });
    expect(cleanup).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('makes no Stripe schedule call while the flag is off', async () => {
    await expect(deleteAccount()).resolves.toEqual({ ok: true });
    expect(finish).not.toHaveBeenCalled();
  });

  it('does not delete when the signed-in check fails', async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: { message: 'no' } });
    await expect(deleteAccount()).resolves.toEqual({
      ok: false,
      error: 'You must be signed in to delete your account.',
    });
    expect(requestOwn).not.toHaveBeenCalled();
    expect(deleteUser).not.toHaveBeenCalled();
  });
});
