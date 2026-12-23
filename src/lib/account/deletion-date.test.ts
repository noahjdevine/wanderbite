import { describe, expect, it } from 'vitest';
import { formatChicagoDeletionDate, sevenDayDeletionInstant } from '@/lib/account/deletion-date';

describe('formatChicagoDeletionDate', () => {
  it('shows Jan 14, 2027 for 03:00 UTC on Jan 15 in any process zone', () => {
    expect(formatChicagoDeletionDate('2027-01-15T03:00:00.000Z')).toBe('Jan 14, 2027');
  });
});

describe('sevenDayDeletionInstant', () => {
  it('adds 168 hours', () => {
    const start = new Date('2026-12-23T17:00:00.000Z');
    expect(sevenDayDeletionInstant(start).toISOString()).toBe('2026-12-30T17:00:00.000Z');
  });
});
