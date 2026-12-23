import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chicagoMonthStart, dailyRunKey, issueItemStatus } from '@/lib/cron-period';
import type { Json } from '@/types/database.types';

const decision = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<'clear' | 'pending' | 'unavailable'> => 'clear'),
);

vi.mock('@/lib/account/deletion-request', async () => {
  const actual = await vi.importActual<typeof import('@/lib/account/deletion-request')>(
    '@/lib/account/deletion-request',
  );
  return {
    ...actual,
    deletionWorkDecision: (userId: string, scope: string) => decision(userId, scope),
    deletionBlocksNewWork: async (userId: string, scope: string) =>
      (await decision(userId, scope)) !== 'clear',
  };
});

import { DELETION_PENDING_AI_REQUEST_ID } from '@/lib/account/deletion-request';
import { rpcAiLoadResultPayload, rpcAiReserve } from '@/lib/ai-budget/rpcs';
import { generateMonthlyChallengeForUser } from '@/lib/challenges/generate';
import {
  CREDIT_CATCHUP_JOB,
  issueCreditCatchup,
  type CreditCatchupLease,
} from '@/lib/challenges/issue-credit-catchup';
import { revealMonthlyChallengeForUser } from '@/lib/challenges/reveal';
import {
  ROLLOVER_JOB,
  rolloverCredits,
  type RolloverLease,
} from '@/lib/challenges/rollover-credits';
import { recordVerifiedVisitProgress } from '@/lib/progression/record-visit';

const ROOT = path.resolve(__dirname, '../../..');
const USER = '616a0000-0000-4000-8000-000000000001';
const OTHER = '616a0000-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-01T05:30:00.000Z');

function creditLease(): CreditCatchupLease & {
  items: Map<string, { status: string; error: string | null }>;
  finished: boolean;
  failed: string | null;
} {
  const items = new Map<string, { status: string; error: string | null }>();
  const lease = {
    checkpoint: null as Json | null,
    items,
    finished: false,
    failed: null as string | null,
    async guardPeriod() {
      return true;
    },
    async renew() {
      return true;
    },
    async record(itemKey: string, status: 'pending' | 'succeeded' | 'skipped' | 'failed', error?: string | null) {
      items.set(itemKey, { status, error: error ?? null });
      return true;
    },
    async listPending() {
      return [...items.entries()]
        .filter(([, row]) => row.status === 'pending')
        .map(([itemKey]) => ({ itemKey }));
    },
    async fail(error: string) {
      lease.failed = error;
    },
    async finishClear() {
      lease.finished = true;
    },
  };
  return lease;
}

function rolloverLease(): RolloverLease & {
  items: Map<string, { status: string; error: string | null }>;
  finished: boolean;
  failed: string | null;
} {
  const items = new Map<string, { status: string; error: string | null }>();
  const lease = {
    checkpoint: null as Json | null,
    items,
    finished: false,
    failed: null as string | null,
    async guardPeriod() {
      return true;
    },
    async renew() {
      return true;
    },
    async record(itemKey: string, status: 'pending' | 'succeeded' | 'skipped' | 'failed', error?: string | null) {
      items.set(itemKey, { status, error: error ?? null });
      return true;
    },
    async listPending() {
      return [...items.entries()]
        .filter(([, row]) => row.status === 'pending')
        .map(([itemKey]) => ({ itemKey }));
    },
    async fail(error: string) {
      lease.failed = error;
    },
    async finishClear() {
      lease.finished = true;
    },
  };
  return lease;
}

beforeEach(() => {
  decision.mockReset();
  decision.mockResolvedValue('clear');
});

describe('deletion guards on Chicago-month credit paths', () => {
  it('keeps the Chicago month and the UTC run key', () => {
    expect(chicagoMonthStart(NOW)).toBe('2026-11-01');
    expect(dailyRunKey(CREDIT_CATCHUP_JOB, NOW)).toBe(`${CREDIT_CATCHUP_JOB}:2026-12-01`);
    expect(issueItemStatus({ ok: false, reason: 'deletion_pending' })).toBe('skipped');
  });

  it('skips a pending member and still issues the other', async () => {
    decision.mockImplementation(async (...args: unknown[]) => (args[0] === USER ? 'pending' : 'clear'));
    const issued: string[] = [];
    const lease = creditLease();
    await issueCreditCatchup({
      now: NOW,
      runKey: dailyRunKey(CREDIT_CATCHUP_JOB, NOW),
      listProfiles: async (query) => (query.afterId == null ? [{ id: USER }, { id: OTHER }] : []),
      issuePeriodCredits: async (userId) => {
        issued.push(userId);
        return 'created';
      },
      lease,
    });
    expect(issued).toEqual([OTHER]);
    expect(lease.items.get(USER)).toEqual({ status: 'skipped', error: 'deletion_pending' });
    expect(lease.items.get(OTHER)?.status).toBe('succeeded');
    expect(lease.finished).toBe(true);
    expect(lease.failed).toBeNull();
  });

  it('records a credit-issue lookup error as failed, not skipped', async () => {
    decision.mockResolvedValue('unavailable');
    const issued: string[] = [];
    const lease = creditLease();
    await issueCreditCatchup({
      now: NOW,
      runKey: dailyRunKey(CREDIT_CATCHUP_JOB, NOW),
      listProfiles: async (query) => (query.afterId == null ? [{ id: USER }] : []),
      issuePeriodCredits: async (userId) => {
        issued.push(userId);
        return 'created';
      },
      lease,
    });
    expect(issued).toEqual([]);
    expect(lease.items.get(USER)).toEqual({
      status: 'failed',
      error: 'deletion_lookup_unavailable',
    });
    expect(lease.finished).toBe(true);
  });

  it('still issues a scheduled member whose deletion lookup is clear', async () => {
    decision.mockResolvedValue('clear');
    const issued: string[] = [];
    const lease = creditLease();
    await issueCreditCatchup({
      now: NOW,
      runKey: dailyRunKey(CREDIT_CATCHUP_JOB, NOW),
      listProfiles: async (query) => {
        expect(query.subscriptionStatus).toBe('active');
        expect(query.workflowVersion).toBe('credits');
        return query.afterId == null ? [{ id: USER }] : [];
      },
      issuePeriodCredits: async (userId) => {
        issued.push(userId);
        return 'created';
      },
      lease,
    });
    expect(issued).toEqual([USER]);
    expect(lease.items.get(USER)?.status).toBe('succeeded');
  });

  it('still rolls a scheduled member whose deletion lookup is clear', async () => {
    decision.mockResolvedValue('clear');
    const rolled: string[] = [];
    const lease = rolloverLease();
    await rolloverCredits({
      now: NOW,
      runKey: dailyRunKey(ROLLOVER_JOB, NOW),
      listProfiles: async (query) => {
        expect(query.subscriptionStatus).toBe('active');
        expect(query.workflowVersion).toBe('credits');
        return query.afterId == null ? [{ id: USER }] : [];
      },
      rolloverUser: async (userId) => {
        rolled.push(userId);
        return { outcome: 'rolled', exceptionInserted: false };
      },
      notifyOperator: async () => undefined,
      lease,
    });
    expect(rolled).toEqual([USER]);
    expect(lease.items.get(USER)?.status).toBe('succeeded');
  });

  it('issues both members when neither deletion is pending', async () => {
    const issued: string[] = [];
    const lease = creditLease();
    await issueCreditCatchup({
      now: NOW,
      runKey: dailyRunKey(CREDIT_CATCHUP_JOB, NOW),
      listProfiles: async (query) => (query.afterId == null ? [{ id: USER }, { id: OTHER }] : []),
      issuePeriodCredits: async (userId, period) => {
        issued.push(`${userId}:${period}`);
        return 'created';
      },
      lease,
    });
    expect(issued).toEqual([
      `${USER}:${chicagoMonthStart(NOW)}`,
      `${OTHER}:${chicagoMonthStart(NOW)}`,
    ]);
    expect(lease.failed).toBeNull();
  });

  it('skips rollover for a pending member and still rolls the other', async () => {
    decision.mockImplementation(async (...args: unknown[]) => (args[0] === USER ? 'pending' : 'clear'));
    const rolled: string[] = [];
    const lease = rolloverLease();
    await rolloverCredits({
      now: NOW,
      runKey: dailyRunKey(ROLLOVER_JOB, NOW),
      listProfiles: async (query) => (query.afterId == null ? [{ id: USER }, { id: OTHER }] : []),
      rolloverUser: async (userId) => {
        rolled.push(userId);
        return { outcome: 'rolled', exceptionInserted: false };
      },
      notifyOperator: async () => undefined,
      lease,
    });
    expect(rolled).toEqual([OTHER]);
    expect(lease.items.get(USER)).toEqual({ status: 'skipped', error: 'deletion_pending' });
    expect(lease.items.get(OTHER)?.status).toBe('succeeded');
    expect(lease.finished).toBe(true);
    expect(lease.failed).toBeNull();
  });

  it('records a rollover lookup error as failed, not skipped', async () => {
    decision.mockResolvedValue('unavailable');
    const rolled: string[] = [];
    const lease = rolloverLease();
    await rolloverCredits({
      now: NOW,
      runKey: dailyRunKey(ROLLOVER_JOB, NOW),
      listProfiles: async (query) => (query.afterId == null ? [{ id: USER }] : []),
      rolloverUser: async (userId) => {
        rolled.push(userId);
        return { outcome: 'rolled', exceptionInserted: false };
      },
      notifyOperator: async () => undefined,
      lease,
    });
    expect(rolled).toEqual([]);
    expect(lease.items.get(USER)).toEqual({
      status: 'failed',
      error: 'deletion_lookup_unavailable',
    });
    expect(lease.finished).toBe(true);
  });
});

describe('assignment and provider guards', () => {
  it('returns before assignment when deletion is pending', async () => {
    decision.mockResolvedValue('pending');
    const assigned = await generateMonthlyChallengeForUser(USER);
    const revealed = await revealMonthlyChallengeForUser(USER, { summary: 'note' });
    expect(assigned).toMatchObject({ ok: false, reason: 'deletion_pending' });
    expect(revealed).toMatchObject({ ok: false, reason: 'deletion_pending' });
    expect(decision).toHaveBeenCalledWith(USER, 'challenge-assignment');
    expect(decision).toHaveBeenCalledWith(USER, 'challenge-reveal');
  });

  it('returns a failed assignment reason when the deletion lookup is unavailable', async () => {
    decision.mockResolvedValue('unavailable');
    const assigned = await generateMonthlyChallengeForUser(USER);
    const revealed = await revealMonthlyChallengeForUser(USER, { summary: 'note' });
    expect(assigned).toMatchObject({ ok: false, reason: 'deletion_lookup_unavailable' });
    expect(revealed).toMatchObject({ ok: false, reason: 'deletion_lookup_unavailable' });
    expect(issueItemStatus(assigned)).toBe('failed');
  });

  it('does not use the deletion reason when the member is clear', async () => {
    decision.mockResolvedValue('clear');
    const assigned = await generateMonthlyChallengeForUser(USER);
    expect(assigned.ok).toBe(false);
    if (!assigned.ok) expect(assigned.reason).not.toBe('deletion_pending');
  });

  it('refuses an AI reserve for a pending member and does not load that sentinel', async () => {
    decision.mockImplementation(async (...args: unknown[]) =>
      args[1] === 'ai-provider' ? 'pending' : 'clear',
    );
    const reserved = await rpcAiReserve({
      accountTier: 'paid',
      configVersionId: 'config',
      featureClass: 'optional',
      idempotencyKey: 'key',
      modelId: 'claude-haiku-4-5-20251001',
      priceVersionId: 'price',
      provider: 'anthropic',
      usageUnits: { input: 1 },
      userId: USER,
    });
    expect(reserved).toMatchObject({
      acquired: false,
      deny_reason: 'deletion_pending',
      request_id: DELETION_PENDING_AI_REQUEST_ID,
    });
    await expect(rpcAiLoadResultPayload(DELETION_PENDING_AI_REQUEST_ID)).resolves.toBeNull();
  });

  it('does not refuse a guest reserve as a member deletion', async () => {
    decision.mockResolvedValue('pending');
    await expect(
      rpcAiReserve({
        accountTier: 'guest',
        configVersionId: 'config',
        featureClass: 'guest',
        idempotencyKey: 'key',
        modelId: 'whisper-1',
        priceVersionId: 'price',
        provider: 'openai',
        usageUnits: { audio_seconds: 30 },
        userId: null,
      }),
    ).rejects.toThrow(/SUPABASE/);
    expect(decision).not.toHaveBeenCalled();
  });

  it('records a progression lookup error as a failure, not deletion_pending', async () => {
    const rpc = vi.fn(async () => ({
      data: { events: [{ id: 'e' }], milestones: [], entries: [] },
      error: null,
    }));
    decision.mockResolvedValue('unavailable');
    await expect(recordVerifiedVisitProgress({ rpc }, 'redemption-1', USER)).resolves.toEqual({
      status: 'error',
      counts: { events: 0, milestones: 0, entries: 0 },
      reason: 'deletion_lookup_unavailable',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('skips the progression ledger for a pending member and still records otherwise', async () => {
    const rpc = vi.fn(async () => ({
      data: { events: [{ id: 'e' }], milestones: [], entries: [] },
      error: null,
    }));
    decision.mockResolvedValue('pending');
    await expect(recordVerifiedVisitProgress({ rpc }, 'redemption-1', USER)).resolves.toEqual({
      status: 'skipped',
      counts: { events: 0, milestones: 0, entries: 0 },
      reason: 'deletion_pending',
    });
    expect(rpc).not.toHaveBeenCalled();

    decision.mockResolvedValue('clear');
    await expect(recordVerifiedVisitProgress({ rpc }, 'redemption-1', USER)).resolves.toMatchObject({
      status: 'recorded',
    });
    expect(rpc).toHaveBeenCalledOnce();
  });
});

describe('guard wiring', () => {
  it('checks deletion before the version-bound credit RPC and before Azure', () => {
    const route = readFileSync(
      path.join(ROOT, 'src/app/api/cron/issue-version-bound-challenges/route.ts'),
      'utf8',
    );
    const scan = readFileSync(path.join(ROOT, 'src/app/actions/partner-bill-scan.ts'), 'utf8');
    const middleware = readFileSync(path.join(ROOT, 'src/lib/supabase/middleware.ts'), 'utf8');
    expect(route.indexOf('deletionWorkDecision')).toBeLessThan(route.indexOf("rpc('issue_period_credits'"));
    expect(route).toContain("ctx.record(item.itemKey, 'failed', 'deletion_lookup_unavailable')");
    expect(scan.indexOf('deletionBlocksNewWork')).toBeLessThan(scan.indexOf('readAzurePrebuiltReceipt'));
    expect(middleware).toContain('isPublicPath(pathname) && !hasSessionCookie');
    expect(middleware).not.toContain('deletionBlocksNewWork');
    expect(middleware).not.toContain('isDeletionPending');
  });
});
