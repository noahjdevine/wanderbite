import { describe, expect, it } from 'vitest';
import { encodeDiscoverSse, type DiscoverEvent } from '@/lib/discover/events';
import { feedDiscoverSse, finishDiscoverSse, parseDiscoverSseStream } from '@/lib/discover/sse-client';

const events: DiscoverEvent[] = [
  { type: 'step', id: 'parse', label: 'Reading your vibe', constraints: [] },
  {
    type: 'step',
    id: 'filter',
    label: 'Looking through 1 local partners',
    detail: 'Active partners in the launch market',
    sample: [{ id: 'rest-1', name: 'Noodle House' }],
    total: 1,
  },
  {
    type: 'pick',
    partner: { id: 'rest-1', name: 'Noodle House' },
    reason: 'Hot noodles.',
    matched: ['Vegan'],
    unknown: [],
    unmet: [],
    isNewToMember: false,
    food: 'dumpling',
  },
];

describe('discover SSE client parser', () => {
  it('parses a full event-stream body', () => {
    const parsed = parseDiscoverSseStream(encodeDiscoverSse(events));
    expect(parsed.error).toBeNull();
    expect(parsed.events).toEqual(events);
  });

  it('keeps a split record until the blank line arrives', () => {
    const body = encodeDiscoverSse(events);
    const cut = Math.floor(body.length / 2);
    const first = feedDiscoverSse('', body.slice(0, cut));
    expect(first.error).toBeNull();
    expect(first.events.length).toBeLessThan(events.length);
    const second = feedDiscoverSse(first.rest, body.slice(cut));
    const tail = finishDiscoverSse(second.rest);
    expect(tail.error).toBeNull();
    expect([...first.events, ...second.events, ...tail.events]).toEqual(events);
  });

  it('reports a broken JSON record and ignores comment lines', () => {
    const broken = parseDiscoverSseStream('data: {"type":\n\n');
    expect(broken.error).toBeTruthy();
    const comments = parseDiscoverSseStream(
      `: keep-alive\n\n${encodeDiscoverSse([events[0]!])}`,
    );
    expect(comments.error).toBeNull();
    expect(comments.events).toEqual([events[0]]);
  });

  it('rejects a data line that is not a DiscoverEvent', () => {
    const parsed = parseDiscoverSseStream('data: {"type":"pick"}\n\n');
    expect(parsed.error).toBeTruthy();
    expect(parsed.events).toEqual([]);
  });

  it('keeps optional partner directions and rejects a non-string maps URL', () => {
    const withDirections: DiscoverEvent[] = [
      {
        type: 'pick',
        partner: {
          id: 'rest-1',
          name: 'Noodle House',
          directions: {
            address: '100 Main St',
            mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Noodle',
          },
        },
        reason: 'Hot noodles.',
        matched: [],
        unknown: [],
        unmet: [],
        isNewToMember: false,
        food: 'dumpling',
      },
    ];
    expect(parseDiscoverSseStream(encodeDiscoverSse(withDirections)).events).toEqual(withDirections);
    const bad = parseDiscoverSseStream(
      'data: {"type":"pick","partner":{"id":"rest-1","name":"Noodle House","directions":{"mapsUrl":1}},"reason":"x","matched":[],"unknown":[],"unmet":[],"isNewToMember":false,"food":"dumpling"}\n\n',
    );
    expect(bad.error).toBeTruthy();
  });

  it('keeps optional researched notes on a pick and a fallback', () => {
    const withFacts: DiscoverEvent[] = [
      {
        type: 'pick',
        partner: { id: 'rest-1', name: 'Noodle House' },
        reason: 'Hot noodles.',
        matched: [],
        unknown: [],
        unmet: [],
        isNewToMember: false,
        food: 'dumpling',
        facts: [
          {
            field: 'known_for',
            label: 'Known for',
            text: 'Known for hand-pulled noodles.',
            sourceUrl: 'https://maps.google.com/maps/place/noodle',
            lastVerifiedAt: '2026-11-05T06:00:00.000Z',
          },
        ],
      },
      {
        type: 'fallback',
        reason: 'no_match',
        message: "Closest I've got: Noodle House. It may not match everything you asked for.",
        tone: 'alternative',
        alternative: { id: 'rest-1', name: 'Noodle House' },
        facts: [
          {
            field: 'vibe',
            label: 'Vibe',
            text: 'The room is cozy and candlelit.',
            sourceUrl: 'https://example.com/vibe',
            lastVerifiedAt: '2026-11-05T06:00:00.000Z',
          },
        ],
      },
    ];
    expect(parseDiscoverSseStream(encodeDiscoverSse(withFacts)).events).toEqual(withFacts);
  });

  it('keeps an optional night note and rejects a malformed one', () => {
    const body = 'Wander through Chestnut Square Village after dinner. The night stays easy.';
    const names = ['Chestnut Square Village'];
    const withNote: DiscoverEvent[] = [
      {
        type: 'pick',
        partner: { id: 'rest-1', name: 'Noodle House' },
        reason: 'Hot noodles.',
        matched: [],
        unknown: [],
        unmet: [],
        isNewToMember: false,
        food: 'dumpling',
        activityNote: { body, names },
      },
      {
        type: 'fallback',
        reason: 'no_match',
        message: "Closest I've got: Noodle House. It may not match everything you asked for.",
        alternative: { id: 'rest-1', name: 'Noodle House' },
        activityNote: { body: 'B'.repeat(1000), names: ['A'.repeat(120), 'Square', 'Walk', 'Hall'] },
      },
    ];
    expect(parseDiscoverSseStream(encodeDiscoverSse(withNote)).events).toEqual(withNote);

    const base =
      '{"type":"pick","partner":{"id":"rest-1","name":"Noodle House"},"reason":"x","matched":[],"unknown":[],"unmet":[],"isNewToMember":false,"food":"dumpling"';
    const rejected = [
      `${base},"activityNote":{"body":"","names":[]}}`,
      `${base},"activityNote":{"body":"${'B'.repeat(1001)}","names":[]}}`,
      `${base},"activityNote":{"body":"Night.","names":["a","b","c","d","e"]}}`,
      `${base},"activityNote":{"body":"Night.","names":["${'n'.repeat(121)}"]}}`,
      `${base},"activityNote":null}`,
      `${base},"activityNote":{"names":[]}}`,
      `${base},"activityNote":{"body":"Night.","names":"Square"}}`,
    ];
    for (const line of rejected) {
      const parsed = parseDiscoverSseStream(`data: ${line}\n\n`);
      expect(parsed.error).toBeTruthy();
      expect(parsed.events).toEqual([]);
    }
  });
});
