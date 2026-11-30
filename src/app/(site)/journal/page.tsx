import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getServerUser } from '@/lib/auth/get-server-user';
import { JournalContent } from '@/components/journal/journal-content';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Journal',
};

export default async function JournalPage() {
  const user = await getServerUser();

  if (!user) {
    redirect(`/signin?redirectTo=${encodeURIComponent('/journal')}`);
  }

  return <JournalContent />;
}
