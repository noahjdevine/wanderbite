import { afterEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({ rpc }),
}));

import {
  DELETION_PENDING_AI_REQUEST_ID,
  deletionBlocksNewWork,
  deletionWorkDecision,
  deletionGate,
  deletionPendingAiRefusal,
  deletionRequestsEnabled,
  deletionSkipCount,
  isDeletionPending,
  readOwnPendingAccountDeletion,
  requestOwnAccountDeletion,
  resetDeletionSkipCountForTests,
} from '@/lib/account/deletion-request';

const USER = '616a0000-0000-4000-8000-000000000001';

afterEach(() => {
  delete process.env.G16_DELETION_REQUESTS_ENABLED;
  rpc.mockReset();
  resetDeletionSkipCountForTests();
});

describe('deletionRequestsEnabled', () => {
  it('is on only for the exact string true', () => {
    expect(deletionRequestsEnabled(undefined)).toBe(false);
    expect(deletionRequestsEnabled('')).toBe(false);
    expect(deletionRequestsEnabled('TRUE')).toBe(false);
    expect(deletionRequestsEnabled('true ')).toBe(false);
    expect(deletionRequestsEnabled('true')).toBe(true);
  });
});

describe('deletionGate', () => {
  it('does not query while the flag is off', async () => {
    await expect(deletionGate(USER)).resolves.toBe('clear');
    await expect(isDeletionPending(USER)).resolves.toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('reads an open request and a clear member', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(isDeletionPending(USER)).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith('account_deletion_is_pending', { p_user_id: USER });

    rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(isDeletionPending(USER)).resolves.toBe(false);
  });

  it('reports a lookup error as unavailable and does not call that pending', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'relation missing' } });
    await expect(deletionGate(USER)).resolves.toBe('unavailable');
    await expect(isDeletionPending(USER)).resolves.toBe(false);
  });
});

describe('deletionBlocksNewWork', () => {
  it('skips and counts a pending member without throwing', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rpc.mockResolvedValue({ data: true, error: null });
    await expect(deletionBlocksNewWork(USER, 'credit-issue')).resolves.toBe(true);
    await expect(deletionBlocksNewWork(USER, 'credit-issue')).resolves.toBe(true);
    expect(deletionSkipCount()).toBe(2);
    expect(warn).toHaveBeenCalledWith(
      '[account-deletion] skip',
      expect.objectContaining({
        scope: 'credit-issue',
        userId: USER,
        count: 2,
        reason: 'deletion_pending',
      }),
    );
    warn.mockRestore();
  });

  it('does not skip a clear member', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    rpc.mockResolvedValue({ data: false, error: null });
    await expect(deletionBlocksNewWork(USER, 'rollover')).resolves.toBe(false);
    expect(deletionSkipCount()).toBe(0);
  });

  it('refuses provider work when the lookup fails, and logs that apart from a skip', async () => {
    process.env.G16_DELETION_REQUESTS_ENABLED = 'true';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    await expect(deletionWorkDecision(USER, 'credit-issue')).resolves.toBe('unavailable');
    await expect(deletionBlocksNewWork(USER, 'ai-provider')).resolves.toBe(true);
    expect(deletionSkipCount()).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      '[account-deletion] lookup unavailable',
      expect.objectContaining({
        scope: 'credit-issue',
        userId: USER,
        reason: 'deletion_lookup_unavailable',
      }),
    );
    warn.mockRestore();
  });
});

describe('member request RPC', () => {
  it('returns the id and the same id on a second confirm', async () => {
    const member = {
      rpc: vi
        .fn()
        .mockResolvedValueOnce({ data: USER, error: null })
        .mockResolvedValueOnce({ data: USER, error: null }),
    };
    await expect(requestOwnAccountDeletion(member)).resolves.toEqual({ ok: true, id: USER });
    await expect(requestOwnAccountDeletion(member)).resolves.toEqual({ ok: true, id: USER });
    expect(member.rpc).toHaveBeenCalledWith('request_account_deletion');
    expect(member.rpc.mock.calls[0]).toHaveLength(1);
  });

  it('rejects a missing session result and an unreadable row', async () => {
    await expect(
      requestOwnAccountDeletion({ rpc: async () => ({ data: null, error: { message: 'no' } }) }),
    ).resolves.toEqual({ ok: false, error: 'Could not record account deletion.' });
    await expect(
      readOwnPendingAccountDeletion({
        rpc: async () => ({ data: [{ id: USER, status: 'completed', requested_at: '2026-11-30' }], error: null }),
      }),
    ).resolves.toEqual({ ok: false, error: 'Could not read account deletion.' });
  });

  it('reads only a pending row', async () => {
    const read = await readOwnPendingAccountDeletion({
      rpc: async () => ({
        data: [{ id: USER, status: 'pending', requested_at: '2026-11-30T00:00:00.000Z' }],
        error: null,
      }),
    });
    expect(read).toEqual({
      ok: true,
      request: {
        id: USER,
        status: 'pending',
        requestedAt: '2026-11-30T00:00:00.000Z',
        scheduledFor: null,
        mode: null,
        renewalWasOffBefore: null,
        stripeSync: null,
        confirmedAt: null,
      },
    });
    await expect(
      readOwnPendingAccountDeletion({ rpc: async () => ({ data: [], error: null }) }),
    ).resolves.toEqual({ ok: true, request: null });
  });
});

describe('deletionPendingAiRefusal', () => {
  it('does not acquire a reserve', () => {
    expect(deletionPendingAiRefusal()).toMatchObject({
      acquired: false,
      deny_reason: 'deletion_pending',
      request_id: DELETION_PENDING_AI_REQUEST_ID,
      status: 'denied',
    });
  });
});
