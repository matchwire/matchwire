import type { EmployerDecision } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AMBER_BUTTON_CLASSES } from "../components/ui/button";
import { type AdvanceVerdict, decisionConditionSeat } from "../employer-decisions.server";
import { jaTestInstance } from "../i18n/test-instance";
import jaDecisions from "../locales/ja/decisions.json";
import jaStaffDecisions from "../locales/ja/staffDecisions.json";
import { classesByTestId } from "../testing/tag-classes";
import { elements, texts } from "../testing/markup-tree";
import type { Route } from "./+types/decision-detail";
import DecisionDetailPage from "./decision-detail";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const t = jaTestInstance().t;

const addressee = { personId: uuid(900), name: "Staff One" };

const scheduleDecision = {
  kind: "schedule",
  ref: uuid(2),
  waitingSince: new Date("2026-07-02T00:00:00Z"),
  jobId: uuid(102),
  addressees: [addressee],
  subject: { candidateName: "Hanako 1", personId: null, jobTitle: "SRE" },
  slots: [{ slotId: uuid(401), startsAt: new Date("2026-08-01T02:00:00Z"), endsAt: null }],
} as unknown as EmployerDecision;

function renderDetail(
  view: Record<string, unknown>,
  options: { isAddressee?: boolean; isEvaluator?: boolean } = {},
) {
  const loaderData = {
    realm: "staff" as const,
    metaTitle: "matchwire",
    shell: {
      email: "staff@example.com",
      orgName: "Example Corp",
      isAdmin: false,
      isEvaluator: options.isEvaluator ?? false,
      decisionCount: 1,
      editionNavItems: [],
    },
    isAddressee: options.isAddressee ?? true,
    // The loader's own role flag (D-191) beside the shell's: the fold keys on this one.
    isEvaluator: options.isEvaluator ?? false,
    view,
  };
  const Stub = createRoutesStub([
    {
      path: "/org/decisions/:kind/:ref",
      Component: () => (
        <DecisionDetailPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org/decisions/schedule/x"]} />
    </I18nextProvider>,
  );
}

describe("decision detail grid", () => {
  it("fixes the 941px layout, 300px rail minimum, gap-5 and rail-first order", () => {
    const markup = renderDetail({ kind: "schedule", decision: scheduleDecision });
    expect(markup).toContain("--decision-cols:minmax(0,2fr) minmax(300px,1fr)");
    expect(markup).toContain("min-[941px]:grid-cols-(--decision-cols)");
    expect(markup).toContain("order-first");
    expect(markup).toContain("min-[941px]:order-last");
    expect(markup).toContain('data-testid="decision-zone"');
    // The 941–980px band sits outside every VRT viewport: these negative
    // pins are the only guard that the folded variant left no trace here.
    // (gap is checked on the grid's own class list — the shell uses gap-6.)
    const gridAt = markup.indexOf("grid grid-cols-1");
    const gridClasses = markup.slice(gridAt, markup.indexOf('"', gridAt));
    expect(gridClasses).toContain("gap-5");
    expect(gridClasses).not.toContain("gap-6");
    expect(markup).not.toContain("min-[981px]:");
    expect(markup).not.toContain("minmax(320px,1fr)");
  });
});

describe("nonrecipient access", () => {
  it("warns nonrecipients and disables all actions", () => {
    const markup = renderDetail(
      { kind: "schedule", decision: scheduleDecision },
      { isAddressee: false },
    );
    expect(markup).toContain('data-testid="decision-not-mine"');
    const at = markup.indexOf(`data-testid="decision-schedule-confirm-${uuid(401)}"`);
    expect(at).toBeGreaterThan(-1);
    const tag = markup.slice(markup.lastIndexOf("<button", at), at);
    expect(tag).toContain("disabled");
  });

  it("disables writing an evaluation for nonrecipients without linking to the request", () => {
    const evaluateDecision = {
      kind: "evaluate",
      ref: uuid(7),
      waitingSince: new Date("2026-07-02T00:00:00Z"),
      jobId: uuid(102),
      addressees: [addressee],
      subject: { candidateName: "Hanako 1", personId: uuid(501), jobTitle: "SRE" },
      itemCount: 1,
      evaluatedCount: 0,
    } as unknown as EmployerDecision;
    const door = (markup: string) =>
      /<(a|button)[^>]*data-testid="decision-evaluate-door"[^>]*>[^<]*<\/\1>/.exec(markup)?.[0] ??
      "";

    const mine = renderDetail({ kind: "evaluate", decision: evaluateDecision });
    expect(door(mine)).toContain(`<a `);
    expect(door(mine)).toContain(`href="/evaluation-requests/${uuid(7)}"`);

    const notMine = renderDetail(
      { kind: "evaluate", decision: evaluateDecision },
      { isAddressee: false },
    );
    expect(notMine).toContain('data-testid="decision-not-mine"');
    expect(door(notMine)).toContain("<button");
    expect(door(notMine)).toContain('disabled=""');
    expect(door(notMine)).toContain(t("staffDecisions:action.writeEvaluation") as string);
    expect(notMine).not.toContain("/evaluation-requests/");
  });

  it("shows scheduling history and calendar note with amber confirmation and neutral reproposal", () => {
    const markup = renderDetail({ kind: "schedule", decision: scheduleDecision });
    expect(markup).toContain('data-testid="schedule-slots"');
    expect(markup).toContain('data-testid="schedule-availability-note"');
    expect(markup).toContain(t("staffDecisions:detail.scheduleNote") as string);
    const tagOf = (testId: string) =>
      new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0] ?? "";
    expect(tagOf(`decision-schedule-confirm-${uuid(401)}`)).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf("decision-schedule-repropose")).not.toBe("");
    expect(tagOf("decision-schedule-repropose")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(markup).not.toContain('data-testid="decision-not-mine"');
  });
});

describe("details without available dates", () => {
  const noScheduleDecision = {
    ...(scheduleDecision as unknown as Record<string, unknown>),
    waitingSince: new Date("2026-07-11T01:00:00Z"),
    slots: [],
    cancelled: {
      startsAt: new Date("2026-07-16T03:00:00Z"),
      cancelledAt: new Date("2026-07-11T01:00:00Z"),
      cancelledBy: "candidate",
      actorName: null,
      candidateAvailabilityNote: "Weekdays between noon and 2 pm",
    },
  } as unknown as EmployerDecision;

  it("replaces slots with context and quoted text, preserving proposal, pass, calendar and room controls", () => {
    const markup = renderDetail({ kind: "schedule", decision: noScheduleDecision });
    expect(markup).toContain('data-testid="decision-no-schedule-brief"');
    expect(markup).toContain(
      "Hanako 1さんとの面談の日程がありません。新しい候補日を出すか、見送るかを決めます。",
    );
    expect(markup).toContain('data-testid="decision-schedule-cancelled-fact"');
    expect(markup).toMatch(/の面談はHanako 1さんが[^<]+に取り消しました</);
    expect(markup).toContain('data-testid="decision-schedule-availability-note"');
    expect(markup).toContain("Hanako 1さんの都合のいい時間帯: 「Weekdays between noon and 2 pm」");
    expect(markup).not.toContain('data-testid="schedule-slots"');
    expect(markup).not.toContain(t("staffDecisions:detail.scheduleContext") as string);
    // The rail: Suggest dates as the amber primary link into the room's form, Decline two-step.
    const tagOf = (testId: string) =>
      markup.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? "";
    expect(tagOf("decision-schedule-propose")).toContain(
      `href="/jobs/${uuid(102)}/pipeline/${uuid(2)}#propose-slot"`,
    );
    // A transition, so the brand solid — never the decision color (§9: no amber on links).
    expect(tagOf("decision-schedule-propose")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf("decision-schedule-pass")).not.toBe("");
    expect(markup).not.toContain("decision-schedule-confirm-");
    expect(markup).not.toContain('data-testid="decision-schedule-repropose"');
    expect(markup).toContain(t("staffDecisions:detail.scheduleNote") as string);
    expect(markup).toContain(
      `data-testid="schedule-room-door" href="/jobs/${uuid(102)}/pipeline/${uuid(2)}"`,
    );
    // The heading's door is the person's information, not the calendar.
    expect(markup).not.toContain('href="/org/calendar"');
  });

  it("disables passing for nonrecipients while retaining links", () => {
    const markup = renderDetail(
      { kind: "schedule", decision: noScheduleDecision },
      { isAddressee: false },
    );
    const pass = markup.match(/<button[^>]*data-testid="decision-schedule-pass"[^>]*>/)?.[0] ?? "";
    expect(pass).toContain("disabled");
    expect(markup).toContain('data-testid="decision-schedule-propose"');
  });
});

describe("advance consequences", () => {
  const advanceDecision = {
    kind: "advance",
    ref: uuid(4),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    jobId: uuid(104),
    addressees: [addressee],
    subject: { candidateName: "Jiro 1", personId: null, jobTitle: "Backend Engineer" },
    state: "applied",
  } as unknown as EmployerDecision;

  it("explains decline communication and recording below advance actions", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceDecision,
      docAspects: [],
      transitions: [],
      verdict: null,
    });
    expect(markup).toContain('data-testid="advance-consequence-note"');
    expect(markup).toContain(t("staffDecisions:detail.advanceNote") as string);
  });

  it("keeps consequence notes visible to nonrecipients", () => {
    const markup = renderDetail(
      {
        kind: "advance",
        decision: advanceDecision,
        docAspects: [],
        transitions: [],
        verdict: null,
      },
      { isAddressee: false },
    );
    expect(markup).toContain('data-testid="advance-consequence-note"');
  });

  it("links schedule details neutrally to the selection room", () => {
    const schedule = renderDetail({ kind: "schedule", decision: scheduleDecision });
    expect(schedule).toContain(
      `data-testid="schedule-room-door" href="/jobs/${uuid(102)}/pipeline/${uuid(2)}"`,
    );
  });

  it("omits advance consequences on schedule details", () => {
    const schedule = renderDetail({ kind: "schedule", decision: scheduleDecision });
    expect(schedule).not.toContain('data-testid="advance-consequence-note"');
  });
});

function expectCollectingLine(evidence: string) {
  const collecting = [...evidence.matchAll(/data-testid="interview-collecting-line"/g)];
  expect(collecting).toHaveLength(1);
  expect(evidence).toContain("Ben Interview");
  expect(evidence).toContain("評価を依頼中");
}

function expectOwnTurn(evidence: string) {
  expect(evidence).toContain('data-testid="interview-own-turn"');
  expect(evidence).toContain(t("staffDecisions:detail.ownEvaluationPending") as string);
  expect(evidence).toContain(`/evaluation-requests/${uuid(703)}`);
}

describe("post-interview decision card and comparison rail", () => {
  const interviewingDecision = {
    kind: "advance",
    ref: uuid(6),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    jobId: uuid(104),
    addressees: [addressee],
    subject: { candidateName: "Hanako 6", personId: uuid(502), jobTitle: "SRE" },
    state: "interviewing",
    doneSlot: {
      slotId: uuid(601),
      candidateVerdict: "continue",
      candidateVerdictAt: new Date("2026-07-10T06:00:00Z"),
    },
  } as unknown as EmployerDecision;

  const entries = [
    {
      requestId: uuid(701),
      evaluatorPersonId: uuid(801),
      evaluatorName: "Aki Interview",
      self: false,
      requestedAt: "2026-07-10T03:00:00.000Z",
      lastRemindedAt: null,
      submitted: true,
      grade: "A",
      aspectAnswers: [
        { aspect: "Design rationale", type: "choice", answer: "Clear" },
        { aspect: "Legacy criterion", type: "text", answer: "Retained answer" },
      ],
      note: "Clear explanation.",
    },
    {
      requestId: uuid(702),
      evaluatorPersonId: uuid(802),
      evaluatorName: "Ben Interview",
      self: false,
      requestedAt: "2026-07-10T03:00:00.000Z",
      lastRemindedAt: null,
      submitted: false,
      grade: null,
      aspectAnswers: [],
      note: null,
    },
    {
      requestId: uuid(703),
      evaluatorPersonId: uuid(900),
      evaluatorName: "Staff One",
      self: true,
      requestedAt: "2026-07-10T03:00:00.000Z",
      lastRemindedAt: null,
      submitted: false,
      grade: null,
      aspectAnswers: [],
      note: null,
    },
  ];

  const interviewView = (overrides: Record<string, unknown> = {}) => ({
    kind: "advance",
    decision: interviewingDecision,
    docAspects: [],
    transitions: [],
    verdict: null,
    fit: null,
    interview: {
      aspectLabels: ["Design rationale", "Notable strength"],
      entries,
      docRecord: {
        stage: "doc",
        aspectAnswers: [
          { aspect: "Screening impression", type: "choice", answer: "Strong interest" },
        ],
        decidingNote: "Implementation and communication",
        handoffNote: "Explore design rationale",
        decidedAt: "2026-07-01T00:00:00.000Z",
      },
      ...overrides,
    },
  });

  it("places the decision field, pass and decline actions, intent and consequences on the left with the offer action outside", () => {
    const markup = renderDetail(interviewView());
    expect(markup).toContain('data-testid="interview-decision-frame"');
    expect(markup).toContain("minmax(0,1fr) 360px");
    expect(markup).toContain('data-testid="interview-judgment-card"');
    expect(markup).toContain('data-testid="interview-judgment-deciding-note"');
    expect(markup).toContain(t("staffDecisions:detail.decidingNoteLabel") as string);
    expect(markup).toContain(t("staffDecisions:detail.recordPrivacyNote") as string);
    // OQ2: the new advance action replaces the old label with its next-step hint.
    expect(markup).toContain(t("staffDecisions:action.markPass") as string);
    expect(markup).not.toContain("通過（次へ）");
    expect(markup).toContain('data-testid="decision-advance-decline"');
    // Consequence note for keeping the current stage.
    expect(markup).toContain('data-testid="interview-pass-note"');
    expect(markup).toContain(t("staffDecisions:detail.interviewPassNote") as string);
    // The intent chip belongs near the action inside the decision card.
    const cardAt = markup.indexOf('data-testid="interview-judgment-card"');
    const chipAt = markup.indexOf('data-testid="candidate-intent-chip"');
    expect(chipAt).toBeGreaterThan(cardAt);
    // The offer action sits in a secondary block outside the recording controls (OQ1).
    const offerAt = markup.indexOf('data-testid="interview-offer-block"');
    expect(offerAt).toBeGreaterThan(-1);
    expect(markup.slice(offerAt)).toContain(t("staffDecisions:action.advanceToOffer") as string);
    // The card has one deciding factor field and no handoffNote field.
    expect(markup).not.toContain('name="handoffNote"');
  });

  it("uses the interview card for applied rows with doneSlot and document review otherwise", () => {
    const firstInterview = renderDetail({
      ...interviewView(),
      decision: {
        ...(interviewingDecision as unknown as Record<string, unknown>),
        state: "applied",
      },
    });
    expect(firstInterview).toContain('data-testid="interview-judgment-card"');
    expect(firstInterview).toContain('data-testid="interview-decision-frame"');
    expect(firstInterview).not.toContain('data-testid="doc-judgment-card"');

    const screening = renderDetail({
      ...interviewView(),
      decision: {
        ...(interviewingDecision as unknown as Record<string, unknown>),
        state: "applied",
        doneSlot: null,
      },
      interview: null,
    });
    expect(screening).toContain('data-testid="doc-judgment-card"');
    expect(screening).not.toContain('data-testid="interview-judgment-card"');
  });

  it("orders context, document notes and detailed interview evaluations in the 360px evidence rail", () => {
    const markup = renderDetail(interviewView());
    const evidenceAt = markup.indexOf('data-testid="interview-decision-evidence"');
    expect(evidenceAt).toBeGreaterThan(-1);
    const evidence = markup.slice(evidenceAt);
    // Screening memo keeps the promise close to the answer.
    expect(evidence).toContain('data-testid="doc-memo-section"');
    expect(evidence).toContain("Screening impression");
    expect(evidence).toContain("Explore design rationale");
    // Group by criterion in definition order, then append snapshots absent from the definition.
    const blockOrder = [...evidence.matchAll(/data-testid="interview-aspect-block"/g)].length;
    expect(blockOrder).toBe(2);
    expect(evidence.indexOf("Design rationale")).toBeLessThan(evidence.indexOf("Legacy criterion"));
    // Show each respondent before their answer, overall ratings as chips and only nonempty notes.
    expect(evidence).toContain("Clear");
    expect(evidence).toContain("Retained answer");
    expect(evidence).toContain('data-testid="interview-overall-block"');
    expect(evidence).toContain(t("candidates:candidateDetail.gradeA") as string);
    expect(evidence).toContain('data-testid="interview-note-block"');
    expect(evidence).toContain("Clear explanation.");
    // Pending reviewers share one line with days since the request and no reminder button.
    expectCollectingLine(evidence);
    // When it is my turn, the evaluation link opens my own request.
    expectOwnTurn(evidence);
    // Use the same single sentence as the evaluation page.
    expect(evidence).toContain('data-testid="interview-evaluations-privacy"');
  });

  it("includes relative reminder timing in the request age sentence without an inline reminder action", () => {
    const base = entries[1];
    if (base === undefined) throw new Error("fixture entry missing");
    const lineOf = (evidence: string) => {
      const match = evidence.match(
        /<p[^>]*data-testid="interview-collecting-line"[^>]*>([\s\S]*?)<\/p>/,
      );
      if (match?.[1] === undefined) throw new Error("collecting line missing");
      return match[1];
    };
    // Derive dates from the run clock to survive midnight (36h yesterday, 12h today, 84h three days ago).
    const yesterday = lineOf(
      renderDetail(
        interviewView({
          entries: [
            { ...base, lastRemindedAt: new Date(Date.now() - 36 * 3_600_000).toISOString() },
          ],
        }),
      ),
    );
    expect(yesterday).toContain("リマインドは昨日です。");
    expect(yesterday).toContain("評価を依頼中");
    // One sentence with a single final period.
    expect([...yesterday.matchAll(/。/g)]).toHaveLength(1);
    // The text-only row cannot offer reminders. Any child element fails the check,
    // including buttons, links, forms, inputs and elements with a button role.
    expect(yesterday).not.toContain("<");
    expect(
      lineOf(
        renderDetail(
          interviewView({
            entries: [
              { ...base, lastRemindedAt: new Date(Date.now() - 12 * 3_600_000).toISOString() },
            ],
          }),
        ),
      ),
    ).toContain("リマインドは今日です。");
    expect(
      lineOf(
        renderDetail(
          interviewView({
            entries: [
              { ...base, lastRemindedAt: new Date(Date.now() - 84 * 3_600_000).toISOString() },
            ],
          }),
        ),
      ),
    ).toContain("リマインドは3日前です。");
    // Keep the original key before the first reminder.
    const bare = lineOf(renderDetail(interviewView({ entries: [base] })));
    expect(bare).toContain("評価を依頼中");
    expect(bare).not.toContain("リマインド");
  });

  it("omits completed request rows, summarizes missing answers and hides absent notes", () => {
    const allSubmitted = entries.map((entry) => ({
      ...entry,
      submitted: true,
      grade: entry.grade ?? "B",
      note: entry.note ?? "",
    }));
    const done = renderDetail(interviewView({ entries: allSubmitted, docRecord: null }));
    expect(done).not.toContain('data-testid="interview-collecting-line"');
    expect(done).not.toContain('data-testid="interview-own-turn"');
    expect(done).not.toContain('data-testid="doc-memo-section"');

    const empty = renderDetail(
      interviewView({ entries: entries.filter((entry) => !entry.submitted) }),
    );
    expect(empty).toContain('data-testid="interview-evaluations-empty"');
    expect(empty).toContain(t("staffDecisions:detail.evaluationsEmpty") as string);
  });

  it("keeps the view readable with actions disabled for nonrecipients", () => {
    const markup = renderDetail(interviewView(), { isAddressee: false });
    expect(markup).toContain('data-testid="decision-not-mine"');
    const at = markup.indexOf('data-testid="decision-advance-pass"');
    expect(at).toBeGreaterThan(-1);
    const tag = markup.slice(markup.lastIndexOf("<button", at), at);
    expect(tag).toContain("disabled");
  });
});

describe("advance verdict and candidate room link", () => {
  const advanceWithPerson = {
    kind: "advance",
    ref: uuid(4),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    jobId: uuid(104),
    addressees: [addressee],
    subject: { candidateName: "Jiro 1", personId: uuid(501), jobTitle: "Backend Engineer" },
    state: "applied",
    doneSlot: null,
  } as unknown as EmployerDecision;

  it("matches the card verdict row when data is available", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict: {
        assessment: {
          occupation: "no_condition",
          location: "inside",
          salary: "inside",
          workstyle: "inside",
          employment: "match",
        },
        reading: "positive",
        fit: { kind: "pending" as const },
        profile: { label: null, work: [], skills: [] },
      },
      fit: null,
    });
    const at = markup.indexOf('data-testid="decision-advance-verdict-line"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(at, markup.indexOf("</p>", at))).toContain(
      "職種は条件なし・勤務地は一致・年収は一致・出社の頻度は重なります・雇用形態は一致。見立ては前向き。",
    );
  });

  it("links non-null personId to the candidate room with job context and retains advance-room-door", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict: null,
    });
    expect(markup).toContain(
      `data-testid="advance-candidate-door" href="/candidates/${uuid(501)}?job=${uuid(104)}"`,
    );
    expect(markup).toContain(
      `data-testid="advance-room-door" href="/jobs/${uuid(104)}/pipeline/${uuid(4)}"`,
    );
  });

  it("omits missing candidate links and verdicts without changing the view", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: {
        ...(advanceWithPerson as unknown as Record<string, unknown>),
        subject: { candidateName: "Jiro 1", personId: null, jobTitle: "Backend Engineer" },
      } as unknown as EmployerDecision,
      docAspects: [],
      transitions: [],
      verdict: null,
    });
    expect(markup).not.toContain('data-testid="advance-candidate-door"');
    expect(markup).not.toContain('data-testid="decision-advance-verdict-line"');
    expect(markup).toContain('data-testid="advance-room-door"');
  });
});

describe("inline reply form and evaluation link", () => {
  it("keeps replies inline on standalone pages with a header link to chat", () => {
    const replyDecision = {
      kind: "reply",
      ref: uuid(3),
      waitingSince: new Date("2026-07-03T00:00:00Z"),
      jobId: uuid(103),
      addressees: [addressee],
      subject: { candidateName: "Shiro 1", personId: null, jobTitle: "QA" },
      latestMessageAt: new Date("2026-07-03T00:00:00Z"),
      preview: "One question please.",
    } as unknown as EmployerDecision;
    const markup = renderDetail({ kind: "reply", decision: replyDecision });
    expect(markup).not.toContain('data-testid="decision-reply-door"');
    expect(markup).toContain('data-testid="decision-reply-body"');
    expect(markup).toContain('data-testid="decision-reply-send"');
    expect(markup).toContain('data-testid="decision-open"');
    expect(markup).toContain(`href="/messages/${uuid(3)}"`);
    const testIds = Array.from(
      markup.matchAll(/data-testid="([^"]+)"/gi),
      (match) => match[1] ?? "",
    );
    expect(testIds.filter((id) => /^decision-.*approv/is.test(id))).toEqual([]);
  });
});

describe("staff decision fit banners and table", () => {
  const advanceWithPerson = {
    kind: "advance",
    ref: uuid(11),
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    jobId: uuid(101),
    addressees: [{ personId: uuid(1), name: "Interviewer" }],
    subject: { candidateName: "Taro Candidate", personId: uuid(21), jobTitle: "SRE" },
    state: "applied",
    doneSlot: null,
  } as unknown as EmployerDecision & { kind: "advance" };
  const readyFit = {
    kind: "ready" as const,
    fit: {
      reading: "even" as const,
      supports: 1,
      unknown: 1,
      briefVersion: 3,
      profileVersion: null,
      generatedAt: "2026-07-28T06:00:00.000Z",
      judgments: [
        {
          id: "meet-1",
          kind: "meet" as const,
          text: "Can explain design decisions",
          verdict: "supports" as const,
          evidence: "Profile cites infrastructure design leadership.",
        },
        {
          id: "decline-1",
          kind: "decline" as const,
          text: "Seeking management only",
          verdict: "unknown" as const,
          evidence: null,
        },
      ],
    },
  };

  it("shows both banners and the fit table in the inspection area when ready", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict: {
        assessment: {
          occupation: "match",
          location: "inside",
          salary: "inside",
          workstyle: "inside",
          employment: "match",
        },
        reading: "positive",
        fit: readyFit,
        profile: { label: null, work: [], skills: [] },
      },
      fit: readyFit,
    });
    expect(markup).toContain('data-testid="decision-fit-inspection"');
    expect(markup).toContain('data-testid="match-band-fit"');
    expect(markup).toContain('data-testid="criteria-list"');
    expect(markup).toContain("Can explain design decisions");
    const basisAt = markup.indexOf('data-testid="criteria-basis"');
    expect(markup.slice(basisAt, markup.indexOf("</p>", basisAt))).toContain("ブリーフv3");
    expect(markup).toContain('data-testid="match-band-conditions"');
    // R10: the two card lines render too.
    expect(markup).toContain('data-testid="decision-fit-line"');
    expect(markup).toContain('data-testid="decision-advance-verdict-line"');
  });

  it("links no_brief to the brief using decision.jobId", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict: null,
      fit: { kind: "no_brief" as const },
    });
    expect(markup).toContain('data-testid="criteria-no-brief"');
    expect(markup).toContain('data-testid="criteria-brief-door"');
  });
});

describe("registered condition rows", () => {
  const advanceWithPerson = {
    kind: "advance",
    ref: uuid(12),
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    jobId: uuid(101),
    addressees: [{ personId: uuid(1), name: "Interviewer" }],
    subject: { candidateName: "Taro Candidate", personId: uuid(21), jobTitle: "SRE" },
    state: "applied",
    doneSlot: null,
  } as unknown as EmployerDecision & { kind: "advance" };
  const verdict: AdvanceVerdict = {
    assessment: {
      occupation: "match",
      location: "inside",
      salary: "inside",
      workstyle: "inside",
      employment: "match",
    },
    reading: "positive",
    fit: { kind: "pending" },
    profile: { label: null, work: [], skills: [] },
  };
  const conditions = [
    { id: "c1", text: "Can work in Hokkaido", state: "does_not_apply" as const },
    {
      id: "c2",
      text: "At least three years of professional Go experience",
      state: "not_automated" as const,
    },
  ];
  const inspectionOf = (markup: string) => {
    const at = markup.indexOf('data-testid="decision-fit-inspection"');
    return at === -1 ? null : markup.slice(at, markup.indexOf("</div></div>", at));
  };

  it("displays original conditions and labels after banner B", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict,
      fit: null,
      conditions,
    });
    const listAt = markup.indexOf('data-testid="decision-condition-list"');
    expect(listAt).toBeGreaterThan(markup.indexOf('data-testid="match-band-conditions"'));
    expect(markup).toContain("登録した条件");
    expect(markup).toContain("Can work in Hokkaido");
    expect(markup).toContain('data-testid="match-verdict-condition-c1"');
    expect(markup).toContain("該当せず");
    expect(markup).toContain("自動処理の対象外");
  });

  it("keeps fit inspection markup unchanged without conditions", () => {
    const base = {
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict,
      fit: null,
    };
    const absent = renderDetail(base);
    const nulled = renderDetail({ ...base, conditions: null });
    const empty = renderDetail({ ...base, conditions: [] });
    expect(inspectionOf(absent)).not.toBeNull();
    expect(inspectionOf(nulled)).toBe(inspectionOf(absent));
    expect(inspectionOf(empty)).toBe(inspectionOf(absent));
    expect(absent).not.toContain('data-testid="decision-condition-list"');
  });

  it("renders inspection for conditions alone without verdict or fit", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: advanceWithPerson,
      docAspects: [],
      transitions: [],
      verdict: null,
      fit: null,
      conditions,
    });
    expect(markup).toContain('data-testid="decision-fit-inspection"');
    expect(markup).toContain('data-testid="decision-condition-list"');
  });

  it("resolves decisionConditionSeat only for non-absent verdicts with a pair", () => {
    const pair = { personId: uuid(21), jobId: uuid(101) };
    expect(decisionConditionSeat(advanceWithPerson, null)).toBeNull();
    expect(decisionConditionSeat(advanceWithPerson, { absent: "intent_undisclosed" })).toBeNull();
    expect(decisionConditionSeat(advanceWithPerson, { absent: "job_gone" })).toBeNull();
    expect(decisionConditionSeat(advanceWithPerson, verdict)).toEqual(pair);
    expect(
      decisionConditionSeat(
        { ...advanceWithPerson, subject: { ...advanceWithPerson.subject, personId: null } },
        verdict,
      ),
    ).toBeNull();
    expect(decisionConditionSeat(scheduleDecision, verdict)).toBeNull();
  });

  it("resolves decisionConditionSeat before the loader fetches conditions", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "decision-detail.tsx"),
      "utf-8",
    );
    const staffBody = source.slice(
      source.indexOf("async function staffDetailLoader("),
      source.indexOf("export async function loader("),
    );
    expect(staffBody).toContain("decisionConditionSeat(detail, verdict)");
  });
});

describe("completed decision summary (R4)", () => {
  const foldView = (overrides: Record<string, unknown> = {}) => ({
    kind: "fold",
    fold: {
      kind: "fold",
      decisionKind: "advance",
      title: "Rikka Candidate",
      subtitle: "Backend Engineer",
      state: {
        family: "candidacy",
        state: "offered",
        lastTransition: {
          toState: "offered",
          occurredAt: "2026-07-30T00:00:00.000Z",
          actorName: "Hajime Hoshino",
        },
      },
      room: { href: `/jobs/${uuid(101)}/pipeline/${uuid(1)}`, door: "candidacy" },
      ...overrides,
    },
  });

  it("renders the outcome, current StateChip, last transition actor and two links", () => {
    const markup = renderDetail(foldView());
    expect(markup).toContain('data-testid="decision-fold"');
    expect(markup).toContain(t("decisions:fold.done") as string);
    expect(markup).toContain('data-testid="fold-state-chip"');
    expect(markup).toContain(t("pipeline:candidacyState.offered") as string);
    const transitionAt = markup.indexOf('data-testid="fold-last-transition"');
    expect(transitionAt).toBeGreaterThan(-1);
    expect(markup.slice(transitionAt)).toContain("Hajime Hoshino");
    expect(markup).toContain('data-testid="fold-room-door"');
    expect(markup).toContain('data-testid="fold-log-door"');
    // The whole attribute: `/org/decisions?tab=log` CONTAINS the old spelling, so a bare substring pin passes either way.
    expect(/<a[^>]*data-testid="fold-log-door"[^>]*>/.exec(markup)?.[0]).toContain(
      'href="/org/decisions?tab=log"',
    );
    // The same part on the staff side: the door wears the coarse box itself (D-277).
    expect(classesByTestId(markup, "fold-log-door")).toContain("coarse-hit-target");
  });

  it("omits every decision action and form from main", () => {
    const markup = renderDetail(foldView());
    expect(markup).not.toContain('data-testid="decision-zone"');
    // The shell chrome may carry its own forms; the fold's main region carries none.
    const main = markup.slice(markup.indexOf("<main"), markup.indexOf("</main>"));
    expect(main).toContain("max-w-shell space-y-5");
    expect(main).not.toContain("max-w-decision");
    expect(main).not.toContain("<form");
    expect(main).not.toContain('data-testid="decision-advance-reject"');
    const amber = main.match(new RegExp(AMBER_BUTTON_CLASSES[0], "g")) ?? [];
    expect(amber).toHaveLength(0);
  });

  it("shows thread work state for replies", () => {
    const markup = renderDetail({
      kind: "fold",
      fold: {
        kind: "fold",
        decisionKind: "reply",
        title: "Taro Candidate",
        subtitle: "SRE",
        state: { family: "thread", status: "closed" },
        room: { href: `/messages/${uuid(2)}`, door: "thread" },
      },
    });
    expect(markup).toContain('data-testid="fold-state-line"');
    expect(markup).toContain(t("messages:workStatus.closed") as string);
    expect(markup).toContain(`/messages/${uuid(2)}`);
  });

  it("shows request outcomes for evaluations", () => {
    const markup = renderDetail({
      kind: "fold",
      fold: {
        kind: "fold",
        decisionKind: "evaluate",
        title: null,
        subtitle: null,
        state: { family: "evaluation", status: "completed", itemCount: 3, evaluatedCount: 3 },
        room: { href: `/evaluation-requests/${uuid(3)}`, door: "evaluation" },
      },
    });
    expect(markup).toContain('data-testid="fold-state-line"');
    expect(markup).toContain(`/evaluation-requests/${uuid(3)}`);
  });

  it("links evaluators only to the resolved evaluation request without history", () => {
    const fold = {
      kind: "fold",
      fold: {
        kind: "fold",
        decisionKind: "evaluate",
        title: null,
        subtitle: null,
        state: { family: "evaluation", status: "completed", itemCount: 3, evaluatedCount: 3 },
        room: { href: `/evaluation-requests/${uuid(3)}`, door: "evaluation" },
      },
    };
    const evaluator = renderDetail(fold, { isEvaluator: true });
    expect(evaluator).toContain('data-testid="fold-room-door"');
    expect(evaluator).toContain(`/evaluation-requests/${uuid(3)}`);
    expect(evaluator).not.toContain('data-testid="fold-log-door"');
    expect(evaluator).not.toContain("/org/decisions?tab=log");
    // Nor under another name. Goes in the pull request that supersedes D-191.
    const page = elements(parseFragment(evaluator)).find(({ tagName }) => tagName === "main");
    expect(
      elements(page)
        .filter(({ tagName }) => tagName === "a")
        .map((door) => texts(door).join("")),
      "an evaluator's way to the decision history is retired (D-191)",
    ).toEqual(["決めること", "評価依頼を開く"]);
    // The member's door stays where it was.
    const member = renderDetail(fold);
    expect(/<a[^>]*data-testid="fold-log-door"[^>]*>/.exec(member)?.[0]).toContain(
      'href="/org/decisions?tab=log"',
    );
  });
});

describe("decision card layout", () => {
  const appliedDecision = {
    kind: "advance",
    ref: uuid(4),
    waitingSince: new Date("2026-07-04T00:00:00Z"),
    jobId: uuid(104),
    addressees: [addressee],
    subject: { candidateName: "Jiro 1", personId: uuid(501), jobTitle: "Backend Engineer" },
    state: "applied",
    doneSlot: null,
  } as unknown as EmployerDecision;
  const docAspects = [
    {
      type: "choice",
      label: "Screening impression",
      required: true,
      options: ["Want to meet", "Decline"],
    },
    { type: "text", label: "Screening feedback", required: false },
  ];

  it("uses the evaluation grid with decision first and evidence in the 360px right column for applications", () => {
    const markup = renderDetail({
      kind: "advance",
      decision: appliedDecision,
      docAspects,
      transitions: [],
      verdict: null,
    });
    expect(markup).toContain('data-testid="doc-decision-frame"');
    expect(markup).toContain("--decision-doc-cols:minmax(0,1fr) 360px");
    expect(markup).toContain("min-[981px]:grid-cols-(--decision-doc-cols)");
    // The decision card has criteria, two memo fields and two actions without a DecisionFrame rail.
    expect(markup).not.toContain('data-testid="decision-zone"');
    const cardAt = markup.indexOf('data-testid="doc-judgment-card"');
    const evidenceAt = markup.indexOf('data-testid="doc-decision-evidence"');
    expect(cardAt).toBeGreaterThan(-1);
    expect(evidenceAt).toBeGreaterThan(cardAt);
    expect(markup).toContain('data-testid="doc-judgment-aspects"');
    expect(markup).toContain(t("staffDecisions:detail.docAspectsKicker") as string);
    expect(markup).toContain('data-testid="evaluation-aspect-0-opt-0-doc-decide"');
    expect(markup).toContain('data-testid="doc-judgment-deciding-note"');
    expect(markup).toContain('data-testid="doc-judgment-handoff-note"');
    expect(markup).toContain(t("staffDecisions:detail.recordPrivacyNote") as string);
    expect(markup).toContain('data-testid="decision-advance-pass"');
    expect(markup).toContain('data-testid="decision-advance-decline"');
    expect(markup).toContain('data-testid="advance-consequence-note"');
    // The evidence column still uses AdvanceContext.
    expect(markup).toContain('data-testid="advance-room-door"');
  });

  it("keeps two note fields without criteria and falls back to DecisionFrame for legacy interview data", () => {
    const bare = renderDetail({
      kind: "advance",
      decision: appliedDecision,
      docAspects: [],
      transitions: [],
      verdict: null,
    });
    expect(bare).not.toContain('data-testid="doc-judgment-aspects"');
    expect(bare).toContain('data-testid="doc-judgment-deciding-note"');
    const interviewing = renderDetail({
      kind: "advance",
      decision: {
        ...(appliedDecision as unknown as Record<string, unknown>),
        state: "interviewing",
        doneSlot: {
          slotId: uuid(401),
          candidateVerdict: null,
          candidateVerdictAt: null,
        },
      } as unknown as EmployerDecision,
      docAspects: [],
      transitions: [],
      verdict: null,
    });
    // Older payloads without interview data fall back safely to the generic frame.
    expect(interviewing).toContain('data-testid="decision-zone"');
    expect(interviewing).not.toContain('data-testid="doc-judgment-card"');
    expect(interviewing).not.toContain('data-testid="interview-judgment-card"');
  });

  it("disables decision controls for nonrecipients", () => {
    const markup = renderDetail(
      { kind: "advance", decision: appliedDecision, docAspects, transitions: [], verdict: null },
      { isAddressee: false },
    );
    const at = markup.indexOf('data-testid="decision-advance-pass"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(markup.lastIndexOf("<button", at), at)).toContain("disabled");
  });

  it("shows a plain table and note for recorded decisions and omits the table without records", () => {
    const fold = {
      kind: "fold",
      record: {
        aspectAnswers: [
          { aspect: "Screening impression", type: "choice", answer: "Want to meet" },
          {
            aspect: "Questions for the interview",
            type: "multi",
            answer: ["Design depth", "Conditions"],
          },
        ],
        decidingNote: "Implementation and communication",
        handoffNote: null,
        decidedAt: "2026-08-20T09:00:00.000Z",
      },
      fold: {
        kind: "fold",
        decisionKind: "advance",
        title: "Rikka Candidate",
        subtitle: "Backend Engineer",
        state: { family: "candidacy", state: "screening_passed", lastTransition: null },
        room: { href: `/jobs/${uuid(101)}/pipeline/${uuid(1)}`, door: "candidacy" },
      },
    };
    const markup = renderDetail(fold);
    expect(markup).toContain('data-testid="doc-decision-record"');
    expect(markup).toContain(t("staffDecisions:detail.docRecordKicker") as string);
    expect(markup).toContain("Screening impression");
    expect(markup).toContain("Want to meet");
    expect(markup).toContain("Design depth・Conditions");
    expect(markup).toContain(t("staffDecisions:detail.decidingNoteLabel") as string);
    expect(markup).toContain("Implementation and communication");
    // Omit the row when handoffNote is null.
    expect(markup).not.toContain(t("staffDecisions:detail.handoffNoteLabel") as string);
    expect(markup).toContain(t("staffDecisions:detail.recordPrivacyNote") as string);

    const without = renderDetail({ ...fold, record: null });
    expect(without).not.toContain('data-testid="doc-decision-record"');
  });
});

describe("missing staff decision", () => {
  it("shows a single unbranded error heading and links back to staff decisions", () => {
    const markup = renderDetail(null as unknown as Record<string, unknown>);
    expect(markup).toContain('data-testid="decision-not-found"');
    expect(markup).toMatch(/<h1[^>]*>判断が見つかりません<\/h1>/);
    expect(markup).not.toContain("— matchwire");
    const back = /<a [^>]*data-testid="back-to-decisions"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(back).toContain('href="/org/decisions"');
    expect(markup).toContain("決めることへ戻る");
  });
});

describe("uses consistent list and detail terminology", () => {
  it("matches both realm detail titles without the obsolete decision wording", () => {
    expect(jaStaffDecisions.detail.metaTitle).toBe("決めることの詳細 — matchwire");
    expect(jaDecisions.detail.metaTitle).toBe("決めることの詳細 — matchwire");
  });
});
