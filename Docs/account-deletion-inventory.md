# Account deletion inventory (G16-A)

## G16-B note

G16-B schedules deletion. It still does not delete or anonymize rows. `G16_DELETION_REQUESTS_ENABLED` stays unset until G16-C is merged.

With the flag exactly `true`, Delete account writes an unconfirmed row, reads the live Stripe subscription, and stores `scheduled_for`. Paid members keep access until that instant. `account_deletion_is_pending()` is now the lock: `in_progress`, `failed`, confirmed Delete now, a confirmed schedule whose time has passed, or a G16-A leftover pending row with no deletion time. A confirmed schedule before that time is not locked, so credit catch-up and rollover still include an `active` member whose renewal is merely `cancel_at_period_end`.

Paused subscriptions: Stripe docs say pausing moves `current_period_end` to the pause time, and an existing `cancel_at_period_end` moves with it. They do not clearly say what setting `cancel_at_period_end` on an already paused subscription does. G16-B uses 7 days and makes no Stripe change for `paused`.

The Customer Portal is opened by `createBillingPortalSession`. Portal configuration is not in this repo, so a member may still cancel or resume renewal there during the wait. Reconcile turns renewal off again if a scheduled deletion is still open.

Checked against migrations on `main` at `1629c1c0fc28206201ea62256abe42c2c2322f5e`. This slice records a deletion request and blocks new work. It does not delete or anonymize rows. Dispositions are for the later worker (G16-B). `UNKNOWN` means Noah has to decide. This file does not guess those.

`src/types/database.types.ts` is the generated hosted schema and does not include this table. Do not run `npm run types:db` until the migration is applied to hosted.

## Billing on account deletion

Nothing in the repo says to cancel Stripe immediately when a member deletes their account.

What is written:

- `src/app/(site)/terms/page.tsx`: if a subscription is canceled, access ends at the end of the current billing period.
- `src/app/(site)/privacy/page.tsx`: a member may request account deletion, and some information may be retained for law or operations (tax and accounting are the examples).
- `Docs/checkout-hold.md` and `README.md`: an active subscriber can cancel in the Stripe Customer Portal. Checkout itself stays frozen unless `CHECKOUT_ENABLED` is exactly `true`.
- `src/lib/stripe-webhook.ts` updates `user_profiles.subscription_status` from Stripe events. It does not issue credits, call a model, or cancel a subscription because an account was deleted.
- `user_profiles` stores `stripe_customer_id` and `stripe_subscription_id`. `deleteAccount` does not read them.

This slice does not call Stripe.

## No chat or transcript table

There is no chats table and no transcripts table. A voice transcript is stored on `ai_requests.result_payload` (`kind: transcript`) by `src/app/api/roulette/transcribe/route.ts`. Discover and recipe answers also land in that payload. The audio file is not stored.

## Storage buckets

| Bucket | Member-owned? | Disposition | Why |
| --- | --- | --- | --- |
| `bill-receipts` | Yes. Object path is `{user_id}/{proposal_id}` (`20261107230502`). | delete | Receipt images are the member's document. Today's flag-off `deleteAccount` already deletes this member's objects before `auth.admin.deleteUser`. |
| `restaurant-photos` | No. Restaurant images (`025`). | retain | Not a member object. |

No other `storage.buckets` insert exists in migrations.

## Member-owned tables

`user_profiles.id` references `auth.users` with no `ON DELETE` clause (Postgres `NO ACTION`). Child tables below say what their own foreign key does. This repo has no trigger that deletes `user_profiles` when `auth.users` goes away.

| Table | Disposition | Why |
| --- | --- | --- |
| `account_deletion_requests` | retain | The deletion job row. `user_id` is not a foreign key, so it survives `auth.users`. Members select their own pending row. They do not have insert, update, or delete grants. `request_account_deletion()` writes the row. G16-B updates it. This slice only inserts `pending`. |
| `user_profiles` | UNKNOWN | Personal columns (email, name, phone, address, dietary and allergy flags) are the member's data and are the usual delete. `stripe_customer_id` and `stripe_subscription_id` are the only link to billing, and no written policy says to drop that link at the same time. |
| `user_preferences` | delete | Excluded cuisines. `ON DELETE CASCADE` from `user_profiles`. Not a financial record. |
| `bite_notes` | delete | Visit notes and ratings. `ON DELETE CASCADE` from `user_profiles`. |
| `journal_reflections` | delete | Journal text. `ON DELETE CASCADE` from `user_profiles`. |
| `saved_recipes` | delete | The member's saves only. `ON DELETE CASCADE` from `user_profiles`. The `recipes` catalog is not theirs. |
| `challenge_reveals` | delete | The member's brief and pick for a month. `ON DELETE CASCADE` from `user_profiles`. |
| `reveal_pick_reminders` | delete | Reminder state for that member. `ON DELETE CASCADE` from `user_profiles`. |
| `email_topic_preferences` | delete | Mail topic opt-out for that member. `ON DELETE CASCADE` from `user_profiles`. |
| `user_badges` | delete | Earned badges. `user_id` references `auth.users` with no `ON DELETE` clause (`20260902195736`). Game state, not a bill. |
| `progression_events` | delete | XP ledger for the member. `ON DELETE CASCADE` from `user_profiles` (`20261110182527`). |
| `progression_milestones` | delete | Derived from those events. `ON DELETE CASCADE`. |
| `progression_drawing_entries` | delete | Drawing entries for the member. `ON DELETE CASCADE`. A winner copy lives on `drawing_selection_winners`, which has no foreign key back to this row. |
| `ai_guest_transfers` | delete | Links a guest id to the member. Not a bill. |
| `bill_scan_proposals` | delete | The member's receipt parse. `ON DELETE CASCADE` from `user_profiles`. Objects are the `bill-receipts` bucket. |
| `ai_requests` | UNKNOWN | `result_payload` can hold the member's words (transcript, discover line, recipe answer) and should not stay as their content. The rest of the row is platform spend. `user_id` references `user_profiles` with no `ON DELETE` clause. Noah decides whether the spend row is anonymized or deleted. |
| `entitlement_credits` | retain | Paid credit ledger. `ON DELETE RESTRICT` from `user_profiles` (`20260925215534`). |
| `credit_rollover_exceptions` | retain | Record of a credit that could not roll. `ON DELETE RESTRICT`. |
| `credit_swap_allowances` | retain | Record that the monthly credit swap was used. `ON DELETE RESTRICT`. |
| `capacity_reservations` | retain | A seat held at a restaurant for a challenge item. `ON DELETE RESTRICT` from `challenge_items`. Fulfillment capacity, not a profile field. |
| `redemptions` | UNKNOWN | The row is the visit and the discount that was fulfilled, which argues retain. `token_hash`, `encrypted_code`, and `code_iv` are secrets and are not needed as a financial record. The foreign key to `user_profiles` has no `ON DELETE` clause. |
| `challenge_cycles` | retain | The month the credits and redemptions hang off. Foreign key to `user_profiles` has no `ON DELETE` clause. Child credits and redemptions are `RESTRICT`, so deleting the cycle is blocked while those rows exist. |
| `challenge_items` | retain | The assigned restaurant slot. Same fulfillment graph as the cycle. `entitlement_credits.challenge_item_id` is `ON DELETE RESTRICT`. |
| `visit_problem_cases` | retain | A visit dispute. `ON DELETE RESTRICT` from `user_profiles` (`20261109021548`). |
| `visit_problem_savings_adjustments` | retain | A money correction on that dispute. `ON DELETE RESTRICT`. |
| `visit_problem_opportunities` | retain | A make-up credit granted from that dispute. `ON DELETE RESTRICT`. |
| `boost_arrival_sessions` | UNKNOWN | A check-in at a restaurant. `created_by_user_id` is the member and is `ON DELETE RESTRICT` (`20261108045959`). The row is also the restaurant's arrival record. Partner rows use `created_by_token_hash` instead. |
| `boost_quotes` | retain | The sealed quote for an arrival session. No member id column. It references the session with `ON DELETE RESTRICT`. |
| `legal_attestations` | UNKNOWN | Proof the member attested 21+ and the terms. `ON DELETE CASCADE` from `auth.users` (`20260924001538`), so today's hard delete removes it. Whether that proof has to survive is not written down. |
| `email_reminder_deliveries` | UNKNOWN | Send log with `user_id` (`ON DELETE CASCADE`) and `recipient_email`. Operational mail record and personal data in the same row. |
| `email_suppressions` | UNKNOWN | No `user_id`. Keyed by `normalized_address`. Keeping it stops mail to that address. Deleting it is the erasure of the address. No policy picks one. |
| `email_webhook_deliveries` | UNKNOWN | Provider events keyed by address, not `user_id`. Same address question as suppressions. |
| `site_problem_reports` | UNKNOWN | See below. |
| `admin_audit_log` | retain | Operator audit. `actor_user_id` references `auth.users` `ON DELETE RESTRICT` (`026`). It is not the member's content. A member who is the actor blocks auth deletion until this row is handled. |
| `stripe_events` | UNKNOWN | Billing event log, which argues retain. `payload` can contain a customer email. No `user_id` column. Whether that payload is scrubbed is not written down. |
| `cron_run_items` | UNKNOWN | `item_key` is a user id for the per-member crons. The row is job state, not a profile. It is not a financial record. |
| `drawing_selections` | UNKNOWN | `eligible_user_ids` is a copy of member ids for one draw. The migration says this audit has to survive a member delete, and retention is a follow-up (`20261110233322`). |
| `drawing_selection_winners` | UNKNOWN | `user_id` is not a foreign key, so the row already survives profile deletion. The same migration says retention of that leftover id is a follow-up. |
| `drawing_fulfillments` | UNKNOWN | No `user_id`. One row per winner. The migration says leftover winner rows are the same follow-up (`20261111010700`). |
| `drawing_fulfillment_events` | retain | Append-only operator log. `actor` is a label, not an auth user id. The member link is only through the fulfillment's winner, which is UNKNOWN above. |

### `site_problem_reports` (`20261123164045`, applied to hosted 2026-11-23)

`user_id` and `reviewed_by` both reference `auth.users` `ON DELETE SET NULL`. Deleting the auth user clears those two ids and leaves the row.

These columns survive that delete: `what_happened`, `trying_to_do`, `page_path`, `user_agent`, `contact_email`, plus `status`, `admin_note`, `created_at`, and `reviewed_at`.

`contact_email` is an email address and is not a billing record. That part is anonymize (clear it) if the row is kept.

`what_happened`, `trying_to_do`, `page_path`, and `user_agent` are UNKNOWN. They can identify the member, and they are also the support report. This file does not choose delete versus anonymize for that text.

## Checked and not member-owned

These have no member row. Restaurant, catalog, or operator data. Disposition for a member delete is retain, because the row is not theirs.

- `markets`, `restaurant_orgs`, `restaurants`, `restaurant_offers`, `offer_drafts`, `offer_versions`
- `recipes` (the catalog; saves are `saved_recipes`)
- `activities`, `restaurant_activity_notes`, `restaurant_briefing_facts`
- `content_sources`, `source_fetch_attempts`, `source_facts`, `content_exceptions`
- `drawing_campaigns`, `drawing_campaign_prizes`
- `badges` (definitions; awards are `user_badges`)
- `partner_sessions` (restaurant staff token, not a member)
- `ai_price_versions`, `ai_price_rates`, `ai_budget_config_versions`, `ai_bucket_balances`
- `cron_runs`, `cron_job_leases`, `webhook_outbox`

E06 activity and personal nearby notes (`20261104060000` through `20261124040154`): `activities` and `restaurant_activity_notes` are restaurant-level. `restaurant_activity_notes.reviewed_by` is an operator profile, `ON DELETE SET NULL`, not the member who read the note. No row in those tables is member-owned. `restaurant_briefing_facts` is restaurant-level. There is no per-member nearby-note table.

## What creates credits, assignments, or provider work

Guarded when `G16_DELETION_REQUESTS_ENABLED` is exactly `true`. A pending, in-progress, or failed request skips that member and the job records `skipped` with `deletion_pending`. A lookup error on credit issue, rollover, or assignment is recorded as `failed` with `deletion_lookup_unavailable`, not as a skip. AI reserve and Azure bill scan still refuse when the lookup is unavailable. Flag off does not query.

| Entry | What it does | Guard |
| --- | --- | --- |
| `issueCreditCatchup` (`/api/cron/issue-credit-catchup`) | Issues the Chicago month's credits. | Confirmed open request: `skipped` / `deletion_pending`. Lookup error: `failed` / `deletion_lookup_unavailable`. Neither calls `issue_period_credits`. |
| `/api/cron/issue-version-bound-challenges` | Same credit RPC for `workflow_version = credits`, otherwise assignment. | Same two outcomes before the credit RPC. Assignment goes through `generateMonthlyChallengeForUser`. |
| `generateMonthlyChallengeForUser` | Assignment. Called by the monthly cron, the version-bound cron, and `generateMonthlyChallenge`. | Returns `deletion_pending` (skipped) or `deletion_lookup_unavailable` (failed). |
| `revealMonthlyChallengeForUser` | Assignment, and AI ranking when that flag is on. | Returns before the pool and before the model, with the same two reasons. |
| `rolloverCredits` (`/api/cron/rollover-credits`) | Rolls credits. Does not assign. | Same two outcomes before `rolloverUser`. |
| `rpcAiReserve` | The reserve before Anthropic or OpenAI. Callers: Discover (`src/lib/discover/turn.ts`), recipe Q&A, reveal ranking (`src/lib/challenges/ai-rank.ts`), voice transcription (`src/app/api/roulette/transcribe/route.ts`). | Returns `acquired: false` and does not insert `ai_requests`. Guests (`userId` null) are not treated as a member deletion. |
| `readAzurePrebuiltReceipt` via `partner-bill-scan` | Azure Document Intelligence for that arrival's member. | The Azure call is skipped. The manual proposal path is unchanged. |
| `recordVerifiedVisitProgress` | The one E09 write this slice touches. | Returns `skipped` with `reason: deletion_pending` and does not call the ledger. Partner verify does not report that as a ledger failure. |

`getServerUser` / `requireUser` (`#234`): after a session user exists, an open request signs that session out and `requireUser` returns signed out. That covers member actions that assign or swap (`generateMonthlyChallenge`, `swapChallengeItem`, `assignCarriedCredit`) because they call `requireUser`. `deleteAccount` uses its own `getUser()` so a second confirm can still see the session and return the same request.

`updateSession` (`#235`): a public route with no auth cookie still returns before `getUser`. This slice does not add a deletion lookup there. The delete button still calls `supabase.auth.signOut()`, which is the existing `SIGNED_OUT` path in `use-supabase-user.ts`, then `leaveToPublicPage`. Flag off goes to `/`. Flag on goes to `/?account-deletion=started`, which shows "We've started deleting your account."

Not guarded, because they do not create credits, assignments, or a member AI/Azure/voice call:

- Stripe webhook and `stripe-reconcile` (subscription status only)
- `end-of-month-reminder`, `expire-issued-redemptions`, `reset-swap-counters`, `webhook-outbox`
- `content-refresh`, briefing research, and activity-note generation (restaurant maintenance, no member id)
- `refresh-restaurant-photos`

Discover and Boost were not otherwise changed. `restaurant-safety.ts` was not changed.
