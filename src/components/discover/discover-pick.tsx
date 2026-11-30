'use client';

import { useEffect, useRef, useState } from 'react';
import { ActivityNoteBlock } from '@/components/activities/activity-note';
import { Bea, BEA_DISPLAY_NAME } from '@/components/bea';
import { Chip } from '@/components/wb/chip';
import { DiscoverPhoto } from '@/components/discover/discover-photo';
import { cn } from '@/lib/utils';
import { ROULETTE_MAX_MESSAGE_CHARS } from '@/lib/ai-bounds';
import { ABOUT_BRIEFING_FIELD, formatBriefingChecked } from '@/lib/briefings/types';
import {
  presentDiscoverCardFacts,
  type DiscoverCardFact,
} from '@/lib/discover/briefing-facts';
import { fallbackBadgeLabel, fallbackPresentation, type DiscoverFood } from '@/lib/discover/events';
import { isRobotMemberCopy } from '@/lib/discover/voice';
import type { DiscoverStepEvent } from '@/lib/discover/screen';
import {
  DISCOVER_ALLERGY_NOTICE,
  DISCOVER_MESSAGE_TOO_LONG,
  closerChipIncluded,
  directionsHref,
  discoverEnterSubmits,
  offerChipLabel,
  type DiscoverOutcome,
} from '@/lib/discover/screen';

function DiscoverFactList({ facts }: { facts: readonly DiscoverCardFact[] }) {
  if (facts.length === 0) return null;
  const about = facts.find((fact) => fact.field === ABOUT_BRIEFING_FIELD && fact.text.trim());
  if (about) {
    return <p className="text-sm text-white/90">{about.text.trim()}</p>;
  }
  return (
    <ul className="flex min-w-0 list-none flex-col gap-2 p-0">
      {facts.map((fact) => {
        const checked = formatBriefingChecked(fact.lastVerifiedAt);
        if (!checked) return null;
        return (
          <li key={fact.field} className="min-w-0">
            <p className="text-sm text-white/90">
              <span className="font-semibold text-white">{fact.label}</span> {fact.text}
            </p>
            <p className="text-xs text-white/70">Checked {checked}</p>
          </li>
        );
      })}
    </ul>
  );
}

function Arrow() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  );
}

export function DiscoverPick({
  outcome,
  food,
  dietaryLabel,
  steps = [],
  listArrivedSteps = false,
  onDietary,
  onAnother,
  onCheaper,
  onNewVibe,
  onFollowUp,
}: {
  outcome: Extract<DiscoverOutcome, { kind: 'pick' | 'fallback' }>;
  food: DiscoverFood | 'generic';
  dietaryLabel: string;
  /** Arrived thinking steps. The memory line is shown on the card. */
  steps?: readonly DiscoverStepEvent[];
  /** Reduced motion keeps the whole arrived list. Otherwise only the memory line stays. */
  listArrivedSteps?: boolean;
  onDietary: () => void;
  onAnother: () => void;
  onCheaper: () => void;
  onNewVibe: () => void;
  onFollowUp: (message: string) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [followUp, setFollowUp] = useState('');
  const alternative = outcome.kind === 'fallback';
  const fallbackTone = alternative
    ? (outcome.event.tone ?? fallbackPresentation(outcome.event.message))
    : null;
  const badge = alternative
    ? (outcome.event.badge ?? fallbackBadgeLabel(fallbackTone ?? 'alternative'))
    : (outcome.event.badge ?? 'Picked for you');
  const followUpTooLong = followUp.length > ROULETTE_MAX_MESSAGE_CHARS;
  const partner = alternative ? outcome.event.alternative : outcome.event.partner;
  const href = directionsHref(partner);
  const offer = !alternative && outcome.event.partner.offer ? outcome.event.partner.offer : null;
  const showCloser = closerChipIncluded(partner);
  const meta = [partner.cuisine, partner.neighborhood]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part.length > 0);
  const memoryStep = steps.find((step) => step.id === 'memory');
  const showStepList = listArrivedSteps && steps.length > 0;
  const facts = presentDiscoverCardFacts(outcome.event.facts);
  const nightNote = outcome.event.activityNote;
  const showNightNote = Boolean(nightNote && nightNote.body.trim());
  const isNewToMember = alternative
    ? outcome.event.isNewToMember === true
    : outcome.event.isNewToMember;

  useEffect(() => {
    headingRef.current?.focus();
  }, [partner.id, alternative]);

  return (
    <div data-screen="pick" className="mx-auto w-full max-w-5xl px-3 pt-3 pb-16 lg:px-6">
      {showStepList ? (
        <ol aria-live="polite" className="mb-3 list-none p-0 text-sm text-white/80">
          {steps.map((step) => (
            <li key={step.id}>{step.id === 'memory' ? step.line : step.label}</li>
          ))}
        </ol>
      ) : null}
      <div className="lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:items-start lg:gap-6">
        <div className="relative overflow-hidden rounded-[28px]">
          <DiscoverPhoto
            key={partner.id}
            photoUrl={partner.photoUrl}
            photoCredit={partner.photoCredit}
            name={partner.name}
            priority
          />
        </div>

        <section
          aria-labelledby="discover-pick-heading"
          className="wb-glass-card wb-reveal -mt-10 flex flex-col gap-3 rounded-[28px] p-4 sm:p-5 lg:mt-6"
        >
          <p className="w-fit rounded-full bg-wb-blush px-3 py-1.5 text-xs font-semibold text-wb-blush-ink">
            {badge}
          </p>
          <h1
            id="discover-pick-heading"
            ref={headingRef}
            tabIndex={-1}
            className="font-display text-[40px] leading-[0.95] text-white outline-none sm:text-5xl"
          >
            {partner.name}
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            {meta.length > 0 ? (
              <span className="text-sm text-white/80" data-discover-subtitle="">
                {meta.join(' · ')}
              </span>
            ) : null}
            {isNewToMember ? (
              <span className="inline-flex items-center rounded-full bg-wb-blush px-2 py-0.5 text-xs font-semibold text-wb-blush-ink">
                New to you
              </span>
            ) : null}
            {offer ? (
              <span className="rounded-full bg-emerald-300 px-2 py-1 text-xs font-bold text-emerald-950">
                {offerChipLabel(offer)}
              </span>
            ) : null}
          </div>
          {!showStepList && memoryStep && memoryStep.id === 'memory' ? (
            <p className="text-sm text-white/80">{memoryStep.line}</p>
          ) : null}

          <div className="flex items-start gap-2.5">
            <Bea state="found" food={food} size={32} label={BEA_DISPLAY_NAME} />
            <p className="wb-voice text-lg text-[#fde4ec] sm:text-xl">
              {alternative ? outcome.event.message : `“${outcome.event.reason}”`}
            </p>
          </div>

          <DiscoverFactList facts={facts} />

          {!alternative ? (
            <div className="flex flex-wrap gap-1.5">
              {outcome.event.matched.map((label) => (
                <Chip key={`matched-${label}`} variant="matched">
                  {label}
                </Chip>
              ))}
              {outcome.event.unknown
                .filter((item) => !isRobotMemberCopy(`${item.label}: ${item.note}`))
                .map((item) => (
                  <Chip key={`unknown-${item.label}`} variant="unknown">
                    {item.label}: {item.note}
                  </Chip>
                ))}
              {outcome.event.unmet.map((label) => (
                <Chip key={`unmet-${label}`} variant="unknown">
                  {label}
                </Chip>
              ))}
            </div>
          ) : null}

          {showNightNote && nightNote ? (
            <div className="[@media(max-width:390px)]:order-2" data-discover-activity-note="">
              <ActivityNoteBlock
                headingId="discover-activity-note"
                body={nightNote.body}
                names={nightNote.names}
              />
            </div>
          ) : null}

          <button
            type="button"
            className={cn(
              'inline-flex h-9 w-fit items-center rounded-full border border-white/20 bg-white/10 px-3 text-[13px] text-white/90',
              showNightNote && '[@media(max-width:390px)]:order-1',
            )}
            onClick={onDietary}
          >
            {dietaryLabel}
          </button>

          <div className={cn('grid grid-cols-[1.4fr_1fr] gap-2', showNightNote && '[@media(max-width:390px)]:order-1')}>
            {href ? (
              <a className="wb-cta min-h-[52px] px-4 text-base" href={href} target="_blank" rel="noopener noreferrer">
                Let&apos;s go
                <Arrow />
              </a>
            ) : (
              <button
                type="button"
                className="wb-cta min-h-[52px] px-4 text-base"
                aria-describedby="discover-directions-note"
              >
                Let&apos;s go
                <Arrow />
              </button>
            )}
            <button type="button" className="wb-cta-secondary wb-cta-secondary-dark min-h-[52px] text-[15px]" onClick={onAnother}>
              Another idea
            </button>
          </div>
          {href ? null : (
            <p
              id="discover-directions-note"
              className={cn('text-xs text-white/70', showNightNote && '[@media(max-width:390px)]:order-1')}
            >
              This card has no address, so directions stay closed.
            </p>
          )}

          <div className={cn('flex flex-wrap items-center gap-2', showNightNote && '[@media(max-width:390px)]:order-3')}>
            <span className="text-[13px] text-white/70">Tweak it:</span>
            {showCloser ? (
              <button type="button" className="wb-chip-glass h-9 min-h-0 px-3 text-[13px]">
                Closer
              </button>
            ) : null}
            <button type="button" className="wb-chip-glass h-9 min-h-0 px-3 text-[13px]" onClick={onCheaper}>
              Cheaper
            </button>
            <button type="button" className="wb-chip-glass h-9 min-h-0 px-3 text-[13px]" onClick={onNewVibe}>
              New vibe
            </button>
          </div>

          <div className={cn('flex flex-col gap-1', showNightNote && '[@media(max-width:390px)]:order-3')}>
            <form
              className="overflow-hidden rounded-2xl border border-white/15 bg-white/[0.06]"
              onSubmit={(event) => {
                event.preventDefault();
                const message = followUp.trim();
                if (!message || followUpTooLong) return;
                onFollowUp(message);
              }}
            >
              <div className="wb-hero-prompt flex items-end gap-2 px-3 py-2">
                <label htmlFor="discover-follow-up" className="sr-only">
                  Tell Bea something else
                </label>
                <textarea
                  id="discover-follow-up"
                  name="followUp"
                  rows={2}
                  value={followUp}
                  placeholder="Tell Bea something else"
                  onChange={(event) => setFollowUp(event.target.value)}
                  onKeyDown={(event) => {
                    if (!discoverEnterSubmits(event)) return;
                    event.preventDefault();
                    const message = followUp.trim();
                    if (!message || followUpTooLong) return;
                    onFollowUp(message);
                  }}
                  className="wb-chat-field min-h-10 w-full flex-1 resize-none bg-transparent text-sm text-white outline-none placeholder:text-white/55"
                />
                <button
                  type="submit"
                  className="wb-cta h-9 min-h-9 shrink-0 px-3 text-sm"
                  disabled={followUpTooLong}
                >
                  Ask
                </button>
              </div>
            </form>
            {followUpTooLong ? (
              <p role="status" className="text-sm text-wb-blush">
                {DISCOVER_MESSAGE_TOO_LONG}
              </p>
            ) : null}
          </div>

          <p className={cn('text-sm text-white/75', showNightNote && '[@media(max-width:390px)]:order-3')}>
            {DISCOVER_ALLERGY_NOTICE}
          </p>
        </section>
      </div>
    </div>
  );
}
