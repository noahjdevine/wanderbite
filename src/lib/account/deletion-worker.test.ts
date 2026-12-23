import { describe, expect, it, vi } from 'vitest';
import {
  processClaimedDeletion,
  runAccountDeletionWorker,
  type DeletionWorkerStore,
  type DueDeletionRow,
} from '@/lib/account/deletion-worker';
import type { DeletionStripePort, StripeSubscriptionSnapshot } from '@/lib/account/deletion-schedule';

const USER = '616c0000-0000-4000-8000-000000000001';
const REQUEST = '616c0000-0000-4000-8000-000000000099';
const RECEIPT = `${USER}/616c0000-0000-4000-8000-0000000000aa`;

vi.mock('@/lib/stripe', () => ({
  getStripe: () => {
    throw new Error('live Stripe must not be called');
  },
}));

function due(overrides: Partial<DueDeletionRow> = {}): DueDeletionRow {
  return {
    id: REQUEST,
    user_id: USER,
    status: 'pending',
    last_step: null,
    attempts: 0,
    scheduled_for: '2026-12-23T18:00:00.000Z',
    stripe_subscription_id: 'sub_1',
    stripe_sync: 'synced',
    ...overrides,
  };
}

function fakeStore(overrides: Partial<DeletionWorkerStore> = {}): DeletionWorkerStore & {
  steps: string[];
  failed: string[];
  completed: string[];
  removed: string[];
  order: string[];
} {
  const steps: string[] = [];
  const failed: string[] = [];
  const completed: string[] = [];
  const removed: string[] = [];
  const order: string[] = [];
  const store: DeletionWorkerStore & {
    steps: string[];
    failed: string[];
    completed: string[];
    removed: string[];
    order: string[];
  } = {
    steps,
    failed,
    completed,
    removed,
    order,
    async listDue() {
      return [due()];
    },
    async claim() {
      return true;
    },
    async recordStep(_id, step) {
      steps.push(step);
      return true;
    },
    async fail(_id, error) {
      failed.push(error);
      return true;
    },
    async complete(id) {
      completed.push(id);
      return true;
    },
    async leftoverCount() {
      return 0;
    },
    async sweepDrawings() {},
    async applyDatabase() {
      order.push('database');
      return true;
    },
    async revokeSessions() {
      order.push('sessions');
      return true;
    },
    async listReceiptPaths() {
      return [RECEIPT];
    },
    async listReceiptPrefix() {
      return [RECEIPT];
    },
    async removeReceipts(paths) {
      order.push('storage');
      removed.push(...paths);
      return true;
    },
    async scrambleAuth() {
      order.push('auth');
      return true;
    },
    async loadStripeIds() {
      return { subscriptionId: 'sub_1', customerId: 'cus_1' };
    },
    ...overrides,
  };
  return store;
}

function fakeStripe(
  current: StripeSubscriptionSnapshot | null = {
    id: 'sub_1',
    status: 'canceled',
    cancel_at_period_end: true,
    cancel_at: null,
    trial_end: null,
  },
): DeletionStripePort & { cancels: string[] } {
  const cancels: string[] = [];
  let live = current;
  return {
    cancels,
    async retrieve() {
      return live;
    },
    async update() {
      if (!live) throw new Error('missing');
      return live;
    },
    async cancel(id) {
      cancels.push(id);
      if (live) live = { ...live, status: 'canceled' };
    },
  };
}

describe('runAccountDeletionWorker', () => {
  it('does nothing when the flag is off', async () => {
    const store = fakeStore();
    const result = await runAccountDeletionWorker({
      enabled: false,
      store,
      stripe: fakeStripe(),
    });
    expect(result).toEqual({
      processed: 0,
      completed: 0,
      failed: 0,
      skipped: 0,
      leftovers: 0,
    });
    expect(store.completed).toHaveLength(0);
  });

  it('claims a due request, removes storage before database rows, and scrambles auth last', async () => {
    const store = fakeStore();
    const stripe = fakeStripe({
      id: 'sub_1',
      status: 'active',
      cancel_at_period_end: false,
      cancel_at: null,
      trial_end: null,
    });
    const result = await runAccountDeletionWorker({
      enabled: true,
      store,
      stripe,
    });
    expect(result.completed).toBe(1);
    expect(stripe.cancels).toEqual(['sub_1']);
    expect(store.removed).toEqual([RECEIPT]);
    expect(store.order).toEqual(['sessions', 'storage', 'database', 'auth']);
    expect(store.steps).toEqual(['sessions', 'stripe', 'storage', 'database', 'auth']);
  });

  it('does not process a request the claim lost', async () => {
    const store = fakeStore({
      async claim() {
        return false;
      },
    });
    const result = await runAccountDeletionWorker({
      enabled: true,
      store,
      stripe: fakeStripe(),
    });
    expect(result.skipped).toBe(1);
    expect(store.completed).toHaveLength(0);
    expect(store.order).toHaveLength(0);
  });
});

describe('processClaimedDeletion resume', () => {
  it('resumes after a storage failure without repeating finished steps', async () => {
    let storageCalls = 0;
    const store = fakeStore();
    store.removeReceipts = async () => {
      storageCalls += 1;
      store.order.push('storage');
      return storageCalls > 1;
    };
    const first = await processClaimedDeletion({
      row: due({ status: 'in_progress' }),
      store,
      stripe: fakeStripe(),
    });
    expect(first).toBe('failed');
    expect(store.steps).toEqual(['sessions', 'stripe']);
    expect(store.order).toEqual(['sessions', 'storage']);

    const second = await processClaimedDeletion({
      row: due({ status: 'failed', last_step: 'stripe', attempts: 2 }),
      store,
      stripe: fakeStripe(),
    });
    expect(second).toBe('completed');
    expect(store.order).toEqual(['sessions', 'storage', 'storage', 'database', 'auth']);
    expect(store.completed).toEqual([REQUEST]);
  });

  it('resumes after a database failure and treats a later auth retry as done', async () => {
    let databaseCalls = 0;
    const store = fakeStore();
    store.applyDatabase = async () => {
      databaseCalls += 1;
      store.order.push('database');
      return databaseCalls > 1;
    };
    await processClaimedDeletion({
      row: due({ status: 'in_progress' }),
      store,
      stripe: fakeStripe(),
    });
    expect(store.steps).toEqual(['sessions', 'stripe', 'storage']);

    const second = await processClaimedDeletion({
      row: due({ last_step: 'storage', attempts: 2 }),
      store,
      stripe: fakeStripe(),
    });
    expect(second).toBe('completed');
    expect(store.order.filter((step) => step === 'storage')).toHaveLength(1);
  });

  it('resumes after auth removal fails', async () => {
    let authCalls = 0;
    const store = fakeStore();
    store.scrambleAuth = async () => {
      authCalls += 1;
      store.order.push('auth');
      return authCalls > 1;
    };
    await processClaimedDeletion({
      row: due({ status: 'in_progress' }),
      store,
      stripe: fakeStripe(),
    });
    expect(store.failed[0]).toMatch(/auth/);
    const second = await processClaimedDeletion({
      row: due({ last_step: 'database', attempts: 2 }),
      store,
      stripe: fakeStripe(),
    });
    expect(second).toBe('completed');
    expect(store.order.filter((step) => step === 'database')).toHaveLength(1);
  });
});
