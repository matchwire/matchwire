import type {
  CandidateDecisionsTop,
  CandidateFactDecision,
  CandidateSuggestion,
  EmployerDecision,
  EmployerDecisionKind,
  EmployerDecisionsTop,
  EndedEngagement,
  Engagement,
} from "@matchwire/schema";
import { EMPLOYER_DECISION_KINDS } from "@matchwire/schema";
import { homeMatchedPausedPoint, homeStatusStripPoint } from "@matchwire/edition";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { parseFragment } from "parse5";
import { createRoutesStub, type ShouldRevalidateFunctionArgs } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupportedLocale } from "../i18n/config";
import { jaTestInstance, localeTestInstance } from "../i18n/test-instance";
import { candidateDecisionDetailHref, candidateDecisionsHref } from "../lib/candidate-home";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
} from "../lib/selection-revalidate";
import type { BoardJobView } from "../home-staff.server";
import { hrefAttr } from "../testing/anchor-href";
import { attr, byTestId, childElements, parentOfTestId, texts } from "../testing/markup-tree";
import { BOX_ONLY_CLASSES, classesByTestId } from "../testing/tag-classes";
import type { Route } from "./+types/home";
import Home, {
  marketingSiteUrl,
  meta as homeMeta,
  StaffHomeContent,
  shouldRevalidate,
} from "./home";

/**
 * Candidate home renders up to three decisions for each of four canonical
 * kinds, with remaining counts. Cards omit redundant kind chips and status
 * shows only supplied mobility facts.
 */

const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/** The props the fake fragment was handed, one entry per render. */
const handed: object[] = [];

/** A fake fragment at the paused point: records what the page handed it and stands as a paragraph. */
function PausedFragment(props: object) {
  handed.push(props);
  return <p data-testid="test-ee-fragment" />;
}

/** The table of a build made without a module: the file as it is. */
async function communityTable(): Promise<void> {
  const actual = await vi.importActual<typeof import("../edition-web-fragment-table")>(
    "../edition-web-fragment-table",
  );
  table.components = actual.editionWebFragmentComponents;
}

/** The candidate card door's href up to its ref: the candidate queue with this kind's panel. */
const panelDoorPrefix = (kind: string) =>
  hrefAttr(candidateDecisionsHref({ panel: `${kind}:` })).slice(0, -1);

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("root document title", () => {
  it("uses candidate home metaTitle and defaults to matchwire for visitors or missing loader data", () => {
    const metaTitle = jaTestInstance().t("home:candidate.metaTitle");
    const titleOf = (loaderData: unknown) => homeMeta({ loaderData } as unknown as Route.MetaArgs);
    expect(titleOf({ view: "candidate", metaTitle })).toEqual([{ title: metaTitle }]);
    expect(titleOf({ view: "landing", marketingSiteUrl: null })).toEqual([{ title: "matchwire" }]);
    expect(titleOf(undefined)).toEqual([{ title: "matchwire" }]);
  });
});

function renderLanding(
  url: string | null = "https://matchwire.example/",
  locale: SupportedLocale = "ja",
): string {
  const loaderData = { view: "landing", marketingSiteUrl: url };
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => <Home {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={localeTestInstance(locale)}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

describe("marketingSiteUrl", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([undefined, "  ", "not a URL", "javascript:alert(1)"])(
    "omits the service link for %s",
    (setting) => {
      vi.stubEnv("MW_MARKETING_SITE_URL", setting);
      const url = marketingSiteUrl();
      expect(url).toBeNull();
      expect(byTestId(parseFragment(renderLanding(url)), "home-about-site")).toBeUndefined();
    },
  );

  it.each([
    ["ja", "サービス紹介"],
    ["en", "About the service"],
    ["zh-Hans", "服务介绍"],
    ["zh-Hant", "服務介紹"],
  ] as const)("shows the host and keeps the full service URL in %s", (locale, label) => {
    const custom = "https://jobs.example:8443/about?lang=en#team";
    for (const [setting, href, host] of [
      ["https://matchwire.ai", "https://matchwire.ai/", "matchwire.ai"],
      [custom, custom, "jobs.example:8443"],
    ] as const) {
      vi.stubEnv("MW_MARKETING_SITE_URL", setting);
      const url = marketingSiteUrl();
      expect(url).toBe(href);
      const link = byTestId(parseFragment(renderLanding(url, locale)), "home-about-site");
      expect(link?.tagName).toBe("a");
      expect(attr(link, "href")).toBe(href);
      expect(texts(link)).toEqual([`${label} — ${host}`]);
    }
  });
});

const subject = (n: number) => ({ companyName: `Company ${n}`, jobTitle: `Job ${n}` });

const slotEntry = (n: number) => ({
  kind: "slot" as const,
  ref: uuid(400 + n),
  waitingSince: new Date("2026-07-03T00:00:00Z"),
  subject: subject(400 + n),
  agreementId: null,
  slots: [{ slotId: uuid(500 + n), startsAt: new Date("2026-08-01T02:00:00Z"), endsAt: null }],
});

const continueEntry = (n: number) => ({
  kind: "continue" as const,
  ref: uuid(600 + n),
  waitingSince: new Date("2026-07-02T00:00:00Z"),
  subject: subject(600 + n),
  jobId: uuid(650 + n),
  agreementId: null,
  threadId: null,
  slotId: uuid(660 + n),
});

const proposalEntry = (n: number) => ({
  kind: "proposal" as const,
  ref: uuid(700 + n),
  waitingSince: new Date("2026-07-04T00:00:00Z"),
  subject: { companyName: `Company ${700 + n}`, jobTitle: null },
  terms: {
    agreementId: uuid(750 + n),
    offeredAt: new Date("2026-07-04T00:00:00Z"),
    answer: null,
  },
});

const top: CandidateDecisionsTop = {
  proposal: { entries: [], totalCount: 0 },
  agreement: { entries: [], totalCount: 0 },
  slot: { entries: [slotEntry(1)], totalCount: 1 },
  continue: {
    entries: [continueEntry(1), continueEntry(2), continueEntry(3)],
    totalCount: 5,
  },
  material: { entries: [], totalCount: 0 },
  match: { entries: [], totalCount: 0 },
  frame: { entries: [], totalCount: 0 },
  fact: { entries: [], totalCount: 0 },
};

function renderCandidateHome(
  topData: CandidateDecisionsTop,
  mobility?: string,
  engagements: Engagement[] = [],
  // Standing profile-fact decisions: folded into the top's `fact` bucket.
  factEntries: CandidateFactDecision[] = [],
  endedEngagements: EndedEngagement[] = [],
  timeZone: string | null = null,
  hasWorkEntry = false,
  hasProfileMaterial = hasWorkEntry,
  // Assume eligible profiles have a location unless the case exercises a missing one.
  hasDesiredLocations = hasProfileMaterial,
  // The status row's market count: null only when the loader had no profile
  // to frame (or the person is out of matching); fixtures in matching carry a
  // number so the row renders as it does for a real person.
  marketJobCount: number | null = mobility === undefined || mobility === "not_looking" ? null : 3,
  // The loader's two-axis verdict: fixtures read the job-change axis alone
  // unless a test pins the side-job-only or the undeclared case itself.
  intentOff = mobility === "not_looking",
  mutualOpensByOrganization: Record<string, boolean> | null = null,
): string {
  const loaderData = {
    view: "candidate" as const,
    mutualOpensByOrganization,
    shell: { name: "Minato Aizawa" },
    top:
      factEntries.length === 0
        ? topData
        : { ...topData, fact: { entries: factEntries, totalCount: factEntries.length } },
    engagements,
    endedEngagements,
    factSourceNames: {
      "33333333-3333-4333-8333-333333333333": {
        title: "Founding Engineer",
        companyName: "Acme Ltd.",
      },
      // A chat resolves to its company alone.
      "22222222-2222-4222-8222-222222222222": { companyName: "Acme Ltd." },
    },
    hasProfileMaterial,
    hasDesiredLocations,
    hasWorkEntry,
    mobility,
    intentOff,
    marketJobCount,
    availabilitySlots: [],
    timeZone,
  };
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => <Home {...({ loaderData } as unknown as Route.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  );
}

function expectMatchDoorsOpenPanel(withMatches: string) {
  const detailDoors = withMatches.match(/<a [^>]*data-testid="decision-detail-link"[^>]*>/g) ?? [];
  const matchDoors = detailDoors
    .filter((anchor) => anchor.includes("panel=match%3A"))
    .map((anchor) => /href="([^"]*)"/.exec(anchor)?.[1]);
  expect(matchDoors).toEqual([1, 2, 3].map((n) => `/?panel=match%3A${uuid(900 + n)}`));
}

describe("candidate home decisions", () => {
  const markup = renderCandidateHome(top, "actively_looking");

  it("AC15: orders populated sections canonically with heading counts and omits empty materials", () => {
    const slotAt = markup.indexOf('data-testid="home-kind-slot"');
    const continueAt = markup.indexOf('data-testid="home-kind-continue"');
    expect(slotAt).toBeGreaterThan(-1);
    expect(continueAt).toBeGreaterThan(slotAt);
    expect(markup).not.toContain('data-testid="home-kind-material"');
    expect(markup).toContain('data-testid="home-kind-count-continue"');
  });

  it("omits decision kind chips and their test ids on candidate home", () => {
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
  });

  it("links sections above three to their tab and totals only displayed kinds", () => {
    const more = /<a[^>]*data-testid="home-kind-more-continue"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(more).toContain(hrefAttr(candidateDecisionsHref({ tab: "continue" })));
    expect(markup).toContain("ほか2件 — すべて見る");
    expect(markup).not.toContain('data-testid="home-kind-more-slot"');
    expect(markup).toContain("すべて見る(6件)");
  });

  it("links the count of matching published jobs to /reports without an intent row", () => {
    for (const mobility of ["actively_looking", "open_to_move"]) {
      const inMatching = renderCandidateHome(
        top,
        mobility,
        [],
        [],
        [],
        null,
        false,
        false,
        false,
        3,
      );
      expect(inMatching).toContain('data-testid="home-status-strip"');
      const link = /<a[^>]*data-testid="home-market-link"[^>]*>/.exec(inMatching)?.[0] ?? "";
      expect(link).toContain('href="/reports"');
      expect(inMatching).toContain("いまの希望に合う公開求人");
      expect(inMatching).toMatch(/data-testid="home-market-count"[^>]*>3本</);
      expect(inMatching).toContain("レポートを見る");
      expect(inMatching).not.toContain('data-testid="home-intent-value"');
      expect(inMatching).not.toContain('data-testid="home-intent-change"');
    }
    expect(markup).not.toContain("今週の検討");
    expect(markup).not.toContain("新着レポート");
    expect(markup).not.toContain("最終稼働");
  });

  it("shows an explicit count of zero", () => {
    const zero = renderCandidateHome(
      top,
      "actively_looking",
      [],
      [],
      [],
      null,
      false,
      false,
      false,
      0,
    );
    expect(zero).toMatch(/data-testid="home-market-count"[^>]*>0本</);
  });

  it("shows intent alone without count or report link when not seeking work", () => {
    const paused = renderCandidateHome(top, "not_looking");
    expect(paused).toContain('data-testid="home-status-strip"');
    expect(paused).toContain('data-testid="home-intent-value"');
    expect(paused).toContain('data-testid="home-intent-change"');
    expect(paused).not.toContain('data-testid="home-market-count"');
    expect(paused).not.toContain('data-testid="home-market-link"');
  });

  it("omits the status row without profile, intent or count", () => {
    const unread = renderCandidateHome(top, undefined, [], [], [], null, false, false, false, null);
    expect(unread).not.toContain('data-testid="home-status-strip"');
  });

  it("AC3a: shows the count instead of intent for side-job-only candidates", () => {
    const sideJobOnly = renderCandidateHome(
      top,
      "not_looking",
      [],
      [],
      [],
      null,
      false,
      false,
      false,
      2,
      false,
    );
    expect(sideJobOnly).toContain('data-testid="home-status-strip"');
    expect(sideJobOnly).toMatch(/data-testid="home-market-count"[^>]*>2本</);
    const link = /<a[^>]*data-testid="home-market-link"[^>]*>/.exec(sideJobOnly)?.[0] ?? "";
    expect(link).toContain('href="/reports"');
    expect(sideJobOnly).not.toContain('data-testid="home-intent-value"');
    expect(sideJobOnly).not.toContain('data-testid="home-intent-change"');
  });

  it("AC3a: shows unset intent without count or report link when undeclared", () => {
    const undeclared = renderCandidateHome(
      top,
      undefined,
      [],
      [],
      [],
      null,
      false,
      false,
      false,
      null,
      true,
    );
    expect(undeclared).toContain('data-testid="home-status-strip"');
    expect(undeclared).toMatch(/data-testid="home-intent-value"[^>]*>未設定</);
    expect(undeclared).toContain('data-testid="home-intent-change"');
    expect(undeclared).not.toContain('data-testid="home-market-count"');
    expect(undeclared).not.toContain('data-testid="home-market-link"');
  });

  it("uses amber only for inline human decisions and links to details", () => {
    expect(markup).toContain('data-testid="decision-continue-accept"');
    expect(markup).toContain('data-testid="decision-detail-link"');
  });

  it("orders proposals first with independent terms actions and a detail link", () => {
    const withProposal = renderCandidateHome({
      ...top,
      proposal: { entries: [proposalEntry(1)], totalCount: 1 },
    });
    const proposalAt = withProposal.indexOf('data-testid="home-kind-proposal"');
    const slotAt = withProposal.indexOf('data-testid="home-kind-slot"');
    expect(proposalAt).toBeGreaterThan(-1);
    expect(proposalAt).toBeLessThan(slotAt);
    const cardStart = withProposal.indexOf(`data-testid="decision-card-proposal-${uuid(701)}"`);
    expect(cardStart).toBeGreaterThan(-1);
    const cardEnd = withProposal.indexOf("</article>", cardStart);
    const card = withProposal.slice(cardStart, cardEnd);
    expect(card).toContain("Company 701");
    expect(card).toContain('data-testid="decision-proposal-interested-terms"');
    expect(card).toContain('data-testid="decision-proposal-pass-terms"');
    expect(card).not.toContain('data-testid="decision-proposal-job-');
    expect(card).toContain(panelDoorPrefix("proposal"));
  });

  it("opens the queue and panel in one navigation to /decisions?panel=<kind>:<ref>", () => {
    expect(markup).toContain(panelDoorPrefix("continue"));
    expect(markup).toContain(panelDoorPrefix("slot"));
    expect(markup).not.toContain('href="/decisions/continue/');
  });

  it("AC1: places three matched jobs between sharing and conditions, linking cards to jobs and remaining count to the tab", () => {
    const matchEntry = (n: number) => ({
      kind: "match" as const,
      ref: uuid(900 + n),
      waitingSince: new Date("2026-07-09T00:00:00Z"),
      subject: { companyName: `Company ${900 + n}`, jobTitle: `Job ${900 + n}` },
      jobId: uuid(900 + n),
      organizationId: uuid(950 + n),
      origin: "round" as const,
      proposal: null,
      round: 1,
      position: n,
      facts: { title: `Job ${900 + n}`, summary: null, published: true },
      fit: {
        salary: "fit" as const,
        workstyle: "fit" as const,
        occupation: "none" as const,
        location: "fit" as const,
      },
      draft: null,
      cardId: "5c3a7d1e-2b4f-4a6c-8d9e-0f1a2b3c4d5e",
      saved: false,
    });
    const withMatches = renderCandidateHome(
      {
        ...top,
        match: { entries: [matchEntry(1), matchEntry(2), matchEntry(3)], totalCount: 20 },
        frame: {
          entries: [
            {
              kind: "frame",
              ref: "salary",
              waitingSince: new Date("2026-07-01T00:00:00Z"),
              subject: { companyName: "", jobTitle: null },
              admittedCount: 4,
            },
          ],
          totalCount: 1,
        },
      },
      "actively_looking",
    );
    const continueAt = withMatches.indexOf('data-testid="home-kind-continue"');
    const matchAt = withMatches.indexOf('data-testid="home-kind-match"');
    const frameAt = withMatches.indexOf('data-testid="home-kind-frame"');
    expect(matchAt).toBeGreaterThan(continueAt);
    expect(frameAt).toBeGreaterThan(matchAt);
    expect(withMatches).toMatch(/data-testid="home-kind-count-match"[^>]*>20件</);
    for (const n of [1, 2, 3]) {
      expect(withMatches).toContain(`data-testid="decision-card-match-${uuid(900 + n)}"`);
    }
    expect(withMatches).not.toContain(`data-testid="decision-card-match-${uuid(904)}"`);
    const more = /<a[^>]*data-testid="home-kind-more-match"[^>]*>/.exec(withMatches)?.[0] ?? "";
    expect(more).toContain(hrefAttr(candidateDecisionsHref({ tab: "match" })));
    expect(withMatches).toContain("ほか17件 — すべて見る");
    expect(withMatches).toContain(`href="/search/${uuid(901)}"`);
    expectMatchDoorsOpenPanel(withMatches);
    expect(withMatches).toContain("すべて見る(27件)");
    // Without the loader's verdict no card names the disclosure; with
    // it, exactly the companies read true carry the line under the hands.
    expect(withMatches).not.toContain("mutual-opens");
    const named = renderCandidateHome(
      { ...top, match: { entries: [matchEntry(1), matchEntry(2)], totalCount: 2 } },
      "actively_looking",
      [],
      [],
      [],
      null,
      false,
      false,
      false,
      3,
      false,
      { [uuid(951)]: true, [uuid(952)]: false },
    );
    expect(named).toContain(`data-testid="decision-card-match-${uuid(901)}-mutual-opens"`);
    expect(named).not.toContain(`data-testid="decision-card-match-${uuid(902)}-mutual-opens"`);
    expect(named).toContain("両想いになったら氏名が開示されます。");
  });

  it("shows name disclosure only for proposals whose organization flag is true", () => {
    const LINE = 'data-testid="decision-proposal-mutual-opens"';
    const withProposals = {
      ...top,
      proposal: { entries: [proposalEntry(1), proposalEntry(2)], totalCount: 2 },
    };
    const render = (verdict: Record<string, boolean> | null) =>
      renderCandidateHome(
        withProposals,
        "actively_looking",
        [],
        [],
        [],
        null,
        false,
        false,
        false,
        3,
        false,
        verdict,
      );
    expect(render(null)).not.toContain(LINE);
    const named = render({ [uuid(701)]: true, [uuid(702)]: false });
    const cardStart = named.indexOf(`data-testid="decision-card-proposal-${uuid(701)}"`);
    const otherStart = named.indexOf(`data-testid="decision-card-proposal-${uuid(702)}"`);
    expect(cardStart).toBeGreaterThan(-1);
    expect(otherStart).toBeGreaterThan(cardStart);
    expect(named.slice(cardStart, otherStart)).toContain(LINE);
    expect(named.slice(otherStart)).not.toContain(LINE);
    expect(named).toContain("両想いになったら氏名が開示されます。");
  });

  it("shows the empty state with work history and no decisions", () => {
    const empty = renderCandidateHome(emptyTop(), undefined, [], [], [], null, true);
    expect(empty).toContain('data-testid="home-decisions-empty"');
    expect(empty).toContain("いま決めることはありません。");
    // Nothing is suggested around it. Goes in the pull request that supersedes D-086.
    expect(
      texts(parentOfTestId(parseFragment(empty), "home-decisions-empty")),
      "profile suggestions on the empty home are retired (D-086)",
    ).toEqual([
      "決めること",
      "すべて見る(0件)",
      "いま決めることはありません。",
      "判断が届くとここに並びます。",
    ]);
  });
});

const emptyTop = (): CandidateDecisionsTop => ({
  proposal: { entries: [], totalCount: 0 },
  agreement: { entries: [], totalCount: 0 },
  slot: { entries: [], totalCount: 0 },
  continue: { entries: [], totalCount: 0 },
  material: { entries: [], totalCount: 0 },
  match: { entries: [], totalCount: 0 },
  frame: { entries: [], totalCount: 0 },
  fact: { entries: [], totalCount: 0 },
});

/** The self-introduction a company asked for in a chat — keyed on the section, sourced from the chat. */
const factSuggestion = (): CandidateSuggestion => ({
  ruleKey: "question_unanswered",
  target: { sectionId: "basics" },
  factName: null,
  sourceEvent: {
    occurredAt: new Date("2026-07-03T09:00:00Z"),
    jobId: null,
    threadId: "22222222-2222-4222-8222-222222222222",
    count: 1,
  },
  sourceRef: "basics",
});

const factDecision = (suggestion = factSuggestion()): CandidateFactDecision => ({
  kind: "fact",
  ref: suggestion.sourceRef,
  waitingSince: suggestion.sourceEvent.occurredAt,
  subject: { companyName: "", jobTitle: null },
  suggestion,
});

const FACT_TEST_ID = "decision-card-fact-basics";

describe("profile facts on candidate home", () => {
  it("shows proposal and fact sections with a combined count of two and no banner", () => {
    const withProposal: CandidateDecisionsTop = {
      ...emptyTop(),
      proposal: { entries: [proposalEntry(1)], totalCount: 1 },
    };
    const markup = renderCandidateHome(
      withProposal,
      "actively_looking",
      [],
      [factDecision()],
      [],
      null,
      true,
    );
    expect(markup).toContain('data-testid="home-kind-proposal"');
    expect(markup).toContain('data-testid="home-kind-fact"');
    expect(markup.indexOf('data-testid="home-kind-proposal"')).toBeLessThan(
      markup.indexOf('data-testid="home-kind-fact"'),
    );
    expect(markup).toContain("すべて見る(2件)");
    expect(markup).not.toContain('data-testid="home-suggestions"');
    expect(markup).not.toContain('data-testid="home-decisions-empty"');
  });

  it("renders fact-only decisions with title, source, three actions and details instead of an empty state", () => {
    const markup = renderCandidateHome(
      emptyTop(),
      "actively_looking",
      [],
      [factDecision()],
      [],
      null,
      true,
    );
    expect(markup).toContain('data-testid="home-kind-fact"');
    expect(markup).toContain('data-testid="home-kind-count-fact"');
    expect(markup).toContain("すべて見る(1件)");
    expect(markup).not.toContain('data-testid="home-decisions-empty"');
    expect(markup).toContain(`data-testid="${FACT_TEST_ID}"`);
    expect(markup).toContain("Acme Ltd.からのメッセージで自己紹介を聞かれています");
    expect(markup).toContain("チャットのメッセージ");
    expect(markup).toContain("プロフィールに自己紹介が書かれていません。");
    // The self-introduction is free text: the inline path, none, later.
    expect(markup).toContain(`data-testid="${FACT_TEST_ID}-yes-inline"`);
    expect(markup).toContain("ある — その場で書く");
    expect(markup).toContain(`data-testid="${FACT_TEST_ID}-no"`);
    expect(markup).toContain(`data-testid="${FACT_TEST_ID}-later"`);
    // The door goes to the seat directly, never the panel (the frame precedent).
    expect(markup).toContain(hrefAttr(candidateDecisionDetailHref("fact", "basics")));
    expect(markup).not.toContain("panel=fact:");
  });

  it("keeps loader order for skills, languages and education and counts the hidden certificate", () => {
    // The read model's order (the fact vocabulary's priority inside one instant) is the
    // REVERSE of the refs' alphabetical order here, so any sort on the page reddens this.
    const sectionFact = (
      ruleKey: "skills_empty" | "languages_empty" | "education_empty",
      sectionId: "skills" | "languages" | "education",
    ): CandidateFactDecision =>
      factDecision({
        ...factSuggestion(),
        ruleKey,
        target: { sectionId },
        sourceRef: sectionId,
        sourceEvent: {
          ...factSuggestion().sourceEvent,
          jobId: "33333333-3333-4333-8333-333333333333",
          threadId: null,
        },
      });
    const factTop: CandidateDecisionsTop = {
      ...emptyTop(),
      fact: {
        entries: [
          sectionFact("skills_empty", "skills"),
          sectionFact("languages_empty", "languages"),
          sectionFact("education_empty", "education"),
        ],
        totalCount: 4,
      },
    };
    const markup = renderCandidateHome(factTop, "actively_looking", [], [], [], null, true);
    const at = (ref: string) => markup.indexOf(`data-testid="decision-card-fact-${ref}"`);
    expect(at("skills")).toBeGreaterThan(-1);
    expect(at("skills")).toBeLessThan(at("languages"));
    expect(at("languages")).toBeLessThan(at("education"));
    expect(at("certificates")).toBe(-1);
    expect(markup).toContain('data-testid="home-kind-more-fact"');
  });

  it("retains the empty state without facts or decisions", () => {
    const markup = renderCandidateHome(emptyTop(), "actively_looking", [], [], [], null, true);
    expect(markup).toContain('data-testid="home-decisions-empty"');
    expect(markup).not.toContain('data-testid="home-kind-fact"');
    expect(markup).not.toContain('data-testid="home-suggestions"');
  });
});

describe("candidate home guidance without assessable profile data", () => {
  it("shows guidance without decisions or profile data", () => {
    const markup = renderCandidateHome(emptyTop(), "actively_looking");
    expect(markup).toContain('data-testid="home-no-material"');
    expect(markup).toContain("プロフィールに職歴も学歴も登録されていません。");
    expect(markup).toContain("マッチングには職歴または学歴が1件以上必要です。");
    expect(markup).toContain('data-testid="home-no-material-write"');
    expect(markup).toContain('href="/profile"');
    expect(markup).not.toContain('data-testid="home-decisions-empty"');
  });

  it("shows fact decisions instead of guidance whenever present", () => {
    const markup = renderCandidateHome(emptyTop(), "actively_looking", [], [factDecision()]);
    expect(markup).not.toContain('data-testid="home-no-material"');
    expect(markup).toContain('data-testid="home-kind-fact"');
    expect(markup).not.toContain('data-testid="home-suggestions"');
  });

  it("allows education alone to reach the ordinary empty state", () => {
    const withWork = renderCandidateHome(emptyTop(), "actively_looking", [], [], [], null, true);
    expect(withWork).not.toContain('data-testid="home-no-material"');
    const newGraduate = renderCandidateHome(
      emptyTop(),
      "actively_looking",
      [],
      [],
      [],
      null,
      false,
      true,
    );
    expect(newGraduate).not.toContain('data-testid="home-no-material"');
    expect(newGraduate).toContain('data-testid="home-decisions-empty"');
    const withDecisions = renderCandidateHome(top, "actively_looking");
    expect(withDecisions).not.toContain('data-testid="home-no-material"');
  });
});

describe("candidate home guidance without a location", () => {
  const withMaterialNoLocations = (
    topData: CandidateDecisionsTop,
    factEntries: CandidateFactDecision[] = [],
  ) =>
    renderCandidateHome(topData, "actively_looking", [], factEntries, [], null, true, true, false);

  it("links to /conditions with profile data but no decisions or location", () => {
    const markup = withMaterialNoLocations(emptyTop());
    expect(markup).toContain('data-testid="home-no-locations"');
    expect(markup).toContain("希望勤務地がまだ設定されていません。");
    expect(markup).toContain('data-testid="home-no-locations-set"');
    expect(markup).toContain('href="/conditions"');
    expect(markup).not.toContain('data-testid="home-decisions-empty"');
    expect(markup).not.toContain('data-testid="home-no-material"');
  });

  it("prioritizes missing material over unset locations and offers one next step", () => {
    const markup = renderCandidateHome(
      emptyTop(),
      "actively_looking",
      [],
      [],
      [],
      null,
      false,
      false,
      false,
    );
    expect(markup).toContain('data-testid="home-no-material"');
    expect(markup).not.toContain('data-testid="home-no-locations"');
  });

  it("shows fact or other decisions instead of missing location guidance", () => {
    const markup = withMaterialNoLocations(emptyTop(), [factDecision()]);
    expect(markup).not.toContain('data-testid="home-no-locations"');
    expect(markup).toContain('data-testid="home-kind-fact"');
    expect(markup).not.toContain('data-testid="home-suggestions"');
    const withDecisions = withMaterialNoLocations(top);
    expect(withDecisions).not.toContain('data-testid="home-no-locations"');
  });

  it("uses the standard empty state with a configured location", () => {
    const markup = renderCandidateHome(emptyTop(), "actively_looking", [], [], [], null, true);
    expect(markup).not.toContain('data-testid="home-no-locations"');
    expect(markup).toContain('data-testid="home-decisions-empty"');
  });
});

const engagement = (n: number, overrides: Partial<Engagement> = {}): Engagement => ({
  jobId: uuid(600 + n),
  agreementId: null,
  companyName: `Company ${n}`,
  jobTitle: `Job ${n}`,
  via: "conversation",
  stage: "scheduling",
  nextActor: "their_agent",
  latestEventAt: new Date("2026-07-01T00:00:00Z"),
  threadId: uuid(700 + n),
  candidacyState: "applied",
  hasPendingResultInput: false,
  hasCancelledInterview: false,
  ...overrides,
});

function expectGoneJobSilence() {
  const gone = renderCandidateHome(top, "actively_looking", [engagement(6, { jobTitle: null })]);
  expect(gone).not.toContain("合意した条件");
  expect(gone).toContain(`href="/engagements/${uuid(606)}"`);
}

function expectInterestOriginNextStep() {
  const withInterest = renderCandidateHome(top, "actively_looking", [
    engagement(4, { via: "interest", threadId: null }),
  ]);
  expect(withInterest).toContain("両想いが成立。面談枠のすり合わせを始めます");
  expect(withInterest).not.toContain("面談枠のすり合わせ中。先方の返答待ちです");
}

function expectEmptyBoardSearchLink(empty: string) {
  expect(empty).toContain('data-testid="home-board-empty-search-link"');
  expect(empty).toContain('href="/search"');
  expect(empty).toContain("求人を探す");
}

describe("candidate home active engagements", () => {
  const markup = renderCandidateHome(top, "actively_looking", [
    engagement(1, { stage: "meeting", nextActor: "you" }),
    engagement(2, { stage: "scheduling" }),
    engagement(3, { stage: "scheduling" }),
  ]);

  it("shows the total and stage counts in JOURNEY_STAGE_ORDER", () => {
    expect(markup).toContain('data-testid="home-board"');
    expect(markup).toContain('data-testid="home-board-count"');
    expect(markup).toContain("3件");
    const schedulingAt = markup.indexOf('data-testid="home-stage-scheduling"');
    const meetingAt = markup.indexOf('data-testid="home-stage-meeting"');
    expect(schedulingAt).toBeGreaterThan(-1);
    expect(meetingAt).toBeGreaterThan(schedulingAt);
    expect(markup).not.toContain('data-testid="home-stage-awaiting"');
    // Stage label copy is covered by the shared label module; this pins structure only.
    expect(markup).toContain('data-testid="home-stage-count-scheduling"');
  });

  it("links company, job, emphasized next actor and update time to /engagements/:jobId", () => {
    expect(markup).toContain(`href="/engagements/${uuid(601)}"`);
    expect(markup).toContain("次: 自分");
    expect(markup).toContain("次: 先方の代理人AI");
    expect(markup).toContain("更新:");
  });

  it("uses agreed terms and links to the agreement chat instead of a job (D-061)", () => {
    const onTerms = renderCandidateHome(top, "actively_looking", [
      engagement(5, {
        jobId: null,
        agreementId: uuid(805),
        jobTitle: null,
        threadId: uuid(705),
      }),
    ]);
    expect(onTerms).toContain(`data-testid="home-engagement-${uuid(805)}"`);
    expect(onTerms).toContain(`href="/conversations/${uuid(705)}"`);
    expect(onTerms).toContain(`data-testid="home-engagement-agreed-terms-${uuid(805)}"`);
    expect(onTerms).toContain("合意した条件");
    expect(onTerms).not.toContain("/engagements/null");
    // A gone job keeps its own silence: no title line, no agreed-terms word.
    expectGoneJobSilence();
  });

  it("shares the nextWhat description with nextbox", () => {
    expect(markup).toContain(`data-testid="home-engagement-nextwhat-${uuid(601)}"`);
    // Assert the shared next-step projection for both actor combinations.
    expect(markup).toContain("確定した面談に参加します");
    expect(markup).toContain("面談枠のすり合わせ中。先方の返答待ちです");
    // Interest-origin scheduling uses the mutual-interest-specific next step.
    expectInterestOriginNextStep();
  });

  it("prompts for pending continuation after interviews on agreements and jobs without changing answered wording", () => {
    const awaiting = { stage: "awaiting" as const, nextActor: "you" as const };
    const onTerms = renderCandidateHome(top, "actively_looking", [
      engagement(7, {
        ...awaiting,
        jobId: null,
        agreementId: uuid(807),
        jobTitle: null,
        threadId: uuid(707),
        hasPendingResultInput: true,
      }),
    ]);
    expect(onTerms).toContain(`data-testid="home-engagement-nextwhat-${uuid(807)}"`);
    expect(onTerms).toContain("この選考を続けるか答えましょう");
    const onJob = renderCandidateHome(top, "actively_looking", [
      engagement(8, { ...awaiting, hasPendingResultInput: true }),
    ]);
    expect(onJob).toContain("この選考を続けるか答えましょう");
    // Another reply after recording the interview result: the base table's own copy stands.
    const recorded = renderCandidateHome(top, "actively_looking", [
      engagement(9, { ...awaiting, hasPendingResultInput: false }),
    ]);
    expect(recorded).not.toContain("この選考を続けるか答えましょう");
    expect(recorded).toContain("面談を終えました。届いている確認への返答は自分の番です");
  });

  it("shows offer guidance on jobs and agreed terms without claiming the person owes a reply", () => {
    const offered = { candidacyState: "offered", stage: "awaiting", nextActor: "you" } as const;
    const board = renderCandidateHome(top, "actively_looking", [
      engagement(1, { ...offered, threadId: null }),
      engagement(2, { ...offered, jobId: null, jobTitle: null, agreementId: uuid(802) }),
      engagement(3, { ...offered, candidacyState: "accepted", nextActor: "their_agent" }),
    ]);
    expect(board).toContain(`href="/engagements/${uuid(601)}"`);
    expect(board).toContain(`href="/conversations/${uuid(702)}"`);
    expect(board).not.toContain("次: 自分");
    expect(board).not.toContain(jaTestInstance().t("decisions:stage.awaiting"));
    expect(board).toContain(jaTestInstance().t("engagements:offer.accepted"));
    expect(board.split(jaTestInstance().t("engagements:offer.reply"))).toHaveLength(3);
  });

  it("shows canceled interviews under scheduling with the same pending dates message as the room", () => {
    const markup = renderCandidateHome(top, "actively_looking", [
      engagement(10, {
        stage: "scheduling",
        nextActor: "their_agent",
        via: "apply",
        threadId: null,
        hasCancelledInterview: true,
      }),
    ]);
    expect(markup).toContain('data-testid="home-stage-scheduling"');
    expect(markup).not.toContain('data-testid="home-stage-screening"');
    expect(markup).toContain(`data-testid="home-engagement-nextwhat-${uuid(610)}"`);
    expect(markup).toContain("次の候補日が会社から届くのを待っています");
    expect(markup).not.toContain("面談枠のすり合わせ中。先方の返答待ちです");
    expect(markup).not.toContain("書類選考");
  });

  it("enables two columns with --home-cols", () => {
    expect(markup).toContain("--home-cols:minmax(560px,1fr) minmax(0,420px)");
  });

  it("matches the mock empty state text", () => {
    const empty = renderCandidateHome(top, "actively_looking", []);
    expect(empty).toContain('data-testid="home-board-empty"');
    expect(empty).toContain("まだありません。");
    expect(empty).toContain("両想いになった企業や選考中の企業がここに並びます。");
    expectEmptyBoardSearchLink(empty);
  });
});

describe("board update times in the effective zone", () => {
  // The instant is 19:00 JST; SSR falls back to UTC when no stored zone exists.
  const board = [engagement(1, { latestEventAt: new Date("2026-08-01T10:00:00.000Z") })];

  it("shows updates at 19:00 in saved Asia/Tokyo instead of 10:00 UTC", () => {
    const markup = renderCandidateHome(top, "actively_looking", board, [], [], "Asia/Tokyo");
    expect(markup).toContain("2026/08/01 19:00");
    expect(markup).not.toContain("2026/08/01 10:00");
  });

  it("uses 10:00 UTC for server rendering without a saved zone", () => {
    const markup = renderCandidateHome(top, "actively_looking", board, [], [], null);
    expect(markup).toContain("2026/08/01 10:00");
    expect(markup).not.toContain("2026/08/01 19:00");
  });
});

const endedEntry = (n: number, overrides: Partial<EndedEngagement> = {}): EndedEngagement => ({
  jobId: uuid(600 + n),
  agreementId: null,
  threadId: null,
  companyName: `Company ${n}`,
  jobTitle: `Job ${n}`,
  endState: "withdrawn",
  endedAt: new Date("2026-07-05T00:00:00Z"),
  ...overrides,
});

describe("candidate home ended engagements", () => {
  const activeBoard = [
    engagement(1, { stage: "meeting", nextActor: "you" }),
    engagement(2, { stage: "scheduling" }),
    engagement(3, { stage: "scheduling" }),
  ];
  const markup = renderCandidateHome(
    top,
    "actively_looking",
    activeBoard,
    [],
    [endedEntry(11, { endState: "withdrawn" }), endedEntry(12, { endState: "declined" })],
  );

  it("nests h4 cards below h3 stages without additional h2 headings", () => {
    const stageAt = markup.indexOf('data-testid="home-stage-scheduling"');
    const stage = markup.slice(stageAt, markup.indexOf("</section>", stageAt));
    expect(stage).toContain("<h3 ");
    expect(stage).toContain("<h4 ");
    expect(stage.indexOf("<h3 ")).toBeLessThan(stage.indexOf("<h4 "));
    expect(stage).not.toContain("<h2");
    const endedAt = markup.indexOf('data-testid="home-board-ended"');
    const ended = markup.slice(endedAt, markup.indexOf("</details>", endedAt));
    expect(ended).toContain("<h4 ");
    expect(ended).not.toContain("<h2");
    expect(ended).not.toContain("<h3");
  });

  it("places two ended engagements in a collapsed details section at the bottom of the board", () => {
    expect(markup).toContain('data-testid="home-board-ended"');
    expect(markup).toContain("終わった件(2)");
    // Ended engagements remain collapsed by default.
    expect(markup).not.toContain('open=""');
    // The ended lane follows all four active stages.
    const lastStageAt = markup.indexOf('data-testid="home-stage-meeting"');
    expect(markup.indexOf('data-testid="home-board-ended"')).toBeGreaterThan(lastStageAt);
  });

  it("links the entire company, job, StateChip and date row to /engagements/:jobId", () => {
    expect(markup).toContain(`data-testid="home-ended-${uuid(611)}"`);
    expect(markup).toContain(`href="/engagements/${uuid(611)}"`);
    expect(markup).toContain("Company 11");
    expect(markup).toContain("Job 11");
    // Ended chips use candidacy status from the pipeline catalog.
    expect(markup).toContain(`data-testid="home-ended-state-${uuid(611)}"`);
    expect(markup).toContain("辞退");
    expect(markup).toContain("見送り");
  });

  it("links ended agreed terms to the agreement chat (D-061)", () => {
    const onTerms = renderCandidateHome(
      top,
      "actively_looking",
      activeBoard,
      [],
      [
        endedEntry(13, {
          jobId: null,
          agreementId: uuid(813),
          threadId: uuid(713),
          jobTitle: null,
          endState: "withdrawn",
        }),
      ],
    );
    expect(onTerms).toContain(`data-testid="home-ended-${uuid(813)}"`);
    expect(onTerms).toContain(`href="/conversations/${uuid(713)}"`);
    expect(onTerms).toContain(`data-testid="home-ended-agreed-terms-${uuid(813)}"`);
    expect(onTerms).toContain("合意した条件");
    expect(onTerms).not.toContain("/engagements/null");
  });

  it("keeps ended engagements outside the four active stages and totals", () => {
    const withoutEnded = renderCandidateHome(top, "actively_looking", activeBoard);
    // Ended records must not change active counts or stage sections.
    for (const probe of [
      'data-testid="home-board-count"',
      'data-testid="home-stage-scheduling"',
      'data-testid="home-stage-count-scheduling"',
      'data-testid="home-stage-meeting"',
    ]) {
      expect(markup).toContain(probe);
      expect(withoutEnded).toContain(probe);
    }
    expect(markup).toContain(">3件<");
    // Candidacy end states must not leak into journey-stage vocabulary.
    expect(markup).not.toContain('data-testid="home-stage-awaiting"');
    expect(markup).not.toContain('data-testid="home-stage-screening"');
  });

  it("omits ended headings and sections without rows", () => {
    const empty = renderCandidateHome(top, "actively_looking", activeBoard);
    expect(empty).not.toContain('data-testid="home-board-ended"');
    expect(empty).not.toContain("終わった件");
    expect(empty).not.toContain("<details");
  });

  it("uses the existing converted StateChip label and tone", () => {
    const converted = renderCandidateHome(
      top,
      "actively_looking",
      activeBoard,
      [],
      [endedEntry(13, { endState: "converted" })],
    );
    expect(converted).toContain("成約");
  });

  it("keeps ended details accessible alongside an empty active board", () => {
    const markup = renderCandidateHome(top, "actively_looking", [], [], [endedEntry(14)]);
    expect(markup).toContain('data-testid="home-board-empty"');
    expect(markup).toContain('data-testid="home-board-ended"');
    expect(markup).toContain("終わった件(1)");
  });
});

const staffShell = {
  email: "staff@example.com",
  isAdmin: false,
  isEvaluator: false,
  // The ledger total (`countOpenDecisionsFor`) — the seeAll count. Larger than
  // the previewed entries to pin that seeAll shows the ledger, not the window.
  decisionCount: 6,
  matchingPaused: false,
};

const addressee = { personId: uuid(900), name: "Staff One" };

const replyEntry = (n: number) => ({
  kind: "reply" as const,
  ref: uuid(800 + n),
  waitingSince: new Date("2026-07-01T00:00:00Z"),
  jobId: uuid(820 + n),
  addressees: [addressee] as const,
  subject: { candidateName: `Taro ${n}`, personId: null, jobTitle: "Backend Engineer" },
  latestMessageAt: new Date("2026-07-01T00:00:00Z"),
  preview: `hello ${n}`,
});

const scheduleEntry = (n: number) => ({
  kind: "schedule" as const,
  ref: uuid(860 + n),
  waitingSince: new Date("2026-07-02T00:00:00Z"),
  jobId: uuid(880 + n),
  addressees: [addressee] as const,
  subject: { candidateName: `Hanako ${n}`, personId: null, jobTitle: "SRE" },
  slots: [{ slotId: uuid(890 + n), startsAt: new Date("2026-08-01T02:00:00Z"), endsAt: null }],
});

// Standing decisions of two kinds; `staffTop` puts each under its kind.
const staffEntries = [
  scheduleEntry(1),
  replyEntry(1),
  replyEntry(2),
  replyEntry(3),
] as unknown as EmployerDecision[];

// Fixtures cover all three board groups, stall facts, pending decisions,
// owners, addressees, and the oldest waiting decision.
// The wire shape: display-resolved chips — a name + presigned
// avatar URL, never a personId.
const mashiba = { name: "Minato Mashiba", avatarUrl: null };
const hoshino = { name: "Ao Hoshino", avatarUrl: null };
const board: BoardJobView[] = [
  {
    jobId: uuid(700),
    title: "Founding Engineer",
    published: true,
    group: "moving",
    activeCandidacyCount: 3,
    pendingDecisionCount: 1,
    oldestDecisionWaitingDays: 1,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [],
    staleDecisionAddressees: [],
    owners: [mashiba],
    peopleCount: 2,
    lastActivityAt: new Date("2026-07-10T00:00:00Z"),
    stall: null,
  },
  {
    jobId: uuid(701),
    title: "Draft Role",
    published: false,
    group: "preparing",
    activeCandidacyCount: 0,
    pendingDecisionCount: 0,
    oldestDecisionWaitingDays: null,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [],
    staleDecisionAddressees: [],
    owners: null,
    peopleCount: 0,
    lastActivityAt: null,
    stall: null,
  },
  {
    jobId: uuid(702),
    title: "Stuck Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 2,
    pendingDecisionCount: 2,
    oldestDecisionWaitingDays: 4,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [{ kind: "advance", count: 2 }],
    staleDecisionAddressees: [mashiba],
    owners: [mashiba],
    peopleCount: 0,
    lastActivityAt: new Date("2026-06-25T00:00:00Z"),
    stall: { days: 15, stage: "applied" },
  },
  {
    // Multiple addressees retain the read-model order in the rendered sentence.
    jobId: uuid(703),
    title: "Decision-wait Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 1,
    pendingDecisionCount: 1,
    oldestDecisionWaitingDays: 4,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [{ kind: "advance", count: 1 }],
    staleDecisionAddressees: [mashiba, hoshino],
    owners: [mashiba, hoshino],
    peopleCount: 0,
    lastActivityAt: new Date("2026-07-09T00:00:00Z"),
    stall: null,
  },
  {
    // A stall without a stage shows only its duration; absent owners produce no chip.
    jobId: uuid(706),
    title: "Quiet Outreach Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 0,
    pendingDecisionCount: 0,
    oldestDecisionWaitingDays: null,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [],
    staleDecisionAddressees: [],
    owners: null,
    peopleCount: 0,
    lastActivityAt: null,
    stall: { days: 20, stage: null },
  },
  {
    // The oldest decision has one addressee while another decision is unroutable.
    jobId: uuid(707),
    title: "Unroutable Wait Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 1,
    pendingDecisionCount: 2,
    oldestDecisionWaitingDays: 5,
    unroutableDecisionCount: 1,
    staleDecisionKindCounts: [{ kind: "advance", count: 2 }],
    staleDecisionAddressees: [mashiba],
    owners: [mashiba],
    peopleCount: 0,
    lastActivityAt: new Date("2026-07-05T00:00:00Z"),
    stall: null,
  },
  {
    // An unrouted oldest decision uses dedicated copy and the shared brief link.
    jobId: uuid(709),
    title: "Unrouted Oldest Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 1,
    pendingDecisionCount: 1,
    oldestDecisionWaitingDays: 6,
    unroutableDecisionCount: 1,
    staleDecisionKindCounts: [{ kind: "schedule", count: 1 }],
    staleDecisionAddressees: [],
    owners: null,
    peopleCount: 0,
    lastActivityAt: new Date("2026-07-01T00:00:00Z"),
    stall: null,
  },
  {
    // Two stale kinds exercise the separator join in the read model's order.
    jobId: uuid(710),
    title: "Two-kind Wait Role",
    published: true,
    group: "attention",
    activeCandidacyCount: 2,
    pendingDecisionCount: 3,
    oldestDecisionWaitingDays: 7,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [
      { kind: "schedule", count: 1 },
      { kind: "advance", count: 2 },
    ],
    staleDecisionAddressees: [hoshino],
    owners: [hoshino],
    peopleCount: 0,
    lastActivityAt: new Date("2026-07-02T00:00:00Z"),
    stall: null,
  },
];

/** Extracts one job card through the next card boundary or end of markup. */
function boardCardOf(markup: string, jobId: string): string {
  const marker = `data-testid="home-board-job-${jobId}"`;
  const start = markup.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = markup.indexOf('data-testid="home-board-job-', start + marker.length);
  const cardBoundary = next === -1 ? undefined : next;
  return markup.slice(start, cardBoundary);
}

/** The per-kind top read as the loader hands it: the entries bucketed by kind, each kind's total = its entries unless stated. */
function staffTop(
  entries: readonly EmployerDecision[],
  totals: Partial<Record<EmployerDecisionKind, number>> = {},
): EmployerDecisionsTop {
  const empty = () => ({ entries: [], totalCount: 0 });
  const top = {
    schedule: empty(),
    reply: empty(),
    advance: empty(),
    evaluate: empty(),
    matched: empty(),
  } as unknown as Record<EmployerDecisionKind, { entries: EmployerDecision[]; totalCount: number }>;
  for (const entry of entries) top[entry.kind].entries.push(entry);
  for (const kind of EMPLOYER_DECISION_KINDS) {
    top[kind].totalCount = totals[kind] ?? top[kind].entries.length;
  }
  return top as unknown as EmployerDecisionsTop;
}

function renderStaffHome(options: {
  entries?: EmployerDecision[];
  totals?: Partial<Record<EmployerDecisionKind, number>>;
  decisionCount?: number;
  board?: BoardJobView[] | null;
  weekConsidered?: number | null;
  isEvaluator?: boolean;
  dayOneHref?: "/company" | "/jobs/new" | null;
  matchingPaused?: boolean;
  /** What the loader spread in for `homeStatusStripPoint`; absent = no key in the data. */
  stripData?: Readonly<Record<string, unknown>>;
}): string {
  const props = {
    shell: {
      name: "Hiring Staff",
      orgName: "Example Corp",
      editionNavItems: [],
      onboarded: true,
      avatarUrl: null,
      ...staffShell,
      decisionCount: options.decisionCount ?? staffShell.decisionCount,
      isEvaluator: options.isEvaluator ?? false,
      matchingPaused: options.matchingPaused ?? false,
    },
    top: staffTop(options.entries ?? staffEntries, options.totals),
    advanceVerdicts: {},
    board: options.board === undefined ? board : options.board,
    weekConsidered: options.weekConsidered ?? null,
    dayOneHref: options.dayOneHref ?? null,
    ...(options.stripData === undefined ? {} : { [homeStatusStripPoint.id]: options.stripData }),
  };
  const Stub = createRoutesStub([
    { path: "/org", Component: () => <StaffHomeContent {...props} /> },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/org"]} />
    </I18nextProvider>,
  );
}

describe("staff home heading levels", () => {
  it("nests h4 card titles below h3 board groups without additional h2 headings", () => {
    const markup = renderStaffHome({});
    const groupAt = markup.indexOf('data-testid="home-board-group-');
    expect(groupAt).toBeGreaterThan(-1);
    const group = markup.slice(groupAt, markup.indexOf("</section>", groupAt));
    expect(group).toContain("<h3 ");
    expect(group).toContain("<h4 ");
    expect(group.indexOf("<h3 ")).toBeLessThan(group.indexOf("<h4 "));
    expect(group).not.toContain("<h2");
  });
});

function expectUnpausedEmptyFace() {
  const open = renderStaffHome({ entries: [], decisionCount: 0 });
  expect(open).toContain('data-testid="home-decisions-empty"');
  expect(open).not.toContain('data-testid="home-kind-matched"');
}

function expectNoRemediationWhenRouted(markup: string) {
  const routed = boardCardOf(markup, uuid(703));
  expect(routed).not.toContain("宛先が未設定の判断があります");
  expect(routed).not.toContain(`href="/jobs/${uuid(703)}/brief"`);
}

describe("staff home decisions and job board", () => {
  const tStaff = jaTestInstance().t;
  const markup = renderStaffHome({});

  it("orders populated sections by kind with counts and tab links and no card type chips", () => {
    const scheduleAt = markup.indexOf('data-testid="home-kind-schedule"');
    const replyAt = markup.indexOf('data-testid="home-kind-reply"');
    expect(scheduleAt).toBeGreaterThan(-1);
    expect(replyAt).toBeGreaterThan(scheduleAt);
    expect(markup).toContain(`decision-card-schedule-${uuid(861)}`);
    expect(markup).toContain('data-testid="home-kind-count-reply"');
    expect(markup).toContain(tStaff("home:staffHome.kindCount", { kindCount: "3" }) as string);
    for (const kind of ["advance", "evaluate", "matched"]) {
      expect(markup).not.toContain(`data-testid="home-kind-${kind}"`);
    }
    // The section's heading names the kind: no chip on the card, no flat list.
    expect(markup).not.toContain('data-testid="decision-kind-chip"');
    // Goes in the pull request that supersedes D-090.
    const zone = childElements(byTestId(parseFragment(markup), "home-decisions"));
    expect(
      zone.map((part) => attr(part, "data-testid") ?? part.tagName),
      "the one list over every kind on the company home is retired (D-090)",
    ).toEqual(["div", "home-kind-schedule", "home-kind-reply"]);
    // A kind with more than its shown three carries the door to its own tab.
    const more = renderStaffHome({ totals: { reply: 5 } });
    const link = /<a[^>]*data-testid="home-kind-more-reply"[^>]*>/.exec(more)?.[0] ?? "";
    expect(link).toContain('href="/org/decisions?tab=reply"');
    expect(more).toContain(tStaff("home:staffHome.moreOfKind", { restCount: "2" }) as string);
    expect(more).not.toContain('data-testid="home-kind-more-schedule"');
  });

  it("places matched candidates after decisions awaiting a response", () => {
    const matched = {
      kind: "matched",
      ref: uuid(881),
      waitingSince: new Date("2026-07-06T00:00:00Z"),
      jobId: uuid(621),
      addressees: [{ personId: uuid(1), name: "Hana Recruiter" }],
      subject: { candidateName: "Taro Candidate", personId: uuid(777), jobTitle: "SRE" },
      identified: true,
      origin: { kind: "matched", at: new Date("2026-07-06T00:00:00Z") },
      interestArrivedAt: null,
      note: null,
      fit: { salary: "fit", workstyle: "none", occupation: "none", location: "fit" },
    } as unknown as EmployerDecision;
    const withMatched = renderStaffHome({ entries: [...staffEntries, matched] });
    const replyAt = withMatched.indexOf('data-testid="home-kind-reply"');
    const matchedAt = withMatched.indexOf('data-testid="home-kind-matched"');
    expect(matchedAt).toBeGreaterThan(replyAt);
    expect(withMatched).toContain(`decision-card-matched-${uuid(881)}`);
  });

  it("shows each job's candidate count on its board card", () => {
    const card = boardCardOf(markup, uuid(700));
    expect(card).toContain(`data-testid="home-board-people-${uuid(700)}"`);
    expect(card).toContain(tStaff("home:staffHome.boardPeople", { peopleCount: "2" }) as string);
  });

  it("retains the paused matched section without counts or cards and leaves other sections unchanged", () => {
    const paused = renderStaffHome({ matchingPaused: true });
    expect(paused).toContain('data-testid="home-kind-matched"');
    expect(paused).not.toContain('data-testid="home-kind-count-matched"');
    expect(paused).not.toContain("decision-card-matched-");
    // The section stands last, after the kinds where someone is waiting.
    expect(paused.indexOf('data-testid="home-kind-reply"')).toBeLessThan(
      paused.indexOf('data-testid="home-kind-matched"'),
    );
    expect(paused).toContain('data-testid="home-kind-schedule"');
    expect(paused).toContain('data-testid="home-kind-count-schedule"');
  });

  it("shows only the paused section rather than an empty state without other decisions", () => {
    const paused = renderStaffHome({ entries: [], decisionCount: 0, matchingPaused: true });
    expect(paused).not.toContain('data-testid="home-decisions-empty"');
    expect(paused).toContain('data-testid="home-kind-matched"');
    // Not paused, nothing standing: today's empty face.
    expectUnpausedEmptyFace();
  });

  it("omits null candidate counts on paused boards while retaining other rows", () => {
    const folded = renderStaffHome({
      matchingPaused: true,
      board: board.map((job) => ({ ...job, peopleCount: null })),
    });
    const card = boardCardOf(folded, uuid(700));
    expect(card).not.toContain(`data-testid="home-board-people-${uuid(700)}"`);
    expect(card).toContain(`data-testid="home-board-pending-${uuid(700)}"`);
    expect(card).toContain(`data-testid="home-board-owners-${uuid(700)}"`);
  });

  it("R6: opens candidate links and person chips in /org?panel=<personId> instead of navigating to decisions", () => {
    const personId = uuid(777);
    const withPerson = {
      ...staffEntries[1],
      kind: "advance",
      ref: uuid(851),
      state: "applied",
      doneSlot: null,
      subject: { candidateName: "Taro Candidate", personId, jobTitle: "SRE" },
    } as unknown as EmployerDecision;
    const hosted = renderStaffHome({ entries: [withPerson] });
    const open = /<a[^>]*data-testid="decision-open"[^>]*>/.exec(hosted)?.[0] ?? "";
    expect(open).toContain(`href="/org?panel=${personId}"`);
    expect(hosted).toContain('data-testid="person-ref-chip"');
    expect(hosted).not.toContain("/decisions?panel=");
    expect(hosted).not.toContain('data-testid="decision-detail-link"');
  });

  it("uses shell.decisionCount for the complete view link rather than the visible subset", () => {
    expect(markup).toContain(tStaff("home:staffHome.seeAll", { total: "6" }) as string);
    expect(/<a[^>]*data-testid="home-see-all"[^>]*>/.exec(markup)?.[0]).toContain(
      'href="/org/decisions"',
    );
    expect(markup).not.toContain('data-testid="home-kind-more-');
  });

  it("expands standalone text targets for coarse pointers without changing inline setup links (D-212)", () => {
    const tagOf = (testId: string) =>
      new RegExp(`<a[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0] ?? "";
    for (const id of ["home-see-all", "home-board-all"]) {
      expect(tagOf(id)).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
      expect(tagOf(id)).toMatch(/class="[^"]*\binline-flex\b/);
    }
    // The status row is one flex link already; only the hit box joins.
    expect(tagOf("home-report-link")).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(tagOf("home-report-link")).toMatch(/class="[^"]*\bflex\b/);
    // The board title: a flex box that holds the min-size, the ::after pane
    // still stretching across the card.
    const title = tagOf(`home-board-job-${uuid(707)}`);
    expect(title).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(title).toMatch(/class="[^"]*\bflex\b/);
    expect(title).not.toMatch(/class="[^"]*\bblock\b/);
    expect(title).toMatch(/class="[^"]*\bafter:absolute\b/);
    // The unroutable note's door sits inside a sentence: no hit box (WCAG 2.5.8).
    const card = boardCardOf(markup, uuid(707));
    const inText = new RegExp(`<a[^>]*href="/jobs/${uuid(707)}/brief"[^>]*>`).exec(card)?.[0] ?? "";
    expect(inText).toMatch(/class="[^"]*\binline-link\b/);
    expect(inText).not.toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(inText).not.toMatch(/class="[^"]*\binline-flex\b/);
  });

  it("shows only published jobs, remaining scout capacity and reports in the status row", () => {
    expect(markup).toContain('data-testid="home-status-strip"');
    expect(markup).toContain('data-testid="home-published-count"');
    expect(markup).toContain(
      tStaff("home:staffHome.publishedJobsValue", { publishedCount: "7" }) as string,
    );
    // The send quota retired as a concept with active outreach (ADR-0135).
    expect(markup).not.toContain('data-testid="home-conversation-remaining"');
    expect(markup).toContain('data-testid="home-report-link"');
    // The status strip uses the same canonical report route as navigation.
    const reportLink = /<a[^>]*data-testid="home-report-link"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(reportLink).toContain('href="/report"');
    // The WHOLE row is the link: the published count sits INSIDE the anchor,
    // and the copy stays the destination verb (never an arrival claim).
    const linkStart = markup.indexOf(reportLink);
    const linkBody = markup.slice(linkStart, markup.indexOf("</a>", linkStart));
    expect(linkBody).toContain('data-testid="home-published-count"');
    expect(linkBody).toContain(tStaff("home:staffHome.reportLink") as string);
    expect(markup).not.toContain('href="/analytics"');
    expect(markup).not.toContain("今週の検討");
  });

  it("shows three board groups with active and pending decision counts", () => {
    expect(markup).toContain('data-testid="home-board"');
    expect(markup).toContain('data-testid="home-board-group-attention"');
    expect(markup).toContain('data-testid="home-board-group-moving"');
    expect(markup).toContain('data-testid="home-board-group-preparing"');
    expect(markup).toContain(tStaff("home:staffHome.boardActive", { activeCount: "3" }) as string);
    expect(markup).toContain(`data-testid="home-board-pending-${uuid(700)}"`);
    expect(markup).toContain(
      tStaff("home:staffHome.boardPendingDecisions", { pendingCount: "1" }) as string,
    );
    expect(markup).toContain(`href="/jobs/${uuid(700)}"`);
  });

  it("shows elapsed days and blocked stage only for stalled jobs", () => {
    expect(markup).toContain(`data-testid="home-board-stall-${uuid(702)}"`);
    expect(markup).toContain(
      tStaff("home:staffHome.boardStallDays", { stallDays: "15" }) as string,
    );
    expect(markup).toContain(
      tStaff("home:staffHome.boardStallStage", {
        stage: tStaff("pipeline:candidacyState.applied"),
      }) as string,
    );
    // The line opens with a drawn mark that assistive technology skips.
    expect(markup).toMatch(
      new RegExp(`data-testid="home-board-stall-${uuid(702)}"><svg[^>]*aria-hidden="true"`),
    );
    // A moving job must not receive a fabricated stall warning.
    expect(markup).not.toContain(`data-testid="home-board-stall-${uuid(700)}"`);
  });

  it("lists longest wait, counts by kind and distinct recipients in structured rows", () => {
    const card = boardCardOf(markup, uuid(703));
    expect(card).toContain(`data-testid="home-board-decision-wait-${uuid(703)}"`);
    expect(card).toMatch(
      new RegExp(`data-testid="home-board-decision-wait-${uuid(703)}"><svg[^>]*aria-hidden="true"`),
    );
    // Max elapsed days + per-kind stale counts, straight from the read model.
    expect(card).toContain(
      tStaff("home:staffHome.boardDecisionWaiting", {
        waitingDays: "4",
        kindCounts: tStaff("home:staffHome.boardDecisionWaitingKindCount", {
          kind: tStaff("staffDecisions:kind.advance") as string,
          kindCount: "1",
        }),
      }) as string,
    );
    const namesAt = card.indexOf(`data-testid="home-board-decision-names-${uuid(703)}"`);
    expect(namesAt).toBeGreaterThan(-1);
    const namesArea = card.slice(namesAt);
    expect(namesArea.match(/data-testid="person-chip"/g)).toHaveLength(2);
    expect(namesArea.match(/data-testid="person-chip-initial"/g)).toHaveLength(2);
    expect(namesArea).toContain(mashiba.name);
    expect(namesArea).toContain(hoshino.name);
    expect(namesArea).not.toContain("さん");
    // The retired natural-sentence template must remain unreachable.
    expect(markup).not.toContain("の番で");
    // Two stale kinds join through the separator key, in the read model's
    // canonical order (schedule before advance), one figure per kind.
    const twoKinds = boardCardOf(markup, uuid(710));
    expect(twoKinds).toContain(
      tStaff("home:staffHome.boardDecisionWaiting", {
        waitingDays: "7",
        kindCounts: [
          tStaff("home:staffHome.boardDecisionWaitingKindCount", {
            kind: tStaff("staffDecisions:kind.schedule") as string,
            kindCount: "1",
          }),
          tStaff("home:staffHome.boardDecisionWaitingKindCount", {
            kind: tStaff("staffDecisions:kind.advance") as string,
            kindCount: "2",
          }),
        ].join(tStaff("home:staffHome.boardDecisionWaitingKindSeparator") as string),
      }) as string,
    );
    // A stalled-stage warning is the sole evidence line.
    expect(markup).not.toContain(`data-testid="home-board-decision-wait-${uuid(702)}"`);
  });

  it("omits name spans and links the brief with an unset notice for wholly unassigned delays", () => {
    const card = boardCardOf(markup, uuid(709));
    expect(card).toContain(`data-testid="home-board-decision-wait-${uuid(709)}"`);
    expect(card).toContain(
      tStaff("home:staffHome.boardDecisionWaiting", {
        waitingDays: "6",
        kindCounts: tStaff("home:staffHome.boardDecisionWaitingKindCount", {
          kind: tStaff("staffDecisions:kind.schedule") as string,
          kindCount: "1",
        }),
      }) as string,
    );
    expect(card).toContain("宛先が未設定の判断があります");
    expect(card).toContain(tStaff("home:staffHome.boardUnroutableLink") as string);
    expect(card).toContain(`href="/jobs/${uuid(709)}/brief"`);
    // An unrouted decision must not invent an addressee name.
    expect(card).not.toContain(`data-testid="home-board-decision-names-${uuid(709)}"`);
  });

  it("shows labelled owner chips across groups only when assigned", () => {
    // Owners appear consistently across attention and moving groups.
    for (const n of [700, 703]) {
      expect(markup).toContain(`data-testid="home-board-owners-${uuid(n)}"`);
    }
    // The label is a bare word; the names are chips, never a joined sentence.
    const card = boardCardOf(markup, uuid(703));
    const ownersAt = card.indexOf(`data-testid="home-board-owners-${uuid(703)}"`);
    expect(ownersAt).toBeGreaterThan(-1);
    const ownersArea = card.slice(
      ownersAt,
      card.indexOf(`data-testid="home-board-pending-${uuid(703)}"`),
    );
    expect(ownersArea).toContain(tStaff("home:staffHome.boardOwnersLabel") as string);
    expect(ownersArea.match(/data-testid="person-chip"/g)).toHaveLength(2);
    expect(ownersArea).toContain(mashiba.name);
    expect(ownersArea).toContain(hoshino.name);
    expect(ownersArea).not.toContain("さん");
    // Null owners produce no chip or invented destination.
    expect(markup).not.toContain(`data-testid="home-board-owners-${uuid(701)}"`);
    expect(markup).not.toContain(`data-testid="home-board-owners-${uuid(706)}"`);
  });

  it("shows the draft note for pending jobs", () => {
    expect(markup).toContain(tStaff("home:staffHome.boardDraftNote") as string);
  });

  it("combines counts and shows both names and missing-recipient guidance for mixed delays", () => {
    const card = boardCardOf(markup, uuid(707));
    expect(card).toContain(`data-testid="home-board-unroutable-${uuid(707)}"`);
    // Both stale rows count into one kind figure; the resolved name renders
    // without a separator.
    expect(card).toContain(
      tStaff("home:staffHome.boardDecisionWaiting", {
        waitingDays: "5",
        kindCounts: tStaff("home:staffHome.boardDecisionWaitingKindCount", {
          kind: tStaff("staffDecisions:kind.advance") as string,
          kindCount: "2",
        }),
      }) as string,
    );
    expect(card).toContain(`data-testid="home-board-decision-names-${uuid(707)}"`);
    expect(card).toContain(mashiba.name);
    expect(card).toContain("宛先が未設定の判断があります");
    expect(card).toContain(tStaff("home:staffHome.boardUnroutableLink") as string);
    expect(card).toContain(`href="/jobs/${uuid(707)}/brief"`);
    // Routed decisions need no unroutable remediation note.
    expectNoRemediationWhenRouted(markup);
  });

  it("shows days without stage wording for a null stage", () => {
    const card = boardCardOf(markup, uuid(706));
    expect(card).toContain(`data-testid="home-board-stall-${uuid(706)}"`);
    expect(card).toContain(tStaff("home:staffHome.boardStallDays", { stallDays: "20" }) as string);
    // Without a known stage, omit the stage sentence.
    expect(card).not.toContain("止まっています");
    // The general stall warning remains the sole evidence line.
    expect(card).not.toContain(`data-testid="home-board-decision-wait-${uuid(706)}"`);
  });

  it("links to first job creation without jobs and shows empty text without decisions", () => {
    const empty = renderStaffHome({ entries: [], decisionCount: 0, board: [] });
    expect(empty).toContain('data-testid="home-decisions-empty"');
    expect(empty).toContain('data-testid="home-board-empty"');
    expect(empty).toContain('data-testid="home-board-first-job"');
    expect(empty).toContain('href="/jobs/new"');
    expect(empty).toMatch(/<div class="mt-2"><a[^>]*data-testid="home-board-first-job"/);
  });

  it("shows only the role cell to evaluators without management cells or board", () => {
    const evaluator = renderStaffHome({
      entries: [],
      decisionCount: 0,
      board: null,
      isEvaluator: true,
    });
    const tStaff = jaTestInstance().t;
    expect(evaluator).toContain('data-testid="home-decisions"');
    expect(evaluator).not.toContain('data-testid="home-board"');
    // Evaluators receive a role-only status line.
    expect(evaluator).toContain('data-testid="home-status-strip"');
    expect(evaluator).toContain('data-testid="home-evaluator-role"');
    expect(evaluator).toContain(tStaff("home:staffHome.evaluatorRoleLabel") as string);
    expect(evaluator).toContain(tStaff("home:staffHome.evaluatorRoleValue") as string);
    expect(evaluator).toContain(tStaff("home:staffHome.evaluatorRoleHint") as string);
    // Limited evaluators must not receive staff-management cells or links.
    expect(evaluator).not.toContain('data-testid="home-published-count"');
    expect(evaluator).not.toContain('data-testid="home-report-link"');
  });

  it("omits the evaluator-only role cell for full staff", () => {
    expect(markup).toContain('data-testid="home-status-strip"');
    expect(markup).not.toContain('data-testid="home-evaluator-role"');
  });
});

describe("three initial status states", () => {
  const tStaff = jaTestInstance().t;
  /** Minimal board with one published job and one draft. */
  const onePublished = (): BoardJobView[] => [
    {
      jobId: uuid(720),
      title: "First Role",
      published: true,
      group: "moving",
      activeCandidacyCount: 0,
      pendingDecisionCount: 0,
      oldestDecisionWaitingDays: null,
      unroutableDecisionCount: 0,
      staleDecisionKindCounts: [],
      staleDecisionAddressees: [],
      owners: [mashiba],
      peopleCount: 0,
      lastActivityAt: null,
      stall: null,
    },
    {
      jobId: uuid(721),
      title: "Draft Role",
      published: false,
      group: "preparing",
      activeCandidacyCount: 0,
      pendingDecisionCount: 0,
      oldestDecisionWaitingDays: null,
      unroutableDecisionCount: 0,
      staleDecisionKindCounts: [],
      staleDecisionAddressees: [],
      owners: null,
      peopleCount: 0,
      lastActivityAt: null,
      stall: null,
    },
  ];

  it("shows only the missing jobs notice and /company link without a company or published jobs", () => {
    const markup = renderStaffHome({ board: [], dayOneHref: "/company" });
    expect(markup).toContain(tStaff("home:staffHome.day1NoJobsLabel") as string);
    expect(markup).toContain(tStaff("home:staffHome.day1NoJobsValue") as string);
    const entry = /<a[^>]*data-testid="home-day1-entry"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(entry).toContain('href="/company"');
    expect(markup).toContain(tStaff("home:staffHome.day1EntryCompany") as string);
    // The day-one branch intentionally omits report navigation.
    expect(markup).not.toContain('data-testid="home-report-link"');
  });

  it("links to /jobs/new for the first posting after company setup", () => {
    const markup = renderStaffHome({ board: [], dayOneHref: "/jobs/new" });
    const entry = /<a[^>]*data-testid="home-day1-entry"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(entry).toContain('href="/jobs/new"');
    expect(markup).toContain(tStaff("home:staffHome.day1EntryFirstJob") as string);
  });

  it("shows review started for one published job", () => {
    const markup = renderStaffHome({ board: onePublished() });
    expect(markup).toContain(
      tStaff("home:staffHome.publishedJobsValue", { publishedCount: "1" }) as string,
    );
    // D-243 (D-223 (a) applied to the home): the value is exactly the key's
    // text and promises no numbers to come — no parenthesis of either width.
    const agentValue =
      /<span[^>]*data-testid="home-day1-agent"[^>]*>([^<]*)<\/span>/.exec(markup)?.[1] ?? "";
    expect(agentValue).toBe(tStaff("home:staffHome.day1AgentStarted") as string);
    expect(agentValue).not.toMatch(/[(（]/);
    expect(markup).not.toContain('data-testid="home-report-link"');
  });

  it("gives the week's number and the report link after the first match, also for one published job", () => {
    for (const jobs of [onePublished(), undefined]) {
      const markup = renderStaffHome({ weekConsidered: 0, ...(jobs && { board: jobs }) });
      expect(markup).not.toContain('data-testid="home-day1-agent"');
      const from = markup.indexOf('data-testid="home-report-link"');
      const link = markup.slice(from, markup.indexOf("</a>", from));
      expect(link).toContain("今週の検討");
      expect(link).toMatch(/data-testid="home-week-considered"[^>]*>0</);
      expect(link).toContain(tStaff("home:staffHome.reportLink") as string);
    }
  });

  it("shows the published count and report link for two or more jobs", () => {
    const markup = renderStaffHome({});
    expect(markup).toContain('data-testid="home-published-count"');
    expect(markup).toContain('data-testid="home-report-link"');
    expect(markup).not.toContain('data-testid="home-day1-agent"');
    expect(markup).not.toContain('data-testid="home-day1-entry"');
  });
});

describe("agreement group", () => {
  it("orders agreements between proposals and slots with proceed, decline and panel controls", () => {
    const agreementEntry = {
      kind: "agreement" as const,
      ref: uuid(800),
      waitingSince: new Date("2026-07-05T00:00:00Z"),
      subject: { companyName: "Company 800", jobTitle: null },
      threadId: uuid(810),
    };
    const markup = renderCandidateHome({
      ...top,
      proposal: { entries: [proposalEntry(1)], totalCount: 1 },
      agreement: { entries: [agreementEntry], totalCount: 1 },
    });
    const proposalAt = markup.indexOf('data-testid="home-kind-proposal"');
    const agreementAt = markup.indexOf('data-testid="home-kind-agreement"');
    const slotAt = markup.indexOf('data-testid="home-kind-slot"');
    expect(agreementAt).toBeGreaterThan(proposalAt);
    expect(agreementAt).toBeLessThan(slotAt);
    expect(markup).toMatch(/data-testid="home-kind-count-agreement"[^>]*>1件</);
    const cardStart = markup.indexOf(`data-testid="decision-card-agreement-${uuid(800)}"`);
    expect(cardStart).toBeGreaterThan(-1);
    const card = markup.slice(cardStart, markup.indexOf("</article>", cardStart));
    expect(card).toContain("Company 800");
    expect(card).toContain('data-testid="decision-agreement-proceed"');
    expect(card).toContain('data-testid="decision-agreement-decline"');
    expect(card).toContain(panelDoorPrefix("agreement"));
  });
});

describe("shouldRevalidate", () => {
  const args = (
    currentUrl: string,
    nextUrl: string,
    over: Partial<ShouldRevalidateFunctionArgs> = {},
  ): ShouldRevalidateFunctionArgs =>
    ({
      currentUrl: new URL(currentUrl),
      nextUrl: new URL(nextUrl),
      currentParams: {},
      nextParams: {},
      defaultShouldRevalidate: true,
      ...over,
    }) as ShouldRevalidateFunctionArgs;

  it("a ?settings=-only navigation re-runs no loader", () => {
    expect(shouldRevalidate(args("http://localhost/", "http://localhost/?settings=security"))).toBe(
      false,
    );
  });

  it("a submission or any other search change keeps the router default", () => {
    for (const defaultShouldRevalidate of [true, false]) {
      expect(
        shouldRevalidate(
          args("http://localhost/", "http://localhost/?settings=security", {
            formMethod: "POST",
            defaultShouldRevalidate,
          }),
        ),
      ).toBe(defaultShouldRevalidate);
      expect(
        shouldRevalidate(
          args("http://localhost/", "http://localhost/?page=2", { defaultShouldRevalidate }),
        ),
      ).toBe(defaultShouldRevalidate);
    }
  });

  it("an identical-URL consult is the selection layer's: vetoed unless the ack refresh is armed", () => {
    expect(shouldRevalidate(args("http://localhost/", "http://localhost/"))).toBe(false);
    armDecisionAckRevalidation("ack");
    try {
      for (const defaultShouldRevalidate of [true, false]) {
        expect(
          shouldRevalidate(
            args("http://localhost/?settings=security", "http://localhost/?settings=security", {
              defaultShouldRevalidate,
            }),
          ),
        ).toBe(defaultShouldRevalidate);
      }
    } finally {
      disarmDecisionAckRevalidation();
    }
  });
});

describe("home.matched-paused extension for matched candidates without slots", () => {
  /** The matched section's own markup, from its opening tag to its closing one. */
  const matchedSection = (markup: string): string => {
    const at = markup.indexOf('data-testid="home-kind-matched"');
    return at < 0 ? "" : markup.slice(at, markup.indexOf("</section>", at) + "</section>".length);
  };

  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it("renders the extension below the paused heading with only the home-matched-paused test id", () => {
    table.components = { [homeMatchedPausedPoint.id]: PausedFragment };
    const section = matchedSection(renderStaffHome({ matchingPaused: true }));
    expect(section).toContain('</h3><p data-testid="test-ee-fragment"></p></section>');
    expect(handed).toStrictEqual([{ testId: "home-matched-paused" }]);
  });

  it("retains only the paused heading without a registered component", async () => {
    await communityTable();
    const paused = renderStaffHome({ matchingPaused: true });
    const section = matchedSection(paused);
    expect(section).toContain("</h3></section>");
    expect(section).not.toContain("test-ee-fragment");
    expect(paused).not.toContain("decision-card-matched-");
    expect(paused).not.toContain('data-testid="home-kind-count-matched"');
    expect(handed).toStrictEqual([]);
  });

  it("omits the registered extension outside the paused branch", () => {
    table.components = { [homeMatchedPausedPoint.id]: PausedFragment };
    const open = renderStaffHome({ matchingPaused: false });
    expect(open).not.toContain("test-ee-fragment");
    expect(handed).toStrictEqual([]);
  });
});

describe("home.status-strip extension on the final status row", () => {
  /** The strip's own markup, from its opening tag to its closing one. */
  const stripOf = (markup: string): string => {
    const at = markup.lastIndexOf("<section", markup.indexOf('data-testid="home-status-strip"'));
    return at < 0 ? "" : markup.slice(at, markup.indexOf("</section>", at) + "</section>".length);
  };
  const row =
    '<div class="min-w-0 basis-full" data-testid="home-status-strip-module"><p data-testid="test-ee-fragment"></p></div>';
  const job = (n: number, published: boolean): BoardJobView => ({
    jobId: uuid(n),
    title: `Role ${n}`,
    published,
    group: published ? "moving" : "preparing",
    activeCandidacyCount: 0,
    pendingDecisionCount: 0,
    oldestDecisionWaitingDays: null,
    unroutableDecisionCount: 0,
    staleDecisionKindCounts: [],
    staleDecisionAddressees: [],
    owners: null,
    peopleCount: 0,
    lastActivityAt: null,
    stall: null,
  });
  /** The strip's three faces: no published job, one, and two or more. */
  const faces: [string, { board: BoardJobView[]; dayOneHref?: "/jobs/new" }][] = [
    ["No published jobs", { board: [job(730, false)], dayOneHref: "/jobs/new" }],
    ["One published job", { board: [job(731, true), job(732, false)] }],
    ["at least two published jobs", { board: [job(733, true), job(734, true)] }],
  ];
  const data = { stopped: "x" };

  afterEach(() => {
    table.components = {};
    handed.length = 0;
  });

  it.each(faces)(
    "%s: adds one final basis-full row passing only data when the key exists and preserves other content",
    (_face, options) => {
      table.components = { [homeStatusStripPoint.id]: PausedFragment };
      const withLine = stripOf(renderStaffHome({ ...options, stripData: data }));
      expect(withLine.endsWith(`${row}</section>`)).toBe(true);
      expect(withLine.split('data-testid="home-status-strip-module"')).toHaveLength(2);
      expect(handed).toStrictEqual([{ data }]);
      const without = stripOf(renderStaffHome(options));
      expect(withLine.replace(row, "")).toBe(without);
    },
  );

  it.each(faces)(
    "%s: omits the row and matches the plain build exactly without the key",
    async (_face, options) => {
      table.components = { [homeStatusStripPoint.id]: PausedFragment };
      const withTable = stripOf(renderStaffHome(options));
      expect(withTable).not.toContain("home-status-strip-module");
      expect(handed).toStrictEqual([]);
      await communityTable();
      expect(stripOf(renderStaffHome(options))).toBe(withTable);
    },
  );

  it("shows only the evaluator role even with extension data", () => {
    table.components = { [homeStatusStripPoint.id]: PausedFragment };
    const evaluator = stripOf(
      renderStaffHome({ board: null, isEvaluator: true, entries: [], stripData: data }),
    );
    expect(evaluator).toContain('data-testid="home-evaluator-role"');
    expect(evaluator).not.toContain("home-status-strip-module");
    expect(handed).toStrictEqual([]);
  });
});

describe("44×44 coarse targets for anonymous landing actions and muted links", () => {
  it.each(["home-signin-candidate", "home-signin-staff"])(
    "%s uses coarse-hit-target (AC3)",
    (testId) => {
      expect(classesByTestId(renderLanding(), testId)).toEqual(
        expect.arrayContaining(["coarse-hit-target", "inline-flex"]),
      );
    },
  );

  it("retains muted home-about-site styling with an expanded target (AC2)", () => {
    const classes = classesByTestId(renderLanding(), "home-about-site");
    expect(classes).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "inline-flex",
        "text-fg-muted",
        "underline",
        "hover:text-fg",
      ]),
    );
    expect(classes).not.toContain("inline-link");
  });

  it("keeps home-create-agent inline after the sentence (AC4)", () => {
    const classes = classesByTestId(renderLanding(), "home-create-agent");
    expect(classes).toBeDefined();
    for (const boxClass of BOX_ONLY_CLASSES) expect(classes).not.toContain(boxClass);
  });
});
