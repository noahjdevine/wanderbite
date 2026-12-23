import { randomUUID } from 'node:crypto';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { deletionRequestsEnabled } from '@/lib/account/deletion-request';
import { RECEIPT_BUCKET, isReceiptObjectPath } from '@/lib/boost/receipt-limits';
import type { DeletionStripePort, StripeSubscriptionSnapshot } from '@/lib/account/deletion-schedule';
import { liveStripePort } from '@/lib/account/deletion-schedule';

export const DELETION_WORKER_STEPS = [
  'sessions',
  'stripe',
  'storage',
  'database',
  'auth',
] as const;

export type DeletionWorkerStep = (typeof DELETION_WORKER_STEPS)[number];

export type DueDeletionRow = {
  id: string;
  user_id: string;
  status: string;
  last_step: string | null;
  attempts: number;
  scheduled_for: string;
  stripe_subscription_id: string | null;
  stripe_sync: string | null;
};

export type DeletionWorkerStore = {
  listDue: () => Promise<DueDeletionRow[]>;
  claim: (id: string) => Promise<boolean>;
  recordStep: (id: string, step: string) => Promise<boolean>;
  fail: (id: string, error: string) => Promise<boolean>;
  complete: (id: string) => Promise<boolean>;
  leftoverCount: () => Promise<number>;
  sweepDrawings: () => Promise<void>;
  applyDatabase: (userId: string) => Promise<boolean>;
  revokeSessions: (userId: string) => Promise<boolean>;
  listReceiptPaths: (userId: string) => Promise<string[]>;
  listReceiptPrefix: (userId: string) => Promise<string[]>;
  removeReceipts: (paths: string[]) => Promise<boolean>;
  scrambleAuth: (userId: string) => Promise<boolean>;
  loadStripeIds: (
    userId: string,
  ) => Promise<{ subscriptionId: string | null; customerId: string | null }>;
};

export type DeletionWorkerResult = {
  processed: number;
  completed: number;
  failed: number;
  skipped: number;
  leftovers: number;
};

const LIVE_RENEWING = new Set(['active', 'trialing', 'past_due', 'unpaid']);

function stepIndex(step: string | null): number {
  if (!step) return -1;
  return DELETION_WORKER_STEPS.indexOf(step as DeletionWorkerStep);
}

function subscriptionEnded(subscription: StripeSubscriptionSnapshot | null): boolean {
  return (
    !subscription ||
    subscription.status === 'canceled' ||
    subscription.status === 'incomplete_expired'
  );
}

function stillRenews(subscription: StripeSubscriptionSnapshot | null): boolean {
  if (!subscription || subscriptionEnded(subscription)) return false;
  if (!LIVE_RENEWING.has(subscription.status)) return false;
  return subscription.cancel_at_period_end !== true && subscription.cancel_at == null;
}

async function ensureBillingStopped(input: {
  row: DueDeletionRow;
  store: DeletionWorkerStore;
  stripe: DeletionStripePort;
}): Promise<void> {
  const ids = await input.store.loadStripeIds(input.row.user_id);
  const subscriptionId = input.row.stripe_subscription_id ?? ids.subscriptionId;
  if (!subscriptionId) return;
  const live = await input.stripe.retrieve(subscriptionId);
  if (!stillRenews(live) || !live) return;
  await input.stripe.cancel(subscriptionId, `g16c:${input.row.id}:cancel:${randomUUID()}`);
  const again = await input.stripe.retrieve(subscriptionId);
  if (stillRenews(again)) {
    throw new Error('subscription still renews after cancel');
  }
}

async function removeReceiptObjects(store: DeletionWorkerStore, userId: string): Promise<void> {
  const listed = await store.listReceiptPaths(userId);
  const prefixed = await store.listReceiptPrefix(userId);
  const prefix = `${userId}/`;
  const paths = [...new Set([...listed, ...prefixed])];
  if (paths.some((path) => !path.startsWith(prefix) || !isReceiptObjectPath(path))) {
    throw new Error('receipt path outside member prefix');
  }
  for (let index = 0; index < paths.length; index += 100) {
    const removed = await store.removeReceipts(paths.slice(index, index + 100));
    if (!removed) throw new Error('receipt storage removal failed');
  }
}

export async function processClaimedDeletion(input: {
  row: DueDeletionRow;
  store: DeletionWorkerStore;
  stripe: DeletionStripePort;
}): Promise<'completed' | 'failed'> {
  const { row, store, stripe } = input;
  let last = stepIndex(row.last_step);

  const run = async (step: DeletionWorkerStep, work: () => Promise<void>) => {
    if (stepIndex(step) <= last) return;
    await work();
    const recorded = await store.recordStep(row.id, step);
    if (!recorded) throw new Error(`could not record step ${step}`);
    last = stepIndex(step);
  };

  try {
    await run('sessions', async () => {
      const revoked = await store.revokeSessions(row.user_id);
      if (!revoked) throw new Error('session revoke failed');
    });
    await run('stripe', async () => {
      await ensureBillingStopped({ row, store, stripe });
    });
    await run('storage', async () => {
      await removeReceiptObjects(store, row.user_id);
    });
    await run('database', async () => {
      const applied = await store.applyDatabase(row.user_id);
      if (!applied) throw new Error('database deletion failed');
    });
    await run('auth', async () => {
      const scrambled = await store.scrambleAuth(row.user_id);
      if (!scrambled) throw new Error('auth identity scramble failed');
    });
    const completed = await store.complete(row.id);
    if (!completed) throw new Error('could not mark deletion completed');
    return 'completed';
  } catch (err) {
    const message = err instanceof Error ? err.message : 'deletion failed';
    console.error('[account-deletion] worker step failed', {
      requestId: row.id,
      userId: row.user_id,
      attempts: row.attempts,
      lastStep: row.last_step,
      message,
    });
    if (row.attempts >= 5) {
      console.error('[account-deletion] repeated deletion failure', {
        requestId: row.id,
        attempts: row.attempts,
        message,
      });
    }
    await store.fail(row.id, message);
    return 'failed';
  }
}

export async function runAccountDeletionWorker(input?: {
  enabled?: boolean;
  store?: DeletionWorkerStore;
  stripe?: DeletionStripePort;
}): Promise<DeletionWorkerResult> {
  const enabled = input?.enabled ?? deletionRequestsEnabled();
  const empty: DeletionWorkerResult = {
    processed: 0,
    completed: 0,
    failed: 0,
    skipped: 0,
    leftovers: 0,
  };
  if (!enabled) return empty;

  const store = input?.store ?? liveDeletionWorkerStore();
  const stripe = input?.stripe ?? liveStripePort();
  const leftovers = await store.leftoverCount();
  if (leftovers > 0) {
    console.warn('[account-deletion] G16-A leftovers not deleted automatically', { leftovers });
  }

  const due = await store.listDue();
  const result: DeletionWorkerResult = { ...empty, leftovers };
  for (const row of due) {
    const claimed = await store.claim(row.id);
    if (!claimed) {
      result.skipped += 1;
      continue;
    }
    result.processed += 1;
    const outcome = await processClaimedDeletion({
      row: { ...row, status: 'in_progress', attempts: row.attempts + 1 },
      store,
      stripe,
    });
    if (outcome === 'completed') result.completed += 1;
    else result.failed += 1;
  }

  await store.sweepDrawings();
  return result;
}

type AdminRpc = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
  from: ReturnType<typeof getSupabaseAdmin>['from'];
  storage: ReturnType<typeof getSupabaseAdmin>['storage'];
  auth: ReturnType<typeof getSupabaseAdmin>['auth'];
};

function liveDeletionWorkerStore(): DeletionWorkerStore {
  const admin = getSupabaseAdmin() as unknown as AdminRpc;
  return {
    async listDue() {
      const { data, error } = await admin.rpc('list_due_account_deletions');
      if (error) throw new Error(error.message);
      return ((data ?? []) as DueDeletionRow[]).map((row) => ({
        id: row.id,
        user_id: row.user_id,
        status: row.status,
        last_step: row.last_step ?? null,
        attempts: row.attempts ?? 0,
        scheduled_for: row.scheduled_for,
        stripe_subscription_id: row.stripe_subscription_id ?? null,
        stripe_sync: row.stripe_sync ?? null,
      }));
    },
    async claim(id) {
      const { data, error } = await admin.rpc('claim_account_deletion', { p_id: id });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async recordStep(id, step) {
      const { data, error } = await admin.rpc('record_account_deletion_step', {
        p_id: id,
        p_step: step,
      });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async fail(id, errorMessage) {
      const { data, error } = await admin.rpc('fail_account_deletion', {
        p_id: id,
        p_error: errorMessage,
      });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async complete(id) {
      const { data, error } = await admin.rpc('complete_account_deletion', { p_id: id });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async leftoverCount() {
      const { data, error } = await admin.rpc('count_g16_a_leftover_deletions');
      if (error) throw new Error(error.message);
      return typeof data === 'number' ? data : 0;
    },
    async sweepDrawings() {
      const { error } = await admin.rpc('sweep_completed_deletion_drawings');
      if (error) throw new Error(error.message);
    },
    async applyDatabase(userId) {
      const { data, error } = await admin.rpc('apply_account_deletion_database', {
        p_user_id: userId,
      });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async revokeSessions(userId) {
      const { data, error } = await admin.rpc('revoke_account_deletion_sessions', {
        p_user_id: userId,
      });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async listReceiptPaths(userId) {
      const { data, error } = await admin
        .from('bill_scan_proposals')
        .select('object_path')
        .eq('user_id', userId);
      if (error) throw new Error(error.message);
      return (data ?? []).map((row) => row.object_path);
    },
    async listReceiptPrefix(userId) {
      const { data, error } = await admin.storage.from(RECEIPT_BUCKET).list(userId, {
        limit: 1000,
      });
      if (error) throw new Error(error.message);
      return (data ?? [])
        .filter((item) => item.name)
        .map((item) => `${userId}/${item.name}`);
    },
    async removeReceipts(paths) {
      if (paths.length === 0) return true;
      const { error } = await admin.storage.from(RECEIPT_BUCKET).remove(paths);
      return !error;
    },
    async scrambleAuth(userId) {
      const password = randomUUID() + randomUUID();
      const { error } = await admin.auth.admin.updateUserById(userId, {
        email: `deleted-${userId}@invalid.invalid`,
        password,
        ban_duration: '876000h',
        user_metadata: {},
        app_metadata: { account_deleted: true },
      });
      if (!error) return true;
      const message = error.message ?? '';
      if (/not found|user not found/i.test(message)) return true;
      throw new Error(message);
    },
    async loadStripeIds(userId) {
      const { data, error } = await admin
        .from('user_profiles')
        .select('stripe_subscription_id, stripe_customer_id')
        .eq('id', userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return {
        subscriptionId: data?.stripe_subscription_id ?? null,
        customerId: data?.stripe_customer_id ?? null,
      };
    },
  };
}

export function deletionCronRunKey(jobName: string, now = new Date()): string {
  const minute = Math.floor(now.getUTCMinutes() / 15) * 15;
  return `${jobName}:${now.toISOString().slice(0, 13)}:${String(minute).padStart(2, '0')}`;
}
