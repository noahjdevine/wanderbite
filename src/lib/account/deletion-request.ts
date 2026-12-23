import { getSupabaseAdmin } from '@/lib/supabase-admin';

// No `server-only` import. The credit workers pull this module into
// `scripts/test-database.ts`, and that package throws outside a server bundle.

/** Exact string only. Unset, empty, and every other value stay off. */
export const DELETION_REQUESTS_FLAG = 'G16_DELETION_REQUESTS_ENABLED';

/**
 * Sentinel reserve id. Callers that replay a denied reserve must not hit
 * `ai_load_result_payload` or a provider for this id.
 */
export const DELETION_PENDING_AI_REQUEST_ID = '00000000-0000-4000-8000-00000000d616';

const REQUEST_FN = 'request_account_deletion';
const READ_FN = 'read_own_pending_account_deletion';
const PENDING_FN = 'account_deletion_is_pending';

export function deletionRequestsEnabled(
  value: string | undefined = process.env.G16_DELETION_REQUESTS_ENABLED,
): boolean {
  return value === 'true';
}

export type DeletionGate = 'clear' | 'pending' | 'unavailable';

export type OwnDeletionRpc = {
  rpc: (
    fn: string,
    args?: Record<string, never>,
  ) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export async function markOwnDeletionDeleteNow(
  supabase: OwnDeletionRpc,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const { data, error } = await supabase.rpc('mark_own_deletion_delete_now');
    if (error || !isUuid(data)) {
      return { ok: false, error: 'Could not record account deletion.' };
    }
    return { ok: true, id: data };
  } catch {
    return { ok: false, error: 'Could not record account deletion.' };
  }
}

export type PendingDeletionRequest = {
  id: string;
  status: 'pending';
  requestedAt: string;
  scheduledFor: string | null;
  mode: 'period_end' | 'seven_day' | 'delete_now' | null;
  renewalWasOffBefore: boolean | null;
  stripeSync: string | null;
  confirmedAt: string | null;
};

type RpcResult = { data: unknown; error: { message: string } | null };

let skipCount = 0;

function noteSkip(scope: string, userId: string): void {
  skipCount += 1;
  console.warn('[account-deletion] skip', { scope, userId, count: skipCount, reason: 'deletion_pending' });
}

function noteLookupUnavailable(scope: string, userId: string): void {
  console.warn('[account-deletion] lookup unavailable', {
    scope,
    userId,
    reason: 'deletion_lookup_unavailable',
  });
}

/** Test hook. Production reads the same counter the skip log prints. */
export function deletionSkipCount(): number {
  return skipCount;
}

export function resetDeletionSkipCountForTests(): void {
  skipCount = 0;
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

async function adminRpc(fn: string, args: Record<string, unknown>): Promise<RpcResult> {
  const admin = getSupabaseAdmin() as unknown as {
    rpc: (name: string, params: Record<string, unknown>) => Promise<RpcResult>;
  };
  return admin.rpc(fn, args);
}

/**
 * Open request: pending, in_progress, or failed.
 * Flag off does not query. A lookup error is `unavailable`, not a guess that
 * a row exists.
 */
export async function deletionGate(userId: string): Promise<DeletionGate> {
  if (!deletionRequestsEnabled()) return 'clear';
  if (!isUuid(userId)) return 'unavailable';
  try {
    const { data, error } = await adminRpc(PENDING_FN, { p_user_id: userId });
    if (error) return 'unavailable';
    if (data === true) return 'pending';
    if (data === false) return 'clear';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** True only when an open request row was read. Flag off is false, with no query. */
export async function isDeletionPending(userId: string): Promise<boolean> {
  return (await deletionGate(userId)) === 'pending';
}

/**
 * Credit, rollover, and assignment callers use this three-way result.
 * Only `pending` is a confirmed open request. `unavailable` is a lookup error.
 */
export async function deletionWorkDecision(userId: string, scope: string): Promise<DeletionGate> {
  const gate = await deletionGate(userId);
  if (gate === 'pending') noteSkip(scope, userId);
  if (gate === 'unavailable') noteLookupUnavailable(scope, userId);
  return gate;
}

/**
 * Stops provider work for an open request or a lookup error.
 * Credit and assignment jobs must use `deletionWorkDecision` instead, so a
 * lookup error is recorded as a failure and not as `deletion_pending`.
 */
export async function deletionBlocksNewWork(userId: string, scope: string): Promise<boolean> {
  return (await deletionWorkDecision(userId, scope)) !== 'clear';
}

export function deletionPendingAiRefusal(): {
  acquired: false;
  customer_released: false;
  deny_reason: 'deletion_pending';
  request_id: string;
  reserved_customer_microdollars: number;
  reserved_platform_microdollars: number;
  settled_customer_microdollars: number;
  settled_platform_microdollars: number;
  status: 'denied';
} {
  return {
    acquired: false,
    customer_released: false,
    deny_reason: 'deletion_pending',
    request_id: DELETION_PENDING_AI_REQUEST_ID,
    reserved_customer_microdollars: 0,
    reserved_platform_microdollars: 0,
    settled_customer_microdollars: 0,
    settled_platform_microdollars: 0,
    status: 'denied',
  };
}

export function isDeletionPendingAiRequest(requestId: string): boolean {
  return requestId === DELETION_PENDING_AI_REQUEST_ID;
}

/**
 * Records the signed-in member's open deletion request. The RPC takes no user id.
 * A second call returns the same row.
 */
export async function requestOwnAccountDeletion(
  supabase: OwnDeletionRpc,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const { data, error } = await supabase.rpc(REQUEST_FN);
    if (error || !isUuid(data)) {
      return { ok: false, error: 'Could not record account deletion.' };
    }
    return { ok: true, id: data };
  } catch {
    return { ok: false, error: 'Could not record account deletion.' };
  }
}

export async function readOwnPendingAccountDeletion(
  supabase: OwnDeletionRpc,
): Promise<{ ok: true; request: PendingDeletionRequest | null } | { ok: false; error: string }> {
  try {
    const { data, error } = await supabase.rpc(READ_FN);
    if (error) return { ok: false, error: 'Could not read account deletion.' };
    const row = Array.isArray(data) ? data[0] : data;
    if (row == null) return { ok: true, request: null };
    if (typeof row !== 'object') return { ok: false, error: 'Could not read account deletion.' };
    const record = row as {
      id?: unknown;
      status?: unknown;
      requested_at?: unknown;
      scheduled_for?: unknown;
      mode?: unknown;
      renewal_was_off_before?: unknown;
      stripe_sync?: unknown;
      confirmed_at?: unknown;
    };
    if (!isUuid(record.id) || record.status !== 'pending' || typeof record.requested_at !== 'string') {
      return { ok: false, error: 'Could not read account deletion.' };
    }
    const mode =
      record.mode === 'period_end' || record.mode === 'seven_day' || record.mode === 'delete_now'
        ? record.mode
        : null;
    return {
      ok: true,
      request: {
        id: record.id,
        status: 'pending',
        requestedAt: record.requested_at,
        scheduledFor: typeof record.scheduled_for === 'string' ? record.scheduled_for : null,
        mode,
        renewalWasOffBefore:
          typeof record.renewal_was_off_before === 'boolean' ? record.renewal_was_off_before : null,
        stripeSync: typeof record.stripe_sync === 'string' ? record.stripe_sync : null,
        confirmedAt: typeof record.confirmed_at === 'string' ? record.confirmed_at : null,
      },
    };
  } catch {
    return { ok: false, error: 'Could not read account deletion.' };
  }
}
