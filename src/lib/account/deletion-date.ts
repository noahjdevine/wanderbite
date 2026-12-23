const CHICAGO_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/** Calendar date in America/Chicago, with the year. Independent of the process TZ. */
export function formatChicagoDeletionDate(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return CHICAGO_DATE.format(date);
}

export const SEVEN_DAY_MS = 168 * 60 * 60 * 1000;

export function sevenDayDeletionInstant(requestedAt: Date): Date {
  return new Date(requestedAt.getTime() + SEVEN_DAY_MS);
}
