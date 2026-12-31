import type {
  EmployerDecision,
  EmployerMatchedDecision,
  EmployerScheduleDecision,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { AdvanceVerdict, AdvanceVerdictProfile } from "../employer-decisions.server";
import { jaTestInstance } from "../i18n/test-instance";
import type { JobFitViewState } from "../lib/job-fit-view";
import { EmployerDecisionCard } from "./employer-decision-card";
import { employerDecideRefusalText } from "./decision-refusal-text";
import { DecisionCalendarHost } from "./decision-calendar-panel";
import { DecisionChatHost } from "./decision-chat-panel";
import { JobReferenceOpenerProvider } from "./job-reference-env";
import { AMBER_BUTTON_CLASSES } from "./ui/button";

/**
 * Schedule confirmation uses the device zone with an SSR fallback to UTC.
 * The wait line says today / since yesterday / n days, and advance cards
 * show the source-to-destination decision.
 */

/** The R2 projection with nothing to show — headline-less, empty sections. */
const EMPTY_PROFILE: AdvanceVerdictProfile = { label: null, work: [], skills: [] };

/** A ready criteria view whose fold matches the given three display values. */
function readyFit(input: {
  reading: "weak" | "even" | "positive";
  supports: number;
  unknown: number;
}): JobFitViewState {
  const judgments = [
    ...Array.from({ length: input.supports }, (_, index) => ({
      id: `s${index}`,
      kind: "meet" as const,
      text: `Matching criterion ${index}`,
      verdict: "supports" as const,
      evidence: `Evidence from experience ${index}`,
    })),
    ...Array.from({ length: input.unknown }, (_, index) => ({
      id: `u${index}`,
      kind: "meet" as const,
      text: `Criterion to check ${index}`,
      verdict: "unknown" as const,
      evidence: null,
    })),
  ];
  return {
    kind: "ready",
    fit: {
      reading: input.reading,
      supports: input.supports,
      unknown: input.unknown,
      briefVersion: 1,
      profileVersion: 2,
      generatedAt: "2026-07-20T00:00:00.000Z",
      judgments,
    },
  };
}

// Fixed Saturday instant at 10:00 UTC.
const INSTANT = new Date("2026-08-01T10:00:00.000Z");

const scheduleDecision = (waitingSince: Date): EmployerScheduleDecision => ({
  kind: "schedule",
  ref: "11111111-1111-4111-8111-111111111111",
  waitingSince,
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
  slots: [
    {
      slotId: "44444444-4444-4444-8444-444444444444",
      startsAt: INSTANT,
      endsAt: null,
    },
  ],
  cancelled: null,
});

const advanceDecision = (state: "applied" | "interviewing"): EmployerDecision =>
  ({
    kind: "advance",
    ref: "55555555-5555-4555-8555-555555555555",
    waitingSince: new Date(Date.now() - 3 * 86_400_000 - 3_600_000),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
    state,
    // The interviewer needs a completed slot before entering a result.
    doneSlot:
      state === "interviewing"
        ? {
            slotId: "66666666-6666-4666-8666-666666666666",
            startsAt: new Date(Date.now() - 86_400_000),
            candidateVerdict: null,
            candidateVerdictAt: null,
          }
        : null,
    evaluationProgress: state === "interviewing" ? { evaluated: 1, total: 3 } : null,
  }) as unknown as EmployerDecision;

function renderCard(
  decision: EmployerDecision,
  advanceVerdict?: AdvanceVerdict,
  jobReferenceHosted = false,
  personPanelHref?: string,
  disabled = false,
  calendarHosted = false,
  chatHosted = false,
): string {
  const card = (
    <EmployerDecisionCard
      decision={decision}
      advanceVerdict={advanceVerdict}
      disabled={disabled}
      {...(personPanelHref !== undefined && { personPanelHref })}
    />
  );
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => {
        const inner = jobReferenceHosted ? (
          <JobReferenceOpenerProvider value={() => undefined}>{card}</JobReferenceOpenerProvider>
        ) : (
          card
        );
        const withCalendar = calendarHosted ? (
          <DecisionCalendarHost>{inner}</DecisionCalendarHost>
        ) : (
          inner
        );
        return chatHosted ? <DecisionChatHost>{withCalendar}</DecisionChatHost> : withCalendar;
      },
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("heading conventions and wait messages", () => {
  it("shows a three-day wait as a sentence without a chip or absolute time", () => {
    // Add one hour beyond three days so floor-based day calculation is stable.
    const waitingSinceMs = Date.now() - 3 * 86_400_000 - 3_600_000;
    const markup = renderCard(scheduleDecision(new Date(waitingSinceMs)));
    const at = markup.indexOf('data-testid="decision-waiting-line"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(at, markup.indexOf("</p>", at))).toContain("3日待っています");
    expect(markup).not.toContain('data-testid="decision-waiting-chip"');
    expect(markup).not.toContain("に届きました");
  });

  it("reports arrival today for same-day decisions", () => {
    const markup = renderCard(scheduleDecision(new Date(Date.now() - 3_600_000)));
    const at = markup.indexOf('data-testid="decision-waiting-line"');
    expect(markup.slice(at, markup.indexOf("</p>", at))).toContain("今日届きました");
  });

  it("shows UTC fallback times on slot confirmation buttons during SSR", () => {
    const markup = renderCard(scheduleDecision(INSTANT));
    expect(markup).toContain("8/1(土)10:00");
  });

  const PERSON = "77777777-7777-4777-8777-777777777777";
  const withPerson = (decision: EmployerDecision): EmployerDecision =>
    ({ ...decision, subject: { ...decision.subject, personId: PERSON } }) as EmployerDecision;
  const replyDecision = (jobId: string | null): EmployerDecision =>
    ({
      kind: "reply",
      ref: "88888888-8888-4888-8888-888888888888",
      waitingSince: INSTANT,
      jobId,
      addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
      subject: {
        candidateName: "Taro Candidate",
        personId: PERSON,
        jobTitle: jobId === null ? null : "QA",
      },
      latestMessageAt: INSTANT,
      preview: "I have one question.",
    }) as unknown as EmployerDecision;
  const evaluateDecision: EmployerDecision = {
    kind: "evaluate",
    ref: "99999999-9999-4999-8999-999999999999",
    waitingSince: INSTANT,
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: { candidateName: null, personId: null, jobTitle: "Backend Engineer" },
    itemCount: 3,
    evaluatedCount: 1,
  } as unknown as EmployerDecision;
  const openTag = (markup: string) =>
    /<a[^>]*data-testid="decision-open"[^>]*>[^<]*<\/a>/.exec(markup)?.[0] ?? null;

  it("AC5: uses person chips only for non-null IDs and kind-specific links excluding evaluate across four headings", () => {
    const cases: Array<[EmployerDecision, string | null]> = [
      [withPerson(scheduleDecision(INSTANT)), "カレンダーを開く"],
      [replyDecision("22222222-2222-4222-8222-222222222222"), "チャットを開く"],
      [withPerson(advanceDecision("applied")), "候補者の情報を開く"],
      [evaluateDecision, null],
    ];
    for (const [decision, label] of cases) {
      const markup = renderCard(decision);
      const open = openTag(markup);
      if (label === null) {
        expect(open, decision.kind).toBeNull();
        expect(markup).not.toContain('data-testid="person-ref-chip"');
      } else {
        expect(open, decision.kind).toContain(label);
        expect(markup).toContain('data-testid="person-ref-chip"');
        expect(markup).toContain('aria-label="Taro Candidateさんのくわしい情報を開く"');
      }
      expect(markup).not.toContain('data-testid="decision-waiting-chip"');
      expect(markup).not.toContain('data-testid="decision-detail-link"');
    }
  });

  it("links a single evaluation to details via ?open= without PersonRefChip and omits the link for multiple evaluations", () => {
    const single = {
      ...evaluateDecision,
      subject: {
        candidateName: "Taro Candidate",
        personId: "44444444-4444-4444-8444-444444444444",
        jobTitle: "Backend Engineer",
      },
      itemCount: 1,
      evaluatedCount: 0,
    } as unknown as EmployerDecision;
    const markup = renderCard(single);
    const open = openTag(markup);
    expect(open).toContain("くわしい情報を開く");
    expect(open).toContain(
      'href="/evaluation-requests/99999999-9999-4999-8999-999999999999?open=44444444-4444-4444-8444-444444444444"',
    );
    expect(markup).not.toContain('data-testid="person-ref-chip"');
    expect(markup).toContain("Taro Candidate");
    // The operation row keeps Write an evaluation.
    expect(markup).toContain('data-testid="decision-evaluate-open"');
    expect(openTag(renderCard(evaluateDecision))).toBeNull();
  });

  it("disables evaluation writing outside the user's turn and omits both request and detail links", () => {
    const single = {
      ...evaluateDecision,
      subject: {
        candidateName: "Taro Candidate",
        personId: "44444444-4444-4444-8444-444444444444",
        jobTitle: "Backend Engineer",
      },
      itemCount: 1,
      evaluatedCount: 0,
    } as unknown as EmployerDecision;
    for (const decision of [single, evaluateDecision]) {
      const markup = renderCard(decision, undefined, false, undefined, true);
      const verb = /<button[^>]*data-testid="decision-evaluate-open"[^>]*>[^<]*<\/button>/.exec(
        markup,
      )?.[0];
      expect(verb).toContain('disabled=""');
      expect(verb).toContain("評価を書く");
      expect(markup).not.toContain('data-testid="decision-open"');
      expect(markup).not.toContain("/evaluation-requests/");
    }
  });

  it("R5: uses a calendar button with DecisionCalendarHost and an /org/calendar link otherwise", () => {
    const plain = renderCard(withPerson(scheduleDecision(INSTANT)));
    expect(openTag(plain)).toContain('href="/org/calendar"');
    const hosted = renderCard(
      withPerson(scheduleDecision(INSTANT)),
      undefined,
      false,
      undefined,
      false,
      true,
    );
    expect(openTag(hosted)).toBeNull();
    const button = /<button[^>]*data-testid="decision-open"[^>]*>[^<]*<\/button>/.exec(hosted)?.[0];
    expect(button).toContain("カレンダーを開く");
    expect(button).toContain("border-border bg-surface");
  });

  it("AC2: allows calendar viewing on disabled hosted cards while reserving decisions for recipients", () => {
    const theirs = renderCard(
      withPerson(scheduleDecision(INSTANT)),
      undefined,
      false,
      undefined,
      true,
      true,
    );
    expect(openTag(theirs)).toBeNull();
    const button = /<button[^>]*data-testid="decision-open"[^>]*>[^<]*<\/button>/.exec(theirs)?.[0];
    expect(button).toContain("カレンダーを開く");
    expect(button).not.toContain('disabled=""');
    // The card's own deciding verbs ARE disabled on the same render — the
    // attribute spelling this assertion relies on is real.
    expect(theirs).toMatch(
      /data-testid="decision-schedule-repropose"[^>]*disabled=""|disabled=""[^>]*data-testid="decision-schedule-repropose"/,
    );
  });

  it("AC3: keeps the hosted chat button active even on disabled cards and links to /messages/:ref without DecisionChatHost", () => {
    const plain = renderCard(replyDecision("22222222-2222-4222-8222-222222222222"));
    expect(openTag(plain)).toContain('href="/messages/88888888-8888-4888-8888-888888888888"');
    for (const disabled of [false, true]) {
      const hosted = renderCard(
        replyDecision("22222222-2222-4222-8222-222222222222"),
        undefined,
        false,
        undefined,
        disabled,
        false,
        true,
      );
      expect(openTag(hosted)).toBeNull();
      const button = /<button[^>]*data-testid="decision-open"[^>]*>[^<]*<\/button>/.exec(
        hosted,
      )?.[0];
      expect(button).toContain("チャットを開く");
      expect(button).not.toContain('disabled=""');
      expect(button).toContain("border-border bg-surface");
    }
  });

  it("AC5: renders plain names without an advance link for null personId", () => {
    const markup = renderCard(advanceDecision("applied"));
    expect(markup).not.toContain('data-testid="person-ref-chip"');
    expect(markup).toContain("Taro Candidate");
    expect(openTag(markup)).toBeNull();
  });

  it("AC5: renders a job chip only with an opener and a non-null jobId", () => {
    // No job-reference opener around the card: the title is inert text.
    const plain = renderCard(withPerson(advanceDecision("applied")));
    expect(plain).not.toContain('data-testid="job-ref-chip"');
    expect(plain).toContain("Founding Engineer");
    const hosted = renderCard(withPerson(advanceDecision("applied")), undefined, true);
    expect(hosted).toContain('data-testid="job-ref-chip"');
    expect(hosted).toContain('aria-label="Founding Engineerのくわしい情報を開く"');
    const jobless = renderCard(replyDecision(null), undefined, true);
    expect(jobless).not.toContain('data-testid="job-ref-chip"');
  });

  it("opens advance in the supplied candidate panel or room and reply on the thread page", () => {
    const advance = withPerson(advanceDecision("applied"));
    expect(openTag(renderCard(advance))).toContain(
      `href="/candidates/${PERSON}?job=22222222-2222-4222-8222-222222222222"`,
    );
    expect(openTag(renderCard(advance, undefined, false, "/org/decisions?panel=abc"))).toContain(
      'href="/org/decisions?panel=abc"',
    );
    expect(openTag(renderCard(replyDecision(null)))).toContain(
      'href="/messages/88888888-8888-4888-8888-888888888888"',
    );
  });

  it("AC13: shows a reply body, editing tool and send action only on the user's turn and otherwise just a preview and explanation", () => {
    const mine = renderCard(replyDecision("22222222-2222-4222-8222-222222222222"));
    expect(mine).toContain('data-testid="decision-preview"');
    expect(mine).toMatch(/<textarea[^>]*name="body"[^>]*rows="3"/);
    expect(mine).toContain('data-testid="rewrite-button"');
    expect(mine).toContain('data-rewrite-field="message.reply"');
    expect(mine).toContain("返信");
    const send = /<button[^>]*data-testid="decision-reply-send"[^>]*>/.exec(mine)?.[0] ?? "";
    expect(send).toContain(AMBER_BUTTON_CLASSES[0]);
    // Empty textarea = nothing to send yet.
    expect(send).toContain("disabled");
    expect(mine).not.toContain('data-testid="decision-reply-not-mine"');
    expect(mine).not.toContain('data-testid="decision-reply-open"');

    const theirs = renderCard(
      replyDecision("22222222-2222-4222-8222-222222222222"),
      undefined,
      false,
      undefined,
      true,
    );
    expect(theirs).toContain('data-testid="decision-preview"');
    expect(theirs).toContain("I have one question.");
    expect(theirs).toContain('data-testid="decision-reply-not-mine"');
    expect(theirs).toContain("この判断に回答できるのは、依頼を受けた人だけです。");
    expect(theirs).not.toContain("<textarea");
    expect(theirs).not.toContain('data-testid="rewrite-button"');
    expect(theirs).not.toContain('data-testid="decision-reply-send"');
  });

  it("AC7: uses solid or outline actions without ghost styling and reserves amber for primary decisions", () => {
    const solid = "border-wire-solid bg-wire-solid";
    const outline = "border-border bg-surface";
    const ghost = "border-transparent bg-transparent";
    for (const decision of [
      withPerson(scheduleDecision(INSTANT)),
      withPerson(advanceDecision("applied")),
      withPerson(advanceDecision("interviewing")),
      replyDecision("22222222-2222-4222-8222-222222222222"),
      evaluateDecision,
    ]) {
      const markup = renderCard(decision, undefined, true);
      const tags = markup.match(/<(?:button|a)\b[^>]*>/g) ?? [];
      expect(tags.length, decision.kind).toBeGreaterThan(0);
      for (const tag of tags) {
        const classes = /class="([^"]*)"/.exec(tag)?.[1] ?? "";
        // Never a ghost: not the hands, not the reference chips.
        expect(classes.includes(ghost), tag).toBe(false);
        // The reference chips (D-207) are a transparent finger target around
        // a pill: the outline face is drawn by the span inside, read below.
        if (/data-testid="(?:person|job)-ref-chip"/.test(tag)) continue;
        const amber = classes.includes(AMBER_BUTTON_CLASSES[0]);
        expect(
          amber || classes.includes(solid) || classes.includes(outline),
          `${decision.kind}: ${tag}`,
        ).toBe(true);
      }
      const chips = markup.match(/<button[^>]*-ref-chip"[^>]*>\s*<span[^>]*>/g) ?? [];
      if (decision.kind === "schedule" || decision.kind === "advance") {
        expect(chips.length, decision.kind).toBeGreaterThan(0);
      }
      for (const chip of chips) {
        const face = /<span class="([^"]*)"/.exec(chip)?.[1] ?? "";
        expect(face.includes(outline), `${decision.kind}: ${chip}`).toBe(true);
      }
    }
    const tagOf = (markup: string, testId: string) =>
      new RegExp(`<(?:button|a)[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0] ?? "";
    const applied = renderCard(withPerson(advanceDecision("applied")));
    expect(tagOf(applied, "decision-advance-pass")).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf(applied, "decision-advance-decline")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf(applied, "decision-open")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    const schedule = renderCard(scheduleDecision(INSTANT));
    expect(
      tagOf(schedule, "decision-schedule-confirm-44444444-4444-4444-8444-444444444444"),
    ).toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf(schedule, "decision-schedule-repropose")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    const evaluate = renderCard(evaluateDecision);
    expect(tagOf(evaluate, "decision-evaluate-open")).toContain(solid);
    expect(tagOf(evaluate, "decision-evaluate-open")).not.toContain(AMBER_BUTTON_CLASSES[0]);
  });
});

describe("matched candidate card content and actions", () => {
  const matchedDecision = (overrides: Partial<EmployerMatchedDecision> = {}): EmployerDecision =>
    ({
      kind: "matched",
      ref: "77777777-7777-4777-8777-777777777777",
      waitingSince: INSTANT,
      jobId: "88888888-8888-4888-8888-888888888888",
      addressees: [
        { personId: "11111111-1111-4111-8111-111111111111", name: "Hana Recruiter" },
        { personId: "12121212-1212-4121-8121-121212121212", name: "Hajime Hoshino" },
      ],
      subject: {
        candidateName: "Taro Candidate",
        personId: "99999999-9999-4999-8999-999999999999",
        jobTitle: "Founding Engineer",
      },
      identified: true,
      origin: { kind: "matched", at: INSTANT },
      interestArrivedAt: null,
      note: null,
      fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
      ...overrides,
    }) as unknown as EmployerDecision;
  const testId = "decision-card-matched-77777777-7777-4777-8777-777777777777";
  const openTag = (markup: string) =>
    /<a[^>]*data-testid="decision-open"[^>]*>[^<]*<\/a>/.exec(markup)?.[0] ?? null;

  it("shows reference and source chips, details, four match axes, proposal and decline without amber", () => {
    const markup = renderCard(matchedDecision(), undefined, true);
    expect(markup).toContain('data-testid="person-ref-chip"');
    expect(markup).toContain("Taro Candidate");
    expect(markup).toContain('data-testid="job-ref-chip"');
    expect(markup).toContain(`data-testid="${testId}-origin"`);
    expect(markup).toContain("マッチング・");
    expect(openTag(markup)).toContain("候補者の情報を開く");
    expect(markup).toContain('data-testid="decision-waiting-line"');
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
    // The fit chips: the same renderer as the candidate's card.
    expect(markup).toContain(`data-testid="${testId}-fit-salary"`);
    expect(markup).toMatch(new RegExp(`data-testid="${testId}-fit-salary"[^>]*data-fit="fit"`));
    expect(markup).toMatch(
      /bg-success-tint[^>]*data-testid="[^"]*-fit-salary"|data-testid="[^"]*-fit-salary"[^>]*bg-success-tint/,
    );
    expect(markup).toContain(`data-testid="${testId}-fit-workstyle"`);
    expect(markup).toContain(`data-testid="${testId}-fit-occupation"`);
    expect(markup).not.toContain(`data-testid="${testId}-fit-location"`);
    // The two hands, neither amber; the picker closed.
    const tagOf = (id: string) =>
      new RegExp(`<button[^>]*data-testid="${id}"[^>]*>[^<]*`).exec(markup)?.[0] ?? "";
    expect(tagOf("decision-matched-propose")).toContain("提案する");
    expect(tagOf("decision-matched-propose")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(tagOf("decision-matched-pass")).toContain("見送る");
    expect(tagOf("decision-matched-pass")).not.toContain(AMBER_BUTTON_CLASSES[0]);
    expect(markup).not.toContain('data-testid="decision-matched-picker"');
    expect(markup).not.toContain(`data-testid="${testId}-interest"`);
    expect(markup).not.toContain(`data-testid="${testId}-note"`);
  });

  it("shows an anonymous handle, search origin and incoming interest with a quote only when a note exists", () => {
    const anonymous = renderCard(
      matchedDecision({
        identified: false,
        subject: {
          candidateName: "Blue Bird 12",
          personId: "99999999-9999-4999-8999-999999999999",
          jobTitle: "Founding Engineer",
        },
        origin: { kind: "expressed_interest", at: INSTANT },
        interestArrivedAt: null,
        note: null,
      }),
    );
    expect(anonymous).toContain("匿名の候補者Blue Bird 12");
    expect(anonymous).toContain("検索から興味あり・");
    const arrived = renderCard(
      matchedDecision({
        interestArrivedAt: INSTANT,
        note: "I am interested in your infrastructure.",
      }),
    );
    expect(arrived).toContain(`data-testid="${testId}-interest"`);
    expect(arrived).toContain("興味ありが届きました・");
    expect(arrived).toContain(`data-testid="${testId}-note"`);
    expect(arrived).toContain("候補者から: I am interested in your infrastructure.");
    const silent = renderCard(matchedDecision({ interestArrivedAt: INSTANT, note: null }));
    expect(silent).toContain(`data-testid="${testId}-interest"`);
    expect(silent).not.toContain(`data-testid="${testId}-note"`);
  });

  it("disables both actions outside the recipient's turn but allows details", () => {
    const markup = renderCard(matchedDecision(), undefined, true, undefined, true);
    expect(markup).toMatch(
      /data-testid="decision-matched-propose"[^>]*disabled|disabled[^>]*data-testid="decision-matched-propose"/,
    );
    expect(markup).toMatch(
      /data-testid="decision-matched-pass"[^>]*disabled|disabled[^>]*data-testid="decision-matched-pass"/,
    );
    expect(openTag(markup)).not.toBeNull();
  });
});

describe("replacement slot decision button", () => {
  it("uses a button for proposing new slots without silently navigating to the pipeline", () => {
    const markup = renderCard(scheduleDecision(INSTANT));
    const at = markup.indexOf('data-testid="decision-schedule-repropose"');
    expect(at).toBeGreaterThan(-1);
    const tag = markup.slice(markup.lastIndexOf("<", at), at);
    expect(tag).toContain("<button");
    // This is an inline action, not a link to the pipeline.
    expect(markup).not.toContain(
      'href="/jobs/22222222-2222-4222-8222-222222222222/pipeline/11111111-1111-4111-8111-111111111111"',
    );
    // Rescheduling is neutral; amber is reserved for the primary approval action.
    expect(markup).toContain("枠を出し直す");
  });

  it("resolves no_proposed_slots to catalog copy", () => {
    const { t } = jaTestInstance();
    const label = employerDecideRefusalText(t, "no_proposed_slots");
    expect(label).toBe(t("pipeline:refusal.no_proposed_slots"));
    expect(label).not.toContain("no_proposed_slots");
  });
});

describe("advance card body", () => {
  it("shows the screening decision for applied candidates", () => {
    const markup = renderCard(advanceDecision("applied"));
    const at = markup.indexOf('data-testid="decision-advance-brief"');
    expect(at).toBeGreaterThan(-1);
    const body = markup.slice(at, markup.indexOf("</p>", at));
    expect(body).toContain("選考開始 → 書類通過の判断");
  });

  it("shows only a collection summary and evaluation link during interviews without inline actions, brief or intent chip", () => {
    const markup = renderCard(advanceDecision("interviewing"));
    // The ledger supplies the live response count (N/M).
    const at = markup.indexOf('data-testid="decision-evaluation-progress"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(at, markup.indexOf("</p>", at))).toContain("面談の評価: 1/3人から回収済み");
    // The primary link opens details, where readers compare evidence.
    expect(markup).toContain(
      'data-testid="decision-advance-see-evaluations" href="/org/decisions/advance/55555555-5555-4555-8555-555555555555"',
    );
    expect(markup).toContain("評価を見て決める");
    // The decision card now owns the three choices, interview brief and intent chip.
    expect(markup).not.toContain('data-testid="decision-advance-pass"');
    expect(markup).not.toContain('data-testid="decision-advance-offer"');
    expect(markup).not.toContain('data-testid="decision-advance-decline"');
    expect(markup).not.toContain('data-testid="candidate-intent-chip"');
    expect(markup).not.toContain('data-testid="decision-advance-brief"');
    expect(markup).not.toContain("通過（次へ）");
  });

  it("omits the 0/0 summary and keeps the evaluation link when no evaluations were assigned", () => {
    const markup = renderCard({
      ...(advanceDecision("interviewing") as unknown as Record<string, unknown>),
      evaluationProgress: null,
    } as unknown as EmployerDecision);
    expect(markup).not.toContain('data-testid="decision-evaluation-progress"');
    expect(markup).toContain('data-testid="decision-advance-see-evaluations"');
  });
});

function expectLineFollowsBrief(markup: string, at: number) {
  const brief = markup.indexOf('data-testid="decision-advance-brief"');
  expect(brief).toBeGreaterThan(-1);
  expect(brief).toBeLessThan(at);
}

describe("advance card verdict row", () => {
  const verdict: AdvanceVerdict = {
    assessment: {
      occupation: "match",
      location: "inside",
      salary: "outside",
      workstyle: "no_condition",
      employment: "match",
    },
    reading: "weak",
    fit: { kind: "pending" },
    profile: EMPTY_PROFILE,
  };

  it("renders five parts and a summary in one row with the same order and labels as the room", () => {
    const markup = renderCard(advanceDecision("applied"), verdict);
    const at = markup.indexOf('data-testid="decision-advance-verdict-line"');
    expect(at).toBeGreaterThan(-1);
    const line = markup.slice(at, markup.indexOf("</p>", at));
    // Axis order follows the room comparison (role, location, pay, office frequency, employment type),
    // the verdict words are the room's own catalog words.
    expect(line).toContain(
      "この人の希望と求人の条件を照合すると、職種は一致・勤務地は一致・年収は不一致・出社の頻度は条件なし・雇用形態は一致。見立ては弱め。",
    );
    // The line follows the existing brief — the brief stays untouched.
    expectLineFollowsBrief(markup, at);
  });

  it("leaves interview verdicts to AdvanceContext on the rail and shows only the summary and link", () => {
    const markup = renderCard(advanceDecision("interviewing"), {
      assessment: {
        occupation: "no_condition",
        location: "inside",
        salary: "inside",
        workstyle: "inside",
        employment: "match",
      },
      reading: "positive",
      fit: { kind: "pending" },
      profile: EMPTY_PROFILE,
    });
    expect(markup).not.toContain('data-testid="decision-advance-verdict-line"');
    expect(markup).toContain('data-testid="decision-evaluation-progress"');
  });

  it("omits the entire row for undefined data", () => {
    const markup = renderCard(advanceDecision("applied"));
    expect(markup).not.toContain('data-testid="decision-advance-verdict-line"');
  });
});

describe("second-row fit and reason", () => {
  const assessment = {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
    employment: "match",
  } as const;

  it("shows the band A fit alongside the verdict when provided", () => {
    const markup = renderCard(advanceDecision("applied"), {
      assessment,
      reading: "positive",
      fit: readyFit({ reading: "even", supports: 2, unknown: 1 }),
      profile: EMPTY_PROFILE,
    });
    const fitAt = markup.indexOf('data-testid="decision-fit-line"');
    expect(fitAt).toBeGreaterThan(-1);
    const fitLine = markup.slice(fitAt, markup.indexOf("</p>", fitAt));
    expect(fitLine).toContain("求人との適合");
    expect(fitLine).toContain("合う根拠2・確認1");
    expect(fitLine).toContain("見立ては五分");
    expect(markup).toContain('data-testid="decision-advance-verdict-line"');
  });

  it("omits only the fit row while fit is pending", () => {
    const markup = renderCard(advanceDecision("applied"), {
      assessment,
      reading: "positive",
      fit: { kind: "pending" },
      profile: EMPTY_PROFILE,
    });
    expect(markup).not.toContain('data-testid="decision-fit-line"');
    expect(markup).toContain('data-testid="decision-advance-verdict-line"');
  });

  it("distinguishes undisclosed intent using matchClosed from a missing job in decision-verdict-absent", () => {
    const closed = renderCard(advanceDecision("applied"), { absent: "intent_undisclosed" });
    expect(closed).toContain('data-testid="decision-verdict-absent"');
    expect(closed).toContain(
      "転職意欲を公開している候補者にだけ、意欲と働き方の条件が表示されます。",
    );
    expect(closed).not.toContain('data-testid="decision-advance-verdict-line"');

    const gone = renderCard(advanceDecision("applied"), { absent: "job_gone" });
    expect(gone).toContain('data-testid="decision-verdict-absent"');
    expect(gone).toContain("求人が公開されていないため、照合はありません。");
  });
});

describe("headline", () => {
  const verdictWithLabel: AdvanceVerdict = {
    assessment: {
      occupation: "match",
      location: "inside",
      salary: "inside",
      workstyle: "inside",
      employment: "match",
    },
    reading: "positive",
    fit: { kind: "pending" },
    profile: { label: "Payments platform backend engineer", work: [], skills: [] },
  };

  it("shows the headline after the name only when a label is provided", () => {
    const markup = renderCard(advanceDecision("applied"), verdictWithLabel);
    const at = markup.indexOf('data-testid="decision-headline"');
    expect(at).toBeGreaterThan(-1);
    expect(markup.slice(at, markup.indexOf("</span>", at))).toContain(
      "Payments platform backend engineer",
    );
    // Name → Headline → Job title in the header row.
    expect(markup.indexOf("Taro Candidate")).toBeLessThan(at);
    expect(at).toBeLessThan(markup.indexOf("Founding Engineer"));
  });

  it("omits the node for null labels, missing data and absent verdicts", () => {
    expect(
      renderCard(advanceDecision("applied"), { ...verdictWithLabel, profile: EMPTY_PROFILE }),
    ).not.toContain('data-testid="decision-headline"');
    expect(renderCard(advanceDecision("applied"))).not.toContain('data-testid="decision-headline"');
    expect(renderCard(advanceDecision("applied"), { absent: "intent_undisclosed" })).not.toContain(
      'data-testid="decision-headline"',
    );
  });
});

describe("progressive evidence disclosure", () => {
  const assessment = {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
    employment: "match",
  } as const;
  const presentVerdict = (fit: JobFitViewState): AdvanceVerdict => ({
    assessment,
    reading: "positive",
    fit,
    profile: EMPTY_PROFILE,
  });

  it("starts collapsed with content hidden in the DOM for a present verdict", () => {
    const markup = renderCard(
      advanceDecision("applied"),
      presentVerdict(readyFit({ reading: "even", supports: 2, unknown: 1 })),
    );
    const triggerAt = markup.indexOf('data-testid="decision-evidence-toggle"');
    expect(triggerAt).toBeGreaterThan(-1);
    const triggerTag = markup.slice(markup.lastIndexOf("<button", triggerAt), triggerAt);
    expect(triggerTag).toContain('aria-expanded="false"');
    expect(markup).toContain("根拠を見る");
    // R4: closed content stays in the (SSR) DOM, hidden by the state class.
    const bodyAt = markup.indexOf('data-testid="decision-evidence-body"');
    expect(bodyAt).toBeGreaterThan(-1);
    const bodyTag = markup.slice(markup.lastIndexOf("<div", bodyAt), markup.indexOf(">", bodyAt));
    expect(bodyTag).toContain('data-state="closed"');
    expect(bodyTag).toContain("data-[state=closed]:hidden");
  });

  it("omits trigger and content for absent verdicts and kinds without verdicts such as schedule and reply", () => {
    for (const markup of [
      renderCard(advanceDecision("applied"), { absent: "intent_undisclosed" }),
      renderCard(advanceDecision("applied"), { absent: "job_gone" }),
      renderCard(advanceDecision("applied")),
      renderCard(scheduleDecision(INSTANT)),
    ]) {
      expect(markup).not.toContain('data-testid="decision-evidence-toggle"');
      expect(markup).not.toContain('data-testid="decision-evidence-body"');
    }
  });

  it("R5: uses criteria-list with criterion, room verdict, evidence and basis", () => {
    const markup = renderCard(
      advanceDecision("applied"),
      presentVerdict(readyFit({ reading: "even", supports: 1, unknown: 1 })),
    );
    const bodyAt = markup.indexOf('data-testid="decision-evidence-body"');
    const body = markup.slice(bodyAt);
    expect(body).toContain('data-testid="criteria-list"');
    expect(body).toContain("Matching criterion 0");
    expect(body).toContain("Evidence from experience 0");
    // Verdict label = the room's criteriaVerdictLabels words (candidates catalog).
    const { t } = jaTestInstance();
    expect(body).toContain(t("candidates:criteria.verdict.supports") as string);
    expect(body).toContain(t("candidates:criteria.verdict.unknown") as string);
    // The base row pins the stored versions.
    expect(body).toContain('data-testid="criteria-basis"');
  });

  it("R5: shows only an explanation without a brief link for pending and no_brief", () => {
    const pending = renderCard(advanceDecision("applied"), presentVerdict({ kind: "pending" }));
    expect(pending).toContain('data-testid="decision-evidence-toggle"');
    expect(pending).toContain('data-testid="criteria-pending"');
    expect(pending).not.toContain('data-testid="criteria-brief-door"');
    const noBrief = renderCard(advanceDecision("applied"), presentVerdict({ kind: "no_brief" }));
    expect(noBrief).toContain('data-testid="criteria-no-brief"');
    expect(noBrief).not.toContain('data-testid="criteria-brief-door"');
  });

  it("R7: places decisions before the trigger and content and limits vertical scrolling without horizontal overflow wrappers", () => {
    const markup = renderCard(
      advanceDecision("applied"),
      presentVerdict(readyFit({ reading: "positive", supports: 2, unknown: 0 })),
    );
    const passAt = markup.indexOf('data-testid="decision-advance-pass"');
    const declineAt = markup.indexOf('data-testid="decision-advance-decline"');
    const triggerAt = markup.indexOf('data-testid="decision-evidence-toggle"');
    const bodyAt = markup.indexOf('data-testid="decision-evidence-body"');
    expect(passAt).toBeGreaterThan(-1);
    expect(passAt).toBeLessThan(triggerAt);
    expect(declineAt).toBeLessThan(triggerAt);
    expect(triggerAt).toBeLessThan(bodyAt);
    const bodyTag = markup.slice(markup.lastIndexOf("<div", bodyAt), markup.indexOf(">", bodyAt));
    expect(bodyTag).toContain("max-h-80");
    expect(bodyTag).toContain("overflow-y-auto");
    expect(markup.slice(bodyAt)).not.toContain("overflow-x");
  });
});

function expectNeutralCountStyle(section: string) {
  const countAt = section.indexOf("(+1)");
  const countTag = section.slice(section.lastIndexOf("<span", countAt), countAt);
  expect(countTag).toContain("text-fg-faint");
}

describe("two-step disclosure of work history and skills", () => {
  const assessment = {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
    employment: "match",
  } as const;
  const withProfile = (profile: AdvanceVerdictProfile): AdvanceVerdict => ({
    assessment,
    reading: "positive",
    fit: { kind: "pending" },
    profile,
  });
  const workRow = (n: number, current = false) => ({
    position: `Role ${n}`,
    organization: `Organization ${n}`,
    startDate: "2019-04",
    endDate: current ? null : "2023-03",
  });

  it("shows two jobs first and keeps the remainder in the DOM behind decision-work-more", () => {
    const markup = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [workRow(1), workRow(2), workRow(3, true)], skills: [] }),
    );
    const sectionAt = markup.indexOf('data-testid="decision-evidence-work"');
    expect(sectionAt).toBeGreaterThan(-1);
    const section = markup.slice(sectionAt);
    expect(section).toContain("経歴");
    expect(section).toContain("Role 1");
    expect(section).toContain("Organization 1");
    // Period = the profile period vocabulary (values only, existing keys).
    expect(section).toContain("2019年4月〜2023年3月");
    // The current entry (endDate null) wears Present.
    expect(section).toContain("2019年4月〜現在");
    const moreAt = section.indexOf('data-testid="decision-work-more"');
    expect(moreAt).toBeGreaterThan(-1);
    expect(section.slice(moreAt)).toContain("すべて表示");
    expect(section.slice(moreAt)).toContain("(+1)");
    // The hidden third row is IN the DOM (closed nested disclosure), and
    // it precedes the trigger so the list grows in place.
    expect(section.indexOf("Role 3")).toBeGreaterThan(-1);
    expect(section.indexOf("Role 3")).toBeLessThan(moreAt);
    // The (+n) count wears the §6 neutral count style.
    expectNeutralCountStyle(section);
  });

  it("omits the trigger when all jobs fit and omits empty sections", () => {
    const two = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [workRow(1), workRow(2)], skills: [] }),
    );
    expect(two).toContain('data-testid="decision-evidence-work"');
    expect(two).toContain("Role 2");
    expect(two).not.toContain('data-testid="decision-work-more"');
    expect(two).not.toContain('data-testid="decision-evidence-skills"');
    const empty = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [], skills: [] }),
    );
    expect(empty).toContain('data-testid="decision-evidence-toggle"');
    expect(empty).not.toContain('data-testid="decision-evidence-work"');
    expect(empty).not.toContain('data-testid="decision-evidence-skills"');
  });

  it("shows six skills first with decision-skills-more only when more remain", () => {
    const skills = [
      "TS",
      "SQL",
      "Design",
      "Operations",
      "Search",
      "Payments",
      "Monitoring",
      "Metrics",
    ];
    const markup = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [], skills }),
    );
    const sectionAt = markup.indexOf('data-testid="decision-evidence-skills"');
    expect(sectionAt).toBeGreaterThan(-1);
    const section = markup.slice(sectionAt);
    expect(section).toContain("スキル");
    for (const name of skills) expect(section).toContain(name);
    const moreAt = section.indexOf('data-testid="decision-skills-more"');
    expect(moreAt).toBeGreaterThan(-1);
    expect(section.slice(moreAt)).toContain("(+2)");
    // The seventh skill sits in the closed nested disclosure, before the trigger.
    expect(section.indexOf("Monitoring")).toBeLessThan(moreAt);

    const six = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [], skills: skills.slice(0, 6) }),
    );
    expect(six).toContain('data-testid="decision-evidence-skills"');
    expect(six).not.toContain('data-testid="decision-skills-more"');
  });

  it("orders collapsed verdict summary, experience and skills after the decision buttons", () => {
    const markup = renderCard(
      advanceDecision("applied"),
      withProfile({ label: null, work: [workRow(1)], skills: ["TS"] }),
    );
    const passAt = markup.indexOf('data-testid="decision-advance-pass"');
    const criteriaAt = markup.indexOf('data-testid="criteria-pending"');
    const workAt = markup.indexOf('data-testid="decision-evidence-work"');
    const skillsAt = markup.indexOf('data-testid="decision-evidence-skills"');
    expect(passAt).toBeGreaterThan(-1);
    expect(passAt).toBeLessThan(criteriaAt);
    expect(criteriaAt).toBeLessThan(workAt);
    expect(workAt).toBeLessThan(skillsAt);
  });
});

describe("directing jobs with criteria to details", () => {
  const withDocAspects = (count: number): EmployerDecision =>
    ({
      ...(advanceDecision("applied") as unknown as Record<string, unknown>),
      docAspectCount: count,
    }) as unknown as EmployerDecision;

  it("replaces inline applied actions with a note and criteria link when docAspectCount is positive", () => {
    const markup = renderCard(withDocAspects(3));
    expect(markup).not.toContain('data-testid="decision-advance-pass"');
    expect(markup).not.toContain('data-testid="decision-advance-decline"');
    const noteAt = markup.indexOf('data-testid="decision-advance-doc-note"');
    expect(noteAt).toBeGreaterThan(-1);
    expect(markup.slice(noteAt, markup.indexOf("</p>", noteAt))).toContain(
      "この求人の書類選考には、記録する観点が3件あります",
    );
    expect(markup).toContain(
      'data-testid="decision-advance-open-detail" href="/org/decisions/advance/55555555-5555-4555-8555-555555555555"',
    );
    expect(markup).toContain("観点に答えて決める");
  });

  it("keeps inline applied actions at zero criteria and always uses an interview link regardless of document criteria", () => {
    const zero = renderCard(withDocAspects(0));
    expect(zero).toContain('data-testid="decision-advance-pass"');
    expect(zero).toContain('data-testid="decision-advance-decline"');
    expect(zero).not.toContain('data-testid="decision-advance-doc-note"');
    const interviewing = renderCard({
      ...(advanceDecision("interviewing") as unknown as Record<string, unknown>),
      docAspectCount: 3,
    } as unknown as EmployerDecision);
    // Document review applies only before the interview stage.
    expect(interviewing).not.toContain('data-testid="decision-advance-doc-note"');
    expect(interviewing).toContain('data-testid="decision-advance-see-evaluations"');
    expect(interviewing).not.toContain('data-testid="decision-advance-pass"');
  });
});
