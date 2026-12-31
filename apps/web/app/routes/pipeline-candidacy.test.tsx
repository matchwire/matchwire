import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type CandidacyState, candidacyStateSchema } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import jaPipeline from "../locales/ja/pipeline.json";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { isActiveCandidacyState } from "../components/candidacy-labels";
import { employerTransitions } from "../components/pipeline-labels";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/pipeline-candidacy";
import PipelineCandidacyPage from "./pipeline-candidacy";

/**
 * The room mirrors the candidate engagement grammar: one body timeline
 * (application + transitions with actor names + slot events, oldest first)
 * and a rail whose moves are exactly the state machine's employer edges.
 * One effective time zone governs every timestamp. Action parsing is covered
 * by `pipeline-candidacy.integration.test.ts`.
 */

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const CANDIDACY_ID = "22222222-2222-4222-8222-222222222222";
// The instant is 19:00 JST on Saturday.
const INSTANT = new Date("2026-08-01T10:00:00.000Z");

interface SlotFixture {
  id: string;
  startsAt: Date;
  endsAt: Date | null;
  status: string;
  candidateResponse: string | null;
  respondedAt?: Date | null;
  confirmedAt?: Date | null;
  cancelledAt?: Date | null;
  createdAt?: Date;
  candidateVerdict?: string | null;
  candidateVerdictAt?: Date | null;
  employerVerdict?: string | null;
  employerVerdictAt?: Date | null;
  started?: boolean;
}

interface TransitionFixture {
  id: string;
  toState: string;
  occurredAt: Date;
  actorName: string | null;
}

function render(
  timeZone: string | null,
  slots?: SlotFixture[],
  state = "interviewing",
  transitions?: TransitionFixture[],
  sharedContacts: { email?: string; phone?: string } | null = null,
  openedOnlyToBeEnded = false,
): string {
  const loaderData = {
    metaTitle: "Screening details — matchwire",
    view: {
      detail: {
        candidacyId: CANDIDACY_ID,
        personId: "33333333-3333-4333-8333-333333333333",
        personName: "Taro Candidate",
        state,
        profileVersion: null,
        appliedAt: INSTANT,
        openedOnlyToBeEnded,
        stateChangedAt: INSTANT,
        confirmedSlotStartsAt: null,
        personToken: "44444444-4444-4444-8444-444444444444",
        jobId: JOB_ID,
        jobTitle: "Founding Engineer",
        jobPublished: true,
        requisitionState: "open",
        transitions: transitions ?? [
          {
            id: "t1",
            toState: "screening_passed",
            occurredAt: INSTANT,
            actorName: "Hana Recruiter",
          },
          { id: "t2", toState: "interviewing", occurredAt: INSTANT, actorName: null },
        ],
        slots: (
          slots ?? [
            {
              id: "s1",
              startsAt: INSTANT,
              endsAt: null,
              status: "proposed",
              candidateResponse: null,
            },
          ]
        ).map((slot) => ({
          respondedAt: null,
          confirmedAt: null,
          cancelledAt: null,
          createdAt: slot.startsAt,
          candidateVerdict: null,
          candidateVerdictAt: null,
          employerVerdict: null,
          employerVerdictAt: null,
          started: false,
          ...slot,
        })),
        employment: state === "converted" ? { startDate: "2026-09-01" } : null,
      },
      sharedContacts,
    },
    availabilityFit: {},
    timeZone,
  };
  const Stub = createRoutesStub([
    {
      path: "/jobs/:jobId/pipeline/:candidacyId",
      Component: () => (
        <PipelineCandidacyPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/jobs/${JOB_ID}/pipeline/${CANDIDACY_ID}`]} />
    </I18nextProvider>,
  );
}

describe("consistent time zones on candidacy details", () => {
  it("shows 19:00 in Asia/Tokyo for the slot, timeline and application timestamp", () => {
    const markup = render("Asia/Tokyo");
    // Slot rows reuse the shared slot-label projection.
    expect(markup).toContain("8/1(土)19:00");
    // Timeline entry timestamps and the rail's applied-at share the instant and zone.
    expect(markup).toContain("2026/08/01 19:00");
    // The saved zone takes precedence over the SSR UTC fallback.
    expect(markup).not.toContain("8/1(土)10:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });

  it("uses the same UTC fallback throughout SSR without a saved time zone", () => {
    const markup = render(null);
    expect(markup).toContain("8/1(土)10:00");
    expect(markup).toContain("2026/08/01 10:00");
    expect(markup).not.toContain("19:00");
  });

  it("submits separate date and time fields with hidden timeZone", () => {
    const markup = render("Asia/Tokyo");
    expect(markup).toContain('data-testid="slot-propose-date"');
    expect(markup).toContain('data-testid="slot-propose-start"');
    expect(markup).toContain('data-testid="slot-propose-end"');
    expect(markup).toContain('name="timeZone" value="Asia/Tokyo"');
    expect(markup).not.toContain("datetime-local");
  });

  it("shows three optional day-of contact fields and a job posting fallback note in the second row (D-044)", () => {
    const markup = render("Asia/Tokyo");
    expect(markup).toContain('data-testid="slot-propose-contact-phone"');
    expect(markup).toContain('data-testid="slot-propose-contact-email"');
    expect(markup).toContain('data-testid="slot-propose-contact-note"');
    expect(markup).toContain('name="contactPhone"');
    expect(markup).toContain('name="contactEmail"');
    expect(markup).toContain('name="contactNote"');
    expect(markup).toContain(jaPipeline.candidacy.contactHint);
    // Optional by construction: none of the three carries `required`.
    expect(markup).not.toMatch(/name="contact(Phone|Email|Note)"[^>]*required/);
  });
});

function expectSlotEventVocabulary(markup: string) {
  expect(markup).toContain("候補日の提案:");
  expect(markup).toMatch(/候補日[^<]+への応答: 合意/);
  expect(markup).toContain("面接日程を確定:");
}

describe("main timeline in the left column", () => {
  it("orders applications, transitions with actor names and slot events by occurredAt", () => {
    const markup = render(
      "Asia/Tokyo",
      [
        {
          id: "s1",
          startsAt: new Date("2026-08-10T01:00:00Z"),
          endsAt: null,
          status: "confirmed",
          candidateResponse: "accepted",
          createdAt: new Date("2026-08-04T00:00:00Z"),
          respondedAt: new Date("2026-08-05T00:00:00Z"),
          confirmedAt: new Date("2026-08-06T00:00:00Z"),
        },
      ],
      "interviewing",
      [
        {
          id: "t1",
          toState: "screening_passed",
          occurredAt: new Date("2026-08-02T00:00:00Z"),
          actorName: "Hana Recruiter",
        },
        {
          id: "t2",
          toState: "interviewing",
          occurredAt: new Date("2026-08-03T00:00:00Z"),
          actorName: null,
        },
      ],
    );
    // Oldest-first: applied → transitions → slot proposed → responded → confirmed.
    const order = [
      "timeline-applied",
      "timeline-transition-t1",
      "timeline-transition-t2",
      "timeline-slot-proposed-s1",
      "timeline-slot-responded-s1",
      "timeline-slot-confirmed-s1",
    ].map((id) => markup.indexOf(`data-testid="${id}"`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The resolved actor name rides its transition entry; a null actor shows no name.
    expect(markup).toContain('data-testid="timeline-actor-transition-t1"');
    expect(markup).toContain("Hana Recruiter");
    expect(markup).not.toContain('data-testid="timeline-actor-transition-t2"');
    // Slot event vocabulary comes from the catalog.
    expectSlotEventVocabulary(markup);
    expect(markup).toContain('data-testid="slot-ics-s1"');
    expect(markup).toContain('href="/interview-slots/s1/calendar.ics"');
  });

  it("places cancellation at cancelledAt and omits actions on canceled slots", () => {
    const markup = render("Asia/Tokyo", [
      {
        id: "sc",
        startsAt: new Date("2026-08-10T01:00:00Z"),
        endsAt: null,
        status: "cancelled",
        candidateResponse: null,
        createdAt: new Date("2026-08-04T00:00:00Z"),
        cancelledAt: new Date("2026-08-07T00:00:00Z"),
      },
    ]);
    expect(markup).toContain('data-testid="timeline-slot-cancelled-sc"');
    expect(markup).toContain("候補日を取消:");
    expect(markup).not.toContain('data-testid="slot-confirm-sc"');
    expect(markup).not.toContain('data-testid="slot-cancel-sc"');
    expect(markup).not.toContain('data-testid="slot-ics-sc"');
  });

  it("distinguishes confirmed interview cancellations from withdrawn proposed dates (D-139)", () => {
    const markup = render("Asia/Tokyo", [
      {
        id: "ic",
        startsAt: new Date("2026-08-10T01:00:00Z"),
        endsAt: null,
        status: "cancelled",
        candidateResponse: "accepted",
        createdAt: new Date("2026-08-04T00:00:00Z"),
        confirmedAt: new Date("2026-08-05T00:00:00Z"),
        cancelledAt: new Date("2026-08-07T00:00:00Z"),
      },
      {
        id: "pc",
        startsAt: new Date("2026-08-11T01:00:00Z"),
        endsAt: null,
        status: "cancelled",
        candidateResponse: null,
        createdAt: new Date("2026-08-04T00:00:00Z"),
        cancelledAt: new Date("2026-08-06T00:00:00Z"),
      },
    ]);
    expect(markup).toContain('data-testid="timeline-slot-confirmed-ic"');
    expect(markup).toContain("面談を取消:");
    expect(markup).toContain("候補日を取消:");
    expect(markup).not.toContain('data-testid="slot-ics-ic"');
  });
});

describe("a selection that was ended before any interview was proposed", () => {
  const passed: TransitionFixture[] = [
    { id: "t1", toState: "declined", occurredAt: INSTANT, actorName: "Hana Recruiter" },
  ];

  it("shows the end and no start of selection, in the timeline and in the rail", () => {
    const markup = render("Asia/Tokyo", [], "declined", passed, null, true);
    expect(markup).toContain('data-testid="timeline-transition-t1"');
    expect(markup).not.toContain('data-testid="timeline-applied"');
    expect(markup).not.toContain(jaPipeline.candidacy.appliedAtLabel);
  });

  it("keeps the start of a selection that ran and was declined", () => {
    const markup = render("Asia/Tokyo", [], "declined", passed);
    expect(markup).toContain('data-testid="timeline-applied"');
    expect(markup).toContain(jaPipeline.candidacy.appliedAtLabel);
  });
});

describe("rail structure matches the state machine", () => {
  const STATES = candidacyStateSchema.options;

  it.each(STATES)("%s matches the transition buttons to employerTransitions exactly", (state) => {
    const markup = render("Asia/Tokyo", undefined, state);
    const expected = employerTransitions(state as CandidacyState);
    for (const target of STATES) {
      const present =
        target === "declined"
          ? markup.includes('data-testid="decline-open"')
          : markup.includes(`data-testid="transition-${target}"`);
      expect(present, `${state} → ${target}`).toBe(expected.includes(target));
    }
    // Structurally impossible verbs never exist in the DOM.
    expect(markup).not.toContain('data-testid="transition-withdrawn"');
    expect(markup).not.toContain('data-testid="transition-converted"');
  });

  it.each(STATES)(
    "%s offers register-hire only when accepted and proposals only while active",
    (state) => {
      const markup = render("Asia/Tokyo", undefined, state);
      expect(markup.includes('data-testid="hire-open"')).toBe(state === "accepted");
      expect(markup.includes('data-testid="slot-propose"')).toBe(
        isActiveCandidacyState(state as CandidacyState),
      );
    },
  );

  it("shows start date and fulfillment guidance without next actions after conversion", () => {
    const markup = render("Asia/Tokyo", undefined, "converted");
    expect(markup).toContain('data-testid="candidacy-employment-start"');
    expect(markup).toContain("2026-09-01");
    expect(markup).toContain('data-testid="hire-seat-hint"');
    expect(markup).not.toContain('data-testid="candidacy-moves"');
  });

  it("links the parent breadcrumb to the job room at /jobs/:jobId", () => {
    const markup = render("Asia/Tokyo");
    expect(markup).toMatch(new RegExp(`href="/jobs/${JOB_ID}"[^>]*data-testid="back-to-room"`));
    expect(markup).not.toContain(`href="/jobs/${JOB_ID}/pipeline"`);
  });

  it("pins the rail at the 901px grid breakpoint without lg utilities", () => {
    const markup = render("Asia/Tokyo");
    expect(markup).toContain("min-[901px]:page-rail");
    expect(markup).not.toContain("lg:page-rail");
    expect(markup).not.toContain("lg:sticky");
    // Grid and sticky pin the same breakpoint in the same markup — never diverge again.
    expect(markup).toContain("min-[901px]:grid-cols-(--candidacy-cols)");
  });

  it("puts aside first in the DOM and orders it last from 901px like DecisionFrame (D-196)", () => {
    const markup = render("Asia/Tokyo");
    // The grid's first child is the rail, the timeline section follows it.
    const grid = markup.indexOf("min-[901px]:grid-cols-(--candidacy-cols)");
    const aside = markup.indexOf("<aside", grid);
    const timeline = markup.indexOf('aria-label="これまでの経過"', grid);
    expect(grid).toBeGreaterThan(-1);
    expect(aside).toBeGreaterThan(grid);
    expect(timeline).toBeGreaterThan(aside);
    expect(markup.slice(grid, aside)).not.toContain("<section");
    const asideTag = markup.slice(aside, markup.indexOf(">", aside));
    expect(asideTag).toContain("order-first");
    expect(asideTag).toContain("min-[901px]:order-last");
    expect(asideTag).toContain("min-[901px]:page-rail");
  });

  it("server-renders idle advancement actions and omits confirmation until armed", () => {
    const markup = render("Asia/Tokyo", undefined, "interviewing");
    expect(markup).toContain('data-testid="transition-offered"');
    expect(markup).not.toContain("transition-question-");
    expect(markup).not.toContain("transition-confirm-");
    // The idle trigger cannot implicitly submit its form (Confirm's Slot sets type="button").
    expect(markup).toMatch(/<button[^>]*type="button"[^>]*data-testid="transition-offered"/);
  });
});

describe("amber usage (R11)", () => {
  it("keeps amber off action buttons", () => {
    // No decision record on screen ⇒ no amber tokens anywhere.
    const neutral = render("Asia/Tokyo");
    expect(neutral).not.toContain("amber");
    // The hire confirm seat (accepted) is neutral too.
    const accepted = render("Asia/Tokyo", undefined, "accepted");
    expect(accepted).not.toMatch(/<button[^>]*amber/);
  });
});

describe("D4: no migration explanations", () => {
  it("omits migration copy from pipeline and staffDecisions in all four locales", () => {
    const localesDir = join(import.meta.dirname, "../locales");
    for (const locale of ["ja", "en", "zh-Hans", "zh-Hant"]) {
      for (const namespace of ["pipeline", "staffDecisions"]) {
        const raw = readFileSync(join(localesDir, locale, `${namespace}.json`), "utf8");
        expect(raw, `${locale}/${namespace}`).not.toMatch(
          /統合|引っ越|移設|consolidated|moved into|整合到|整合至/,
        );
      }
    }
  });
});

describe("past slot notes", () => {
  it("marks only past startsAt rows with a chip while preserving rows and actions", () => {
    const markup = render("Asia/Tokyo", [
      {
        id: "past-slot",
        startsAt: new Date(Date.now() - 86_400_000),
        endsAt: null,
        status: "proposed",
        candidateResponse: "accepted",
      },
      {
        id: "future-slot",
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: null,
        status: "proposed",
        candidateResponse: null,
      },
    ]);
    expect(markup).toContain('data-testid="slot-past-past-slot"');
    expect(markup).toContain("過去の枠");
    expect(markup).not.toContain('data-testid="slot-past-future-slot"');
    // Past status is advisory; rows and confirm/cancel actions remain available.
    expect(markup).toContain('data-testid="slot-confirm-past-slot"');
    expect(markup).toContain('data-testid="slot-cancel-past-slot"');
  });

  it("replaces cancellation with an explanation for started confirmed slots and retains their past chip (D-139)", () => {
    const markup = render("Asia/Tokyo", [
      {
        id: "started-slot",
        startsAt: new Date(Date.now() - 86_400_000),
        endsAt: null,
        status: "confirmed",
        candidateResponse: "accepted",
        started: true,
      },
      {
        id: "upcoming-slot",
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: null,
        status: "confirmed",
        candidateResponse: "accepted",
      },
    ]);
    expect(markup).not.toContain('data-testid="slot-cancel-started-slot"');
    expect(markup).toContain('data-testid="slot-started-started-slot"');
    expect(markup).toContain("面談の時間になりました。変更や取り消しはできません。");
    expect(markup).toContain('data-testid="slot-past-started-slot"');
    expect(markup).toContain('data-testid="slot-cancel-upcoming-slot"');
    expect(markup).not.toContain('data-testid="slot-started-upcoming-slot"');
  });
});

describe("anchoring results across multiple confirmed slots", () => {
  it("targets the latest completed interview in the verdict form and result pair instead of the resolved first round", () => {
    const markup = render("Asia/Tokyo", [
      {
        // First interview: completed and settled (advance and continue), with no remaining actions.
        id: "first-round",
        startsAt: new Date(Date.now() - 10 * 86_400_000),
        endsAt: null,
        status: "confirmed",
        candidateResponse: "accepted",
        employerVerdict: "passed",
        employerVerdictAt: new Date(Date.now() - 9 * 86_400_000),
        candidateVerdict: "continue",
        candidateVerdictAt: new Date(Date.now() - 9 * 86_400_000),
      },
      {
        // Second interview: completed and awaiting a verdict. This slot anchors the input.
        id: "second-round",
        startsAt: new Date(Date.now() - 86_400_000),
        endsAt: null,
        status: "confirmed",
        candidateResponse: "accepted",
      },
    ]);
    // The advance action submits the second slotId to avoid writing twice to the first.
    // Check only record-verdict forms because cancellation also submits slotId.
    expect(markup).toContain('data-testid="record-verdict-passed"');
    expect(markup).toContain(
      'value="record-verdict"/><input type="hidden" name="slotId" value="second-round"',
    );
    expect(markup).not.toContain(
      'value="record-verdict"/><input type="hidden" name="slotId" value="first-round"',
    );
    // The pair shows both pending decisions for the second slot, excluding the first advance chip.
    expect(markup).toContain('data-testid="candidacy-result-pair"');
    expect(markup).not.toContain('data-testid="candidacy-handoff-note"');
  });
});

describe("derives pending evaluation from slot facts and pre-offer status independently of interviewing", () => {
  const doneSlot = {
    id: "first-interview",
    startsAt: new Date(Date.now() - 86_400_000),
    endsAt: null,
    status: "confirmed",
    candidateResponse: "accepted",
  };
  const noTransitions: TransitionFixture[] = [];

  it("shows the advance verdict form when the first interview ends at applied", () => {
    const markup = render("Asia/Tokyo", [doneSlot], "applied", noTransitions);
    expect(markup).toContain('data-testid="record-verdict-passed"');
    expect(markup).toContain(
      'value="record-verdict"/><input type="hidden" name="slotId" value="first-interview"',
    );
  });

  it("hides the verdict form at applied without a completed slot", () => {
    const markup = render("Asia/Tokyo", undefined, "applied", noTransitions);
    expect(markup).not.toContain('data-testid="record-verdict-passed"');
  });

  it("hides the verdict form for undecided completed slots after an offer", () => {
    const markup = render("Asia/Tokyo", [doneSlot], "offered", [
      { id: "t1", toState: "offered", occurredAt: INSTANT, actorName: "Hana Recruiter" },
    ]);
    expect(markup).not.toContain('data-testid="record-verdict-passed"');
  });
});

function expectResolvedCatalogWord(markup: string) {
  const { t } = jaTestInstance();
  expect(markup).toContain(t("pipeline:links.candidateRoom") as string);
  expect(markup).not.toContain("links.candidateRoom");
}

describe("candidate room link", () => {
  it("links candidate-room-door in the status rail to /candidates/:personId?job=:jobId", () => {
    const markup = render("Asia/Tokyo");
    expect(markup).toContain(
      `data-testid="candidate-room-door" href="/candidates/33333333-3333-4333-8333-333333333333?job=${JOB_ID}"`,
    );
    // The catalog word, resolved — never a raw key.
    expectResolvedCatalogWord(markup);
  });

  it("gives the standalone candidate-room-door text link a coarse pointer target (D-212)", () => {
    const markup = render("Asia/Tokyo");
    const door = /<a[^>]*data-testid="candidate-room-door"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(door).toMatch(/class="[^"]*\binline-link\b/);
    expect(door).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(door).toMatch(/class="[^"]*\binline-flex\b/);
  });
});

describe("shared candidate contacts (D-045)", () => {
  const renderWith = (sharedContacts: { email?: string; phone?: string } | null) =>
    render("Asia/Tokyo", undefined, "interviewing", undefined, sharedContacts);

  it("shows the formatted phone number, compact tel: URI and mailto: link without chips or verbs", () => {
    const markup = renderWith({ email: "hanako@example.com", phone: "+81 9012345678" });
    expect(markup).toContain('data-testid="candidacy-shared-contacts"');
    expect(markup).toContain(jaPipeline.candidacy.sharedContactsLabel);
    expect(markup).toContain('href="tel:+819012345678"');
    expect(markup).toContain(">+81 9012345678<");
    expect(markup).toContain('href="mailto:hanako@example.com"');
    expect(markup).toContain(">hanako@example.com<");
  });

  it("renders only provided contact methods", () => {
    const emailOnly = renderWith({ email: "hanako@example.com" });
    expect(emailOnly).toContain('href="mailto:hanako@example.com"');
    expect(emailOnly).not.toContain('href="tel:');
    const phoneOnly = renderWith({ phone: "+81 9012345678" });
    expect(phoneOnly).toContain('href="tel:+819012345678"');
    expect(phoneOnly).not.toContain('href="mailto:');
  });

  it("omits the entire contact row and placeholder text when nothing is shared", () => {
    const markup = renderWith(null);
    expect(markup).not.toContain("candidacy-shared-contacts");
    expect(markup).not.toContain('href="tel:');
    expect(markup).not.toContain('href="mailto:');
  });
});
