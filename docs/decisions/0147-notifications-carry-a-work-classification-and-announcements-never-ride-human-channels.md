# 0147 — Notifications carry a work classification and announcements never ride human channels

Status: Accepted (2026-08-02)

## Context

The notification kind vocabulary (ADR-0068) grew as an undifferentiated list:
kinds that hand the receiver work (a decision to make, an exception to absorb,
a deadline approaching) and kinds that merely narrate (progress pings, receipts
of the receiver's own actions) rode the same channels with the same weight. The
product's UX adjudication ruled that notifications
must be entrances to work, not a news feed: an announcement in email/push/sms
trains recipients to ignore the channel, and the worst case — a rejection
delivered under a "your selection moved forward" subject — actively misleads.
Meanwhile machine consumers (webhooks, MCP delivery reads) legitimately want
every event, including announcements. Two kinds cannot be classified as a
whole: `interview_schedule_updated` and `candidacy_stage_changed` change
meaning per sub-event (slot status / target state), and the channel
`participates` seam sees only the kind — the arm is known solely at the fire
point.

## Decision

Every notification kind is classified in a closed five-value vocabulary,
`NOTIFICATION_WORK_CLASS` in `@matchwire/schema`: four WORK classes —
`decision_needed` (Decision required), `exception` (Exception), `deadline`
(Deadline approaching), `info_needed` (Missing information, a reserved seat until a kind
needs it) — plus `announcement` (Informational). The map is exhaustive and
compile-forced over the core kinds; the two sub-event kinds map per arm
(`interview_schedule_updated` by slot status, `candidacy_stage_changed` by
target state). A kind a loaded module adds (ADR-0068) declares its one class
in its entry, and the boot refuses an entry whose class is not one of the
five.

The classification governs the HUMAN channels only: a kind (or arm) classified
`announcement` is never delivered to email/push/sms, with one exception for
email and push. A kind that a loaded module adds may go out as an announcement
to a person who asked for that very notice on another screen (`send.control`
is `askedFor`, ADR-0068). The reason for the rule is that notices nobody asked
for teach people to ignore the channel, and it does not hold for a notice that
the person switched on. The email ends with the sentence that says where to
stop it. The boot refuses an added announcement with a line in the settings,
because a line there is on by default and nobody asked for it.
SMS additionally admits only the `NOTIFICATION_SMS_KINDS` identity, so the
work-class gate is subsumed there, but the norm names it a human channel so a
future widening of that identity re-asks this question. Machine channels — webhook,
in_app rows, MCP delivery reads — carry every class unchanged. Enforcement is
two-layered:

- **Static gate**: `NOTIFICATION_PREFERENCE_KINDS` (the external-channel
  preference rows) admits only kinds with at least one WORK arm, pinned by a
  structural test. An announcement-only kind never reaches `participates`. The gate's
  unit is the preference ROW, not the raw kind. The
  total fold `notificationPreferenceKindFor` may carry several kinds on one
  row — the slot-event kinds (`interview_slot_responded`,
  `interview_slot_confirmation_nudge`, and `interview_cancelled` on both
  sides) ride the `interview_schedule_updated`
  row so one schedule switch governs every schedule motion — and every
  channel gate and preference read consults the fold, never the kind
  directly. An added kind is never in this list. Its own `send` takes the
  place of the row, and `externalNotificationSettingFor` answers for both. Realm projections of the rows now exist on both sides:
  `CANDIDATE_NOTIFICATION_PREFERENCE_KINDS` and
  `STAFF_NOTIFICATION_PREFERENCE_KINDS`. The function
  `staffNotificationPreferenceRowsFor` selects rows by membership role.
- **Dynamic gate**: a kind whose arms split classes selects channels at its
  fire point — the only place the arm is known — publishing announcement arms
  without email/push. This is the same documented-at-fire-point exception
  shape ADR-0106 established for `webhook_endpoint_disabled`'s in_app-only
  publish. Arm-split external copy follows: an external mail for an arm-split
  kind re-reads the triggering fact at send time (the ADR-0068
  render-at-send posture) and speaks the arm's own language — a decline is
  never announced as progress.

## Alternatives considered

- **Classify in the channels' `participates`** — `participates` receives the
  event, whose kind is arm-blind; the transition/slot arm exists only at the
  fire point. Pushing a re-read into every channel would duplicate the fire
  point's knowledge per channel.
- **Split the sub-event arms into new kinds** (e.g. `candidacy_offered`) — the
  kind vocabulary is stored, additive-only capture and a machine contract
  (webhook catalogs, MCP schema snapshots); reshaping machine contracts for a
  human-display concern inverts the dependency. The fire-point channel
  selection achieves the same delivery behavior with zero vocabulary churn.
- **A fifth work class for records/outcomes** — the four work classes are the
  adjudication's fixed vocabulary; outcome presentation is the landing
  surface's job (the settled-decision fold), not a delivery class.
- **Give an added announcement a work class so that it may go out** — the
  class would then say that the receiver has something to do when they do not,
  and machine consumers read the class too.
- **Remove `candidacy_stage_changed` from external channels entirely** — the
  offer and the decline are the two moments a candidate must not miss;
  removing them breaks return visits. Keeping all arms external sends
  announcements. The arm split is the decision.

## Consequences

- Email/push/sms become a working channel by construction: everything arriving
  is a decision, an exception, a deadline, or a notice the recipient asked
  for. Recipients can trust the
  channel's weight.
- Adding a kind now requires declaring its work class (typecheck-forced), and
  adding an external-channel kind requires a WORK arm (test-forced) — the
  classification question is asked once, at birth.
- Fire points that select channels per arm carry the reasoning as code
  comments; the pattern stays the exception, never the default publish path.
- `interview_result_recorded` (announcement: the counterpart's positive input
  — the receiver's own decision arrives separately as `interview_completed`)
  leaves the external channels and their preference rows; the kind itself
  stays in the vocabulary for machine consumers.
- The `info_needed` seat is vocabulary-only until a missing-information kind
  ships; the reserving test pins its emptiness so the first use is a
  deliberate decision, not drift.
