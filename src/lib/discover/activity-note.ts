import 'server-only';

import {
  activitiesEnabled,
  activityNotesEnabled,
  activitySchemaMissing,
  logActivityNotesReadFailedOnce,
  logActivityNotesUnavailableOnce,
} from '@/lib/activities/flag';
import { activityDisplayName } from '@/lib/activities/note-names';
import { noteCanShow, type NoteVisibleActivity } from '@/lib/activities/note-visibility';
import type { DiscoverActivityNote, DiscoverEvent } from '@/lib/discover/events';
import { isDiscoverActivityNote } from '@/lib/discover/sse-client';
import { getSupabaseAdmin } from '@/lib/supabase-admin';

const NOTE_COLUMNS = 'body, status, activity_ids, is_sample';
const ACTIVITY_COLUMNS =
  'id, name, status, is_sample, source_url, valid_from, valid_until, last_verified_at';

type NoteRow = {
  body: string;
  status: string;
  activity_ids: string[];
  is_sample: boolean;
};

type ActivityRow = NoteVisibleActivity & { name: string };

function isNoteRow(value: unknown): value is NoteRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as NoteRow;
  return (
    typeof row.body === 'string' &&
    typeof row.status === 'string' &&
    typeof row.is_sample === 'boolean' &&
    Array.isArray(row.activity_ids) &&
    row.activity_ids.every((id) => typeof id === 'string')
  );
}

function isActivityRow(value: unknown): value is ActivityRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as ActivityRow;
  return typeof row.id === 'string' && typeof row.name === 'string';
}

function namesForActivities(
  ids: readonly string[],
  activities: ReadonlyMap<string, ActivityRow>,
): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    names.push(trimmed);
  };
  for (const id of ids) {
    const official = activities.get(id)?.name;
    if (!official) continue;
    push(official);
    push(activityDisplayName(official));
  }
  return names;
}

function cardRestaurantIds(events: readonly DiscoverEvent[]): string[] {
  const ids: string[] = [];
  for (const event of events) {
    if (event.type === 'pick') ids.push(event.partner.id);
    else if (event.type === 'fallback') ids.push(event.alternative.id);
  }
  return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0))];
}

/**
 * Approved night note for one restaurant. Both E06 gates must be the exact
 * string true, or this returns before opening a client. Guests and members
 * share this admin read. A miss, a hidden note, or any error returns null.
 */
export async function readDiscoverActivityNote(
  restaurantId: string,
): Promise<DiscoverActivityNote | null> {
  if (!activitiesEnabled() || !activityNotesEnabled()) return null;
  const id = restaurantId.trim();
  if (!id) return null;
  try {
    const admin = getSupabaseAdmin();
    const notesResult = await admin
      .from('restaurant_activity_notes')
      .select(NOTE_COLUMNS)
      .eq('restaurant_id', id)
      .eq('status', 'approved')
      .eq('is_sample', false)
      .limit(1);
    if (notesResult.error) {
      if (activitySchemaMissing(notesResult.error)) logActivityNotesUnavailableOnce();
      else logActivityNotesReadFailedOnce();
      return null;
    }
    const candidate = notesResult.data?.[0];
    if (!isNoteRow(candidate)) return null;
    const activityIds = [...new Set(candidate.activity_ids)];
    const activities = new Map<string, ActivityRow>();
    if (activityIds.length > 0) {
      const activitiesResult = await admin
        .from('activities')
        .select(ACTIVITY_COLUMNS)
        .in('id', activityIds);
      if (activitiesResult.error) {
        if (activitySchemaMissing(activitiesResult.error)) logActivityNotesUnavailableOnce();
        else logActivityNotesReadFailedOnce();
        return null;
      }
      for (const activity of activitiesResult.data ?? []) {
        if (!isActivityRow(activity)) continue;
        activities.set(activity.id, activity);
      }
    }
    const visible = noteCanShow(
      {
        status: candidate.status,
        isSample: candidate.is_sample,
        activityIds: candidate.activity_ids,
      },
      activities,
      new Date(),
    );
    if (!visible) return null;
    const body = candidate.body.trim();
    if (!body) return null;
    const note = { body, names: namesForActivities(candidate.activity_ids, activities) };
    return isDiscoverActivityNote(note) ? note : null;
  } catch {
    logActivityNotesReadFailedOnce();
    return null;
  }
}

/** Pick uses partner.id. Fallback uses alternative.id. Error events are left alone. */
export async function attachActivityNote(args: {
  events: readonly DiscoverEvent[];
}): Promise<DiscoverEvent[]> {
  const restaurantIds = cardRestaurantIds(args.events);
  if (restaurantIds.length === 0) return [...args.events];
  const notes = new Map<string, DiscoverActivityNote>();
  await Promise.all(
    restaurantIds.map(async (restaurantId) => {
      const note = await readDiscoverActivityNote(restaurantId);
      if (note) notes.set(restaurantId, note);
    }),
  );
  if (notes.size === 0) return [...args.events];
  return args.events.map((event) => {
    if (event.type === 'pick') {
      const note = notes.get(event.partner.id);
      return note ? { ...event, activityNote: note } : event;
    }
    if (event.type === 'fallback') {
      const note = notes.get(event.alternative.id);
      return note ? { ...event, activityNote: note } : event;
    }
    return event;
  });
}
