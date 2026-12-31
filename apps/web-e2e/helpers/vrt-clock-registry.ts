/**
 * Register each time-dependent computation wherever it renders, even when the current
 * fixture is stable. A single selector such as `decision-advance-brief` can also display
 * fixed text. Use `onlyWhen` to mask just the clock-derived instances so a mask cannot
 * hide fixed copy under test. Keep geometry independent of the browser so unit tests can
 * check coverage.
 */

/** One render-time derivation of `now`, and where it reaches the DOM. */
export interface ClockDerivedSurface {
  /** The render-time derivation this row is ABOUT — the function of `now`. */
  readonly derivation: string;
  /** CSS selector reaching the elements that derivation renders into. */
  readonly selector: string;
  /**
   * Present when the selector ALSO reaches instances that carry no clock input
   * (one testid, several legs). Only matching instances are demanded — and the
   * mask entry must carry the same filter, or it over-covers copy under test.
   */
  readonly onlyWhen?: RegExp;
  /** What clock, at what granularity, which boundary it crosses. */
  readonly why: string;
}

/** A `getBoundingClientRect()`-shaped box, in main-frame viewport coordinates. */
export interface ClockRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Does `hit` sit inside ONE of `masks`?
 *
 * Containment is EXACT — no slack. Both rectangles reaching this function are
 * read through the same in-page geometry reader (one snapshot per locator),
 * so where a mask names the element ITSELF the two readings agree outright. (The
 * rectangle Playwright actually PAINTS is measured elsewhere and never reaches
 * here, so it cannot justify slack either way.) Any tolerance would therefore
 * be asserted rather than measured — and asserted against a lane configured at
 * `maxDiffPixels: 0`, where half a pixel of drifting antialiased text is enough
 * to fail a shot this predicate had just called covered.
 *
 * Single-rectangle containment, not union coverage: a hit straddling two mask
 * rectangles is REPORTED. That is the specification rather than a shortcut —
 * two abutting masks whose seam crosses drifting text leave that seam visible,
 * and a union predicate would call it covered. Playwright paints a mask as one
 * axis-aligned rectangle per matched element (`Highlight.updateHighlight` sets
 * `left/top/width/height` from the element's box, with no radius and no clip),
 * so rectangle-in-rectangle is exactly the predicate the paint implements.
 */
export function isRectCovered(hit: ClockRect, masks: readonly ClockRect[]): boolean {
  return masks.some(
    (mask) =>
      hit.x >= mask.x &&
      hit.y >= mask.y &&
      hit.x + hit.width <= mask.x + mask.width &&
      hit.y + hit.height <= mask.y + mask.height,
  );
}

/**
 * Does this box put ink on the shot at all?
 *
 * A zero-area box paints nothing, so it cannot drift a pixel and is not
 * demanded. The DOM reader drops hidden and zero-area elements before coverage
 * comparison; this predicate also serves callers supplying plain rectangles.
 */
export function paintsPixels(rect: ClockRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

export const MATCHED_ORIGIN = /^Matched · /;

/**
 * Group selectors by clock calculation. Extend the existing row when the same value
 * appears on another screen. Check unmasked month and day labels separately from the
 * painted image because selectors alone cannot find every render.
 */
export const CLOCK_DERIVED_SURFACES: readonly ClockDerivedSurface[] = [
  {
    derivation: "waitingDaysOf",
    selector: '[data-testid="decision-waiting-line"]',
    why: "day / waitingSince + N × 24h per row. Fixed timestamps gain one day per run date.",
  },
  {
    derivation: "waitingDaysOf",
    selector: '[data-testid="decision-advance-brief"]',
    // The fixed leg (`card.advanceBrief` in employer-decision-card.tsx) prints
    // “{from} → {next} decision”, which is on camera in
    // page-decisions-panel-*.png. This filter is what keeps a mask off it.
    onlyWhen: /days since the (?:offer|decision)\./,
    why: "day / waitingSince + N × 24h for offered and accepted only. Other states use static copy.",
  },
  {
    derivation: "waitingDaysOf",
    selector: '[data-testid="interview-collecting-line"]',
    // Shiro's request and reminder in vrt-seed.ts move with the clock.
    // At 72 and 36 hours old they keep the same day counts in
    // `evaluationCollectingReminded`. The rail filters out the submitted
    // and self evaluations. A fixed date in a visible request would make
    // the label change as the clock advances.
    why: "day / requestedAt and lastRemindedAt each advance at N × 24h. Both offsets currently move with the seed. A fixed instant would change the counts.",
  },
  {
    derivation: "daysSince (home board waiting rows)",
    selector: '[data-testid^="home-board-decision-wait-"]',
    why: "day / waitingSince + N × 24h for the oldest waiting row",
  },
  {
    derivation: "jobBoardStallDays",
    selector: '[data-testid^="home-board-stall-"]',
    why: "day / (lastActivityAt ?? publishedAt) + N × 24h",
  },
  {
    derivation: "tenureText",
    selector: '[data-testid^="work-group-"][data-testid$="-tenure"]',
    why: "month / first day of the month in server local time, for current employment groups only",
  },
  {
    derivation: "absolute date from a relative seed (slot label)",
    selector: '[data-testid^="decision-card-schedule-"]',
    why: "day / An absolute slot date from a relative seed changes daily. Its length varies with month, day digits and year.",
  },
  {
    derivation: "absolute date from a relative seed (slot label)",
    // The card's deciding verb prints the agreed interview, 10 days after
    // the run day: 「12/1(Tue)11:00〜12:00」 today, a year at the end for
    // the ten days in which the interview has crossed into the next year.
    // The same button stands in the calendar panel's head.
    selector: '[data-testid^="decision-schedule-confirm-"]',
    why: "day / The button prints the interview time ten days after the run date. STAFF_SLOT_CONFIRM_VRT_CSS reserves space for variable month, day and year widths.",
  },
  {
    derivation: "absolute date from a relative seed (slot label)",
    // The calendar panel's head prints the same label in a full-width
    // paragraph, which folds on the 390px projects once the year joins it.
    selector: '[data-testid="decision-calendar-agreed"]',
    why: "day / The same interview date ten days ahead starts the panel. STAFF_SLOT_AGREED_VRT_CSS prevents wrapping across year boundaries.",
  },
  {
    derivation: "absolute draw time (matched candidate card origin chip)",
    selector: '[data-testid^="decision-card-matched-"][data-testid$="-origin"]',
    // The engine leg prints the card row's `drawn_at`, a relative seed
    // instant (vrt-seed.ts's match card); the search leg, seeded as the
    // staff home's second matched card, prints the interest's FIXED instant
    // through a year-omitting format, so it gains a year once a year, on
    // 1 January. The picture holds through that: the chip is masked and
    // MATCHED_ORIGIN_VRT_CSS reserves its width.
    why: "day / match_cards.drawn_at uses a relative seed. The search interest uses a fixed date that gains a year at midnight on January 1 in the display time zone.",
  },
  {
    derivation: "absolute proposal time (matched job card proposal chip)",
    selector: '[data-testid^="decision-card-match-"][data-testid$="-proposal"]',
    // The chip prints the open `offered` row's instant. The candidate
    // world's row is the untriaged scout's employer verb, which
    // `seedConversationScene` records on the run's own clock.
    why: "day / The proposal date moves with interests.occurred_at, seeded at now().",
  },
  {
    derivation: "absolute draw time (matched job room origin chip)",
    // The tone class leaves out the expressed_interest leg, whose chip is
    // longer than the width reserved for this one. If the tone is renamed, the
    // selector reaches both legs again, and the cut chip shows in the picture.
    selector: '[data-testid^="room-people-origin-"]:not(.bg-ink-tint)',
    // The expressed_interest leg prints a FIXED seed instant (the person's
    // own interested row); the matched leg prints the card row's `drawn_at`,
    // which wins over the exposure log in this room and which the seed sets to
    // one day before its own run. The mask entries carry the same filter.
    onlyWhen: MATCHED_ORIGIN,
    why: "day / The engine seeds match_cards.drawn_at one day before the run. ROOM_MATCHED_ORIGIN_VRT_CSS reserves width for changing month names and day digits. Search interests use a fixed instant.",
  },
  {
    derivation: "deriveReportBuckets",
    selector: '[data-testid="report-window-range"]',
    why: "day for the end (generatedAt), week or month for the start",
  },
  {
    derivation: "deriveReportBuckets",
    selector: '[data-testid="report-events"]',
    why: "week or month for the start, continuous for the end (now)",
  },
  {
    derivation: "deriveReportBuckets",
    // The first column of each trend line, held to one line of a fixed width by REPORT_TREND_START_VRT_CSS.
    selector: '[data-testid="report-trend-start"]',
    why: "week / each line of the trend opens with the Monday it starts on",
  },
  {
    derivation: "weekNumbersForJobs",
    // The number alone: its cell keeps its width, and the label under it stays in the picture. The number of
    // matches, beside it and on the staff home, is stable and stays under test: the seed puts one match at the
    // seed instant and one a week before, so the running week always holds exactly one.
    selector: '[data-testid^="job-match-interested-"]',
    why: "week / proposals seeded three and five days back leave the running week as the weekday moves",
  },
  {
    derivation: "weekNumbersForJobs",
    selector: '[data-testid^="job-match-replies-"]',
    why: "week / replies seeded some days back leave the running week as the weekday moves",
  },
  {
    derivation: "deriveReportBuckets",
    selector: '[data-testid="reports-events"]',
    why: "week or month for the start, continuous for the end (now)",
  },
  {
    derivation: "suggestion window",
    selector: '[data-testid="report-ask-source"]',
    why: "day / each lookback and snooze instant",
  },
  {
    derivation: "suggestion window",
    // Same component as the row above (candidate-suggestions.tsx
    // `SourceLine`), second face: the `fact` decision card on the candidate
    // home and the queue. The search world seeds one fact a company
    // asked for in a chat (the `decisions-asked-fact` shot masks its line); a
    // posting-sourced fact seeded anywhere else fails loudly here instead of
    // quietly repainting the shots once a day.
    selector: '[data-testid^="decision-card-fact-"][data-testid$="-source"]',
    why: "day / lookback and snooze instants on candidate home and the decision list. One question card matches in the search world.",
  },
  {
    derivation: "absolute date from a relative seed (decline cluster window)",
    // The displayed dates come from the earliest and latest state changes. They move
    // because the fixture backdates them, even though the query has no time filter. Keep
    // this entry so a future screenshot of the draft requires coverage.
    selector: '[data-testid="tell-draft-source"]',
    why: "day / job-tell.tsx:681-685 prints the earliest and latest relative stateChangedAt values as absolute M/D dates. No current matches.",
  },
  {
    derivation: "phone verification time remaining (expiresAt − now)",
    selector: '[data-testid="phone-code-remaining"]',
    why: "second / Countdown in phone-settings.tsx subtracts now from expires_at (seed time + 10 minutes) each second to show M:SS. A mask covers the digits and PHONE_CODE_REMAINING_VRT_CSS reserves width.",
  },
  {
    derivation: "2FA activation time remaining (expiresAt − now)",
    selector: '[data-testid="security-2fa-code-remaining"]',
    why: "second / CodeCountdown in security-settings.tsx subtracts now from expiresAt (sent time + 10 minutes) each second to show M:SS. A mask covers the digits and SECURITY_2FA_CODE_REMAINING_VRT_CSS reserves width.",
  },
  {
    derivation: "SMS challenge time remaining (expiresAt − now)",
    selector: '[data-testid="signin-sms-remaining"]',
    why: "second / ChallengeCountdown in signin.tsx subtracts now from expiresAt (sent time + 10 minutes) each second to show M:SS. A mask covers the digits and SIGNIN_SMS_REMAINING_VRT_CSS reserves width.",
  },
  {
    derivation: "weekStartOf",
    selector: '[data-testid="availability-week-range"]',
    why: "week / Monday at midnight in the display time zone. Below 720px the three-day table starts today and shifts at midnight each day. A week spanning years prints both years and wraps. AVAILABILITY_RANGE_VRT_CSS keeps it on one line.",
  },
  {
    derivation: "weekStartOf",
    selector: '[data-testid="availability-day-heads"]',
    why: "week / Monday at midnight in the display time zone. Below 720px the three-day table starts today and shifts at midnight each day.",
  },
  {
    derivation: "weekStartOf",
    selector: '[data-testid="decision-calendar-head"]',
    why: "week / Monday at midnight in the display time zone",
  },
  {
    derivation: "current date (start of the three-day table)",
    // The page calendar's back step below width 720: the 3-day grid opens on
    // the run day, so the step is pressable on every weekday but Monday. The
    // 7-day grid opens on Monday with the step always disabled, and the
    // decision panel's anchored grid opens by its anchor, not the clock, so
    // neither is demanded.
    selector:
      '[data-testid="availability-prev"]:enabled:not([data-testid="decision-calendar-panel"] *)',
    why: "day / midnight in the display time zone. Only Monday disables the button.",
  },
  {
    derivation: "absolute date from a relative seed (last activity)",
    selector: '[data-testid^="job-last-move-"]',
    why: "day / A relative seed rendered as M/D changes digit count at month boundaries (7/31 to 8/1).",
  },
  {
    derivation: "absolute date from a relative seed (application time)",
    selector: '[data-testid="engagement-applied-at"]',
    // seedApplicationWithSlot({ appliedDaysAgo: 8, anchor }) uses a date relative to anchor.
    why: "day / The absolute time eight days before the anchor shifts daily.",
  },
  {
    derivation: "absolute dates of interview options relative to the run date (candidate world)",
    // The candidate world proposes two interviews 11 and 12 days after the
    // run day (vrtCandidateSlotScene), and the slot card prints each as a
    // chip: 「12/2(Wed) 12:00〜13:00」 today, a year at the end once the
    // proposal lands in the year after the run day's. Every shot of the card
    // masks the options row the chips sit in.
    selector: '[data-testid^="decision-slot-choose-"]',
    why: "day / Dates 11 and 12 days after the anchor shift daily. CANDIDATE_SLOT_CHIP_VRT_CSS reserves space for changes in month, digits and year.",
  },
  {
    derivation: "absolute dates of interview options relative to the run date (candidate world)",
    // The evidence stack's slot row leads with the same label.
    selector: '[data-testid^="match-row-slot-"] > dt',
    why: "day / The evidence row heading repeats the dates 11 and 12 days after the anchor. CANDIDATE_SLOT_ROW_ITEM_VRT_CSS reserves width.",
  },
  {
    derivation: "absolute dates of interview options relative to the run date (candidate world)",
    // Below the label: the verdict reads the lead-time boundary off the
    // viewer's `now`, and the availability line prints the covering window
    // 「12/2(Wed) 12:00〜13:00 に含まれます」 — the same moving date again.
    selector: '[data-testid^="match-row-slot-"] > dd',
    why: "day / The row prints absolute availability dates 11 and 12 days after the anchor and compares the upcoming appointment to now. CANDIDATE_SLOT_ROW_VALUES_VRT_CSS prevents wrapping.",
  },
  {
    derivation: "absolute dates of events relative to the run date (active room timeline)",
    // Every entry prints its own instant to the minute, and a slot entry
    // repeats the proposed interview time in `slotProposed`. The candidate
    // world's entries all hang off the run day's anchor.
    selector: '[data-testid="engagement-timeline"] > li',
    why: "day / The timeline shows events N days before the anchor and interview options 11 and 12 days after it. ENGAGEMENT_TIMELINE_VRT_CSS fixes row height.",
  },
  {
    derivation: "seed timestamp (privacy record)",
    // Every ledger row opens with its occurredAt through formatZonedDateTime
    // (「2026/12/18 10:09・{会社名}: …」). The VRT seed writes those rows on
    // the database's own clock, which the shot clock does not move, so the
    // printed datetime is the seed run's. The hour has no leading zero: from
    // 10:00 the text is one glyph longer, and the /privacy rail's narrow rows
    // fold onto a second line.
    selector: '[data-testid="privacy-record-latest"] > li',
    why: "day / The seed timestamp gains a digit at 10:00 and wraps in the narrow record rail. PRIVACY_RECORD_LATEST_VRT_CSS fixes row height.",
  },
  {
    derivation: "seed timestamp (privacy record)",
    // The same rows on the ledger's own page (/privacy/history), the second
    // face of the derivation. At 390px the rows fold, and one of them needs a
    // line less from 1:00 to 9:59 AM.
    selector: '[data-testid="privacy-history-list"] > li',
    why: "day / The seed timestamp gains a digit at 10:00. On phones it takes one fewer line from 1:00 to 9:59 a.m. PRIVACY_HISTORY_VRT_CSS fixes row height.",
  },
  {
    derivation: "sharingEndDaysLeft (grace period row 2)",
    selector: '[data-testid^="shared-grace-"]',
    // Remaining sharing days use ceil((shareEndsAt − now)/day) — the
    // count drops by one every midnight of the person's clock.
    why: "day / Round up the time remaining until 14 days after closure. The count drops by one each day.",
  },
  {
    derivation: "sharingEndDate (post-closure page and room)",
    selector: '[data-testid="engagement-share-ends"]',
    // Sharing end date uses the absolute date 14 days after closure.
    // Relative seeds shift the date daily and can change digit counts across months.
    why: "day / The M/D date 14 days after closure shifts daily with the relative seed.",
  },
  {
    derivation: "sharingEndDate (post-closure page and room)",
    selector: '[data-testid="conversation-share-ends"]',
    // The room repeats the post-closure message with the same clock and format.
    why: "day / The M/D date 14 days after closure shifts daily with the relative seed.",
  },
  {
    derivation: "externalPublication.validThrough (absolute deadline for the published job)",
    selector: '[data-testid="external-valid-through-stored"]',
    // 「募集期限: ◯年◯月◯日」: the stored deadline's absolute
    // rendering. The seed states it as now + 10 years, so the printed day
    // moves with the seed instant — masked on brief-external-listed.
    why: "day / Only the published view prints the absolute date ten years after the seed run. It shifts daily.",
  },
  {
    derivation: "externalPublication.validThrough (absolute deadline for the published job)",
    selector: '[data-testid="public-job-valid-through"]',
    // The anonymous public page's rail prints the same stored deadline: the same derivation
    // reaching a second face, the
    // `interview-collecting-line` shape — masked on public-job.
    why: "day / The public page rail also prints the date ten years after the seed run. It shifts daily.",
  },
  {
    derivation: "job_versions.created_at (absolute date of the last change to job terms)",
    selector: '[data-testid="public-job-posting-updated-at"]',
    // 「更新日」: the latest job_versions row's created_at. The find
    // seed inserts that row with the column default (the seed run's own
    // instant), so the printed day is the run day — masked on public-job.
    why: "day / The find seed uses defaultNow for job_versions.created_at. The absolute date shifts daily.",
  },
  {
    derivation: "permissionStatus === expired (publication paused after the deadline)",
    selector: '[data-testid="external-publication-expired"]',
    // The expired notice invites the reader to update the deadline. The
    // DB judges validThrough <= statement_timestamp() at read time. The seed's
    // deadline is ten years ahead, so today the sentence matches nothing —
    // the row stands so a shortened seed cannot cross the boundary unnoticed.
    why: "second / Publication pauses when the database clock passes validThrough. The seed adds ten years, so no rows currently match.",
  },
  {
    derivation: "expires_at <= now() (expired invitation badge)",
    selector: '[data-testid^="org-invite-expired-"]',
    // For the “Expired” chip (D-257), the loader compares the invitation’s
    // expires_at against now() and the expiry column draws the chip in the
    // date's seat. The VRT seed's vrt-invitee-0 expired a day before the seed
    // instant, so today the chip is still (hit 1) — the row stands so a seed
    // whose expiry crosses the shot clock cannot flip the face unnoticed.
    // org-members-invites masks the invite rows whole; the revoke-armed shot
    // masks the invitation date and expiry cells, and the shooter hides the ones its menu
    // covers.
    why: "second / The badge compares database now() with expires_at. One row expired yesterday. org-members-invites masks the row. org-members-invite-revoke-armed masks the two date cells and hides the cell under the menu during capture.",
  },
  {
    derivation: "seed timestamp (invitation and expiration dates)",
    // The seed writes the invitations on the database's clock, which the shot
    // clock does not move: one column prints the seed run's day and the other
    // the day a week later. The table sizes its columns by their cells, so the
    // dates' width moves the heads, which no mask covers.
    selector: '[data-testid="org-invites-list"] > tr > td > span:not([data-testid])',
    why: "day / The table prints the seed date and the date seven days later. Month names and day digits shift all columns unless INVITE_DATE_VRT_CSS reserves width.",
  },
  {
    derivation: "interestAgoLabel",
    selector: '[data-testid^="interest-verb-"]',
    // Relative times for saving a job and expressing interest:
    // the interest-lens row's verb at publishedAgoLabel's cuts, from the
    // verb's own occurredAt. The VRT world seeds two FIXED saved instants
    // (2026-01-20/21) for the search seeker, and `search-interests` shoots
    // that lens: the sentence counts from those instants under the frozen
    // shot clock, and the entry masks it because a registered render is
    // masked wherever it reaches a shot.
    why: "day, week or month / The jobs of interest tab compares fixed occurredAt to the frozen capture clock. One masked match in search-interests.",
  },
  {
    derivation: "fixed seed date (omit the current year)",
    // The year-omitting formats (`formatSlotLabel`, `formatZonedShortDate`)
    // compare the instant's year with the viewer's `now`, so a FIXED seed
    // instant prints one string all year and another from 1 January on. The label leads each row
    // of the staff chat's slot list; the status chip, the candidate's answer
    // and the row's hands follow it and stay on camera. The row's other
    // parts are `thread-slot-<part>-<id>` too, so the label is the one that
    // comes first.
    selector: '[data-testid="thread-slots"] > li > [data-testid^="thread-slot-"]:first-child',
    why: "year / At midnight on January 1 in the display time zone, a fixed interview date outside the current year gains a year label. THREAD_SLOT_LABEL_VRT_CSS reserves width.",
  },
  {
    derivation: "fixed seed date (omit the current year)",
    // The staff chat's record rows for a confirmed interview and for its
    // cancellation: one sentence opening with the same label. The candidate
    // room's rows are `sys-timeline:*` and are not reached.
    selector: '[data-testid^="sys-slot-"]',
    why: "year / At midnight on January 1 in the display time zone, the same slot label starts a sentence and changes width and line count. THREAD_SYS_SLOT_VRT_CSS reserves space.",
  },
  {
    derivation: "fixed seed date (omit the current year)",
    // The candidate decision card's arrival line, on every card of every kind.
    // Most seeds write its instant on the run's clock, so it also moves daily;
    // the asked-fact card's is a fixed message instant and moves once a year.
    selector: '[data-testid="decision-card-waiting-since"]',
    why: "year / Fixed question cards change at midnight on January 1 in the display time zone. Run-relative cards change each day. The paragraph spans the full width.",
  },
] as const;

/** `derivation|selector` for every row, sorted — the registry's identity. */
export function registryIdentity(): string[] {
  return CLOCK_DERIVED_SURFACES.map((row) => `${row.derivation}|${row.selector}`).sort();
}

/**
 * A year-less month/day as the two year-omitting formats print it in the
 * locale the lane shoots (`formatSlotLabel`, `formatZonedShortDate`): month
 * 1–12, `/`, day 1–31, with no digit and no `/` on either side — so
 * 「1/17/2026」 is not one and both ends of 「10/26〜11/22」 are.
 */
export const YEARLESS_MONTH_DAY = /(?<![\d/])(?:1[0-2]|[1-9])\/(?:3[01]|[12]\d|[1-9])(?![\d/])/g;

/**
 * What the shooter writes over every year-less month/day under a mask before
 * it measures the boxes around it (helpers/vrt-yearless-paint.ts): the shape
 * the same two formats print once the year is on it, at its longest — a
 * two-digit month and a two-digit day. One fixed string rather than the
 * page's own date with a year at the end: whether a line wraps turns on a few
 * pixels, digits differ in width, and a reading that depends on the day's
 * digits is green one day and red the next on the same page.
 */
export const YEARLESS_PLANTED_DATE = "12/28/2028";

/**
 * One element allowed to paint a year-less `M/D` outside a mask.
 *
 * The shooter reads every such string off the picture it is about to take
 * (helpers/vrt-yearless-paint.ts) and fails the shot for one no row answers
 * for. A row is NOT a clock-driven render — those are `CLOCK_DERIVED_SURFACES`
 * and are masked; a row says why this string holds still across 1 January.
 *
 * What a `clock-year-date` row does not prove: that the instant feeding ITS
 * element is the pinned one. The row lists dates, and the suite checks each is
 * a date the seed pins somewhere — so a second, fixed instant seeded on the
 * same month/day into the same element prints a listed string and passes.
 * vrt-seed.test.ts pins the anchored columns themselves.
 */
export type YearlessPaintRow =
  | {
      /** A date whose instant the seed pins to the clock's own year. */
      readonly kind: "clock-year-date";
      readonly selector: string;
      /** The dates it may print, each a `vrtClockYearInstant` in vrt-seed.ts. */
      readonly monthDays: readonly string[];
      readonly why: string;
    }
  | {
      /** Not a date: a count that happens to be written `n/m`. */
      readonly kind: "count";
      readonly selector: string;
      readonly why: string;
    };

export const YEARLESS_PAINT_LEDGER: readonly YearlessPaintRow[] = [
  {
    kind: "clock-year-date",
    selector: '[data-testid="candidate-intent-chip"]',
    monthDays: ["1/20"],
    why: "The interview preference date (1/20) stays in the clock year via vrtClockYearInstant.",
  },
  {
    kind: "clock-year-date",
    selector: '[data-testid^="member-added-"]',
    monthDays: ["1/21", "1/22"],
    why: "The date added to the pool (1/21) stays in the clock year via vrtClockYearInstant.",
  },
  {
    kind: "count",
    selector: '[data-testid="panel-position"]',
    why: "The open panel shows the item position and total count (1/3).",
  },
  {
    kind: "count",
    selector: '[data-testid="slide-over-flow-position"]',
    why: "The second position indicator (1/3) appears under the name only in narrow panels below 15.5rem in height.",
  },
  {
    kind: "count",
    selector: '[data-testid="request-progress"]',
    why: "Returned evaluation requests (1/1).",
  },
  {
    kind: "count",
    selector: '[data-testid^="request-progress-"]',
    why: "Returned evaluation requests per list row (1/1).",
  },
  {
    kind: "count",
    selector: '[data-testid="tell-state"]',
    why: "Completed job fields (4/4).",
  },
  {
    kind: "count",
    selector: '[data-testid="decision-evaluation-progress"]',
    why: "Collected interview evaluations (1/3).",
  },
] as const;

/** `kind|selector|dates` for every ledger row, sorted — the ledger's identity. */
export function yearlessLedgerIdentity(): string[] {
  return YEARLESS_PAINT_LEDGER.map(
    (row) =>
      `${row.kind}|${row.selector}${row.kind === "clock-year-date" ? `|${row.monthDays.join(",")}` : ""}`,
  ).sort();
}
