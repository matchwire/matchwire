import { createHash } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { isolateRateLimitBucket } from "../../helpers/rate-limit";
import { E2E_PORT, withDb } from "../../helpers/db";
import {
  STABLE_SETTLE_TIMEOUT_MS,
  settleOwnReads,
  watchReactCommits,
} from "../../helpers/own-reads-settle";
import { collectPageMetrics, pageOverflowPx } from "../../helpers/reflow-geometry";
import { ageVerification, E2E_PASSWORD, verifyNow } from "../../helpers/session";
import {
  AVAILABILITY_CLOCK_VRT_CSS,
  AVAILABILITY_RANGE_VRT_CSS,
  CANDIDATE_SLOT_CHIP_VRT_CSS,
  CANDIDATE_SLOT_ROW_ITEM_VRT_CSS,
  CANDIDATE_SLOT_ROW_VALUES_VRT_CSS,
  ENGAGEMENT_TIMELINE_VRT_CSS,
  INTEREST_VERB_VRT_CSS,
  INVITE_DATE_VRT_CSS,
  JOB_LAST_MOVE_VRT_CSS,
  MATCHED_ORIGIN_VRT_CSS,
  MATCH_PROPOSAL_ROW,
  MATCH_PROPOSAL_VRT_CSS,
  PHONE_CODE_REMAINING_VRT_CSS,
  PRIVACY_HISTORY_VRT_CSS,
  PRIVACY_RECORD_LATEST_VRT_CSS,
  SECURITY_2FA_CODE_REMAINING_VRT_CSS,
  SIGNIN_SMS_REMAINING_VRT_CSS,
  STAFF_SLOT_AGREED_VRT_CSS,
  THREAD_SLOT_LABEL_VRT_CSS,
  THREAD_SYS_SLOT_VRT_CSS,
  STAFF_SLOT_CONFIRM_VRT_CSS,
  PROFILE_TENURE_VRT_CSS,
  REPORTS_EVENTS_VRT_CSS,
  REPORT_ASK_SOURCE_VRT_CSS,
  REPORT_EVENTS_VRT_CSS,
  REPORT_TREND_START_VRT_CSS,
  REPORT_WINDOW_RANGE_VRT_CSS,
  ROOM_MATCHED_ORIGIN_VRT_CSS,
} from "../../helpers/vrt-clock-css";
import { MATCHED_ORIGIN } from "../../helpers/vrt-clock-registry";
import { readVrtClock } from "../../helpers/vrt-clock";
import {
  VRT_2FA_CODE_STORAGE_STATE,
  VRT_2FA_DONE_EMAILS,
  VRT_2FA_ON_EMAIL,
  VRT_2FA_ON_STORAGE_STATE,
  VRT_2FA_SETUP_STORAGE_STATE,
  VRT_ADVANCE_CANDIDACY_ID,
  VRT_AGREED_THREAD_ID,
  VRT_EVAL_CANDIDATE_ID,
  VRT_EVAL_REQUEST_ID,
  VRT_FIND_CANDIDACY_ID,
  VRT_FIND_JOB_ID,
  VRT_FIND_PERSON_MAIN_ID,
  VRT_FIND_POOL_ID,
  VRT_EVALUATOR_STORAGE_STATE,
  VRT_FIND_STORAGE_STATE,
  VRT_GATED_STAFF_EMAIL,
  VRT_GATED_STAFF_STORAGE_STATE,
  VRT_INTERVIEW_CANDIDACY_ID,
  VRT_JOB_ASK_ID,
  VRT_JOB_FULL_ROOM_ID,
  VRT_MATERIAL_CANDIDATE_STORAGE_STATE,
  VRT_2FA_SETUP_EMAIL,
  VRT_CANDIDATE_EMAIL,
  VRT_ONBOARDING_EMAIL,
  VRT_ONBOARDING_MATERIAL_STORAGE_STATE,
  VRT_ONBOARDING_STORAGE_STATE,
  VRT_ORG_ADMIN_EMAIL,
  VRT_ORG_ADMIN_STORAGE_STATE,
  VRT_PHONE_AUTH_STORAGE_STATE,
  VRT_PHONE_CODE_STORAGE_STATE,
  VRT_PHONE_FULL_STORAGE_STATE,
  VRT_REPLY_THREAD_ID,
  VRT_SCHEDULE_CANDIDACY_ID,
  VRT_SEARCH_STORAGE_STATE,
  VRT_INVITE_TOKEN,
  VRT_STAFF_EMAIL,
  VRT_THREAD_ID,
} from "../../helpers/vrt-seed";
import { shootMasked } from "../../helpers/vrt-shoot.ts";
import {
  stableScanTarget,
  themeForProject,
  VRT_STABLE_REALMS,
  type VrtTheme,
} from "../../helpers/vrt-inventory";
import { VRT_PAGE_SHOT_TAG } from "../../helpers/vrt-projects.ts";

// The shell theme pin (apps/web/app/theme.ts THEME_COOKIE_NAME): matched
// with each project's colorScheme emulation so nothing depends on the OS
// scheme.
const THEME_COOKIE_NAME = "mw_theme";

interface VrtPage {
  slug: string;
  url: string;
  /** Per-page masked locators: absolute dates only, reviewable here. */
  masks: (page: Page) => Locator[];
  /**
   * What the picture holds: the whole page (the default), or the wide
   * dialog's card alone (ADR-0097). A card picture is the card's own box with
   * everything outside it hidden by the shooter, so the page under the modal
   * moves only its own picture; its masks are on elements inside the card.
   */
  subject?: "dialog-card";
  /**
   * Hydration beacon test ID (default `shell-header`). Shell-less surfaces
   * carry their own `data-hydrated` — the entrance family stamps it on
   * `entrance-frame`.
   */
  settleTestId?: string;
  // Complete the interaction before capturing the page.
  prepare?: (page: Page) => Promise<void>;
  // Set the session age just before navigation because it controls whether the password field
  // appears.
  arrange?: () => Promise<void>;
  /**
   * Test-only CSS injected right before the shot. For geometry that
   * masks cannot absorb — an element whose own HEIGHT moves with the calendar
   * (masks track boxes; a box-size change shifts everything below it) — a
   * min-height reservation fixes the box while the masked text inside keeps
   * drifting harmlessly. The WIDTH twin: real-clock text whose
   * glyph count moves with the calendar shifts flex siblings sideways and
   * moves its own mask rectangle, so it gets a fixed-width reservation on
   * top of its mask (shared constants in helpers/vrt-clock-css.ts).
   * Injected via addStyleTag AFTER hydration settles
   * (the style element lives outside the React tree, so re-renders cannot
   * shed it), and only on the VRT shot path — dev, functional e2e, and the
   * product build render the untouched layout. Like the mask lists, the
   * injected CSS is a reviewable inventory: page-specific reservations are
   * declared inline here, and the clock-drift constants both VRT specs
   * share live in helpers/vrt-clock-css.ts.
   */
  vrtOnlyCss?: string;
  // Enable tablet captures only for cases with distinct layouts.
  tablet?: true;
}

/**
 * The page calendar's “‹ Previous” below width 720. The 3-day grid opens on
 * the run day (D-450), so the step can go back to this week's Monday on
 * every weekday but Monday: whether it is pressable moves with the run's
 * weekday (the clock registry's “Today’s date” row). The 7-day grid always
 * opens on Monday with the step disabled, so the mask covers it on the
 * narrow shots only, and the wide shots keep the step under test.
 */
function narrowCalendarStepMasks(page: Page): Locator[] {
  const width = page.viewportSize()?.width ?? 0;
  return width < 720 ? [page.getByTestId("availability-prev")] : [];
}

/** The two of a job's three week numbers whose seeds leave the running week as the weekday moves. */
function weekNumberMasks(page: Page): Locator[] {
  return [
    page.locator('[data-testid^="job-match-interested-"]'),
    page.locator('[data-testid^="job-match-replies-"]'),
  ];
}

const PAGES: VrtPage[] = [
  {
    slug: "report",
    url: "/report",
    // The range, timeline, highlights, and ask provenance contain absolute dates that change daily.
    masks: (page) => [
      page.getByTestId("report-window-range"),
      page.getByTestId("report-events"),
      page.getByTestId("report-highlight"),
      page.getByTestId("report-ask-source"),
      page.getByTestId("report-trend-start"),
    ],
    // A mask hides text but preserves its width. Fix the width when server time can change the
    // layout.
    vrtOnlyCss: [
      REPORT_WINDOW_RANGE_VRT_CSS,
      REPORT_ASK_SOURCE_VRT_CSS,
      REPORT_EVENTS_VRT_CSS,
      REPORT_TREND_START_VRT_CSS,
    ].join("\n"),
  },
  {
    slug: "job-room",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}`,
    masks: (page) => [
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="room-people-origin-"]').filter({ hasText: MATCHED_ORIGIN }),
      ...weekNumberMasks(page),
    ],
    vrtOnlyCss: ROOM_MATCHED_ORIGIN_VRT_CSS,
  },
  {
    slug: "job-pipeline",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/pipeline`,
    masks: () => [],
  },
  {
    slug: "job-settings",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings`,
    masks: () => [],
  },
  {
    slug: "job-settings-interview-eval",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings?panel=interview-eval`,
    masks: () => [],
  },
  {
    slug: "job-settings-seat-armed",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/settings?panel=seat`,
    masks: () => [],
    prepare: async (page) => {
      await page.getByTestId("room-seat-to-on_hold").click();
      await expect(page.getByTestId("room-seat-question-on_hold")).toBeVisible();
    },
  },
  {
    // job1 is externally ready and not yet permitted: the page's
    // tail is the unpublished face with the listing button enabled — the section's
    // primary state rides this shot; the incomplete and published faces have their own.
    slug: "brief",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/brief`,
    masks: () => [],
  },
  {
    slug: "jobs-new",
    url: "/jobs/new",
    masks: () => [],
  },
  {
    slug: "brief-unpublish-armed",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/brief`,
    masks: () => [],
    prepare: async (page) => {
      await page.getByTestId("posting-unpublish").click();
      await expect(page.getByTestId("posting-unpublish-question")).toBeVisible();
    },
  },
  {
    // job2 names no address, contact, wage or place of work: the unpublished face
    // with the blockers listed and the primary disabled.
    slug: "brief-external-missing",
    url: `/jobs/${VRT_JOB_ASK_ID}/brief`,
    masks: () => [],
  },
  {
    slug: "job-public-preview",
    url: stableScanTarget("staff-job-public-preview").url,
    masks: () => [],
  },
  {
    slug: "tell",
    url: `/jobs/${VRT_JOB_FULL_ROOM_ID}/tell`,
    masks: () => [],
  },
  {
    slug: "company",
    url: stableScanTarget("staff-company").url,
    masks: () => [],
  },
  {
    slug: "org-ready",
    url: stableScanTarget("staff-org-ready").url,
    masks: () => [],
  },
  {
    slug: "decisions-staff",
    url: "/org/decisions",
    // Recent decision-log rows include the decision date; the reply card's
    // wait line counts from the thread's FIXED instant.
    masks: (page) => [
      page.getByTestId("decisions-rail").locator("li"),
      page.getByTestId("decision-waiting-line"),
      // The schedule card's slot label is a relative date.
      page.locator('[data-testid^="decision-card-schedule-"]'),
      // The matched card's origin chip prints the card row's relative draw instant.
      // Its width moves with the date's glyph count, so the chip is covered
      // both ways: mask (pixels) + fixed width (geometry, vrtOnlyCss).
      page.locator('[data-testid^="decision-card-matched-"][data-testid$="-origin"]'),
    ],
    vrtOnlyCss: [MATCHED_ORIGIN_VRT_CSS, STAFF_SLOT_CONFIRM_VRT_CSS].join("\n"),
  },
  {
    slug: "jobs-list",
    url: "/jobs",
    // Each row's last-move label prints a month/day derived from the seed's
    // relative backdates, which moves daily — masked for pixels, fixed-width
    // for geometry (the mask rectangle tracks the real box).
    masks: (page) => [page.locator('[data-testid^="job-last-move-"]'), ...weekNumberMasks(page)],
    vrtOnlyCss: JOB_LAST_MOVE_VRT_CSS,
    // The ledger row is the one face with a 768–1023 shape of its own (one
    // job in two tiers, D-223 (b)), so it is the one page shot at 768.
    tablet: true,
  },
  {
    // The job switcher overlay on its default face: the pending-only short
    // list with the countless chips and the ledger door. Opened over the
    // company page — a jobs-unrelated surface (the anywhere-invocation) with
    // no daily-moving text behind the translucent scrim, so the entry lists
    // no mask.
    slug: "job-switcher",
    url: "/company",
    masks: () => [],
    prepare: async (page) => {
      await page.getByTestId("job-switcher-trigger").click();
      await expect(page.locator('[data-testid^="job-switcher-option-"]').first()).toBeVisible();
    },
  },
  {
    slug: "menu-staff",
    url: "/company",
    masks: () => [],
    prepare: async (page) => {
      await page.getByTestId("shell-context-trigger").click();
      await expect(page.getByTestId("shell-theme-option-auto")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-security",
    url: "/company?settings=security",
    subject: "dialog-card",
    masks: () => [],
    // The tab as most people open it, long after their sign-in: the start's
    // password field drawn, whatever the run's length.
    arrange: () => ageVerification("staff", VRT_STAFF_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("security-password-current")).toBeVisible();
      await expect(page.getByTestId("security-2fa-password")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-account",
    url: "/company?settings=account",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("account-email")).toBeVisible();
      await expect(page.getByTestId("account-name-input")).toBeVisible();
      await expect(page.getByTestId("avatar-settings")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-data",
    url: "/company?settings=data",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("leave-start")).toBeVisible();
      await expect(page.getByTestId("erase-person-start")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-notifications",
    url: "/company?settings=notifications",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("notifications-table")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-connections",
    url: "/company?settings=connections",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("settings-tab-data")).toBeVisible();
      await expect(page.getByTestId("connections-calendar-unavailable")).toBeVisible();
    },
  },
  {
    slug: "staff-settings-modal-ai",
    url: "/company?settings=ai",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("ai-connect-guide")).toBeVisible();
      await expect(page.getByTestId("mcp-url-pending")).toBeVisible();
    },
  },
  {
    // This card displays no waiting time, so the screenshot needs no date mask.
    slug: "decisions-advance",
    url: `/org/decisions/advance/${VRT_ADVANCE_CANDIDACY_ID}`,
    masks: () => [],
  },
  {
    // The waiting time shares a paragraph with the evaluator's name. Playwright masks the
    // entire element.
    slug: "decisions-advance-interview",
    url: `/org/decisions/advance/${VRT_INTERVIEW_CANDIDACY_ID}`,
    masks: (page) => [page.getByTestId("interview-collecting-line")],
  },
  {
    slug: "decisions-calendar",
    url: "/org/decisions",
    masks: (page) => [
      page.getByTestId("decisions-rail").locator("li"),
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="decision-card-schedule-"]'),
      page.getByTestId("decision-calendar-head"),
      page.getByTestId("availability-week-range"),
      page.getByTestId("availability-day-heads"),
    ],
    prepare: async (page) => {
      // If the agreed slot wraps before the first paint, moving the January
      // range up can leave pixels from the J outside its mask in Chromium.
      await page.addStyleTag({
        content: [
          STAFF_SLOT_CONFIRM_VRT_CSS,
          STAFF_SLOT_AGREED_VRT_CSS,
          AVAILABILITY_RANGE_VRT_CSS,
        ].join("\n"),
      });
      await page
        .getByTestId(`decision-card-schedule-${VRT_SCHEDULE_CANDIDACY_ID}`)
        .getByTestId("decision-open")
        .click();
      await expect(page.getByTestId("decision-calendar-body")).toHaveAttribute(
        "aria-busy",
        "false",
      );
      await expect(page.locator('[data-testid^="availability-highlight-"]')).toHaveCount(1);
    },
  },
  {
    slug: "decisions-chat",
    url: "/org/decisions?tab=reply",
    masks: (page) => [
      page.getByTestId("decisions-rail").locator("li"),
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="decision-card-schedule-"]'),
    ],
    prepare: async (page) => {
      await page
        .getByTestId(`decision-card-reply-${VRT_REPLY_THREAD_ID}`)
        .getByTestId("decision-open")
        .click();
      await expect(page.getByTestId("decision-chat-body")).toHaveAttribute("aria-busy", "false");
      await expect(page.getByTestId("decision-chat-messages").locator("li")).toHaveCount(3);
    },
    // Rides with the schedule-card mask above: the Reply tab holds no schedule
    // card today, and the pair stands for the day it does.
    vrtOnlyCss: STAFF_SLOT_CONFIRM_VRT_CSS,
  },
  {
    slug: "decisions-reply",
    url: `/org/decisions/reply/${VRT_REPLY_THREAD_ID}`,
    masks: (page) => [page.getByTestId("decision-waiting-line")],
  },
  {
    slug: "decisions-panel",
    url: `/org/decisions?panel=advance:${VRT_ADVANCE_CANDIDACY_ID}`,
    masks: (page) => [
      page.getByTestId("decisions-rail").locator("li"),
      // The waiting-line mask is UNSCOPED: the panel this entry exists to shoot
      // renders the same card AGAIN outside `decisions-queue`, and every waiting
      // line this route renders is the same derivation.
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="decision-card-schedule-"]'),
    ],
    prepare: async (page) => {
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    },
    vrtOnlyCss: STAFF_SLOT_CONFIRM_VRT_CSS,
  },
  // ---- Home, inbox, thread, availability, and evaluation request -----------
  {
    // The stall count uses a fixed message date and grows each day despite the browser clock.
    slug: "home",
    url: "/org",
    masks: (page) => [
      page.locator('[data-testid^="home-board-stall-"]'),
      // The reply card's wait line, and the board's stale-decision row it
      // feeds, count from the thread's FIXED instant.
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="home-board-decision-wait-"]'),
      // The schedule card's slot label is a relative date.
      page.locator('[data-testid^="decision-card-schedule-"]'),
      // The matched card's origin chip prints the card row's relative draw instant.
      // Its width moves with the date's glyph count, so the chip is covered
      // both ways: mask (pixels) + fixed width (geometry, vrtOnlyCss).
      page.locator('[data-testid^="decision-card-matched-"][data-testid$="-origin"]'),
    ],
    vrtOnlyCss: [MATCHED_ORIGIN_VRT_CSS, STAFF_SLOT_CONFIRM_VRT_CSS].join("\n"),
  },
  // Inbox, thread, and evaluation timestamps use fixed seeds. Masking inline date text can shift adjacent text
  // as the rendered width changes, so deterministic seed values produce more stable screenshots.
  {
    slug: "inbox",
    url: stableScanTarget("staff-inbox").url,
    masks: () => [],
  },
  { slug: "thread", url: `/messages/${VRT_THREAD_ID}`, masks: () => [] },
  {
    slug: "thread-agreement",
    url: `/messages/${VRT_AGREED_THREAD_ID}`,
    masks: (page) => [
      page.locator('[data-testid="thread-slots"] > li > [data-testid^="thread-slot-"]:first-child'),
      page.locator('[data-testid^="sys-slot-"]'),
    ],
    vrtOnlyCss: [THREAD_SLOT_LABEL_VRT_CSS, THREAD_SYS_SLOT_VRT_CSS].join("\n"),
  },
  {
    // The staff week grid — the candidate-availability recipe: the
    // current week itself differs between runs (mask the range label and day
    // heads), the now-line and past overlay move with the run's minute (the
    // clock CSS hides them; no lead surface exists on this realm), and the
    // seeded staff slots sit outside the visible first week.
    slug: "availability",
    url: "/org/calendar",
    masks: (page) => [
      page.getByTestId("availability-week-range"),
      page.getByTestId("availability-day-heads"),
      ...narrowCalendarStepMasks(page),
    ],
    vrtOnlyCss: AVAILABILITY_CLOCK_VRT_CSS,
  },
  {
    slug: "evaluate",
    url: stableScanTarget("staff-evaluate").url,
    masks: () => [],
  },
  {
    slug: "evaluate-detail",
    url: `/evaluation-requests/${VRT_EVAL_REQUEST_ID}`,
    masks: () => [],
  },
  {
    slug: "evaluate-panel",
    url: `/evaluation-requests/${VRT_EVAL_REQUEST_ID}?open=${VRT_EVAL_CANDIDATE_ID}`,
    masks: () => [],
  },
  {
    slug: "org-oauth-consent",
    url: stableScanTarget("staff-org-oauth-consent").url,
    settleTestId: "entrance-frame",
    masks: () => [],
  },
];

const decisionDateMasks = (page: Page): Locator[] => [
  // The whole options row, not the per-slot chips: a chip's own width moves
  // with its date glyphs (7/31 vs 8/1), which would shift the unmasked
  // siblings (none-fit button, detail link) and flicker the mask edges.
  page.locator('[data-testid="decision-slot-options"]'),
  page.getByTestId("decision-card-waiting-since"),
  // Candidate rail rows print anchored decision dates. Mask the full row, as
  // on the staff face above, so date glyph widths cannot move a mask edge.
  page.getByTestId("decisions-rail").locator("li"),
  // A match card's proposal chip prints the proposal's instant, which the
  // candidate world seeds on the run's own clock (the chip's two wordings are
  // pinned by the component test and the e2e walk). Mask the chip's full-width
  // row, not the chip: the chip hugs its text, so its right edge moves with the
  // date's digit count (10/9 and 10/10) while the row's box does not.
  page.locator(MATCH_PROPOSAL_ROW),
];

/** The evidence stack's slot rows print each proposal and the window covering it: the full-width row is the mask. */
const slotRowMasks = (page: Page): Locator[] => [page.locator('[data-testid^="match-row-slot-"]')];

/**
 * The slot card's geometry, for every shot the card or its evidence rows reach:
 * the masks above hide the date, these keep its glyph count out of the line
 * count (helpers/vrt-clock-css.ts).
 */
const candidateSlotVrtCss = [
  MATCH_PROPOSAL_VRT_CSS,
  CANDIDATE_SLOT_CHIP_VRT_CSS,
  CANDIDATE_SLOT_ROW_ITEM_VRT_CSS,
  CANDIDATE_SLOT_ROW_VALUES_VRT_CSS,
].join("\n");

const CANDIDATE_PAGES: VrtPage[] = [
  {
    slug: "home-candidate",
    url: stableScanTarget("candidate-home").url,
    // Board rows render the last-update wall-clock datetime inline; the
    // full-width card link is the stable mask box (the availability-row
    // posture — a text-hugging mask would flicker at its edge as digit
    // widths move).
    masks: (page) => [
      ...decisionDateMasks(page),
      page.locator('[data-testid^="home-engagement-"]'),
    ],
    vrtOnlyCss: candidateSlotVrtCss,
  },
  {
    slug: "decisions",
    url: stableScanTarget("candidate-decisions").url,
    masks: decisionDateMasks,
    vrtOnlyCss: candidateSlotVrtCss,
  },
  {
    slug: "decisions-match-proposal",
    url: "/decisions?tab=match",
    masks: decisionDateMasks,
    vrtOnlyCss: candidateSlotVrtCss,
  },
  {
    slug: "decisions-match-panel",
    url: "/decisions?tab=match",
    masks: decisionDateMasks,
    vrtOnlyCss: candidateSlotVrtCss,
    prepare: async (page) => {
      await page
        .locator('[data-testid^="decision-card-match-"] [data-testid="decision-detail-link"]')
        .first()
        .click();
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
      // The click may scroll the card under the sticky shell (the home's
      // match section sits below the fold); restore the page's top so the
      // fixed panel and the shell are photographed where the person sees
      // them, not at the scrolled offset.
      await page.evaluate(() => window.scrollTo(0, 0));
    },
  },
  {
    slug: "home-candidate-match-panel",
    url: "/",
    masks: (page) => [
      ...decisionDateMasks(page),
      page.locator('[data-testid^="home-engagement-"]'),
    ],
    vrtOnlyCss: candidateSlotVrtCss,
    prepare: async (page) => {
      await page
        .locator('[data-testid^="decision-card-match-"] [data-testid="decision-detail-link"]')
        .first()
        .click();
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
      // The click may scroll the card under the sticky shell (the home's
      // match section sits below the fold); restore the page's top so the
      // fixed panel and the shell are photographed where the person sees
      // them, not at the scrolled offset.
      await page.evaluate(() => window.scrollTo(0, 0));
    },
  },
  {
    slug: "search-job-closed",
    url: stableScanTarget("candidate-search-job-closed").url,
    masks: () => [],
  },
  {
    slug: "decisions-panel-candidate",
    url: "/decisions?tab=slot",
    masks: (page) => [...decisionDateMasks(page), ...slotRowMasks(page)],
    vrtOnlyCss: candidateSlotVrtCss,
    prepare: async (page) => {
      await page
        .locator('[data-testid^="decision-card-slot-"] [data-testid="decision-detail-link"]')
        .click();
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    },
  },
  {
    slug: "decide",
    url: stableScanTarget("candidate-decide").url,
    masks: (page) => [
      ...decisionDateMasks(page),
      // Each slot row shows an absolute date beside the availability verdict.
      ...slotRowMasks(page),
    ],
    vrtOnlyCss: candidateSlotVrtCss,
  },
  {
    slug: "engagement",
    url: stableScanTarget("candidate-engagement").url,
    // Timeline entries, the applied date, and the next-move box carry
    // event/slot dates.
    masks: (page) => [
      page.getByTestId("engagement-timeline").locator("li"),
      page.getByTestId("engagement-applied-at"),
      page.getByTestId("engagement-nextbox"),
    ],
    // A slot entry's sentence carries the proposed interview's date, and its
    // glyph count folds the sentence on mobile — one clipped line per
    // paragraph, under the entry's mask.
    vrtOnlyCss: ENGAGEMENT_TIMELINE_VRT_CSS,
  },
  {
    slug: "reports",
    url: stableScanTarget("candidate-reports").url,
    // The events and the highlight move with the calendar.
    masks: (page) => [page.getByTestId("reports-events"), page.getByTestId("reports-highlight")],
    // The event rows are pinned to single clipped lines (wrap-count height
    // drift on mobile — the date's glyph count moves with the calendar).
    vrtOnlyCss: REPORTS_EVENTS_VRT_CSS,
  },
  {
    slug: "profile",
    url: stableScanTarget("candidate-profile").url,
    // Freezing browser time cannot stabilize tenure calculated on the server.
    // Mask every group so reordering the entries cannot expose a changing duration.
    masks: (page) => [page.locator('[data-testid^="work-group-"][data-testid$="-tenure"]')],
    vrtOnlyCss: PROFILE_TENURE_VRT_CSS,
    prepare: settleHanaShelf,
  },
  {
    slug: "profile-award-form",
    url: "/profile",
    masks: (page) => [page.locator('[data-testid^="work-group-"][data-testid$="-tenure"]')],
    vrtOnlyCss: PROFILE_TENURE_VRT_CSS,
    prepare: async (page) => {
      await settleHanaShelf(page);
      await page.getByTestId("add-section-awards").click();
      await expect(page.getByTestId("awards-form-date-group")).toBeVisible();
    },
  },
  // The standalone pages. The connections and notifications surfaces live in
  // the settings modal, shot as modal states below.
  {
    slug: "conditions",
    url: stableScanTarget("candidate-conditions").url,
    masks: () => [],
  },
  {
    slug: "candidate-availability",
    url: "/calendar",
    // The week calendar renders post-hydration on the frozen clock, but the
    // CURRENT week itself differs between runs (the vrt clock is the seed
    // run's now): the range label and day heads carry run-day dates (mask +
    // the range kept on one line, because the product folds a range that
    // prints two years), while the now-line and the
    // short-notice schedule hatch move with the run's weekday/minute — geometry no mask
    // can pin, so VRT hides them (interaction tests own their behavior). Any
    // seeded block would land on a run-day-dependent column; the vrt seed
    // keeps candidate slots 11 and 12 days past the run day, beyond the
    // first window whatever weekday the run falls on.
    masks: (page) => [
      page.getByTestId("availability-week-range"),
      page.getByTestId("availability-day-heads"),
      ...narrowCalendarStepMasks(page),
    ],
    vrtOnlyCss: AVAILABILITY_CLOCK_VRT_CSS,
  },
  {
    slug: "oauth-consent",
    url: stableScanTarget("candidate-oauth-consent").url,
    settleTestId: "entrance-frame",
    masks: () => [],
  },
  {
    slug: "privacy",
    url: stableScanTarget("candidate-privacy").url,
    // The history rail's latest-3 rows render seed-time wall-clock datetimes:
    // mask (pixels) + one line per row (height, vrtOnlyCss).
    masks: (page) => [page.getByTestId("privacy-record-latest")],
    vrtOnlyCss: PRIVACY_RECORD_LATEST_VRT_CSS,
    // The stored document and the pasted text use different sharing policies.
    prepare: async (page) => {
      const rows = privacyMaterialRows(page);
      await expect(rows).toHaveCount(2);
      const toggles = page.locator('[data-testid^="privacy-material-preview-toggle-"]');
      await expect(toggles).toHaveCount(1);
      await expect(toggles).toHaveAttribute("aria-expanded", "false");
      await expect(
        rows.nth(1).locator('[data-testid^="privacy-material-preview-toggle-"]'),
      ).toHaveCount(0);
    },
  },
  {
    slug: "privacy-material-preview",
    url: "/privacy",
    masks: (page) => [page.getByTestId("privacy-record-latest")],
    vrtOnlyCss: PRIVACY_RECORD_LATEST_VRT_CSS,
    prepare: async (page) => {
      const rows = privacyMaterialRows(page);
      await expect(rows).toHaveCount(2);
      const documentRow = rows.nth(0);
      const id = (await documentRow.getAttribute("data-testid"))?.replace("privacy-material-", "");
      if (id === undefined || id === "") throw new Error("document row carries no material id");
      const toggle = page.getByTestId(`privacy-material-preview-toggle-${id}`);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const preview = page.getByTestId(`privacy-material-preview-${id}`);
      await expect(preview).toBeVisible();
      await expectThumbnailLoaded(preview.getByTestId("material-thumbnail"));
      await expect(
        rows.nth(1).locator('[data-testid^="privacy-material-preview-toggle-"]'),
      ).toHaveCount(0);
      // The image wait may scroll the panel under the sticky shell; restore
      // the page head so the full-page shot has no mid-document overlay.
      await page.evaluate(() => window.scrollTo(0, 0));
    },
  },
  {
    slug: "privacy-history",
    url: stableScanTarget("candidate-privacy-history").url,
    masks: (page) => [page.getByTestId("privacy-history-list")],
    vrtOnlyCss: PRIVACY_HISTORY_VRT_CSS,
    prepare: async (page) => {
      await expect(page.locator('[data-testid^="rail-material-link-"]')).toHaveCount(1);
    },
  },
  {
    slug: "menu-candidate",
    url: "/privacy",
    masks: (page) => [page.getByTestId("privacy-record-latest")],
    vrtOnlyCss: PRIVACY_RECORD_LATEST_VRT_CSS,
    prepare: async (page) => {
      await page.getByTestId("shell-context-trigger").click();
      await expect(page.getByTestId("shell-theme-option-auto")).toBeVisible();
    },
  },
  ...(
    [
      ["account", "account-email"],
      ["notifications", "notifications-table"],
      ["connections", "settings-tab-ai"],
      // The AI shot settles on the always-present connect guide (the seeded
      // persona holds no connection); the coordinator shot on its ledger.
      ["ai", "ai-connect-guide"],
      ["coordinator", "delegation-ledger"],
      ["security", "security-password-current"],
      ["data", "privacy-export-link"],
    ] as const
  ).map(
    ([tab, probe]): VrtPage => ({
      slug: `settings-modal-${tab}`,
      url: stableScanTarget(`candidate-settings-${tab}`).url,
      // The AI tab's key rows, which rendered absolute dates, are the EE
      // bundle's fragment: this build draws none.
      ...(tab === "account"
        ? {
            masks: (page: Page) => [page.getByTestId("privacy-record-latest")],
            vrtOnlyCss: PRIVACY_RECORD_LATEST_VRT_CSS,
          }
        : { subject: "dialog-card" as const, masks: () => [] }),
      // The tab most people open long after their sign-in: the two-factor
      // start with its password field, whatever the run's length.
      ...(tab === "security"
        ? { arrange: () => ageVerification("candidate", VRT_CANDIDATE_EMAIL) }
        : {}),
      prepare: async (page) => {
        await expect(page.getByTestId("settings-modal")).toBeVisible();
        await expect(page.getByTestId(probe)).toBeVisible();
        if (tab === "security") {
          await expect(page.getByTestId("security-2fa-password")).toBeVisible();
        }
        if (tab === "account") {
          await expect(page.getByTestId("avatar-settings")).toBeVisible();
        }
        if (tab === "connections") {
          // The empty body has no probe of its own: settle on the read
          // landing (skeleton gone), not just the rail.
          await expect(page.getByTestId("settings-skeleton-connections")).toHaveCount(0);
        }
      },
    }),
  ),
];

const MATERIAL_PAGES: VrtPage[] = [
  {
    slug: "profile-materials",
    url: "/profile",
    masks: () => [],
    prepare: async (page) => {
      const drawer = page.getByTestId("import-drawer-toggle");
      if (await drawer.isVisible()) {
        await expect(drawer).toHaveAttribute("aria-expanded", "false");
        await drawer.click();
        await expect(drawer).toHaveAttribute("aria-expanded", "true");
      }

      const tray = page.getByTestId("import-tray");
      await expect(tray).toBeVisible();
      const row = tray.getByTestId("import-row");
      await expect(row).toHaveCount(1);

      const face = row.getByTestId("material-json-face");
      await expect(face).toBeVisible();

      const label = row.locator('[data-testid^="material-label-"]');
      await expect(label).toHaveText("resume.json");
      const preview = row.locator('[data-testid^="material-preview-"]');
      expect(await preview.evaluate((element) => element.tagName)).toBe("SPAN");
      expect(await preview.getAttribute("href")).toBeNull();
      // The lane carries storage: the intake's file seat takes
      // documents here — the e2e lane pins the storage-unset face.
      await expect(page.getByTestId("import-file")).toHaveAttribute("accept", /\.pdf/);

      expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(0);
      // Locator interactions may scroll the card under the sticky shell.
      // Restore the page head so the full-page shot has no mid-document overlay.
      await page.evaluate(() => window.scrollTo(0, 0));
    },
  },
];

const PHONE_FULL_PAGES: VrtPage[] = [
  {
    slug: "settings-phone-registered",
    url: "/privacy?settings=account",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("phone-registered-row")).toBeVisible();
    },
  },
  {
    slug: "settings-phone-change-input",
    url: "/privacy?settings=account",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await page.getByTestId("phone-change").click();
      await expect(page.getByTestId("phone-input-stage")).toBeVisible();
    },
  },
];

const PHONE_AUTH_PAGES: VrtPage[] = [
  {
    slug: "settings-phone-auth",
    url: "/privacy?settings=account",
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("phone-register-contact")).toBeVisible();
    },
  },
];

const PHONE_CODE_PAGES: VrtPage[] = [
  {
    slug: "settings-phone-code",
    url: "/privacy?settings=account",
    // The countdown re-renders every second off the seeded expiry: pixels
    // masked here, geometry reserved via PHONE_CODE_REMAINING_VRT_CSS
    // (vrt-clock-registry phone verification time remaining).
    subject: "dialog-card",
    masks: (page) => [page.getByTestId("phone-code-remaining")],
    vrtOnlyCss: PHONE_CODE_REMAINING_VRT_CSS,
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("phone-code-stage")).toBeVisible();
    },
  },
];

async function scrollTabToEnd(page: Page, lastTestId: string): Promise<void> {
  await page
    .getByTestId(lastTestId)
    .evaluate((element) => element.scrollIntoView({ block: "end", behavior: "instant" }));
}

const TWO_FA_ON_PAGES: VrtPage[] = [
  {
    slug: "settings-2fa-enabled",
    url: stableScanTarget("equipped-settings-security").url,
    subject: "dialog-card",
    masks: () => [],
    // Age the session so the passkey form always requires the current password.
    arrange: () => ageVerification("candidate", VRT_2FA_ON_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("security-2fa-disable")).toBeVisible();
      await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(3);
      await expect(page.getByTestId("security-passkey-password")).toBeVisible();
      await scrollTabToEnd(page, "passkey-add");
    },
  },
  {
    slug: "settings-equipped-ai",
    url: stableScanTarget("equipped-settings-ai").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(
        page.getByTestId("ai-oauth-connections").locator('[data-testid^="oauth-connection-row-"]'),
      ).toHaveCount(2);
    },
  },
  {
    slug: "settings-equipped-connections",
    url: stableScanTarget("equipped-settings-connections").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      const group = page.getByTestId("connections-calendar-group");
      await expect(group.locator('[data-testid^="calendar-connection-"]')).toHaveCount(2);
      await expect(group.locator('[data-testid^="calendar-reconnect-"]')).toHaveCount(1);
      await expect(group.locator('[data-testid^="calendar-disconnect-"]')).toHaveCount(2);
      await expect(page.getByTestId("calendar-connect-another")).toBeVisible();
    },
  },
  {
    slug: "settings-equipped-notifications",
    url: stableScanTarget("equipped-settings-notifications").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      const table = page.getByTestId("notifications-table");
      await expect(table.locator('[data-testid$="-email"][role="switch"]').first()).toBeVisible();
      await expect(table.locator('[data-testid$="-push"]').first()).toBeVisible();
      await expect(page.getByTestId("email-not-configured")).toHaveCount(0);
      await expect(page.getByTestId("push-not-configured")).toHaveCount(0);
      // The browser's own push state has left its checking stage.
      await expect(page.getByTestId("push-subscribe")).toBeVisible();
      await expect(
        page.getByTestId("push-browsers").locator('[data-testid^="push-browser-remove-"]'),
      ).toHaveCount(1);
      await scrollTabToEnd(page, "push-browsers");
    },
  },
];

const TWO_FA_CODE_PAGES: VrtPage[] = [
  {
    slug: "settings-2fa-code",
    url: "/privacy?settings=security",
    // The activation countdown re-renders every second off the pending
    // request's expiry: pixels masked, geometry reserved
    // (vrt-clock-registry 2FA activation time remaining).
    subject: "dialog-card",
    masks: (page) => [page.getByTestId("security-2fa-code-remaining")],
    vrtOnlyCss: SECURITY_2FA_CODE_REMAINING_VRT_CSS,
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("security-2fa-code-stage")).toBeVisible();
    },
  },
];

const TWO_FA_SETUP_PAGES: VrtPage[] = [
  {
    slug: "settings-2fa-input",
    url: "/privacy?settings=security",
    subject: "dialog-card",
    masks: () => [],
    // The picture is the input stage, not the start: the drive starts over
    // a session verified right before it, so no password field stands in
    // the way whichever project runs first.
    arrange: () => verifyNow("candidate", VRT_2FA_SETUP_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await page.getByTestId("security-2fa-start").click();
      await expect(page.getByTestId("security-2fa-input-stage")).toBeVisible();
    },
  },
];

// The sign-in SMS challenge: a signed-out drive over the enabled
// persona's password — the challenge face replaces the entrance card, the
// destination is masked to its last 4 digits (a fixed seed value), and the
// arrival send rides the log driver. The drive converges on every project
// (each sign-in mints a fresh pending state; nothing durable moves).
const SIGNIN_CHALLENGE_PAGES: VrtPage[] = [
  {
    slug: "signin-sms-challenge",
    url: "/signin",
    settleTestId: "entrance-frame",
    // The countdown re-renders every second off the OTP window's expiry:
    // pixels masked, geometry reserved (vrt-clock-registry
    // SMS challenge time remaining).
    masks: (page) => [page.getByTestId("signin-sms-remaining")],
    vrtOnlyCss: SIGNIN_SMS_REMAINING_VRT_CSS,
    prepare: async (page) => {
      await isolateRateLimitBucket(page);
      await page.getByTestId("signin-email").fill(VRT_2FA_ON_EMAIL);
      await page.getByTestId("signin-password").fill(E2E_PASSWORD);
      await page.getByTestId("signin-submit").click();
      await expect(page.getByTestId("signin-sms-code")).toBeVisible();
    },
  },
  {
    slug: "signin-sms-backup",
    url: "/signin",
    settleTestId: "entrance-frame",
    masks: () => [],
    prepare: async (page) => {
      await isolateRateLimitBucket(page);
      await page.getByTestId("signin-email").fill(VRT_2FA_ON_EMAIL);
      await page.getByTestId("signin-password").fill(E2E_PASSWORD);
      await page.getByTestId("signin-submit").click();
      await expect(page.getByTestId("signin-sms-code")).toBeVisible();
      await page.getByTestId("signin-use-backup-code").click();
      await expect(page.getByTestId("signin-backup-code")).toBeVisible();
    },
  },
];

const TWO_FA_DONE_PAGES: VrtPage[] = [
  {
    slug: "settings-2fa-complete",
    // Signed OUT on the entrance: the drive below signs in fresh over THIS
    // PROJECT'S dedicated persona — the activation it performs rotates the
    // session it created, so a captured storage state (or one persona
    // shared across the light projects) would let the first activation
    // sign another project out mid-shot.
    url: "/signin",
    settleTestId: "entrance-frame",
    // The show-once backup codes are freshly generated per drive; the block's
    // geometry is fixed (10 codes, monospace). Masked at mobile, where the
    // whole block shows; at desktop the modal's frame cuts it, so the shooter
    // keeps it out of the picture instead.
    subject: "dialog-card",
    masks: (page) => [page.getByTestId("security-backup-codes")],
    prepare: async (page) => {
      const email =
        VRT_2FA_DONE_EMAILS[test.info().project.name as keyof typeof VRT_2FA_DONE_EMAILS];
      if (email === undefined) {
        throw new Error(`no completion page persona for project ${test.info().project.name}`);
      }
      // Reset the persona so the drive below converges on every run.
      await withDb(async (client) => {
        await client.query(
          `UPDATE candidate_auth_users SET two_factor_enabled = false WHERE email = $1`,
          [email],
        );
        await client.query(
          `DELETE FROM candidate_auth_two_factors WHERE user_id IN
             (SELECT id FROM candidate_auth_users WHERE email = $1)`,
          [email],
        );
        await client.query(
          `UPDATE persons SET phone = NULL, phone_contact_use = false
            WHERE email = $1`,
          [email],
        );
        await client.query(
          `DELETE FROM phone_verification_requests WHERE person_id IN
             (SELECT id FROM persons WHERE email = $1)`,
          [email],
        );
      });
      await isolateRateLimitBucket(page);
      await page.getByTestId("signin-email").fill(email);
      await page.getByTestId("signin-password").fill(E2E_PASSWORD);
      await page.getByTestId("signin-submit").click();
      await expect(page).toHaveURL("/");
      await openPinned(
        page,
        themeForProject(test.info().project.name),
        "/privacy?settings=security",
      );
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      // Signed in a moment ago: the start draws no password field.
      await page.getByTestId("security-2fa-start").click();
      await expect(page.getByTestId("security-2fa-input-stage")).toBeVisible();
      await page.getByTestId("security-2fa-number-input").fill("9066667777");
      await page.getByTestId("security-2fa-send-code").click();
      await expect(page.getByTestId("security-2fa-code-stage")).toBeVisible();
      // The pinned lane runs the log SMS driver; the code is forced to a
      // known value by hash-swapping the active request row (the
      // settings.spec.ts forcePhoneCode posture).
      await withDb(async (client) => {
        const row = (
          await client.query<{ id: string }>(
            `SELECT r.id FROM phone_verification_requests r
               JOIN persons p ON p.id = r.person_id
              WHERE p.email = $1 AND r.consumed_at IS NULL`,
            [VRT_2FA_DONE_EMAILS[test.info().project.name as keyof typeof VRT_2FA_DONE_EMAILS]],
          )
        ).rows[0];
        if (row === undefined) throw new Error("no active 2FA phone verification request");
        const hash = createHash("sha256").update(`${row.id}:123456`).digest("hex");
        await client.query("UPDATE phone_verification_requests SET code_hash = $2 WHERE id = $1", [
          row.id,
          hash,
        ]);
      });
      const boxes = page.getByTestId("security-2fa-code").locator("input");
      await boxes.first().click();
      await page.keyboard.type("123456");
      await page.getByTestId("security-2fa-activate").click();
      await expect(page.getByTestId("security-backup-block")).toBeVisible();
      // Clicking the code boxes scrolls the panel. The taller backup block can leave the
      // scroll position at either 0 or 49 pixels across runs. Restore the initial view
      // before capture.
      const panel = page.getByTestId("settings-tab-panel-security").locator("xpath=..");
      await expect
        .poll(async () => {
          await panel.evaluate((node) => {
            node.scrollTop = 0;
          });
          return await panel.evaluate((node) => node.scrollTop);
        })
        .toBe(0);
    },
  },
];

const ONBOARDING_PAGES: VrtPage[] = [
  { slug: "ready", url: stableScanTarget("onboarding-ready").url, masks: () => [] },
  { slug: "profile-onboarding", url: stableScanTarget("onboarding-profile").url, masks: () => [] },
  // The unonboarded /conditions with zero desired locations: the footer's
  // outline "set it later" arm (the profile-onboarding pair). The settled
  // page-conditions-* baselines are shot by an onboarded persona and carry
  // no footer at all.
  {
    slug: "conditions-onboarding",
    url: stableScanTarget("onboarding-conditions").url,
    masks: () => [],
  },
  {
    slug: "security-setup",
    url: "/security-setup",
    settleTestId: "entrance-frame",
    masks: () => [],
    arrange: () => verifyNow("candidate", VRT_ONBOARDING_EMAIL),
  },
];

const ONBOARDING_MATERIAL_PAGES: VrtPage[] = [
  {
    slug: "profile-onboarding-material",
    url: stableScanTarget("onboarding-material-profile").url,
    masks: (page) => [page.locator('[data-testid^="work-group-"][data-testid$="-tenure"]')],
    vrtOnlyCss: PROFILE_TENURE_VRT_CSS,
  },
  // One desired-location chip (Tokyo), country derived from the saved value
  // alone (ADR-0232), no salary row, no clock-driven render: no masks.
  {
    slug: "conditions-onboarding-located",
    url: stableScanTarget("onboarding-material-conditions").url,
    masks: () => [],
  },
];

// These publication times use offsets from the frozen clock.
const SEARCH_PAGES: VrtPage[] = [
  { slug: "search", url: stableScanTarget("search-browse").url, masks: () => [] },
  // The interest lens: the seed's two saved records as browse-shaped cards.
  // The bottom-right sentence counts from FIXED occurredAt instants under the
  // frozen shot clock, but it is a registered clock render (`interestAgoLabel`),
  // and the lane masks every registered render it reaches — the mask rectangle
  // still shows the sentence's seat (right edge under the star), which is what
  // this shot is for; the e2e pins the text and the geometry. The month count's
  // digit count moves as the fixed instants age, so the span's width is
  // reserved too (vrtOnlyCss) and the mask rectangle stays put.
  {
    slug: "search-interests",
    url: stableScanTarget("search-interests").url,
    masks: (page) => [page.locator('[data-testid^="interest-verb-"]')],
    vrtOnlyCss: INTEREST_VERB_VRT_CSS,
  },
  { slug: "search-job", url: stableScanTarget("search-job").url, masks: () => [] },
  { slug: "conversation", url: stableScanTarget("search-conversation").url, masks: () => [] },
  {
    slug: "conversation-agreement",
    url: stableScanTarget("search-conversation-agreement").url,
    masks: () => [],
  },
  {
    slug: "decisions-asked-fact",
    url: stableScanTarget("search-decisions-fact").url,
    masks: (page) => [
      page.getByTestId("decisions-rail").locator("li"),
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="decision-card-fact-"][data-testid$="-source"]'),
      page.getByTestId("decision-card-waiting-since"),
    ],
  },
];

const ORG_PAGES: VrtPage[] = [
  { slug: "org", url: "/org/profile", masks: () => [] },
  {
    slug: "org-members",
    url: "/org/members",
    masks: () => [],
  },
  {
    slug: "org-members-role-armed",
    url: "/org/members",
    masks: () => [],
    prepare: async (page) => {
      await page.locator('[data-testid^="org-member-role-select-"]').first().selectOption("admin");
      await expect(page.locator('[data-testid^="org-member-role-question-"]')).toBeVisible();
    },
  },
  {
    slug: "org-members-invites",
    url: "/org/members?tab=invites",
    // Mask each row because the seed time determines both dates. This also hides the
    // expired badge, whose appearance the jsdom suite checks separately.
    masks: (page) => [page.getByTestId("org-invites-list").locator("tr")],
    vrtOnlyCss: INVITE_DATE_VRT_CSS,
  },
  {
    slug: "org-members-invite-revoke-armed",
    url: "/org/members?tab=invites",
    masks: (page) => [
      page.getByTestId("org-invites-list").locator("td:nth-child(3), td:nth-child(4)"),
    ],
    vrtOnlyCss: INVITE_DATE_VRT_CSS,
    prepare: async (page) => {
      const menu = page.locator('[data-testid^="org-invite-menu-"]').first();
      const id = ((await menu.getAttribute("data-testid")) ?? "").replace("org-invite-menu-", "");
      await menu.click();
      await page.getByTestId(`org-invite-revoke-${id}`).click();
      await expect(page.getByTestId(`org-invite-revoke-confirm-${id}`)).toBeVisible();
    },
  },
  // The staff settings tabs of the admin with belongings (the member's six
  // tabs in PAGES are the shape of a person with nothing yet). Each shot
  // first proves the rows that make its face: a missing seed row or env key
  // falls back to the empty shape, and is a red here instead of a quiet
  // picture of nothing. Every date these rows print is a fixed seed value
  // drawn with its year. The security and notifications tabs are taller than
  // the dialog and their rows sit at the foot, so those shots scroll the tab
  // to its end first; the connections shot does the same for its import
  // source rows, which sit under the calendar rows.
  {
    slug: "staff-settings-equipped-security",
    url: stableScanTarget("admin-settings-security").url,
    subject: "dialog-card",
    masks: () => [],
    // As above: the start's password field drawn.
    arrange: () => ageVerification("staff", VRT_ORG_ADMIN_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(page.getByTestId("security-2fa-password")).toBeVisible();
      await expect(page.getByTestId("passkey-list").locator("li")).toHaveCount(3);
      await scrollTabToEnd(page, "passkey-add");
    },
  },
  {
    slug: "staff-settings-equipped-ai",
    url: stableScanTarget("admin-settings-ai").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      await expect(
        page.getByTestId("ai-oauth-connections").locator('[data-testid^="oauth-connection-row-"]'),
      ).toHaveCount(2);
    },
  },
  {
    slug: "staff-settings-equipped-connections",
    url: stableScanTarget("admin-settings-connections").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      const calendar = page.getByTestId("connections-calendar-group");
      await expect(calendar.locator('[data-testid^="calendar-connection-"]')).toHaveCount(2);
      await expect(calendar.locator('[data-testid^="calendar-reconnect-"]')).toHaveCount(1);
      await expect(calendar.locator('[data-testid^="calendar-disconnect-"]')).toHaveCount(2);
      // Both import sources connected: the one whose grant died carries the
      // reconnect button beside its disconnect, the live one disconnect alone.
      const sources = page.getByTestId("sources-group");
      await expect(sources.locator('[data-testid^="source-row-"]')).toHaveCount(2);
      await expect(sources.locator('[data-testid^="source-reconnect-"]')).toHaveCount(1);
      await expect(sources.locator('[data-testid^="source-disconnect-start-"]')).toHaveCount(2);
      await expect(sources.locator('[data-testid^="source-connect-"]')).toHaveCount(0);
      await scrollTabToEnd(page, "sources-group");
    },
  },
  {
    slug: "staff-settings-equipped-notifications",
    url: stableScanTarget("admin-settings-notifications").url,
    subject: "dialog-card",
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("settings-modal")).toBeVisible();
      const table = page.getByTestId("notifications-table");
      await expect(table.locator('[data-testid$="-email"][role="switch"]').first()).toBeVisible();
      await expect(table.locator('[data-testid$="-push"]').first()).toBeVisible();
      await expect(page.getByTestId("email-not-configured")).toHaveCount(0);
      // The browser's own push state has left its checking stage.
      await expect(page.getByTestId("push-subscribe")).toBeVisible();
      await expect(
        page.getByTestId("push-browsers").locator('[data-testid^="push-browser-remove-"]'),
      ).toHaveCount(1);
      await scrollTabToEnd(page, "push-browsers");
    },
  },
  // The authentication tab: the 2FA policy card plus the SSO
  // sections — no registered IdP in this world, so the list renders its
  // deterministic empty state (EE-only cards stay absent in this lane).
  { slug: "org-auth", url: "/org/auth", masks: () => [] },
];

// The find chapter covers pools, the candidate room and job pages. Seed
// dates are fixed and the job's publication date follows the frozen clock.
// The brief masks the external listing's end date. Both job panels mask
// matched origins, week numbers and any decision waiting line.
const FIND_PAGES: VrtPage[] = [
  { slug: "pools", url: "/pools", masks: () => [] },
  {
    slug: "pools-delete-armed",
    url: "/pools",
    masks: () => [],
    prepare: async (page) => {
      await page.getByTestId(`pool-delete-${VRT_FIND_POOL_ID}`).click();
      await expect(page.getByTestId(`pool-delete-question-${VRT_FIND_POOL_ID}`)).toBeVisible();
    },
  },
  {
    slug: "candidate-room",
    url: `/candidates/${VRT_FIND_PERSON_MAIN_ID}?job=${VRT_FIND_JOB_ID}`,
    masks: () => [],
  },
  { slug: "pool-detail", url: `/pools/${VRT_FIND_POOL_ID}`, masks: () => [] },
  {
    slug: "pool-detail-selected",
    url: `/pools/${VRT_FIND_POOL_ID}?selected=${VRT_FIND_PERSON_MAIN_ID}`,
    masks: () => [],
  },
  {
    slug: "pool-panel",
    url: `/pools/${VRT_FIND_POOL_ID}?panel=${VRT_FIND_PERSON_MAIN_ID}`,
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    },
  },
  {
    slug: "brief-external-listed",
    url: `/jobs/${VRT_FIND_JOB_ID}/brief`,
    masks: (page) => [page.getByTestId("external-valid-through-stored")],
  },
  {
    slug: "candidacy-room",
    url: `/jobs/${VRT_FIND_JOB_ID}/pipeline/${VRT_FIND_CANDIDACY_ID}`,
    masks: () => [],
  },
  {
    slug: "job-room-panel",
    url: `/jobs/${VRT_FIND_JOB_ID}?panel=${VRT_FIND_PERSON_MAIN_ID}`,
    // The band behind the panel carries the origin chips' matched leg (see
    // the job-room entry above).
    masks: (page) => [
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="room-people-origin-"]').filter({ hasText: MATCHED_ORIGIN }),
      ...weekNumberMasks(page),
    ],
    vrtOnlyCss: ROOM_MATCHED_ORIGIN_VRT_CSS,
    prepare: async (page) => {
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
    },
  },
  {
    // The narrower reference panel leaves the underlying candidate panel visible.
    slug: "job-room-panel-reference",
    url: `/jobs/${VRT_FIND_JOB_ID}?panel=${VRT_FIND_PERSON_MAIN_ID}`,
    masks: (page) => [
      page.getByTestId("decision-waiting-line"),
      page.locator('[data-testid^="room-people-origin-"]').filter({ hasText: MATCHED_ORIGIN }),
      ...weekNumberMasks(page),
    ],
    vrtOnlyCss: ROOM_MATCHED_ORIGIN_VRT_CSS,
    prepare: async (page) => {
      await expect(page.getByTestId("panel-body")).toHaveAttribute("aria-busy", "false");
      await page.getByTestId("job-reference-open").click();
      await expect(page.getByTestId("job-reference-body")).toHaveAttribute("aria-busy", "false");
    },
  },
  {
    slug: "room-ended",
    url: `/jobs/${VRT_FIND_JOB_ID}/pipeline`,
    masks: () => [],
    // The ended lens is a Disclosure closed by default (open only under an
    // `?endedPage=`): one trigger click expands it deterministically.
    prepare: async (page) => {
      const toggle = page.getByTestId("room-ended-toggle");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    },
  },
  {
    slug: "decision-fold",
    url: `/org/decisions/advance/${VRT_FIND_CANDIDACY_ID}`,
    masks: () => [],
    prepare: async (page) => {
      await expect(page.getByTestId("decision-fold")).toBeVisible();
    },
  },
];

test.use({ storageState: VRT_STABLE_REALMS.staff.storageState });

function privacyMaterialRows(page: Page): Locator {
  return page.getByTestId("privacy-materials-rows").locator('li[data-testid^="privacy-material-"]');
}

/**
 * A presigned thumbnail is a lazy `<img>` inside the
 * `material-thumbnail` box whose URL differs per run (signature, expiry)
 * while its pixels do not: settle on the DECODED image, scrolled into view
 * so laziness cannot leave a blank box in the shot.
 */
async function expectThumbnailLoaded(visual: Locator): Promise<void> {
  await expect(visual).toHaveCount(1);
  const img = visual.locator("img");
  await expect(img).toHaveCount(1);
  await img.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      img.evaluate((element) => {
        const image = element as HTMLImageElement;
        return image.complete && image.naturalWidth > 0;
      }),
    )
    .toBe(true);
}

/**
 * hana's shelf on /profile: the document card carries the
 * presigned thumbnail and the download link, the intake's file seat takes
 * documents. The shelf column is hidden below 1000px and the mobile
 * shots keep the drawer closed, so the wait applies only where the shelf is
 * on camera; the seat pin is DOM-level and holds on both.
 */
async function settleHanaShelf(page: Page): Promise<void> {
  await expect(page.getByTestId("import-file")).toHaveAttribute("accept", /\.pdf/);
  const tray = page.getByTestId("import-tray");
  if (!(await tray.isVisible())) return;
  await expect(tray.getByTestId("import-row")).toHaveCount(2);
  await expect(tray.locator('[data-testid^="material-download-"]')).toHaveCount(1);
  await expectThumbnailLoaded(tray.getByTestId("material-thumbnail"));
  await page.evaluate(() => window.scrollTo(0, 0));
}

/**
 * The one PNG every `/api/favicon` request answers with under VRT:
 * a 16×16 flat square generated once and pinned as bytes, so a link row's icon
 * never depends on an outbound fetch, its timeout or the bundled fallback. The
 * route stub replaces the network; the wait below replaces `loading="lazy"`'s
 * arrival order.
 */
const VRT_FAVICON_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mPo799AEmIY1TCqYfhqAAB7fc4QJpaT4AAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Settle every proxied favicon on the page: scroll each lazy `<img>` into view
 * so the browser requests it, wait for the decoded pixels, and return to the
 * top so the shot starts where the page does. A page without link rows passes
 * straight through.
 */
async function settleFavicons(page: Page): Promise<void> {
  const icons = page.locator('img[src^="/api/favicon"]');
  const count = await icons.count();
  if (count === 0) return;
  for (let index = 0; index < count; index += 1) {
    const icon = icons.nth(index);
    await icon.scrollIntoViewIfNeeded();
    await expect
      .poll(() =>
        icon.evaluate((element) => {
          const image = element as HTMLImageElement;
          return image.complete && image.naturalWidth > 0;
        }),
      )
      .toBe(true);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function openPinned(
  page: Page,
  theme: VrtTheme,
  url: string,
  settleTestId = "shell-header",
): Promise<void> {
  // Same-origin favicons are pinned to one PNG: the shot never waits
  // on, or varies with, an outbound icon fetch.
  await page.route("**/api/favicon?*", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: VRT_FAVICON_PNG }),
  );
  // Freeze the browser clock at the global-setup capture instant:
  // client-side date derivations depend only on the seed, never on the
  // shot's wall clock (a run straddling JST midnight included). setFixedTime
  // fixes Date while keeping timers real, so hydration is untouched; the
  // SSR pass still uses the server's live clock, which the anchored seed
  // (vrtDayAnchor) keeps on the same calendar day — the two passes cannot
  // disagree on any day-granular render.
  await page.clock.setFixedTime(await readVrtClock());
  // Pre-request pin: the cookie rides the first document request, so SSR
  // itself renders <html data-theme> — no flash, and nothing for hydration
  // or a client tree regeneration to strip.
  await page
    .context()
    .addCookies([{ name: THEME_COOKIE_NAME, value: theme, url: `http://localhost:${E2E_PORT}` }]);
  // Planted before the page's own scripts, on every open (an entry that opens
  // again inside its `prepare` included): `settlePageShot` reads through it
  // whether React has drawn the reads the face started.
  await page.addInitScript(watchReactCommits);
  await page.goto(url);
  // A cold Vite server compiles the route on first request, so allow extra time for the hydration beacon.
  await expect(page.getByTestId(settleTestId)).toHaveAttribute("data-hydrated", "true", {
    timeout: 15_000,
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await settleFavicons(page);
  // Input preparation must not beat the deferred opening focus: the modal
  // respects an input that already took focus, leaving its tab rail unscrolled.
  if (new URL(url, `http://localhost:${E2E_PORT}`).searchParams.has("settings")) {
    await expect(
      page.getByTestId("settings-tablist").getByRole("tab", { selected: true }),
    ).toBeFocused();
  }
}

/**
 * Everything a page picture does before it is taken, in its one order: open,
 * the entry's own `prepare`, the face's own reads arrived and drawn, then the
 * test-only CSS. The wait is the axe lane's (`settleOwnReads`) and names no
 * face and no loading mark, so an entry that forgets to wait for its content
 * still cannot be shot mid-read: past the ceiling the entry is a red, and no
 * picture is taken.
 */
async function settlePageShot(page: Page, theme: VrtTheme, entry: VrtPage): Promise<void> {
  await entry.arrange?.();
  await openPinned(page, theme, entry.url, entry.settleTestId);
  await entry.prepare?.(page);
  await settleOwnReads(page, entry.slug, STABLE_SETTLE_TIMEOUT_MS);
  if (entry.vrtOnlyCss) {
    await page.addStyleTag({ content: entry.vrtOnlyCss });
  }
}

/** The one place a page picture is taken: every width goes through `settlePageShot` first. */
function shootPages(entries: VrtPage[]): void {
  for (const entry of entries) {
    const widths = entry.tablet ? ["desktop", "mobile", "tablet"] : ["desktop", "mobile"];
    for (const width of widths) {
      test(
        `${entry.slug} page @${width}`,
        { tag: VRT_PAGE_SHOT_TAG },
        async ({ page }, testInfo) => {
          await settlePageShot(page, themeForProject(testInfo.project.name), entry);
          const card = entry.subject === "dialog-card";
          await shootMasked(
            card ? page.getByTestId("settings-modal").getByTestId("dialog-wide-card") : page,
            `page-${entry.slug}.png`,
            card
              ? { alone: true, mask: entry.masks(page) }
              : { fullPage: true, mask: entry.masks(page) },
          );
        },
      );
    }
  }
}

shootPages(PAGES);

/**
 * `settlePageShot`, proved by building the escape it closes: an entry with no
 * wait of its own, its read held back, and the procedure has to come back
 * with the content drawn. The readings are taken
 * once, the moment it returns; an auto-retrying `expect` would wait for the
 * content by itself and pass over a procedure that waited for nothing. One
 * project runs it: the order of the steps changes with neither theme nor
 * width.
 */
test.describe("the picture waits for the face's own reads", () => {
  const HELD_MS = 1_500;
  const FIT_COUNT_READ = /\/candidates\/count(\.data)?(\?|$)/;

  test.beforeEach(({ page: _page }, testInfo) => {
    test.skip(
      testInfo.project.name !== "desktop-light",
      "Only desktop-light checks step timing because theme and width have no effect",
    );
  });

  const entryOf = (slug: string): VrtPage => {
    const entry = PAGES.find((candidate) => candidate.slug === slug);
    if (entry === undefined) throw new Error(`no page entry ${slug}`);
    return entry;
  };

  const holdBack = async (page: Page, wire: RegExp): Promise<{ held: () => number }> => {
    let held = 0;
    await page.route(wire, async (route) => {
      held += 1;
      await new Promise((resolve) => setTimeout(resolve, HELD_MS));
      await route.continue();
    });
    return { held: () => held };
  };

  test("waits for the count to replace the dash before capturing a slow load @desktop", async ({
    page,
  }) => {
    const wire = await holdBack(page, FIT_COUNT_READ);
    await settlePageShot(page, "light", entryOf("brief"));
    expect(wire.held(), "the fit-count read went through the held wire").toBeGreaterThan(0);
    const line = await page.evaluate(
      () => document.querySelector('[data-testid="fit-count"]')?.textContent ?? null,
    );
    expect(line).not.toBeNull();
    expect(line).not.toContain("—");
  });
});

test.describe("candidate", () => {
  test.use({ storageState: VRT_STABLE_REALMS.candidate.storageState });
  shootPages(CANDIDATE_PAGES);
});

test.describe("candidate material", () => {
  test.use({ storageState: VRT_MATERIAL_CANDIDATE_STORAGE_STATE });
  shootPages(MATERIAL_PAGES);
});

// Use a separate account for each state so setup cannot change another screenshot.
test.describe("phone full", () => {
  test.use({ storageState: VRT_PHONE_FULL_STORAGE_STATE });
  shootPages(PHONE_FULL_PAGES);
});

test.describe("phone auth-only", () => {
  test.use({ storageState: VRT_PHONE_AUTH_STORAGE_STATE });
  shootPages(PHONE_AUTH_PAGES);
});

test.describe("phone code stage", () => {
  test.use({ storageState: VRT_PHONE_CODE_STORAGE_STATE });
  shootPages(PHONE_CODE_PAGES);
});

// Use a separate account for each state so setup cannot change another screenshot.
test.describe("2fa enabled", () => {
  test.use({ storageState: VRT_2FA_ON_STORAGE_STATE });
  shootPages(TWO_FA_ON_PAGES);
});

test.describe("2fa code stage", () => {
  test.use({ storageState: VRT_2FA_CODE_STORAGE_STATE });
  shootPages(TWO_FA_CODE_PAGES);
});

test.describe("2fa input stage", () => {
  test.use({ storageState: VRT_2FA_SETUP_STORAGE_STATE });
  shootPages(TWO_FA_SETUP_PAGES);
});

test.describe("2fa completion", () => {
  // Signed OUT by construction: the drive signs in fresh over the
  // project's own persona (no shared captured session to rotate away).
  test.use({ storageState: { cookies: [], origins: [] } });
  shootPages(TWO_FA_DONE_PAGES);
});

test.describe("2fa signin challenge", () => {
  // Signed OUT by construction: the challenge exists only before a session.
  test.use({ storageState: { cookies: [], origins: [] } });
  shootPages(SIGNIN_CHALLENGE_PAGES);
});

test.describe("candidate onboarding", () => {
  test.use({ storageState: VRT_ONBOARDING_STORAGE_STATE });
  shootPages(ONBOARDING_PAGES);
});

test.describe("candidate onboarding material", () => {
  test.use({ storageState: VRT_ONBOARDING_MATERIAL_STORAGE_STATE });
  shootPages(ONBOARDING_MATERIAL_PAGES);
});

test.describe("search world", () => {
  test.use({ storageState: VRT_SEARCH_STORAGE_STATE });
  shootPages(SEARCH_PAGES);
});

test.describe("org admin", () => {
  test.use({ storageState: VRT_ORG_ADMIN_STORAGE_STATE });
  shootPages(ORG_PAGES);
});

// The evaluator's pending decisions (D-191) — the one staff face that differs by
// role: no “History” tab, no “Recent history” rail, one column, the evaluate card
// for his open interview request standing alone. The card's wait line is a
// clock derivation the registry lists, masked as on every decisions shot;
// nothing else on this face prints a date.
const EVALUATOR_PAGES: VrtPage[] = [
  {
    slug: "decisions-evaluator",
    url: "/org/decisions",
    masks: (page) => [page.getByTestId("decision-waiting-line")],
  },
  {
    slug: "forbidden-evaluator",
    url: stableScanTarget("evaluator-forbidden").url,
    masks: () => [],
  },
  {
    slug: "org-oauth-consent-evaluator",
    url: stableScanTarget("evaluator-org-oauth-consent").url,
    settleTestId: "entrance-frame",
    masks: () => [],
  },
];

test.describe("evaluator", () => {
  test.use({ storageState: VRT_EVALUATOR_STORAGE_STATE });
  shootPages(EVALUATOR_PAGES);
});

test.describe("find world", () => {
  test.use({ storageState: VRT_FIND_STORAGE_STATE });
  shootPages(FIND_PAGES);
});

const PUBLIC_PAGES: VrtPage[] = [
  {
    slug: "public-job",
    url: stableScanTarget("anonymous-public-job").url,
    settleTestId: "public-chrome",
    masks: (page) => [
      page.getByTestId("public-job-valid-through"),
      page.getByTestId("public-job-posting-updated-at"),
    ],
  },
  {
    slug: "public-job-closed",
    url: stableScanTarget("anonymous-public-job-closed").url,
    settleTestId: "public-chrome",
    masks: () => [],
  },
  {
    slug: "public-job-paused",
    url: stableScanTarget("anonymous-public-job-paused").url,
    settleTestId: "public-chrome",
    masks: () => [],
  },
  {
    slug: "public-jobs-index",
    url: stableScanTarget("anonymous-public-jobs-index").url,
    settleTestId: "public-chrome",
    masks: () => [],
  },
  {
    slug: "signin-job-context",
    url: stableScanTarget("anonymous-signin-job-context").url,
    settleTestId: "entrance-frame",
    masks: () => [],
  },
  {
    slug: "org-invite",
    url: `/org/invite?token=${VRT_INVITE_TOKEN}`,
    settleTestId: "entrance-frame",
    masks: () => [],
  },
  {
    slug: "org-invite-invalid",
    url: "/org/invite?token=vrt-invalid-token",
    settleTestId: "entrance-frame",
    masks: () => [],
  },
];

test.describe("anonymous public", () => {
  // Signed OUT by construction: the page reads no session, and the shot
  // proves the cookie-free face — no captured state, not even the theme
  // pin's neighbour.
  test.use({ storageState: VRT_STABLE_REALMS.anonymous.storageState });
  shootPages(PUBLIC_PAGES);
});

const GATED_STAFF_PAGES: VrtPage[] = [
  {
    slug: "org-onboarding",
    url: "/org/onboarding",
    settleTestId: "entrance-frame",
    masks: () => [],
    arrange: () => verifyNow("staff", VRT_GATED_STAFF_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("onboarding-2fa-start")).toBeVisible();
      await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
    },
  },
  {
    slug: "org-onboarding-waive-confirm",
    url: "/org/onboarding",
    settleTestId: "entrance-frame",
    arrange: () => verifyNow("staff", VRT_GATED_STAFF_EMAIL),
    prepare: async (page) => {
      await expect(page.getByTestId("onboarding-2fa-password")).toHaveCount(0);
      await page.getByTestId("onboarding-2fa-waive").click();
      await expect(page.getByTestId("onboarding-2fa-waive-confirm")).toBeVisible();
    },
    masks: () => [],
  },
];

test.describe("gated staff", () => {
  test.use({ storageState: VRT_GATED_STAFF_STORAGE_STATE });
  shootPages(GATED_STAFF_PAGES);
});
