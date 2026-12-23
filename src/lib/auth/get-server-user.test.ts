import { beforeEach, describe, expect, it, vi } from 'vitest';

const getUser = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn(async () => ({ error: null })));
const pending = vi.hoisted(() => vi.fn(async (_userId?: unknown) => false));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser, signOut } }),
}));

vi.mock('@/lib/account/deletion-request', () => ({
  isDeletionPending: (userId: string) => pending(userId),
}));

import { getServerUser } from '@/lib/auth/get-server-user';
import { requireUser } from '@/lib/auth/require-user';

const USER = {
  id: '616a0000-0000-4000-8000-000000000001',
  email: 'member@example.com',
};

beforeEach(() => {
  getUser.mockReset();
  signOut.mockClear();
  pending.mockReset();
  pending.mockResolvedValue(false);
});

describe('getServerUser deletion pending', () => {
  it('returns the session when deletion is not pending', async () => {
    getUser.mockResolvedValue({ data: { user: USER } });
    await expect(getServerUser()).resolves.toBe(USER);
    expect(pending).toHaveBeenCalledWith(USER.id);
    expect(signOut).not.toHaveBeenCalled();
    await expect(requireUser()).resolves.toEqual({
      ok: true,
      userId: USER.id,
      email: USER.email,
    });
  });

  it('signs out and reports signed out when deletion is pending', async () => {
    getUser.mockResolvedValue({ data: { user: USER } });
    pending.mockResolvedValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(getServerUser()).resolves.toBeNull();
    expect(signOut).toHaveBeenCalled();
    await expect(requireUser()).resolves.toEqual({ ok: false, error: 'You must be signed in.' });
  });

  it('does not look up deletion when there is no session', async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    await expect(getServerUser()).resolves.toBeNull();
    expect(pending).not.toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
  });
});
