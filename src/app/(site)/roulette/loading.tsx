import { DiscoverPending, RoulettePending } from '@/components/layout/member-surface-pending';
import { DISCOVER_STREAM_FLAG, discoverStreamEnabled } from '@/lib/discover/flag';

export default function RouletteLoading() {
  if (discoverStreamEnabled(process.env[DISCOVER_STREAM_FLAG])) return <DiscoverPending />;
  return <RoulettePending />;
}
