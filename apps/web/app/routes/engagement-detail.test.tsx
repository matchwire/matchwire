import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EngagementTimeline } from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { anchorHrefByTestId } from "../testing/anchor-href";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import { elements, parentOfTestId, texts } from "../testing/markup-tree";
import type { Route } from "./+types/engagement-detail";
import EngagementDetailPage from "./engagement-detail";

/**
 * The engagement ledger renders its timeline, next action, origin, completed
 * state, and profile deep link. Route data behavior is covered separately by
 * the integration suite.
 */

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const at = (minute: number) => new Date(Date.UTC(2026, 5, 1, 9, minute));

function timelineFixture(overrides: Partial<EngagementTimeline> = {}): EngagementTimeline {
  return {
    jobId: JOB_ID,
    companyName: "Acme Ltd.",
    job: { title: "Founding Engineer", summary: "Build the marketplace.", published: true },
    via: "conversation",
    ended: false,
    shareEndsAt: null,
    stage: "scheduling",
    nextActor: "their_agent",
    threadId: THREAD_ID,
    candidacyId: null,
    candidacyState: null,
    appliedAt: null,
    confirmedSlot: null,
    cancelledInterview: null,
    entries: [
      {
        source: "message",
        id: "m1",
        occurredAt: at(0),
        actor: "their_agent",
        snippet: "I saw your profile and wanted to get in touch.",
      },
      {
        source: "interest",
        id: "i1",
        occurredAt: at(5),
        actor: "you",
        kind: "interested",
        direction: "person_to_job",
      },
    ],
    ...overrides,
  };
}

function render(
  timeline: EngagementTimeline,
  residual: {
    residualMaterials?: boolean;
    residualContacts?: boolean;
    graceRunning?: boolean;
    pairClosed?: boolean;
    materialRoom?: unknown;
  } = {},
): string {
  const loaderData = {
    metaTitle: "In progress — matchwire",
    timeline,
    timeZone: "Asia/Tokyo",
    materialRoom: residual.materialRoom ?? null,
    residualMaterials: residual.residualMaterials ?? false,
    residualContacts: residual.residualContacts ?? false,
    graceRunning: residual.graceRunning ?? timeline.shareEndsAt !== null,
    pairClosed: residual.pairClosed ?? false,
  };
  const Stub = createRoutesStub([
    {
      path: "/engagements/:jobId",
      Component: () => (
        <EngagementDetailPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[`/engagements/${JOB_ID}`]} />
    </I18nextProvider>,
  );
}

describe("active engagement", () => {
  const markup = render(timelineFixture());

  it("shows the company h1, job subtitle, stage and chat origin for scouts", () => {
    expect(markup).toContain('data-testid="engagement-company"');
    expect(markup).toContain("Acme Ltd.");
    expect(markup).toContain('data-testid="engagement-job-title"');
    // Stage label copy is covered by the shared label module; this pins structure only.
    expect(markup).toContain('data-testid="engagement-stage-chip"');
    expect(markup).toContain('data-testid="engagement-via-chip"');
    expect(markup).toContain("チャットから");
  });

  it("shows the next actor and derived nextWhat description", () => {
    expect(markup).toContain('data-testid="engagement-nextbox"');
    expect(markup).toContain("次に動くのは");
    expect(markup).toContain('data-testid="engagement-next-actor"');
    expect(markup).toContain("先方の代理人AI");
    // Detail and board cards derive the same next-action copy.
    expect(markup).toContain('data-testid="engagement-next-what"');
    expect(markup).toContain("面談枠のすり合わせ中。先方の返答待ちです");
  });

  it("uses shared JobFactsCard for job highlights in the rail", () => {
    expect(markup).toContain('data-testid="job-facts"');
    expect(markup).toContain("Founding Engineer — Acme Ltd.");
    expect(markup).toContain('data-testid="job-facts-summary"');
    expect(markup).toContain("Build the marketplace.");
    expect(markup).not.toContain('data-testid="job-facts-unpublished"');
    const withFacts = render(
      timelineFixture({
        job: {
          title: "Founding Engineer",
          summary: "Build the marketplace.",
          baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
          remote: "hybrid",
          employmentType: "FULL_TIME",
          published: false,
        },
      }),
    );
    expect(withFacts).toContain('data-testid="job-facts-row"');
    expect(withFacts).toContain("600万円〜900万円・一部リモート・正社員（フルタイム）");
    expect(withFacts).toContain('data-testid="job-facts-unpublished"');
  });

  it("uses fallback copy when the job disappears", () => {
    const markup = render(timelineFixture({ job: null }));
    expect(markup).toContain('data-testid="job-facts-gone"');
    expect(markup).not.toContain('data-testid="engagement-job-title"');
  });

  it("shows time and actor on each timeline entry without decision markers", () => {
    expect(markup).toContain('data-testid="engagement-timeline"');
    expect(markup).toContain('data-testid="engagement-entry-message"');
    expect(markup).toContain('data-testid="engagement-entry-interest"');
    expect(markup).toContain("自分");
    expect(markup).not.toContain('data-testid="engagement-entry-decision"');
    expect(markup.split('data-testid="engagement-decision-marker"').length - 1).toBe(0);
    expect(markup).not.toContain("自分の判断");
    // Interest copy describes direction without mislabeling it as scout acceptance.
    expect(markup).toContain("興味ありを伝えました");
    expect(markup).not.toContain("スカウト承諾");
  });

  it("links history and profile additions and offers final withdrawal only with a candidacy", () => {
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    expect(markup).toContain('href="/profile#section-work"');
    // The door names the one profile (canon §2); no per-company narrowing exists (D-145).
    expect(markup).toContain("プロフィールを書き足す");
    expect(markup).not.toContain("この相手向けに");
    // A candidacy-less engagement is a mutual pair, and mutual interest is a
    // fixed fact the candidate cannot dissolve (D-059): no withdrawal hand.
    expect(markup).not.toContain('data-testid="engagement-withdraw-open"');
    // Goes in the pull request that supersedes ADR-0138's retired row.
    const hands = elements(parentOfTestId(parseFragment(markup), "engagement-add-profile"));
    expect(
      hands
        .filter(({ tagName }) => ["a", "button"].includes(tagName))
        .map((hand) => texts(hand).join("")),
      "the candidate's way out of a mutual relation is retired (ADR-0138, D-059)",
    ).toEqual(["やり取りの経緯を見る", "プロフィールを書き足す"]);
    const withCandidacy = render(
      timelineFixture({
        via: "apply",
        candidacyId: "33333333-3333-4333-8333-333333333333",
        candidacyState: "applied",
        appliedAt: at(1),
      }),
    );
    expect(withCandidacy).toContain('data-testid="engagement-withdraw-open"');
  });

  it("provides the section-work anchor in the profile", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../components/profile-work-section.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain('id="section-work"');
  });

  it("fixes column widths, maximum width and minimum action height", () => {
    expect(markup).toContain("--engagement-cols:minmax(0,1fr) 360px");
    expect(markup).toContain("max-w-shell");
    expect(markup).toContain("min-h-11");
  });
});

describe("canceling confirmed interviews on engagements", () => {
  const confirmedSlot = (startsAt: Date) => ({
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    startsAt,
    endsAt: null,
    candidateVerdict: null,
    candidateVerdictAt: null,
    employerVerdict: null,
    employerVerdictAt: null,
    employerContact: null,
  });

  it("places cancellation after the .ics link before profile without an extra message before start", () => {
    const threeDaysFromNow = Date.now() + 3 * 24 * 60 * 60 * 1000;
    const markup = render(
      timelineFixture({
        stage: "meeting",
        nextActor: "you",
        confirmedSlot: confirmedSlot(new Date(threeDaysFromNow)),
      }),
    );
    expect(markup).toContain('data-testid="engagement-cancel-interview-open"');
    expect(markup).toContain("面談を取り消す");
    expect(markup.indexOf('data-testid="engagement-slot-ics"')).toBeLessThan(
      markup.indexOf('data-testid="engagement-cancel-interview-open"'),
    );
    expect(markup.indexOf('data-testid="engagement-cancel-interview-open"')).toBeLessThan(
      markup.indexOf('data-testid="engagement-add-profile"'),
    );
    expect(markup).not.toContain('data-testid="engagement-interview-started"');
    // Closed by default: the question and the line are not drawn.
    expect(markup).not.toContain('data-testid="engagement-cancel-interview-question"');
    expect(markup).not.toContain('data-testid="engagement-cancel-interview-note"');
  });

  it("replaces controls with the no-change message after start", () => {
    const oneHourBeforeNow = Date.now() - 60 * 60 * 1000;
    const markup = render(
      timelineFixture({
        stage: "meeting",
        nextActor: "you",
        confirmedSlot: confirmedSlot(new Date(oneHourBeforeNow)),
      }),
    );
    expect(markup).not.toContain('data-testid="engagement-cancel-interview-open"');
    expect(markup).toContain('data-testid="engagement-interview-started"');
    expect(markup).toContain("面談の時間になりました。変更や取り消しはできません。");
  });

  it("omits both action and notice for canceled cards", () => {
    const markup = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: {
          startsAt: at(60),
          endsAt: null,
          cancelledBy: "candidate",
          availabilityNote: null,
          availabilityRegistered: false,
        },
      }),
    );
    expect(markup).toContain('data-testid="engagement-cancelled-interview"');
    expect(markup).not.toContain('data-testid="engagement-cancel-interview-open"');
    expect(markup).not.toContain('data-testid="engagement-interview-started"');
  });
});

function expectUncancelledSchedulingCopy() {
  const quiet = render(timelineFixture({ stage: "scheduling", nextActor: "their_agent" }));
  expect(quiet).toContain("面談枠のすり合わせ中。先方の返答待ちです");
  expect(quiet).not.toContain("次の候補日が会社から届くのを待っています");
}

describe("confirmed schedules and applications on engagements", () => {
  it("shows a schedule note for confirmed slots", () => {
    const markup = render(
      timelineFixture({
        stage: "meeting",
        nextActor: "you",
        confirmedSlot: {
          id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
          startsAt: at(60),
          endsAt: null,
          candidateVerdict: null,
          candidateVerdictAt: null,
          employerVerdict: null,
          employerVerdictAt: null,
          employerContact: null,
        },
      }),
    );
    expect(markup).toContain('data-testid="engagement-confirmed-slot"');
    expect(markup).toContain("確定した日程");
    expect(markup).toContain('data-testid="engagement-slot-ics"');
    expect(markup).toContain(
      'href="/interview-slots/7c9e6679-7425-40de-944b-e07fc1f90ae7/calendar.ics"',
    );
  });

  it("replaces canceled interviews with a notice naming self-cancellation and omits schedule, contacts and calendar", () => {
    const cancelledInterview = {
      startsAt: at(60),
      endsAt: null,
      cancelledBy: "employer" as const,
      availabilityNote: null,
      availabilityRegistered: false,
    };
    const byThem = render(
      timelineFixture({ stage: "scheduling", nextActor: "their_agent", cancelledInterview }),
    );
    expect(byThem).toContain('data-testid="engagement-cancelled-interview"');
    expect(byThem).toContain("の面談は先方が取り消しました。次の日程は会社から届きます。");
    expect(byThem).not.toContain('data-testid="engagement-confirmed-slot"');
    expect(byThem).not.toContain('data-testid="engagement-day-of-contact"');
    expect(byThem).not.toContain('data-testid="engagement-slot-ics"');
    const byYou = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: { ...cancelledInterview, cancelledBy: "candidate" },
      }),
    );
    expect(byYou).toContain("の面談を取り消しました。次の日程は会社から届きます。");
    expect(render(timelineFixture({}))).not.toContain(
      'data-testid="engagement-cancelled-interview"',
    );
  });

  it("keeps the scheduling stage and identifies the employer AI while waiting for new dates after cancellation", () => {
    const t = jaTestInstance().t;
    const cancelledInterview = {
      startsAt: at(60),
      endsAt: null,
      cancelledBy: "candidate" as const,
      availabilityNote: null,
      availabilityRegistered: false,
    };
    for (const cancelledBy of ["candidate", "employer"] as const) {
      const markup = render(
        timelineFixture({
          stage: "scheduling",
          nextActor: "their_agent",
          candidacyId: "33333333-3333-4333-8333-333333333333",
          candidacyState: "applied",
          cancelledInterview: { ...cancelledInterview, cancelledBy },
        }),
      );
      // The chip's word is the shared label module's (the literal stays out
      // of source and tests alike): read it through the catalog.
      expect(markup).toContain(`>${t("decisions:stage.scheduling")}<`);
      expect(markup).not.toContain(t("decisions:stage.screening"));
      expect(markup).toContain('data-testid="engagement-next-what"');
      expect(markup).toContain("次の候補日が会社から届くのを待っています");
      expect(markup).not.toContain("面談枠のすり合わせ中。先方の返答待ちです");
      expect(markup).not.toContain("書類選考");
      expect(markup).toContain("次の日程は会社から届きます。");
    }
    // No cancelled interview: proposal-less scheduling keeps today's copy.
    expectUncancelledSchedulingCopy();
  });

  it("shows requested times, registration outcome and calendar link only with a self-cancellation message", () => {
    const base = {
      startsAt: at(60),
      endsAt: null,
      cancelledBy: "candidate" as const,
      availabilityNote: "After 7 pm on weekdays or Saturday mornings",
      availabilityRegistered: true,
    };
    const registered = render(
      timelineFixture({ stage: "scheduling", nextActor: "their_agent", cancelledInterview: base }),
    );
    expect(registered).toContain(
      "会社に伝えた時間帯: 「After 7 pm on weekdays or Saturday mornings」",
    );
    expect(registered).toContain(
      "この時間帯を空いている日時に登録しました。会社の次の候補日はこの都合で絞られます。",
    );
    expect(registered).toContain("カレンダーで見直す");
    expect(anchorHrefByTestId(registered, "engagement-availability-calendar")).toBe("/calendar");
    const unregistered = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: { ...base, availabilityRegistered: false },
      }),
    );
    expect(unregistered).toContain("時間帯は空いている日時に登録できませんでした。");
    expect(unregistered).toContain("カレンダーで登録する");
    expect(unregistered).not.toContain("カレンダーで見直す");
    const wordless = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: { ...base, availabilityNote: null },
      }),
    );
    expect(wordless).not.toContain('data-testid="engagement-availability-note"');
    const byThem = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: { ...base, cancelledBy: "employer" },
      }),
    );
    expect(byThem).not.toContain('data-testid="engagement-availability-note"');
  });

  it("pairs confirmation and cancellation records with optional quoted text", () => {
    const slot = { startsAt: at(60), endsAt: null, response: null };
    const markup = render(
      timelineFixture({
        entries: [
          {
            source: "slot",
            id: "s:confirmed",
            occurredAt: at(1),
            actor: "their_agent",
            event: "confirmed",
            ...slot,
            cancelledBy: null,
            availabilityNote: null,
          },
          {
            source: "slot",
            id: "s:cancelled",
            occurredAt: at(2),
            actor: "you",
            event: "cancelled",
            ...slot,
            cancelledBy: "candidate",
            availabilityNote: "Weekday evenings",
          },
          {
            source: "slot",
            id: "t:cancelled",
            occurredAt: at(3),
            actor: "their_agent",
            event: "cancelled",
            ...slot,
            cancelledBy: "employer",
            availabilityNote: null,
          },
        ],
      }),
    );
    expect(markup).toContain("の面談が確定しました");
    expect(markup).toContain("の面談をあなたが取り消しました");
    expect(markup).toContain("の面談を先方が取り消しました");
    expect(markup.match(/data-testid="engagement-entry-note"/g)?.length).toBe(1);
    expect(markup).toContain("都合のいい時間帯: Weekday evenings");
  });

  it("shows the application date and state with the selection-started chip for applications", () => {
    const markup = render(
      timelineFixture({
        via: "apply",
        threadId: null,
        candidacyId: "33333333-3333-4333-8333-333333333333",
        candidacyState: "applied",
        stage: "screening",
        appliedAt: at(0),
      }),
    );
    expect(markup).toContain('data-testid="engagement-applied-at"');
    expect(markup).toContain("選考開始日:");
    expect(markup).not.toContain('data-testid="engagement-view-thread"');
  });
});

describe("engagement from mutual interest", () => {
  const markup = render(
    timelineFixture({
      via: "interest",
      threadId: null,
      entries: [
        {
          source: "interest",
          id: "i0",
          occurredAt: at(0),
          actor: "their_agent",
          kind: "offered",
          direction: "job_to_person",
        },
        {
          source: "interest",
          id: "i1",
          occurredAt: at(5),
          actor: "you",
          kind: "interested",
          direction: "person_to_job",
        },
      ],
    }),
  );

  it("shows mutual status without a thread link, application block or withdrawal", () => {
    expect(markup).toContain('data-testid="engagement-via-chip"');
    expect(markup).toContain("両想い");
    expect(markup).not.toContain('data-testid="engagement-view-thread"');
    expect(markup).not.toContain('data-testid="engagement-applied-at"');
    // A candidacy-less engagement is a mutual pair: no withdrawal hand is drawn
    // (D-059 — mutual interest is a fixed fact), while the candidacy fixture
    // above keeps its terminal withdrawal.
    expect(markup).not.toContain('data-testid="engagement-withdraw-open"');
  });

  it("identifies the employer AI as next during scheduling", () => {
    expect(markup).toContain('data-testid="engagement-nextbox"');
    expect(markup).toContain("先方の代理人AI");
    expect(markup).not.toContain("自分の代理人AI");
  });

  it("shows next steps after mutual interest at scheduling", () => {
    expect(markup).toContain('data-testid="engagement-next-what"');
    expect(markup).toContain("両想いが成立。面談枠のすり合わせを始めます");
    expect(markup).not.toContain("面談枠のすり合わせ中。先方の返答待ちです");
  });
});

describe("ended engagement", () => {
  const markup = render(
    timelineFixture({
      ended: true,
      stage: null,
      nextActor: null,
      candidacyId: "33333333-3333-4333-8333-333333333333",
      candidacyState: "withdrawn",
      via: "apply",
      threadId: null,
      appliedAt: at(0),
    }),
  );

  it("keeps the ended banner and timeline with only a home action", () => {
    expect(markup).toContain('data-testid="engagement-ended-banner"');
    expect(markup).toContain("この進行を終了しました。記録は残ります。");
    expect(markup).toContain('data-testid="engagement-timeline"');
    expect(markup).toContain('data-testid="engagement-back-home"');
    // Both ways home read the candidate home constant (ADR-0240).
    expect(anchorHrefByTestId(markup, "engagement-back-home")).toBe(CANDIDATE_HOME_HREF);
    expect(anchorHrefByTestId(markup, "back-to-home")).toBe(CANDIDATE_HOME_HREF);
    expect(markup).not.toContain('data-testid="engagement-withdraw-open"');
    expect(markup).not.toContain('data-testid="engagement-add-profile"');
    expect(markup).not.toContain('data-testid="engagement-nextbox"');
  });

  it("omits dates and retention notes for partial closure without grace", () => {
    expect(markup).not.toContain('data-testid="engagement-share-ends"');
    expect(markup).not.toContain("までで終わります");
    expect(markup).not.toContain('data-testid="engagement-residual-materials"');
    expect(markup).not.toContain('data-testid="engagement-residual-contacts"');
  });
});

describe("ended engagement during grace", () => {
  // 2026-06-15T16:00Z = 2026-06-16 01:00 JST. The instant is chosen so UTC
  // and the person's zone DISAGREE on the calendar day: a render that used
  // the server's zone would print 6/15, so the assertion below is about the
  // zone and not merely about the formatter running.
  const SHARE_ENDS = new Date(Date.UTC(2026, 5, 15, 16, 0));
  const endedGrace = (overrides: Partial<EngagementTimeline> = {}) =>
    timelineFixture({
      ended: true,
      shareEndsAt: SHARE_ENDS,
      stage: null,
      nextActor: null,
      threadId: THREAD_ID,
      ...overrides,
    });

  it("shows the absolute date in the viewer's zone and a room link", () => {
    const markup = render(endedGrace());
    const banner = markup.split('data-testid="engagement-ended-banner"')[1] ?? "";
    expect(banner).toContain('data-testid="engagement-share-ends"');
    // 6/16 JST — the person's zone decides the calendar day, never the
    // server's (which would say 6/15 for this instant).
    expect(banner).toContain("氏名・資料の共有とチャットは、");
    expect(banner).toContain("6/16");
    expect(banner).not.toContain("6/15");
    expect(banner).toContain("までで終わります");
    expect(markup).toContain('data-testid="engagement-ended-room-link"');
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    // The ended rail still offers the way home beside the room.
    expect(markup).toContain('data-testid="engagement-back-home"');
  });

  it("shows retention notices only for materials actually shared", () => {
    const materialsOnly = render(endedGrace(), { residualMaterials: true });
    expect(materialsOnly).toContain('data-testid="engagement-residual-materials"');
    expect(materialsOnly).toContain("ダウンロード済みの資料は、相手の手元に残ります。");
    expect(materialsOnly).not.toContain('data-testid="engagement-residual-contacts"');

    const contactsOnly = render(endedGrace(), { residualContacts: true });
    expect(contactsOnly).toContain('data-testid="engagement-residual-contacts"');
    expect(contactsOnly).toContain(
      "今後変更した分も含めて確認できます。企業が保存した情報は手元に残る場合があります。",
    );
    expect(contactsOnly).not.toContain('data-testid="engagement-residual-materials"');

    // Nothing passed → neither sentence; the banner never invents a residue.
    const neither = render(endedGrace());
    expect(neither).not.toContain("相手の手元に残ります");
  });

  it("omits the room link for pairs without a thread", () => {
    const markup = render(endedGrace({ threadId: null }));
    expect(markup).toContain('data-testid="engagement-share-ends"');
    expect(markup).not.toContain('data-testid="engagement-ended-room-link"');
  });

  it("retains material records but removes sharing after grace", () => {
    const materialRoom = {
      granteeOrganizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      jobId: JOB_ID,
      states: [
        // The clock just wrote `company_withdrawn` for this one.
        {
          id: "m1",
          label: "Resume.pdf",
          kind: "file_document",
          state: "withdrawn",
          canShare: true,
        },
      ],
      requests: [],
      boundary: null,
    };
    const closed = render(endedGrace(), { materialRoom, pairClosed: true, graceRunning: false });
    expect(closed).toContain('data-testid="material-room-state-m1"');
    expect(closed).toContain("Resume.pdf");
    expect(closed).not.toContain("material-room-share-now-m1");

    // Control: the same fixture on a pair still inside its grace keeps the
    // arm, so the assertion above measures the closure and not the fixture.
    const open = render(endedGrace(), { materialRoom });
    expect(open).toContain("material-room-share-now-m1");
  });

  it("keeps the permission notice while another job is active and after closure", () => {
    for (const pairClosed of [false, true]) {
      const markup = render(endedGrace(pairClosed ? {} : { shareEndsAt: null }), {
        pairClosed,
        graceRunning: false,
        residualContacts: true,
      });
      expect(markup).toContain("チャットや選考記録を開ける担当者");
      expect(markup).not.toContain('data-testid="engagement-share-ends"');
    }
  });

  it("omits deadlines after grace to avoid describing past dates as future", () => {
    // `shareEndsAt` survives the closure (the clock keeps reading "all
    // ended"), so the screen must gate on the loader's graceRunning flag —
    // not on the instant being non-null.
    const markup = render(endedGrace(), { graceRunning: false });
    expect(markup).not.toContain('data-testid="engagement-share-ends"');
    expect(markup).not.toContain("までで終わります");
    // The ended banner itself stays — the record does not disappear.
    expect(markup).toContain('data-testid="engagement-ended-banner"');
  });
});

describe("engagement round trip to job details", () => {
  it("links from the rail to /search/:jobId?from=eng&e=:jobId for published jobs", () => {
    const markup = render(timelineFixture());
    expect(markup).toContain('data-testid="engagement-view-posting"');
    expect(markup).toContain(`href="/search/${JOB_ID}?from=eng&amp;e=${JOB_ID}"`);
  });

  it("omits links for closed or missing jobs", () => {
    const unpublished = render(
      timelineFixture({
        job: { title: "Founding Engineer", summary: null, published: false },
      }),
    );
    expect(unpublished).not.toContain('data-testid="engagement-view-posting"');

    const gone = render(timelineFixture({ job: null }));
    expect(gone).not.toContain('data-testid="engagement-view-posting"');
  });
});

describe("employer contact details beside the confirmed schedule", () => {
  const slot = {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    startsAt: at(60),
    endsAt: null,
    candidateVerdict: null,
    candidateVerdictAt: null,
    employerVerdict: null,
    employerVerdictAt: null,
  };
  const contact = {
    phone: "03-1234-5678",
    email: "hr@acme.example",
    note: "Direct recruiting contact",
  };

  it("shows engagement-day-of-contact with phone and email links below a confirmed schedule", () => {
    const markup = render(
      timelineFixture({
        stage: "meeting",
        nextActor: "you",
        confirmedSlot: { ...slot, employerContact: contact },
      }),
    );
    const slotAt = markup.indexOf('data-testid="engagement-confirmed-slot"');
    const lineAt = markup.indexOf('data-testid="engagement-day-of-contact"');
    const icsAt = markup.indexOf('data-testid="engagement-slot-ics"');
    expect(slotAt).toBeGreaterThan(-1);
    expect(lineAt).toBeGreaterThan(slotAt);
    expect(icsAt).toBeGreaterThan(lineAt);
    // The label's trailing space is locale copy (zh uses a full-width colon, no space) — pin it here.
    expect(markup).toContain("先方の当日連絡先: <span");
    expect(markup).toContain('href="tel:03-1234-5678"');
    expect(markup).toContain('href="mailto:hr@acme.example"');
    expect(markup).toContain("Direct recruiting contact");
    // One line, on the rail — nothing in the share-request section grows.
    expect(markup.split('data-testid="engagement-day-of-contact"')).toHaveLength(2);
  });

  it("hides missing contact details", () => {
    const markup = render(
      timelineFixture({
        stage: "meeting",
        nextActor: "you",
        confirmedSlot: { ...slot, employerContact: null },
      }),
    );
    expect(markup).toContain('data-testid="engagement-confirmed-slot"');
    expect(markup).not.toContain('data-testid="engagement-day-of-contact"');
    expect(markup).not.toContain("先方の当日連絡先");
  });

  it("hides contacts without a confirmed schedule", () => {
    const markup = render(timelineFixture({ confirmedSlot: null }));
    expect(markup).not.toContain('data-testid="engagement-day-of-contact"');
  });

  it("omits contacts after closure even with a confirmed schedule (D-037)", () => {
    const markup = render(
      timelineFixture({
        ended: true,
        stage: null,
        nextActor: null,
        confirmedSlot: { ...slot, employerContact: contact },
      }),
    );
    expect(markup).toContain('data-testid="engagement-ended-banner"');
    expect(markup).not.toContain('data-testid="engagement-day-of-contact"');
    expect(markup).not.toContain("03-1234-5678");
  });
});

describe("standalone engagement links (D-212)", () => {
  const confirmedSlot = {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    startsAt: at(60),
    endsAt: null,
    candidateVerdict: null,
    candidateVerdictAt: null,
    employerVerdict: null,
    employerVerdictAt: null,
    employerContact: null,
  };

  it.each(["offered", "accepted"] as const)(
    "keeps a missing interview answer historical when %s",
    (candidacyState) => {
      const page = render(
        timelineFixture({
          stage: "awaiting",
          candidacyState,
          nextActor: candidacyState === "accepted" ? "their_agent" : "you",
          confirmedSlot,
        }),
      );
      expect(page).not.toContain("engagement-pair-decide-link");
      expect(page).not.toContain("engagement-next-actor");
      expect(page).not.toContain(jaTestInstance().t("decisions:stage.awaiting"));
      expect(page).toContain(
        jaTestInstance().t(
          candidacyState === "accepted" ? "engagements:offer.accepted" : "engagements:offer.reply",
        ),
      );
      expect(page).toContain(`href="/conversations/${THREAD_ID}"`);
    },
  );

  it("shows how to reply after choosing to continue even without a chat", () => {
    const page = render(
      timelineFixture({
        stage: "awaiting",
        candidacyState: "offered",
        nextActor: "you",
        threadId: null,
        confirmedSlot: {
          ...confirmedSlot,
          candidateVerdict: "continue",
          candidateVerdictAt: at(120),
          employerVerdict: "passed",
          employerVerdictAt: at(125),
        },
      }),
    );
    expect(page).toContain(jaTestInstance().t("engagements:offer.reply"));
    expect(page).not.toContain("engagement-view-thread");
    expect(page).not.toContain("engagement-handoff-note");
    expect(page).not.toContain("engagement-pair-decide-link");
  });

  it("shows both the live meeting and the offer without a continuation link", () => {
    const page = render(
      timelineFixture({
        stage: "meeting",
        candidacyState: "offered",
        nextActor: "you",
        confirmedSlot: {
          ...confirmedSlot,
          startsAt: new Date(Date.now() - 60_000),
          endsAt: new Date(Date.now() + 60_000),
        },
      }),
    );
    const t = jaTestInstance().t;
    expect(page).toContain(t("decisions:stage.meeting"));
    expect(texts(parentOfTestId(parseFragment(page), "engagement-next-what"))).toEqual([
      t("engagements:offer.title"),
      t("engagements:offer.reply"),
    ]);
    expect(page).not.toContain("engagement-pair-decide-link");
  });

  it("gives job, decision, .ics and calendar links 44px targets", () => {
    const meeting = render(timelineFixture({ stage: "meeting", nextActor: "you", confirmedSlot }));
    const awaiting = render(
      timelineFixture({
        stage: "awaiting",
        candidacyState: "interviewing",
        nextActor: "you",
        confirmedSlot,
      }),
    );
    const cancelled = render(
      timelineFixture({
        stage: "scheduling",
        nextActor: "their_agent",
        cancelledInterview: {
          startsAt: at(60),
          endsAt: null,
          cancelledBy: "candidate",
          availabilityNote: "Weekdays after 7 pm",
          availabilityRegistered: true,
        },
      }),
    );
    for (const [markup, testId] of [
      [meeting, "engagement-view-posting"],
      [awaiting, "engagement-pair-decide-link"],
      [meeting, "engagement-slot-ics"],
      [cancelled, "engagement-availability-calendar"],
    ] as const) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX]),
      );
    }
  });

  it("retains custom scheduling link styling with an expanded target", () => {
    const markup = render(timelineFixture({ stage: "scheduling", nextActor: "you" }));
    const classes = classesByTestId(markup, "engagement-slot-decide-link");
    expect(classes).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "underline"]),
    );
    expect(classes).not.toContain("inline-link");
  });
});
