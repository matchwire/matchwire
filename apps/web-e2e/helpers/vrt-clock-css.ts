/**
 * Shared vrtOnlyCss inventory for clock-driven text.
 *
 * Discipline: a mask hides PIXELS but neither the element's layout
 * contribution nor the mask rectangle itself — both track the element's real
 * box, so text whose WIDTH moves with the real clock (the SSR pass renders
 * on the server's live clock; the page.clock freeze reaches only the
 * browser) shifts unmasked siblings and flickers mask edges at every month
 * rollover or digit-count boundary (7/31 vs 12/31). Such text is therefore
 * covered BOTH ways: mask (pixels) + fixed width (geometry). Relative labels
 * ride anchored backdates, and a fixed seed instant printed with its year
 * prints the same glyphs every day — neither needs this. An absolute date
 * derived from the run day does: it prints a different date every day. So
 * does a fixed seed instant printed by a format that leaves the year out
 * while the viewer is in it: it gains the year on 1 January.
 *
 * The constants live here, not in the pages spec, so that another spec
 * shooting the same /report and /reports surfaces — the private side's lane
 * over the EE build — injects byte-identical CSS: one definition, every spec.
 *
 * Width values are Linux(CI)-measured: the natural label width at the
 * text-sub size (12.5px, Noto Sans JP) rounded up past the realistic longest
 * text so nothing clips in review; the box stays constant while the masked
 * text drifts harmlessly inside (overflow is hidden for the pathological
 * case only). The reservations for a FIXED seed instant printed by a
 * year-omitting format are the exception, and say so where they stand: they
 * are sized to the text without its year, and the text with its year is cut
 * under the mask — widening one of them moves the baselines.
 *
 * Record which values can drift in `vrt-clock-registry.ts`. Reserve their
 * geometry here. The screenshot helper checks the actual DOM and uses
 * `vrt-yearless-paint.ts` to find dates missing from the registry.
 *
 * Whether "mask + fixed width" holds for a date that gains its year is no
 * longer left to this file being read: before each capture the shooter writes
 * the year-carrying date over every year-less one the ledger does not answer
 * for and fails the shot if a box outside the masks moves or something under
 * a mask shows past it. A reservation for a fixed seed instant below that is
 * emptied reddens each shot where the longer text then moves a box.
 */

/** `display:inline-block` fixed-width reservation for one clock-driven element. */
function fixedWidth(selector: string, widthPx: number): string {
  return `${selector} { display: inline-block; width: ${widthPx}px; overflow: hidden; white-space: nowrap; }`;
}

/**
 * Profile tenure spans ("2022年4月〜現在(在籍4年4ヶ月)"): the current-role
 * group's duration counts up with the SSR clock. ALL tenure spans are fixed
 * uniformly (not just the current group) — simpler, and robust to group
 * reordering. Linux-measured: the seed's two labels render 185.3px /
 * 190.0px today, and the realistic longest shape
 * ("2019年12月〜現在(在籍10年11ヶ月)") 207.8px — 224px keeps slack without
 * wrapping the mobile header row.
 */
export const PROFILE_TENURE_VRT_CSS = fixedWidth(
  '[data-testid^="work-group-"][data-testid$="-tenure"]',
  224,
);

/**
 * Jobs-ledger last-move label ("最終の動き: 8/1"): the month/day rides the
 * seed's relative backdates, so a backdate window straddling a month boundary
 * renders "7/31" one day and "8/1" the next — one glyph fewer. The span is
 * `ml-auto` in its row, so the width change walks its LEFT edge and with it
 * the mask rectangle (observed as a 132px diff the night the seed window
 * crossed into August). Linux-measured on that run's mask rectangles: 92px at
 * four glyphs ("7/31"), 86px at three ("8/1"), so the longest realistic shape
 * ("最終の動き: 12/31", five glyphs) lands near 98px — 128px keeps slack, and
 * a faketime run at that very shape confirms it does not clip the box. The
 * slack is wider than this file's usual ~16px because the value landed in an
 * emergency self-unblock; re-baselining four PNGs to reclaim it is pure cost.
 * Fixed for ALL last-move spans, not the dated ones by id: the seed can grow a
 * job with activity at any time. The uniform rule also reserves 128px for the
 * activity-less row's "—", which wraps that one label onto its own line on the
 * 390px projects — deterministic, folded into the baseline, immune to the
 * calendar.
 */
export const JOB_LAST_MOVE_VRT_CSS = fixedWidth('[data-testid^="job-last-move-"]', 128);

/**
 * Employer report range label ("7/1〜8/1(今日まで)"): month/day digits move
 * daily and the label sits in the WindowPicker's flex row, so its width
 * shift walks the period tabs sideways. Linux-measured: 113.6px today
 * (7/1〜8/1), 143.5px at the longest shape (11/30〜12/31) — 160px keeps
 * slack.
 */
export const REPORT_WINDOW_RANGE_VRT_CSS = fixedWidth('[data-testid="report-window-range"]', 160);

/**
 * Employer report trend, the start of each line ("7/13", the last one "7/13 until today"): the date moves
 * every week and gains its year on 1 January, which would fold the last one onto a second line. The width is
 * the 9em of the column it stands in, so the reservation moves nothing in the picture.
 */
export const REPORT_TREND_START_VRT_CSS = fixedWidth('[data-testid="report-trend-start"]', 135);

/**
 * Employer report ask-source line ("出所: 8/1 求人を公開"): an inline span
 * whose month/day digits ride the anchored-backdate seed, so the text width
 * — and with it the MASK RECTANGLE's edge — moves with the calendar (the
 * candidate face's twin is a block-level <p>, whose mask box is
 * container-wide and immune; observed as a ~154px diff at the faketime +8d
 * run). Linux-measured: 135.5px today, 174.2px at the longest event shape
 * ("出所: 12/31 興味ありを伝えた") — 192px keeps slack. The date-free flow
 * shape ("出所: {from}から{to}への段間{pct}%") is deterministic and would merely
 * clip under the mask if a future seed ever rendered it.
 */
export const REPORT_ASK_SOURCE_VRT_CSS = fixedWidth('[data-testid="report-ask-source"]', 192);

/**
 * Each row under “Events in this period” is a wrapping flex line of
 * "{date} {label} {job}", and the date's glyph count moves with the calendar
 * — on the 390px projects a row crosses its wrap threshold and flips
 * between one and two lines, a HEIGHT change the list mask cannot absorb
 * (observed as a 26px page-height diff at the faketime +40d run). Pin every
 * row's BOX to one line via `height: 1lh` + clip: row count is
 * seed-determined, so the list height becomes constant while the masked
 * text keeps wrapping (harmlessly, clipped) inside. Never `flex-wrap:
 * nowrap` here — unshrinkable flex children would propagate their
 * min-content width up the flex ancestry and widen the whole page
 * (measured: 390px viewport → 507px document).
 */
function singleLineRows(selector: string): string {
  return `${selector} > li { height: 1lh; overflow: hidden; }`;
}

/** Both masked timelines gain a line on mobile when a date gains its year. */
export const REPORT_EVENTS_VRT_CSS = [
  singleLineRows('[data-testid="report-events"]'),
  singleLineRows('[data-testid="report-highlight"] > ul'),
].join("\n");

/** The English proposal chip can otherwise wrap at the year boundary inside its masked row. */
export const MATCH_PROPOSAL_ROW =
  '[data-testid^="decision-card-match-"][data-testid$="-proposal-row"]';
export const MATCH_PROPOSAL_VRT_CSS = `${MATCH_PROPOSAL_ROW} { overflow: hidden; white-space: nowrap; }`;

/** Candidate reports events list — the community and EE arms share it. */
export const REPORTS_EVENTS_VRT_CSS = singleLineRows('[data-testid="reports-events"]');

/** Reserved width of the 「残り10:00」 countdown label, shared by the three countdown faces below. */
const CODE_REMAINING_WIDTH_PX = 88;

/**
 * Phone verification countdown: 「残り9:58」 re-renders every
 * second off the seeded expires_at, so both the glyphs and (at the 10:00 →
 * 9:59 boundary) the glyph COUNT move between the two harvest runs. The span
 * sits in a flex row left of the right-edge verb group — mask (pixels) +
 * this fixed width (geometry). 88px covers the longest shape 「残り10:00」at
 * text-meta with slack.
 */
export const PHONE_CODE_REMAINING_VRT_CSS = fixedWidth(
  '[data-testid="phone-code-remaining"]',
  CODE_REMAINING_WIDTH_PX,
);

/**
 * The security tab's 2FA activation countdown: the same shape and
 * slack as the phone stage's — mask (pixels) + this fixed width (geometry).
 */
export const SECURITY_2FA_CODE_REMAINING_VRT_CSS = fixedWidth(
  '[data-testid="security-2fa-code-remaining"]',
  CODE_REMAINING_WIDTH_PX,
);

/** The sign-in challenge countdown: same shape and slack again. */
export const SIGNIN_SMS_REMAINING_VRT_CSS = fixedWidth(
  '[data-testid="signin-sms-remaining"]',
  CODE_REMAINING_WIDTH_PX,
);

/**
 * The staff home's matched-candidate origin chip (「マッチング・10/10」): the
 * engine leg prints the card row's `drawn_at`, a relative seed instant, as a
 * zero-free Asia/Tokyo month/day, so the glyph count moves between 「9/23」
 * and 「10/10」 at every month boundary. The chip is a text-hugging StateChip
 * in the card header's wrapping flex row beside the name, the job chip and the
 * door — the row cannot be masked without covering copy under test, so the
 * chip takes mask (pixels) + this fixed width (geometry). ONE selector reaches
 * both legs, so the width covers the longest shape the search leg can print.
 * `formatZonedShortDate` adds the year once the instant's year differs from
 * the run's, so the search leg's FIXED 2026-06-03 instant reads
 * 「検索から興味あり・2026/6/3」 from 2027-01-01 JST on. Linux-measured mask
 * rectangles: 116px at 「マッチング・9/23」, 152px at 「検索から興味あり・6/3」,
 * so the year shape lands near 186px and the widest the selector can ever
 * print (「検索から興味あり・2026/12/31」) near 200px — 208px keeps slack past
 * both. The chip is a flex item, so `display: inline-block` is blockified and
 * the row height stays; on the 390px projects the wider box wraps the engine
 * card's header one line further — deterministic, folded into the baseline,
 * immune to the calendar.
 */
export const MATCHED_ORIGIN_VRT_CSS = fixedWidth(
  '[data-testid^="decision-card-matched-"][data-testid$="-origin"]',
  208,
);

/**
 * The job room's matched chip (`Matched · Dec 21, 2026`): it prints the card
 * row's `drawn_at`, which the seed sets to the day before its run, so both the
 * month's name and a one-digit day change its width. The chip hugs
 * its text, so the mask's right edge moves with it. Linux-measured over a year:
 * 156.31px (`Jul 1, 2027`) to 170.16px (`May 10, 2027`), so 176px holds all of
 * them. The person's own interested chip carries the same
 * testid, prints a fixed instant, is longer than this box and is on camera, so
 * the selector leaves out the tone it wears.
 */
export const ROOM_MATCHED_ORIGIN_VRT_CSS = fixedWidth(
  '[data-testid^="room-people-origin-"]:not(.bg-ink-tint)',
  176,
);

/**
 * The two dates of a pending invitation (`Dec 21, 2026`): when it was sent and
 * when it expires, seven days later, both on the database's clock. The table
 * lays out its columns by their widest cell, so a date of another width moves
 * every column, and the heads above the masked rows are on camera. Linux-measured
 * over a year: the widest date is 89.28px (`May 10, 2027`), so 92px holds all of
 * them. The label before a date and the expired
 * chip carry a testid of their own and keep their width.
 */
export const INVITE_DATE_VRT_CSS = fixedWidth(
  '[data-testid="org-invites-list"] > tr > td > span:not([data-testid])',
  92,
);

/**
 * The interest lens's bottom-right sentence (「{n}か月前に気になった」 on the
 * VRT world's two saved rows): the month count rides the difference between a
 * FIXED seed instant and the run's day, so its digit count steps from
 * 「9か月前」 to 「10か月前」 as the seed ages. The span sits in a `justify-end`
 * row, so a wider label walks its LEFT edge and with it the mask rectangle —
 * mask (pixels) + this fixed width (geometry). The box's right edge stays
 * under the star while the text drifts left-aligned inside it, under the mask.
 * The selector stamps every row's tail, and an `interested` row prints the
 * longer 「{n}か月前に興味ありを伝えました」, so the width is sized for that
 * shape rather than the saved one the seed renders today. Linux-measured:
 * 115px at 「8か月前に気になった」 (about 12px per ideograph, 7px per digit),
 * so the longest shape at two digits lands near 181px — 192px keeps slack.
 */
export const INTEREST_VERB_VRT_CSS = fixedWidth('[data-testid^="interest-verb-"]', 192);

/**
 * The candidate slot card's chips (「12/2(水) 12:00〜13:00」): the proposals
 * sit 11 and 12 days after the run day, so the label's glyph count moves at
 * every month and two-digit-day boundary and gains a year once the proposal
 * lands in the year after the run day's. The chips share a wrapping flex row
 * with the detail link, so a wider chip changes how many lines the row takes
 * — a HEIGHT change the row's mask cannot absorb (measured on a replay at
 * 12/20: the two chips of the decide page folded from one line to two).
 * With every chip the same width the line count is a function of the box
 * alone. 184px is just past the label's width in the committed baselines
 * (about 175px). The row also holds the detail link, so a chip is kept as
 * near its own width as it can be: shot with CI's font package at this
 * width, the home, queue and panel shots keep the heights they had. A year
 * in front is clipped, under the mask.
 */
export const CANDIDATE_SLOT_CHIP_VRT_CSS = fixedWidth(
  '[data-testid^="decision-slot-choose-"]',
  184,
);

/**
 * The evidence stack's slot row: the label leads a wrapping flex line with the
 * verdict chip beside it, so a longer label pushes the chip onto its own
 * line. Fixed, the chip's seat no longer reads the label.
 */
export const CANDIDATE_SLOT_ROW_ITEM_VRT_CSS = fixedWidth(
  '[data-testid^="match-row-slot-"] > dt',
  184,
);

/**
 * The same row's value lines (「あなたの空き枠 12/2(水) 12:00〜13:00
 * に含まれます」): full-width lines whose text folds once it outgrows the
 * row — today already on the 390px projects. One clipped line each, so the
 * row's height stops reading the date. No width is declared: the lines keep
 * the row's own.
 */
export const CANDIDATE_SLOT_ROW_VALUES_VRT_CSS =
  '[data-testid^="match-row-slot-"] > dd { overflow: hidden; white-space: nowrap; }';

/**
 * The engagement page's timeline: every entry is a stamp line and a sentence,
 * and a slot entry's sentence carries the proposed interview's date — its
 * glyph count moves with the calendar and folds the sentence on the 390px
 * projects. Each paragraph of an entry is pinned to one line box, the
 * `singleLineRows` posture one level down (an entry is several paragraphs,
 * and how many is the seed's to say).
 */
export const ENGAGEMENT_TIMELINE_VRT_CSS =
  '[data-testid="engagement-timeline"] > li > p { height: 1lh; overflow: hidden; }';

/**
 * The privacy page's history rail (its latest three ledger rows): each row opens
 * with the datetime the seed wrote on the run's own clock, printed with an
 * hour that has no leading zero, so the row is one glyph longer from 10:00
 * than before it. The rail is narrow, and a row that fits on one line at a
 * one-digit hour folds onto a second line at a two-digit hour — a HEIGHT
 * change the list's mask cannot absorb, which moves the card's bottom edge
 * and everything under it. One clipped line each, so the rail's height stops
 * reading the hour. No width and no height are declared: the rows keep their
 * own padding and border, and only the text line is fixed.
 */
export const PRIVACY_RECORD_LATEST_VRT_CSS =
  '[data-testid="privacy-record-latest"] > li { overflow: hidden; white-space: nowrap; }';

/**
 * The same ledger rows on their own page (/privacy/history). On the 390px
 * projects the rows fold, and one of them sits at the edge: it needs a line
 * less from 1:00 to 9:59 AM, when the hour has one digit and `AM` is a third
 * of a pixel narrower than `PM`. One clipped line each, as on the rail.
 */
export const PRIVACY_HISTORY_VRT_CSS =
  '[data-testid="privacy-history-list"] > li { overflow: hidden; white-space: nowrap; }';

/**
 * The staff schedule card's deciding verb (「12/1(火)11:00〜12:00で確定」): the
 * agreed interview sits 10 days after the run day, so the label's glyph count
 * moves at every month and two-digit-day boundary and gains a year
 * (「2027/1/1(金)11:00〜12:00で確定」) for the ten days in which the interview
 * has crossed into the next year and the viewer has not. The button shares a
 * wrapping flex row with 「枠を出し直す」, so its width decides how many lines
 * the row takes, on the queue's card and in the calendar panel's head alike.
 * Linux-measured with CI's font package: 210.1px at 「12/1(火)」, 218.2px at
 * the longest shape without a year (「12/31(木)」), 249.5px at
 * 「2027/1/12(火)」 — 224px is just past the longest without a year, and at
 * that width every shot keeps the line count it has (one line on the desktop
 * projects, two on the 390px ones). A label with a year outgrows the box and
 * is cut at its right edge, under the mask.
 */
export const STAFF_SLOT_CONFIRM_VRT_CSS = fixedWidth(
  '[data-testid^="decision-schedule-confirm-"]',
  224,
);

/**
 * The calendar panel's agreed-slot line (「候補者が合意した枠:
 * 12/1(火)11:00〜12:00」): a full-width paragraph printing the same label,
 * which folds onto a second line on the 390px projects once the year joins
 * it (measured: 25.5px to 51px) and pushes the grid below it down — a HEIGHT
 * change the head's mask cannot absorb. One clipped line, so the head's
 * height stops reading the date. No width is declared: the paragraph keeps
 * its column's own.
 */
export const STAFF_SLOT_AGREED_VRT_CSS =
  '[data-testid="decision-calendar-agreed"] { overflow: hidden; white-space: nowrap; }';

/**
 * The staff chat's slot rows (「1/28(水)14:00〜15:00」): the label leads a
 * wrapping flex row, with the status chip, the candidate's answer, the
 * calendar link and the row's hands behind it. The agreed-terms chat seeds
 * two FIXED slots, so the label prints the same glyphs all year — and gains
 * the year (「2026/1/28(水)14:00〜15:00」) from 1 January of the next one,
 * which pushes the row's tail onto another line: a HEIGHT change the label's
 * mask cannot absorb. With the label one width the row's line count stops
 * reading the date. Linux-measured with CI's font package: 145.9px at
 * 「1/28(水)…」, 137.6px at 「2/5(木)…」, 185.1px and 176.8px with the year —
 * 152px is just past the longer label without a year, and at that width
 * the shot keeps the line count it has on every project. A label with a
 * year outgrows the box and is cut at its right edge, under the mask.
 */
export const THREAD_SLOT_LABEL_VRT_CSS = fixedWidth(
  '[data-testid="thread-slots"] > li > [data-testid^="thread-slot-"]:first-child',
  152,
);

/**
 * The same chat's record row for the confirmed interview
 * (「1/28(水)14:00〜15:00の面談が確定しました」): a dashed box that hugs its
 * sentence and sits centred in the record, so a longer sentence walks both
 * of its edges — and the mask's — and on the 390px projects folds onto a
 * second line (measured: 270.5×43.2px without the year; 303.1×43.2px on the
 * desktop projects and 285×64.5px on the 390px ones with it). One fixed,
 * unfolding box: 272px is just past the row without a year (the width
 * counts the row's padding and border), and fits the 285px the record gives
 * a row at 390px. A sentence with a year is cut at the box's right edge,
 * under the mask. A cancellation row carrying the candidate's quoted words
 * has a second line, which this box would cut at its right edge too once it
 * is longer than the box: no shot seeds one, and the shot that does needs
 * its own reservation.
 */
export const THREAD_SYS_SLOT_VRT_CSS = fixedWidth('[data-testid^="sys-slot-"]', 272);

/**
 * The calendar's week range. The product reserves its width but folds a range
 * longer than the box, and the week that holds the new year is one, because it
 * prints both years (`Dec 28, 2026 – Jan 3, 2027`). Folded, it makes the
 * toolbar and the page 22px taller. The line is cut at the box under the mask.
 */
export const AVAILABILITY_RANGE_VRT_CSS =
  '[data-testid="availability-week-range"] { overflow: hidden; white-space: nowrap; }';

/**
 * Availability week calendar: the now-line's column/offset and the
 * short-notice schedule hatch heights derive from the RUN's wall clock (weekday +
 * minute), so no mask rectangle is stable across two independent runs —
 * VRT hides both outright and the interaction tests own their behavior.
 * The range above is masked and kept on one line.
 */
export const AVAILABILITY_CLOCK_VRT_CSS = [
  AVAILABILITY_RANGE_VRT_CSS,
  '[data-testid="availability-now-line"],',
  '[data-testid^="availability-past-overlay-"],',
  '[data-testid^="availability-lead-overlay-"] {',
  "  display: none !important;",
  "}",
].join("\n");
