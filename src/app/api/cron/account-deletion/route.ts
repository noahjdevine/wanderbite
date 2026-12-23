import { NextResponse } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { runLeasedCron } from '@/lib/cron-runs';
import { deletionRequestsEnabled } from '@/lib/account/deletion-request';
import {
  deletionCronRunKey,
  runAccountDeletionWorker,
} from '@/lib/account/deletion-worker';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const JOB = 'account-deletion';
const LEASE_SECONDS = 10 * 60;

export async function GET(request: Request) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  if (!deletionRequestsEnabled()) {
    return NextResponse.json({ status: 'disabled' });
  }

  const exit = await runLeasedCron({
    jobName: JOB,
    runKey: deletionCronRunKey(JOB),
    leaseSeconds: LEASE_SECONDS,
    resumeExpired: true,
    allowNewAttempt: false,
    currentPeriod: () => deletionCronRunKey(JOB),
    async work(ctx) {
      if (!(await ctx.renew())) return;
      try {
        const result = await runAccountDeletionWorker();
        await ctx.finishClear(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'account deletion worker failed';
        await ctx.fail(message);
      }
    },
  });

  return NextResponse.json(exit.body, { status: exit.httpStatus });
}
