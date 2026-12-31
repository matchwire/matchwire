import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_DECISIONS_HREF, candidateDecisionsHref } from "../lib/candidate-home";
import { anchorHrefByTestId } from "../testing/anchor-href";
import {
  BOX_ONLY_CLASSES,
  classesByTestId,
  linkClassesInside,
  STANDALONE_LINK_BOX,
} from "../testing/tag-classes";
import type { Route } from "./+types/decision-detail";
import DecisionDetailPage, { meta as decisionDetailMeta } from "./decision-detail";

/**
 * The candidate decision detail: the frame seat's evidence and exits, the
 * job/comparison sections shared by the job-anchored kinds, the dismissible
 * consequence hint, and the settled fold.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const t = jaTestInstance().t;

const continueDecision = {
  kind: "continue" as const,
  ref: uuid(1),
  waitingSince: new Date("2026-07-01T00:00:00Z"),
  subject: { companyName: "Acme Ltd.", jobTitle: "Backend Engineer" },
  jobId: uuid(101),
  agreementId: null,
  threadId: null,
  slotId: uuid(201),
};

/** The job-anchored specimen: the continue view over `continueDecision` with the given job facts. */
const continueViewWith = (job: Record<string, unknown> | null) => ({
  kind: "continue",
  decision: continueDecision,
  job,
  prefs: {},
});

function renderDetail(view: Record<string, unknown>): string {
  const loaderData = {
    realm: "candidate" as const,
    metaTitle: "matchwire",
    shell: { name: "Minato Aizawa" },
    view,
  };
  const Stub = createRoutesStub([
    {
      path: "/decisions/:kind/:ref",
      Component: () => (
        <DecisionDetailPage {...({ loaderData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/decisions/continue/x"]} />
    </I18nextProvider>,
  );
}

const factView = {
  kind: "fact",
  decision: {
    kind: "fact" as const,
    ref: "proficiency:typescript",
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "", jobTitle: null },
    suggestion: {
      ruleKey: "skill_proficiency_missing" as const,
      target: { sectionId: "proficiency" as const },
      factName: "TypeScript",
      sourceEvent: {
        occurredAt: new Date("2026-07-01T00:00:00Z"),
        jobId: uuid(301),
        threadId: null,
        count: 3,
      },
      sourceRef: "proficiency:typescript",
    },
  },
  sourceNames: { [uuid(301)]: { title: "Backend Engineer", companyName: "Acme Ltd." } },
  hasWorkEntry: false,
  hasSummaryDraft: false,
};

describe("profile fact decision details", () => {
  const markup = renderDetail(factView);

  it("shows a profile decision breadcrumb, request title and inline card with source, reason and three actions", () => {
    expect(anchorHrefByTestId(markup, "back-to-decisions")).toBe(CANDIDATE_DECISIONS_HREF);
    expect(markup).toContain(t("decisions:kind.fact") as string);
    expect(markup).toMatch(
      /data-testid="decision-detail-title"[^>]*>TypeScriptの習熟度が書かれていません</,
    );
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-source"');
    expect(markup).toContain("matchwireが読んだ求人「Backend Engineer」ほか2本");
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-reason"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-yes"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-no"');
    expect(markup).toContain('data-testid="decision-card-fact-proficiency:typescript-later"');
    expect(markup).not.toContain('data-testid="decision-detail-link"');
    // No job section, no counterpart context, no frame evidence: the card is the whole seat.
    expect(markup).not.toContain('data-testid="view-posting-link"');
    expect(markup).not.toContain('data-testid="frame-consult-list"');
  });

  it("shows only detail.factOpen in the rail without frame actions", () => {
    expect(markup).toContain('data-testid="decision-fact-rail"');
    expect(markup).toContain(t("decisions:detail.factOpen") as string);
    expect(markup).not.toContain('data-testid="decision-frame-revisit"');
    expect(markup).not.toContain('data-testid="decision-frame-dismiss"');
    expect(markup).not.toContain("border-amber");
  });
});

describe("preference consultation details", () => {
  const frameView = {
    kind: "frame",
    decision: {
      kind: "frame" as const,
      ref: "salary" as const,
      waitingSince: new Date("2026-07-01T00:00:00.000Z"),
      subject: { companyName: "", jobTitle: null },
      admittedCount: 2,
    },
    jobs: [
      {
        jobId: uuid(201),
        companyName: "Acme Ltd.",
        jobTitle: "Backend Engineer",
        band: "high" as const,
        rankerVersion: "content-rrf-v1",
      },
      {
        jobId: uuid(202),
        companyName: "Beta LLC Japan",
        jobTitle: "SRE",
        band: "mid" as const,
        rankerVersion: "content-rrf-v1",
      },
    ],
  };
  const markup = renderDetail(frameView);

  it("names the excluding condition and accurately describes the count", () => {
    expect(markup).toContain("年収");
    expect(markup).toContain("年収の条件を見直すと、あなたに近い求人が2件入ります。");
  });

  it("lists company, title and range and posts each secondary action to the detail route", () => {
    expect(markup).toContain('data-testid="frame-consult-list"');
    expect(markup).toContain(`data-testid="frame-consult-job-${uuid(201)}"`);
    expect(markup).toContain("Beta LLC Japan");
    expect((markup.match(/data-testid="match-score-band"/g) ?? []).length).toBe(2);
    expect(markup).toContain(`data-testid="frame-consult-interest-${uuid(201)}"`);
    expect(markup).toContain("この求人だけ相談に載せる");
    expect(markup).toContain('action="/decisions/frame/salary"');
    expect(markup).toContain('value="frame-interest"');
  });

  it("offers only revisit and dismiss in the frame rail", () => {
    expect(markup).toContain("条件を見直す");
    expect(markup).toContain('value="frame-revisit"');
    expect(markup).toContain("見送る");
    const testIds = Array.from(
      markup.matchAll(/data-testid="([^"]+)"/gi),
      (match) => match[1] ?? "",
    );
    expect(testIds.filter((id) => id.startsWith("decision-frame-"))).toEqual([
      "decision-frame-revisit",
      "decision-frame-dismiss",
    ]);
    // A job list, never ONE job's section — the generic job pane stays out
    // (its heading is the witness; the frame list has its own heading).
    expect(markup).not.toContain("求人情報");
  });
});

/** The shared job facts used to gate the published-posting link. */
const jobFacts = (published: boolean) => ({
  title: "Backend Engineer",
  summary: null,
  occupations: [],
  published,
});

describe("decision detail grid", () => {
  it("fixes the 941px layout with rail first and a 300px minimum rail width", () => {
    const markup = renderDetail(continueViewWith(null));
    expect(markup).toContain("--decision-cols:minmax(0,2fr) minmax(300px,1fr)");
    expect(markup).toContain("min-[941px]:grid-cols-(--decision-cols)");
    expect(markup).toContain("order-first");
    expect(markup).toContain("min-[941px]:order-last");
    expect(markup).toContain('data-testid="decision-zone"');
  });
});

describe("links to published jobs", () => {
  it("links below published job details to /search/:jobId?from=decide&d=<kind>/<ref>", () => {
    const markup = renderDetail(continueViewWith(jobFacts(true)));
    expect(markup).toContain('data-testid="view-posting-link"');
    expect(markup).toContain(
      `href="/search/${continueDecision.jobId}?from=decide&amp;d=continue/${continueDecision.ref}"`,
    );
  });

  it("uses the view jobId for the slot job card and d=slot/<candidacyId>", () => {
    const markup = renderDetail({
      kind: "slot",
      decision: {
        kind: "slot",
        ref: uuid(2),
        waitingSince: new Date("2026-07-01T00:00:00Z"),
        subject: { companyName: "", jobTitle: "Backend Engineer" },
        slots: [{ slotId: uuid(3), startsAt: new Date("2026-08-01T10:00:00Z"), endsAt: null }],
      },
      jobTitle: "Backend Engineer",
      job: jobFacts(true),
      jobId: uuid(102),
      availabilitySlots: [],
      timeZone: null,
    });
    expect(markup).toContain('data-testid="job-facts"');
    expect(markup).toContain('data-testid="job-facts-title"');
    expect(markup).toContain('data-testid="view-posting-link"');
    expect(markup).toContain(`href="/search/${uuid(102)}?from=decide&amp;d=slot/${uuid(2)}"`);
  });

  it("omits links for closed or missing jobs", () => {
    const unpublished = renderDetail(continueViewWith(jobFacts(false)));
    expect(unpublished).not.toContain('data-testid="view-posting-link"');

    const gone = renderDetail(continueViewWith(null));
    expect(gone).not.toContain('data-testid="view-posting-link"');
  });
});

/**
 * Every decision kind renders its consequence hint and dismissal directly after
 * actions. Static rendering verifies the SSR-visible default because effects do
 * not run; the dismissed branch has separate injected-state coverage.
 */
describe("dismissible consequence hints", () => {
  /** Extracts the sole decision aside to verify hint placement. */
  function decisionZoneOf(markup: string): string {
    const start = markup.indexOf('data-testid="decision-zone"');
    const end = markup.indexOf("</aside>", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return markup.slice(start, end);
  }

  const slotView = {
    kind: "slot",
    decision: {
      kind: "slot",
      ref: uuid(2),
      waitingSince: new Date("2026-07-01T00:00:00Z"),
      subject: { companyName: "", jobTitle: "Backend Engineer" },
      slots: [{ slotId: uuid(3), startsAt: new Date("2026-08-01T10:00:00Z"), endsAt: null }],
    },
    jobTitle: "Backend Engineer",
    job: null,
    jobId: uuid(102),
    availabilitySlots: [],
    timeZone: null,
  };

  const cases: [string, Record<string, unknown>, string][] = [
    ["slot", slotView, "decisions:detail.hintSlot"],
    ["continue", continueViewWith(null), "decisions:detail.hintContinue"],
    ["fact", factView, "decisions:detail.hintFact"],
  ];

  it.each(cases)(
    "%s: shows a kind-specific hint and dismiss button in the decision area",
    (_name, view, key) => {
      const zone = decisionZoneOf(renderDetail(view));
      expect(zone).toContain('data-testid="decide-hint"');
      expect(zone).toContain(t(key) as string);
      expect(zone).toContain('data-testid="decide-hint-dismiss"');
      expect(zone).toContain(t("decisions:detail.hintDismiss") as string);
    },
  );
});

function expectStackCarriesSharedRows(markup: string) {
  expect(markup).toContain('data-testid="slot-comparison-table"');
  expect(markup).toContain(`data-testid="match-row-slot-${uuid(3)}"`);
  expect(markup).toContain("選べます");
  expect(markup).toContain('data-testid="slot-availability-note"');
}

describe("stacked comparisons", () => {
  const slotView = {
    kind: "slot",
    decision: {
      kind: "slot",
      ref: uuid(2),
      waitingSince: new Date("2026-07-01T00:00:00Z"),
      subject: { companyName: "", jobTitle: "Backend Engineer" },
      slots: [{ slotId: uuid(3), startsAt: new Date("2026-08-01T10:00:00Z"), endsAt: null }],
    },
    jobTitle: "Backend Engineer",
    job: jobFacts(true),
    jobId: uuid(102),
    availabilitySlots: [],
    timeZone: null,
  };

  it("avoids tables and horizontal overflow in candidate comparisons", () => {
    const markup = renderDetail(continueViewWith(jobFacts(true)));
    expect(markup).not.toContain("<table");
    expect(markup).not.toContain("overflow-x");
    expect(markup).toContain('data-testid="comparison-table"');
    // Row order = the family-C builder's (salary → workstyle → occupation → location).
    expect(markup.indexOf('data-testid="match-row-salary"')).toBeLessThan(
      markup.indexOf('data-testid="match-row-workstyle"'),
    );
  });

  it("avoids tables and horizontal overflow in candidate slot details", () => {
    const markup = renderDetail(slotView);
    expect(markup).not.toContain("<table");
    expect(markup).not.toContain("overflow-x");
    // The stack carries the same words on the shared rows.
    expectStackCarriesSharedRows(markup);
  });
});

describe("completed candidate decisions (R4)", () => {
  it("shows outcome, StateChip, latest transition time and engagement link without candidacy actions", () => {
    const markup = renderDetail({
      kind: "fold",
      fold: {
        kind: "fold",
        decisionKind: "continue",
        title: "Backend Engineer",
        subtitle: null,
        state: {
          family: "candidacy",
          state: "withdrawn",
          lastTransition: {
            toState: "withdrawn",
            occurredAt: "2026-07-30T00:00:00.000Z",
            actorName: null,
          },
        },
        room: { href: `/engagements/${uuid(101)}`, door: "engagement" },
      },
    });
    expect(markup).toContain('data-testid="decision-fold"');
    expect(markup).toContain(t("decisions:fold.done") as string);
    expect(markup).toContain('data-testid="fold-state-chip"');
    expect(markup).toContain(t("pipeline:candidacyState.withdrawn") as string);
    expect(markup).toContain('data-testid="fold-last-transition"');
    expect(markup).toContain('data-testid="fold-room-door"');
    expect(markup).toContain(`/engagements/${uuid(101)}`);
    expect(anchorHrefByTestId(markup, "fold-log-door")).toBe(
      candidateDecisionsHref({ tab: "log" }),
    );
    // The door is 44 on a coarse pointer on its own, wrapped under the room door or alone (D-277).
    expect(classesByTestId(markup, "fold-log-door")).toContain("coarse-hit-target");
    const main = markup.slice(markup.indexOf("<main"), markup.indexOf("</main>"));
    expect(main).toContain("max-w-shell space-y-5");
    expect(main).not.toContain("max-w-decision");
    expect(main).not.toContain("<form");
    expect(main).not.toContain('data-testid="decision-zone"');
  });
});

describe("passes the loader disclosure flag to the proposal card (D-131)", () => {
  const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const TERMS_ID = "abababab-abab-4bab-8bab-abababababab";
  const decision = {
    kind: "proposal" as const,
    ref: ORG,
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    terms: { agreementId: TERMS_ID, offeredAt: new Date("2026-07-01T00:00:00Z"), answer: null },
  };
  const LINE = 'data-testid="decision-proposal-mutual-opens"';

  it("shows name disclosure below both actions only for flagged unanswered proposals", () => {
    const named = renderDetail({ kind: "proposal", decision, open: true, mutualOpensName: true });
    expect(named).toContain('data-testid="decision-proposal-interested-terms"');
    expect(named).toContain('data-testid="decision-proposal-pass-terms"');
    expect(named).toContain(LINE);
    expect(named).toContain("両想いになったら氏名が開示されます。");
    expect(named.indexOf(LINE)).toBeGreaterThan(
      named.indexOf('data-testid="decision-proposal-pass-terms"'),
    );
    const closed = renderDetail({ kind: "proposal", decision, open: true, mutualOpensName: false });
    expect(closed).toContain('data-testid="decision-proposal-interested-terms"');
    expect(closed).not.toContain(LINE);
    const answered = renderDetail({
      kind: "proposal",
      decision: {
        ...decision,
        terms: {
          ...decision.terms,
          answer: {
            kind: "interested",
            at: new Date("2026-07-02T00:00:00Z"),
            threadId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          },
        },
      },
      open: false,
      mutualOpensName: true,
    });
    expect(answered).toContain('data-testid="decision-proposal-answered-terms"');
    expect(answered).not.toContain(LINE);
  });
});

describe("agreement details", () => {
  const AGREEMENT_ID = "99999999-9999-4999-8999-999999999999";
  const THREAD_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const decision = {
    kind: "agreement" as const,
    ref: AGREEMENT_ID,
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    threadId: THREAD_ID,
  };

  it("shows amber proceed and decline actions with record and chat but no job or comparison before answering", () => {
    const markup = renderDetail({ kind: "agreement", decision, answer: null, answeredAt: null });
    expect(markup).toContain("Acme Ltd.");
    expect(markup).toContain('data-testid="decision-agreement-proceed"');
    expect(markup).toContain('data-testid="decision-agreement-decline"');
    expect(markup).toContain('data-testid="agreement-context"');
    expect(markup).toContain(`href="/conversations/${THREAD_ID}"`);
    expect(markup).toContain("「この合意で進める」でチャットの話題が「合意した条件」になり");
    expect(markup).not.toContain("求人情報");
    expect(markup).not.toContain("根拠 — 自分の希望との照合");
  });

  it("shows history and chat after proceeding or answered status after declining without actions", () => {
    const proceeded = renderDetail({
      kind: "agreement",
      decision,
      answer: "proceed",
      answeredAt: new Date("2026-07-02T00:00:00Z"),
    });
    expect(proceeded).toContain('data-testid="decision-agreement-rail"');
    expect(proceeded).toContain("合意で進めると答えました。話題が「合意した条件」になりました。");
    expect(proceeded).toContain('data-testid="decision-agreement-open-chat"');
    expect(proceeded).not.toContain('data-testid="decision-agreement-proceed"');
    const declined = renderDetail({
      kind: "agreement",
      decision,
      answer: "decline",
      answeredAt: new Date("2026-07-02T00:00:00Z"),
    });
    expect(declined).toContain("この合意には答え済みです。");
    expect(declined).not.toContain('data-testid="decision-agreement-open-chat"');
    expect(declined).not.toContain('data-testid="decision-agreement-proceed"');
  });
});

function expectCandidateContextWithoutConditions() {
  const candidateContext = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "components",
      "decision-detail",
      "candidate-context.tsx",
    ),
    "utf-8",
  );
  expect(candidateContext).not.toMatch(/\bconditions\??:/);
  expect(candidateContext).not.toContain("job-condition");
}

describe("keeps registered conditions out of candidate views", () => {
  it("excludes loadDecisionJobConditionRows and conditions from the candidate loader", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "decision-detail.tsx"),
      "utf-8",
    );
    const loaderAt = source.indexOf("export async function loader(");
    expect(loaderAt).toBeGreaterThan(-1);
    // Include later helpers because the candidate branch could spread their return values.
    const candidateArmAndBelow = source.slice(loaderAt);
    expect(candidateArmAndBelow).toContain("requireCandidateSession");
    expect(candidateArmAndBelow).not.toContain("loadDecisionJobConditionRows");
    // Neither a `conditions` view key nor a `.conditions` read (the
    // `/conditions` route path the frame exit redirects to is a URL, not a
    // key, and the page component reads `view.conditions` only inside the
    // staff-typed branches — pinned by the staff test's own render).
    const staffPageAt = source.indexOf("\nfunction StaffDecisionDetail(", loaderAt);
    expect(staffPageAt).toBeGreaterThan(loaderAt);
    expect(source.slice(loaderAt, staffPageAt)).not.toMatch(/\bconditions\??\s*:|\.conditions\b/);
    // The route never bypasses the decision read by calling the job-conditions
    // server read directly.
    expect(source).not.toContain("loadJobConditionRowViews");
    // Counting the import and the call catches an extra reader defined above the loader.
    const mentions = [...source.matchAll(/loadDecisionJobConditionRows/g)].map((m) => m.index);
    expect(mentions).toHaveLength(2);
    const staffLoaderAt = source.indexOf("async function staffDetailLoader(");
    expect(staffLoaderAt).toBeGreaterThan(-1);
    const [importAt, callAt] = mentions as [number, number];
    expect(importAt).toBeLessThan(staffLoaderAt);
    expect(callAt).toBeGreaterThan(staffLoaderAt);
    expect(callAt).toBeLessThan(loaderAt);
    expect(source.slice(callAt, callAt + 40)).toMatch(/^loadDecisionJobConditionRows\(/);
    // A helper between these declarations could expose staff data to the candidate branch.
    expect(source.slice(staffLoaderAt, loaderAt)).not.toMatch(
      /\n(?:export\s+)?(?:async\s+)?function\s|\n(?:export\s+)?(?:const|let|type|interface|class)\s/,
    );
    // The candidate view union is declared in candidate-context.tsx; no `conditions` field there either.
    expectCandidateContextWithoutConditions();
  });

  it("omits decision-condition-list in candidate rendering", () => {
    const markup = renderDetail(
      continueViewWith({
        title: "Backend Engineer",
        conditions: { occupations: [], anywhere: false },
      }),
    );
    expect(markup).not.toContain('data-testid="decision-condition-list"');
    expect(markup).not.toContain("登録した条件");
  });
});

describe("missing decision details", () => {
  it("uses one not-found heading without a tab name and returns candidates to /decisions", () => {
    const markup = renderDetail(null as unknown as Record<string, unknown>);
    expect(markup).toContain('data-testid="decision-not-found"');
    expect(markup).toMatch(/<h1[^>]*>判断が見つかりません<\/h1>/);
    expect(markup).not.toContain("— matchwire");
    expect(anchorHrefByTestId(markup, "back-to-decisions")).toBe("/decisions");
    expect(markup).toContain("決めることへ戻る");
  });
});

describe("document title metadata", () => {
  const titleOf = (loaderData: unknown) =>
    decisionDetailMeta({ loaderData } as unknown as Route.MetaArgs);

  it("uses loader metaTitle including not-found titles and defaults to matchwire without hardcoded 404 text", () => {
    expect(titleOf({ realm: "staff", metaTitle: "Not found — matchwire", view: null })).toEqual([
      { title: "Not found — matchwire" },
    ]);
    expect(
      titleOf({ realm: "candidate", metaTitle: "Decisions", view: continueViewWith(null) }),
    ).toEqual([{ title: "Decisions" }]);
    expect(titleOf(undefined)).toEqual([{ title: "matchwire" }]);
  });

  it("defaults shell-free panels to matchwire without metaTitle even for null views", () => {
    expect(titleOf({ realm: "staff", isAddressee: true, view: null })).toEqual([
      { title: "matchwire" },
    ]);
    expect(titleOf({ realm: "candidate" })).toEqual([{ title: "matchwire" }]);
  });
});

describe("decision link targets (D-212)", () => {
  const THREAD_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const agreementDecision = {
    kind: "agreement" as const,
    ref: uuid(9),
    waitingSince: new Date("2026-07-01T00:00:00Z"),
    subject: { companyName: "Acme Ltd.", jobTitle: null },
    threadId: THREAD_ID,
  };

  it("gives standalone job, chat and interest links 44px targets", () => {
    const posting = renderDetail(continueViewWith(jobFacts(true)));
    const agreedTerms = renderDetail({
      ...continueViewWith(null),
      decision: { ...continueDecision, threadId: THREAD_ID },
    });
    const agreement = renderDetail({
      kind: "agreement",
      decision: agreementDecision,
      answer: null,
      answeredAt: null,
    });
    const proceeded = renderDetail({
      kind: "agreement",
      decision: agreementDecision,
      answer: "proceed",
      answeredAt: new Date("2026-07-02T00:00:00Z"),
    });
    const frame = renderDetail({
      kind: "frame",
      decision: {
        kind: "frame" as const,
        ref: "salary" as const,
        waitingSince: new Date("2026-07-01T00:00:00.000Z"),
        subject: { companyName: "", jobTitle: null },
        admittedCount: 1,
      },
      jobs: [
        {
          jobId: uuid(201),
          companyName: "Acme Ltd.",
          jobTitle: "Backend Engineer",
          band: "high" as const,
          rankerVersion: "content-rrf-v1",
        },
      ],
    });
    for (const [markup, testId] of [
      [posting, "view-posting-link"],
      [agreedTerms, "continue-thread-link"],
      [agreement, "agreement-thread-link"],
      [proceeded, "decision-agreement-open-chat"],
      [frame, `frame-consult-interest-${uuid(201)}`],
    ] as const) {
      expect(classesByTestId(markup, testId), testId).toEqual(
        expect.arrayContaining([...STANDALONE_LINK_BOX, "text-meta"]),
      );
    }
  });

  it("keeps the availability note link inline and wrapping", () => {
    const markup = renderDetail({
      kind: "slot",
      decision: {
        kind: "slot",
        ref: uuid(2),
        waitingSince: new Date("2026-07-01T00:00:00Z"),
        subject: { companyName: "", jobTitle: "Backend Engineer" },
        slots: [{ slotId: uuid(3), startsAt: new Date("2026-08-01T10:00:00Z"), endsAt: null }],
      },
      jobTitle: "Backend Engineer",
      job: jobFacts(true),
      jobId: uuid(102),
      availabilitySlots: [],
      timeZone: null,
    });
    const links = linkClassesInside(markup, "slot-availability-note", "p");
    expect(links).toHaveLength(1);
    expect(links[0]).toContain("inline-link");
    for (const box of BOX_ONLY_CLASSES) expect(links[0], box).not.toContain(box);
  });
});
