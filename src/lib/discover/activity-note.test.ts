import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoverEvent } from '@/lib/discover/events';

const { from, getSupabaseAdmin, createClient } = vi.hoisted(() => ({
  from: vi.fn(),
  getSupabaseAdmin: vi.fn(),
  createClient: vi.fn(),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => getSupabaseAdmin(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => createClient(),
}));

import { attachActivityNote, readDiscoverActivityNote } from '@/lib/discover/activity-note';
import { resetActivitiesLogs } from '@/lib/activities/flag';

const RESTAURANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACTIVITY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE = 'https://example.com/chestnut-square';
const BODY =
  'After dinner, you could wander through Chestnut Square Village and let the meal settle while you walk. It is a small detour that keeps the night easy.';

type QueryResult = { data: unknown; error: { code?: string; message?: string } | null };

type QueryCall = {
  table: string;
  select?: string;
  limit?: number;
  eqs: [string, unknown][];
};

const calls: QueryCall[] = [];

function query(table: string, result: QueryResult) {
  const call: QueryCall = { table, eqs: [] };
  calls.push(call);
  const api = {
    select: (columns?: string) => {
      call.select = columns;
      return api;
    },
    eq: (column: string, value: unknown) => {
      call.eqs.push([column, value]);
      return api;
    },
    in: () => api,
    limit: (count: number) => {
      call.limit = count;
      return api;
    },
    then: (resolve: (value: QueryResult) => unknown) => Promise.resolve(resolve(result)),
  };
  return api;
}

function note(overrides: Record<string, unknown> = {}) {
  return {
    body: BODY,
    status: 'approved',
    activity_ids: [ACTIVITY],
    is_sample: false,
    ...overrides,
  };
}

function activity(overrides: Record<string, unknown> = {}) {
  return {
    id: ACTIVITY,
    name: 'Chestnut Square Village - McKinney',
    status: 'active',
    is_sample: false,
    source_url: SOURCE,
    valid_from: null,
    valid_until: null,
    last_verified_at: new Date().toISOString(),
    ...overrides,
  };
}

function pickEvent(): DiscoverEvent {
  return {
    type: 'pick',
    partner: { id: RESTAURANT, name: 'Green Table' },
    reason: 'Hot noodles.',
    matched: [],
    unknown: [],
    unmet: [],
    isNewToMember: false,
    food: 'dumpling',
  };
}

describe('readDiscoverActivityNote', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    from.mockReset();
    getSupabaseAdmin.mockReset();
    createClient.mockReset();
    calls.length = 0;
    getSupabaseAdmin.mockImplementation(() => ({ from }));
    delete process.env.E06_ACTIVITIES_ENABLED;
    delete process.env.E06_ACTIVITY_NOTES_ENABLED;
    resetActivitiesLogs();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    vi.unstubAllEnvs();
  });

  function stubRows(noteRow: unknown, activityRow: unknown = activity()) {
    from.mockImplementation((table: string) => {
      if (table === 'restaurant_activity_notes') return query(table, { data: [noteRow], error: null });
      return query(table, { data: [activityRow], error: null });
    });
  }

  it('does not open a client when either E06 gate is off', async () => {
    const events = [pickEvent()];
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();
    expect(await attachActivityNote({ events })).toEqual(events);

    vi.stubEnv('E06_ACTIVITIES_ENABLED', 'true');
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();

    vi.stubEnv('E06_ACTIVITIES_ENABLED', 'TRUE');
    vi.stubEnv('E06_ACTIVITY_NOTES_ENABLED', 'true');
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();
    expect(await attachActivityNote({ events })).toEqual(events);

    expect(getSupabaseAdmin).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('returns the same approved body and names for a guest and a member', async () => {
    vi.stubEnv('E06_ACTIVITIES_ENABLED', 'true');
    vi.stubEnv('E06_ACTIVITY_NOTES_ENABLED', 'true');
    stubRows(note());
    const guest = await readDiscoverActivityNote(RESTAURANT);
    const member = await readDiscoverActivityNote(RESTAURANT);
    const expected = {
      body: BODY,
      names: ['Chestnut Square Village - McKinney', 'Chestnut Square Village'],
    };
    expect(guest).toEqual(expected);
    expect(member).toEqual(guest);
    expect(Object.keys(guest ?? {})).toEqual(['body', 'names']);
    expect(JSON.stringify(guest)).not.toContain(SOURCE);
    expect(JSON.stringify(guest)).not.toContain(ACTIVITY);
    expect(createClient).not.toHaveBeenCalled();
    expect(getSupabaseAdmin).toHaveBeenCalledTimes(2);
    const noteCalls = calls.filter((call) => call.table === 'restaurant_activity_notes');
    const activityCalls = calls.filter((call) => call.table === 'activities');
    expect(noteCalls).toHaveLength(2);
    expect(activityCalls).toHaveLength(2);
    expect(noteCalls[0]).toMatchObject({
      select: 'body, status, activity_ids, is_sample',
      limit: 1,
      eqs: [
        ['restaurant_id', RESTAURANT],
        ['status', 'approved'],
        ['is_sample', false],
      ],
    });
    expect(activityCalls[0]?.select).toBe(
      'id, name, status, is_sample, source_url, valid_from, valid_until, last_verified_at',
    );
    expect(activityCalls[0]?.limit).toBeUndefined();
  });

  it('returns null for a stale activity, a sample, a paused note, or a database error', async () => {
    vi.stubEnv('E06_ACTIVITIES_ENABLED', 'true');
    vi.stubEnv('E06_ACTIVITY_NOTES_ENABLED', 'true');

    stubRows(note(), activity({ last_verified_at: '2020-01-01T00:00:00.000Z' }));
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();

    stubRows(note({ is_sample: true }));
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();

    stubRows(note(), activity({ is_sample: true }));
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();

    stubRows(note({ status: 'paused' }));
    expect(await readDiscoverActivityNote(RESTAURANT)).toBeNull();

    from.mockImplementation((table: string) =>
      query(table, { data: null, error: { message: 'permission denied' } }),
    );
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    expect(warn.mock.calls.filter((call: unknown[]) => call[0] === '[activity-notes] read failed')).toHaveLength(1);

    resetActivitiesLogs();
    warn.mockClear();
    from.mockImplementation((table: string) =>
      query(table, { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } }),
    );
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    expect(warn.mock.calls.filter((call: unknown[]) => call[0] === '[activity-notes] unavailable')).toHaveLength(1);
    expect(warn.mock.calls.filter((call: unknown[]) => call[0] === '[activity-notes] read failed')).toHaveLength(0);

    resetActivitiesLogs();
    getSupabaseAdmin.mockImplementation(() => {
      throw new Error('db down');
    });
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    await expect(readDiscoverActivityNote(RESTAURANT)).resolves.toBeNull();
    expect(warn.mock.calls.filter((call: unknown[]) => call[0] === '[activity-notes] read failed')).toHaveLength(1);
    expect(createClient).not.toHaveBeenCalled();
  });

  it('does not read a note for an error event', async () => {
    vi.stubEnv('E06_ACTIVITIES_ENABLED', 'true');
    vi.stubEnv('E06_ACTIVITY_NOTES_ENABLED', 'true');
    stubRows(note());
    const events: DiscoverEvent[] = [{ type: 'error', message: 'Something went wrong.' }];
    expect(await attachActivityNote({ events })).toEqual(events);
    expect(getSupabaseAdmin).not.toHaveBeenCalled();

    const mixed = await attachActivityNote({
      events: [events[0]!, pickEvent()],
    });
    expect(mixed[0]).toEqual(events[0]);
    expect(mixed[1]).toMatchObject({
      type: 'pick',
      activityNote: {
        body: BODY,
        names: ['Chestnut Square Village - McKinney', 'Chestnut Square Village'],
      },
    });
  });
});
